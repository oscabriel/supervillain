import { Renderer } from "@effect/ui";
import { OpenTuiHost } from "@effect/ui-opentui";
import type { CliRenderer } from "@opentui/core";
import {
	ActorId,
	actionsOf,
	bandOf,
	checkName,
	completeLine,
	feedLines,
	fightLinesOf,
	GM,
	ifDefined,
	isMember,
	isRefused,
	mapOf,
	nameOf,
	namesInPlay,
	partyOf,
	prepOf,
	prepStage,
	resyncLinesOf,
	shortFingerprint,
	stageOf,
	tableLabel,
} from "@supervillain/domain";
import type {
	PrepCatalog,
	PrepItem,
	Prose,
	RulesetName,
	TableState,
} from "@supervillain/domain";
import type { Line } from "@supervillain/platform-jsonl";
import {
	Cause,
	Deferred,
	Effect,
	Exit,
	Fiber,
	FiberSet,
	Layer,
	Option,
	Ref,
	Result,
	Schema,
	Scope,
	Semaphore,
	Stream,
	SubscriptionRef,
} from "effect";

import {
	CampaignContent,
	gmNotesFor,
	isGmHeading,
	keyedDocs,
	proseOf,
} from "../content/index.ts";
import type { ContentIndex } from "../content/index.ts";
import { App } from "../table/App.ts";
import { Doorway } from "../table/Doorway.ts";
import { kept } from "../table/keep.ts";
import { TableTerminal } from "../table/terminal.ts";
import type {
	KnockShown,
	KnockStatus,
	KnockView,
	Present,
	TableSnapshot,
	TableView,
} from "../table/view.ts";
import type { AutoHeroesControl } from "./AutoHeroes.ts";
import { ContentWatch } from "./ContentWatch.ts";
import { Knocks, knockCompletions } from "./Knocks.ts";
import type { Knock } from "./Knocks.ts";
import { debugText, runLine } from "./line.ts";
import type { Reply } from "./line.ts";
import { Presence } from "./Presence.ts";
import type { TableServices } from "./services.ts";
import { TableRoom } from "./TableRoom.ts";
import type { View } from "./View.ts";

const BATCH = "16 millis";

const RECENT = 8;

const HELP_LINE = /^\s*\/help\s*$/iu;

export interface SeatOptions {
	readonly actor: string;
	readonly rateKey?: string;
	readonly room: string;
	readonly leave: () => void;
	readonly helpFooter?: string;
	readonly joinHint?: string;
	readonly joinNote?: View<string>;
	readonly alert?: View<string | undefined>;
	readonly guide?: AutoHeroesControl;
}

interface Inputs {
	readonly state: TableState;
	readonly here: ReadonlyArray<string>;
	readonly pending: ReadonlyArray<Knock>;
	readonly recent: ReadonlyArray<Line>;
	readonly index: ContentIndex | undefined;
	readonly problems: ReadonlyArray<string>;
	readonly stale: ReadonlyArray<string>;
	readonly held: ReadonlyArray<string>;
	readonly joinNote: string | undefined;
	readonly alert: string | undefined;
	readonly bots: boolean;
	readonly catalog: PrepCatalog | undefined;
}

type Change = (inputs: Inputs) => Inputs;

const NOTHING: View<undefined> = {
	get: Effect.undefined,
	changes: Stream.empty,
};

const NONE: View<ReadonlyArray<never>> = {
	get: Effect.succeed([]),
	changes: Stream.empty,
};

const NO_BOTS: View<boolean> = {
	get: Effect.succeed(false),
	changes: Stream.empty,
};

const notesProse = (text: string): Prose => {
	const prose = proseOf(text);
	const [first, ...rest] = prose;

	return first?.kind === "heading" && isGmHeading(first.text) ? rest : prose;
};

const notesOf = (index: ContentIndex | undefined): ReadonlyMap<string, Prose> =>
	index === undefined
		? new Map()
		: new Map(
				keyedDocs(index).flatMap((k) => {
					const text = gmNotesFor(index, k.key);

					return text === undefined ? [] : [[k.key, notesProse(text)] as const];
				})
			);

const replyText = (reply: Reply): string | undefined =>
	reply.kind === "message" || reply.kind === "refusal" ? reply.text : undefined;

const shownKnock = (knock: Knock): KnockShown => ({
	actor: knock.actor,
	name: knock.name,
	short: shortFingerprint(knock.fingerprint),
});

const mapIdOf = (
	state: TableState,
	ruleset: RulesetName
): string | undefined => {
	if (ruleset === "set-world") {
		return state.sw.map?.id;
	}

	if (ruleset === "pf2e") {
		return state.pf.map?.id;
	}

	if (ruleset === "freeform") {
		return state.ff.map?.id;
	}

	return state.ds.map?.id;
};

const syncOf = (
	inputs: Inputs,
	actor: string,
	ruleset: RulesetName
): PrepItem | undefined => {
	const { state, held, stale } = inputs;
	const { cards } = state.stage;
	const shown = held.filter((key) => cards[key] !== undefined);

	const lines = [
		...resyncLinesOf(state, stale, ruleset),
		...shown.map((key) => `/sync ${key}`),
	];

	const [first] = lines;

	if (first === undefined) {
		return undefined;
	}

	const members = partyOf(state, actor, ruleset);

	const named = [
		...stale.map((id) => members.find((m) => m.id === id)?.name ?? id),
		...shown.map((key) => cards[key]?.card.title ?? key),
	];

	return {
		kind: "send",
		label: `Sync ${named.join(", ")}`,
		line: first,
		lines,
	};
};

const catalogMoved = (
	was: Inputs,
	now: Inputs,
	ruleset: RulesetName
): boolean => {
	if (now.catalog === undefined) {
		return false;
	}

	const id = mapIdOf(now.state, ruleset);
	const { maps } = now.catalog;

	const mapMissing =
		id !== mapIdOf(was.state, ruleset) &&
		id !== undefined &&
		!maps.some((m) => m.id === id);

	return mapMissing || now.index !== was.index;
};

interface Projected {
	readonly snapshot: TableSnapshot;
	readonly failures: ReadonlyArray<unknown>;
}

const projectSnapshot = (
	inputs: Inputs,
	actor: string,
	ruleset: RulesetName,
	was: TableSnapshot | undefined
): Projected => {
	const failures: Array<unknown> = [];

	const project = <A>(
		compute: () => A,
		previous: A | undefined,
		fallback: A
	): A => {
		try {
			return kept(previous, compute());
		} catch (error) {
			failures.push(error);

			return previous ?? fallback;
		}
	};

	const { state, catalog } = inputs;
	const gm = actor === GM;

	const snapshot: TableSnapshot = {
		feed: project(
			() => feedLines(state, tableLabel(state, ruleset)),
			was?.feed,
			[]
		),
		present: project(
			(): ReadonlyArray<Present> => {
				const label = tableLabel(state, ruleset);

				return inputs.here.map((a) => ({
					actor: a,
					label: label(a),
					gm: a === GM,
				}));
			},
			was?.present,
			[]
		),
		myName: project(() => nameOf(state, actor), was?.myName, undefined),
		joinNote: inputs.joinNote,
		alert: inputs.alert,
		combat: project(
			() => bandOf(state, actor, ruleset),
			was?.combat,
			undefined
		),
		map: project(() => mapOf(state, actor, ruleset), was?.map, undefined),
		stage: project(() => stageOf(state, actor, ruleset), was?.stage, undefined),
		party: project(() => partyOf(state, actor, ruleset), was?.party, []),
		prep: project(
			() =>
				gm && catalog !== undefined
					? prepOf(state, catalog, ruleset)
					: undefined,
			was?.prep,
			undefined
		),
		prepStage: project(
			() =>
				gm && catalog !== undefined
					? prepStage(state.stage, catalog, (encounter) =>
							fightLinesOf(encounter, ruleset)
						)
					: [],
			was?.prepStage,
			[]
		),
		sync: project(
			() => (gm ? syncOf(inputs, actor, ruleset) : undefined),
			was?.sync,
			undefined
		),
		knocks: project(
			() => (gm ? inputs.pending.map(shownKnock) : []),
			was?.knocks,
			[]
		),
		contentProblems: gm ? inputs.problems : [],
		bots: inputs.bots,
	};

	return { snapshot, failures };
};

const sameSnapshot = (a: TableSnapshot, b: TableSnapshot): boolean =>
	a.feed === b.feed &&
	a.present === b.present &&
	a.myName === b.myName &&
	a.joinNote === b.joinNote &&
	a.alert === b.alert &&
	a.combat === b.combat &&
	a.map === b.map &&
	a.stage === b.stage &&
	a.party === b.party &&
	a.prep === b.prep &&
	a.prepStage === b.prepStage &&
	a.sync === b.sync &&
	a.knocks === b.knocks &&
	a.contentProblems === b.contentProblems &&
	a.bots === b.bots;

const changesOf = <A>(view: View<A>, change: (value: A) => Change) =>
	view.changes.pipe(Stream.map(change));

export const openSeat = (
	options: SeatOptions
): Effect.Effect<TableView, never, Scope.Scope | TableServices> =>
	Effect.gen(function* () {
		const { actor } = options;
		const gm = actor === GM;
		const room = yield* TableRoom;
		const presence = yield* Presence;
		const content = yield* CampaignContent;
		const { ruleset } = content;
		const knocks = yield* Knocks;
		const watch = yield* ContentWatch;
		yield* presence.enter(actor, options.leave);

		if (!gm) {
			yield* room.changes.pipe(
				Stream.filter((now) => !isMember(now, actor)),
				Stream.take(1),
				Stream.runForEach(() =>
					Effect.andThen(
						Effect.logInfo(`seat ${actor}: no longer a member; closing`),
						Effect.sync(options.leave)
					)
				),
				Effect.forkScoped
			);
		}

		const latest = room.recent(RECENT).pipe(
			Effect.tapError((failure) =>
				Effect.logError(`seat ${actor}: couldn't read recent log`, failure)
			),
			Effect.orElseSucceed((): ReadonlyArray<Line> => [])
		);

		const pending: View<ReadonlyArray<Knock>> = gm ? knocks.pending : NONE;

		const recent: View<ReadonlyArray<Line>> = gm
			? {
					get: latest,
					changes: room.changes.pipe(Stream.mapEffect(() => latest)),
				}
			: NONE;

		const index: View<ContentIndex | undefined> = gm ? watch.index : NOTHING;
		const problems = gm ? watch.problems : NONE;
		const stale = gm ? watch.stale : NONE;
		const held = gm ? watch.held : NONE;
		const joinNote = options.joinNote ?? NOTHING;
		const alert = options.alert ?? NOTHING;
		const bots = options.guide?.on ?? NO_BOTS;

		const first: Inputs = {
			state: yield* room.state,
			here: yield* presence.here.get,
			pending: yield* pending.get,
			recent: yield* recent.get,
			index: yield* index.get,
			problems: yield* problems.get,
			stale: yield* stale.get,
			held: yield* held.get,
			joinNote: yield* joinNote.get,
			alert: yield* alert.get,
			bots: yield* bots.get,
			catalog: undefined,
		};

		const fork = yield* FiberSet.makeRuntime<TableServices>();
		const run = yield* FiberSet.makeRuntimePromise<TableServices>();

		const reportFailures = (failures: ReadonlyArray<unknown>) =>
			Effect.forEach(
				failures,
				(failure) =>
					Effect.logError(
						`seat ${actor}: couldn't project the table`,
						Cause.die(failure)
					),
				{ concurrency: 1, discard: true }
			);

		const initial = projectSnapshot(first, actor, ruleset, undefined);
		yield* reportFailures(initial.failures);
		const snapshots = yield* SubscriptionRef.make(initial.snapshot);
		const current = { inputs: first };

		const lock = yield* Semaphore.make(1);

		const apply = (batch: ReadonlyArray<Change>) =>
			Effect.gen(function* () {
				const was = current.inputs;
				let now = was;

				for (const change of batch) {
					now = change(now);
				}

				current.inputs = now;
				const previous = yield* SubscriptionRef.get(snapshots);
				const projected = projectSnapshot(now, actor, ruleset, previous);
				yield* reportFailures(projected.failures);

				const gmSideChanged =
					gm &&
					(was.state !== now.state ||
						was.recent !== now.recent ||
						was.catalog !== now.catalog ||
						was.index !== now.index);

				if (gmSideChanged || !sameSnapshot(previous, projected.snapshot)) {
					yield* SubscriptionRef.set(snapshots, projected.snapshot);
				}

				return gm && catalogMoved(was, now, ruleset);
			}).pipe(
				lock.withPermits(1),
				Effect.catchCause((cause) =>
					Effect.as(
						Effect.logError("a seat couldn't draw a change", cause),
						false
					)
				)
			);

		const loadCatalog = content.catalog.pipe(
			Effect.matchEffect({
				onFailure: (failure) => Effect.succeedSome(failure.message),
				onSuccess: (files) =>
					apply([(i) => ({ ...i, catalog: files })]).pipe(
						Effect.as(Option.none<string>())
					),
			})
		);

		const reload = async (): Promise<string | undefined> =>
			Option.getOrUndefined(
				await run(Effect.andThen(watch.recheck, loadCatalog)).catch(() =>
					Option.none<string>()
				)
			);

		const follow = (batch: ReadonlyArray<Change>) =>
			Effect.flatMap(apply(batch), (moved) =>
				moved ? Effect.sync(() => fork(loadCatalog)) : Effect.void
			);

		yield* Stream.mergeAll(
			[
				changesOf(
					{ get: room.state, changes: room.changes },
					(state): Change =>
						(i) => ({ ...i, state })
				),
				changesOf(presence.here, (here): Change => (i) => ({ ...i, here })),
				changesOf(pending, (value): Change => (i) => ({
					...i,
					pending: value,
				})),
				changesOf(recent, (value): Change => (i) => ({ ...i, recent: value })),
				changesOf(index, (value): Change => (i) => ({ ...i, index: value })),
				changesOf(problems, (value): Change => (i) => ({
					...i,
					problems: value,
				})),
				changesOf(stale, (value): Change => (i) => ({ ...i, stale: value })),
				changesOf(held, (value): Change => (i) => ({ ...i, held: value })),
				changesOf(joinNote, (value): Change => (i) => ({
					...i,
					joinNote: value,
				})),
				changesOf(alert, (value): Change => (i) => ({ ...i, alert: value })),
				changesOf(bots, (value): Change => (i) => ({ ...i, bots: value })),
			],
			{ concurrency: "unbounded" }
		).pipe(
			Stream.groupedWithin(1024, BATCH),
			Stream.runForEach(follow),
			Effect.forkScoped
		);

		let notes = { index: first.index, map: notesOf(first.index) };

		const gmNotes = (key: string): Prose | undefined => {
			const now = current.inputs.index;

			if (now !== notes.index) {
				notes = { index: now, map: notesOf(now) };
			}

			return notes.map.get(key);
		};

		const footer =
			options.helpFooter === undefined ? "" : `\n\n${options.helpFooter}`;

		const { guide } = options;

		const view: TableView = {
			me: actor,
			room: options.room,
			...ifDefined(options.joinHint, (joinHint) => ({ joinHint })),
			hasPrep: gm,
			hasGuide: guide !== undefined,
			hasStage: true,
			initial: initial.snapshot,
			snapshots: SubscriptionRef.changes(snapshots),
			submit: async (line) =>
				await run(
					runLine(actor, line, "seat", options.rateKey ?? actor).pipe(
						Effect.map((reply) => {
							const text = replyText(reply);

							return reply.kind === "message" && HELP_LINE.test(line)
								? `${text}${footer}`
								: text;
						})
					)
				),
			complete: (line) =>
				(gm ? knockCompletions(line, current.inputs.pending) : undefined) ??
				completeLine(current.inputs.state, actor, line, ruleset),
			actions: (id) => actionsOf(current.inputs.state, actor, ruleset, id),
			gmNotes: (key) => (gm ? gmNotes(key) : undefined),
			debug: () =>
				gm
					? debugText(current.inputs.state, current.inputs.recent)
					: "Only the GM can see the table's state.",
			reloadPrep: async () => (gm ? await reload() : undefined),
			setBots: async (enabled) => {
				if (guide !== undefined) {
					await run(guide.set(enabled));
				}
			},
			leave: options.leave,
		};

		return view;
	});

const isActorId = Schema.is(ActorId);

const TURNED_AWAY_MS = 4000;

const DENIED_TEXT =
	"The GM didn't let you in this time. You can knock again in 10 minutes.";

const EXPIRED_TEXT =
	"Nobody answered the door for 10 minutes; knock again when the GM is about.";

const SPENT_INVITE =
	"That invite has run out: knock instead, and the GM decides.";

export const NAMING_TIMEOUT_MS = 2 * 60_000;

export const NAMING_TIMEOUT_TEXT =
	"Nobody knocked for 2 minutes, so the door closed. Reconnect when you're ready.";

const removed = (state: TableState, actor: string) =>
	state.core.members[actor] === "out";

export interface KnockSeatOptions extends SeatOptions {
	readonly fingerprint: string;
	readonly bucket: string;
	readonly invite?: string;
}

export const knockSeat = (
	renderer: CliRenderer,
	options: KnockSeatOptions
): Effect.Effect<void, never, Scope.Scope | TableServices> =>
	Effect.gen(function* () {
		const { actor, fingerprint, bucket } = options;
		const room = yield* TableRoom;
		const knocks = yield* Knocks;
		const presence = yield* Presence;
		const scope = yield* Scope.Scope;

		const invited =
			options.invite !== undefined &&
			!removed(yield* room.state, actor) &&
			(yield* knocks.holds(options.invite));

		const initialStatus: KnockStatus = { kind: "naming", invited };
		const status = yield* SubscriptionRef.make<KnockStatus>(initialStatus);
		const table = yield* Deferred.make<TableView>();
		const admitted = yield* Deferred.make<"in">();
		const turned = yield* Deferred.make<string>();
		const waiter = yield* Ref.make(Option.none<Fiber.Fiber<void>>());

		const run = yield* FiberSet.makeRuntimePromise<TableServices>();

		yield* room.changes.pipe(
			Stream.filter((state) => isMember(state, actor)),
			Stream.take(1),
			Stream.runDrain,
			Effect.andThen(Deferred.succeed(admitted, "in")),
			Effect.forkScoped
		);

		const knockAs = Effect.fn("Seat.knockAs")(function* (name: string) {
			const state = yield* room.state;
			const seated = yield* presence.here.get;

			const { [actor]: _held, ...others } = state.core.names;
			const fresh = { ...state, core: { ...state.core, names: others } };

			const checked = checkName(fresh, actor, name, {
				seated,
				cast: namesInPlay(state),
			});

			if (isRefused(checked)) {
				return Option.some(checked.refusal);
			}

			if (!isActorId(actor)) {
				return Option.some(`${actor} can't sit at this table.`);
			}

			const now = yield* SubscriptionRef.get(status);
			const token = options.invite;

			if (
				now.kind === "naming" &&
				now.invited &&
				token !== undefined &&
				!removed(state, actor)
			) {
				const spent = yield* knocks.redeem(token);

				if (!spent) {
					yield* SubscriptionRef.set(status, {
						kind: "naming",
						invited: false,
						said: SPENT_INVITE,
					});

					return Option.none<string>();
				}

				const sat = yield* Effect.result(
					room
						.submit(GM, {
							type: "admit",
							who: actor,
							member: actor,
							name: checked,
							by: "invite",
						})
						.pipe(
							Effect.onExit((exit) =>
								knocks.settle(token, Exit.isSuccess(exit))
							)
						)
				);

				return Result.isFailure(sat)
					? Option.some(sat.failure.message)
					: Option.none<string>();
			}

			const knocked = yield* Effect.result(
				knocks
					.knock({ actor, name: checked, fingerprint, bucket })
					.pipe(Scope.provide(scope))
			);

			if (Result.isFailure(knocked)) {
				return Option.some(knocked.failure.message);
			}

			yield* SubscriptionRef.set(status, { kind: "waiting", name: checked });

			const fiber = yield* knocked.success.ended.pipe(
				Effect.flatMap((end) =>
					Deferred.succeed(
						turned,
						end === "denied" ? DENIED_TEXT : EXPIRED_TEXT
					)
				),
				Effect.asVoid,
				Effect.forkIn(scope)
			);

			yield* Ref.set(waiter, Option.some(fiber));

			return Option.none<string>();
		});

		const view: KnockView = {
			room: options.room,
			me: shortFingerprint(fingerprint),
			initial: initialStatus,
			statuses: SubscriptionRef.changes(status),
			admitted: Stream.fromEffect(Deferred.await(table)),
			knock: async (name) => Option.getOrUndefined(await run(knockAs(name))),
			leave: options.leave,
		};

		yield* mountDoorway(renderer, view);

		yield* Effect.sleep(NAMING_TIMEOUT_MS).pipe(
			Effect.andThen(SubscriptionRef.get(status)),
			Effect.flatMap((now) =>
				now.kind === "naming"
					? Deferred.succeed(turned, NAMING_TIMEOUT_TEXT)
					: Effect.void
			),
			Effect.forkScoped
		);

		const outcome = yield* Effect.raceFirst(
			Deferred.await(admitted),
			Deferred.await(turned)
		);

		if (outcome === "in") {
			const waiting = yield* Ref.get(waiter);

			if (Option.isSome(waiting)) {
				yield* Fiber.interrupt(waiting.value);
			}

			yield* Effect.logInfo(`seat ${actor}: let in at the door`);
			yield* Deferred.succeed(table, yield* openSeat(options));

			return yield* Effect.never;
		}

		yield* SubscriptionRef.set(status, { kind: "turned", text: outcome });
		yield* Effect.logInfo(`seat ${actor}: turned away at the door`);
		yield* Effect.sleep(TURNED_AWAY_MS);
		options.leave();

		return yield* Effect.never;
	});

const seatLayer = (renderer: CliRenderer) =>
	Layer.mergeAll(
		OpenTuiHost.layerFromRenderer(renderer),
		TableTerminal.layer(renderer)
	);

const sizeOf = (renderer: CliRenderer) => ({
	width: renderer.width,
	height: renderer.height,
});

const mountDoorway = (
	renderer: CliRenderer,
	knock: KnockView
): Effect.Effect<void, never, Scope.Scope> =>
	Effect.gen(function* () {
		const context = yield* Layer.build(seatLayer(renderer));

		yield* Renderer.mount(
			Doorway,
			{ knock, initialSize: sizeOf(renderer) },
			renderer.root,
			{ head: false }
		).pipe(Effect.provideContext(context));
	});

export const mountTable = (
	renderer: CliRenderer,
	view: TableView
): Effect.Effect<void, never, Scope.Scope> =>
	Effect.gen(function* () {
		const context = yield* Layer.build(seatLayer(renderer));

		yield* Renderer.mount(
			App,
			{ view, initialSize: sizeOf(renderer) },
			renderer.root,
			{ head: false }
		).pipe(Effect.provideContext(context));
	});
