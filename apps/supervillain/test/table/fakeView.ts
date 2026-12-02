import { ifDefined } from "@supervillain/domain";
import { Effect, SubscriptionRef } from "effect";

import type {
	CombatView,
	FeedLine,
	KnockShown,
	MapView,
	PartyMember,
	PrepItem,
	PrepSection,
	PrepView,
	Present,
	Prose,
	StageView,
	TableSnapshot,
	TableView,
	TokenAction,
} from "../../src/table/view.ts";

export interface FakeViewOptions {
	readonly me?: string;
	readonly room?: string;
	readonly feed?: ReadonlyArray<FeedLine>;
	readonly present?: ReadonlyArray<Present>;
	readonly myName?: string | undefined;
	readonly reply?: (
		line: string
	) => string | undefined | Promise<string | undefined>;
	readonly complete?: (line: string) => ReadonlyArray<string>;
	readonly debug?: string;
	readonly joinHint?: string;
	readonly joinNote?: string;
	readonly alert?: string | null;
	readonly combat?: CombatView | null;
	readonly map?: MapView | null;
	readonly actions?: (id: string) => ReadonlyArray<TokenAction> | undefined;
	readonly prep?: PrepView | null;
	readonly prepProblem?: string;
	readonly guide?: boolean;
	readonly knocks?: ReadonlyArray<KnockShown>;
	readonly stage?: StageView | null;
	readonly party?: ReadonlyArray<PartyMember>;
	readonly gmNotes?: Readonly<Record<string, Prose>>;
	readonly contentProblems?: ReadonlyArray<string>;
	readonly prepStage?: ReadonlyArray<PrepSection>;
	readonly sync?: PrepItem;
}

export type FakeView = ReturnType<typeof fakeView>;

export const fakeView = (options: FakeViewOptions = {}) => {
	const first: TableSnapshot = {
		feed: options.feed ?? [],
		present: options.present ?? [],
		myName: options.myName,
		joinNote: options.joinNote,
		alert: options.alert ?? undefined,
		combat: options.combat ?? undefined,
		map: options.map ?? undefined,
		stage: options.stage ?? undefined,
		party: options.party ?? [],
		prep: options.prep ?? undefined,
		prepStage: options.prepStage ?? [],
		sync: options.sync,
		knocks: options.knocks ?? [],
		contentProblems: options.contentProblems ?? [],
		bots: options.guide ?? false,
	};

	const ref = Effect.runSync(SubscriptionRef.make(first));

	const snapshot = (): TableSnapshot => SubscriptionRef.getUnsafe(ref);

	const change = (patch: Partial<TableSnapshot>): void => {
		Effect.runSync(SubscriptionRef.update(ref, (s) => ({ ...s, ...patch })));
	};

	let reloads = 0;
	const submitted: Array<string> = [];
	const completed: Array<string> = [];
	let left = 0;
	const notes = options.gmNotes ?? {};

	const view: TableView = {
		me: options.me ?? "key:SHA256:alice",
		room: options.room ?? "den",
		...ifDefined(options.joinHint, (value) => ({ joinHint: value })),
		hasPrep: options.prep !== undefined,
		hasGuide: options.guide !== undefined,
		hasStage: options.stage !== undefined,
		initial: first,
		snapshots: SubscriptionRef.changes(ref),
		submit: async (line) => {
			submitted.push(line);

			return await options.reply?.(line);
		},
		complete: (line) => {
			completed.push(line);

			return options.complete?.(line) ?? [];
		},
		actions: (id) => options.actions?.(id),
		gmNotes: (key) => notes[key],
		debug: () => options.debug ?? "{}",
		reloadPrep: async () => {
			reloads += 1;

			return await Promise.resolve(options.prepProblem);
		},
		setBots: async (on) => {
			change({ bots: on });
			await Promise.resolve();
		},
		leave: () => {
			left += 1;
		},
	};

	return {
		view,
		snapshot,
		submitted,
		completed,
		left: () => left,
		feed: () => snapshot().feed,
		setFeed: (feed: ReadonlyArray<FeedLine>) => {
			change({ feed });
		},
		setPresent: (present: ReadonlyArray<Present>) => {
			change({ present });
		},
		setMyName: (myName: string | undefined) => {
			change({ myName });
		},
		setJoinNote: (joinNote: string | undefined) => {
			change({ joinNote });
		},
		setCombat: (combat: CombatView | undefined) => {
			change({ combat });
		},
		setMap: (map: MapView | undefined) => {
			change({ map });
		},
		setAlert: (alert: string | undefined) => {
			change({ alert });
		},
		setPrep: (prep: PrepView | undefined) => {
			change({ prep });
		},
		setKnocks: (knocks: ReadonlyArray<KnockShown>) => {
			change({ knocks });
		},
		setStage: (stage: StageView | undefined) => {
			change({ stage });
		},
		setParty: (party: ReadonlyArray<PartyMember>) => {
			change({ party });
		},
		setProblems: (contentProblems: ReadonlyArray<string>) => {
			change({ contentProblems });
		},
		setPrepStage: (prepStage: ReadonlyArray<PrepSection>) => {
			change({ prepStage });
		},
		setSync: (sync: PrepItem | undefined) => {
			change({ sync });
		},
		bots: () => snapshot().bots,
		setBots: (bots: boolean) => {
			change({ bots });
		},
		reloads: () => reloads,
	};
};

export const line = (
	seq: number,
	who: string,
	text: string,
	kind = "chat"
): FeedLine => ({
	seq,
	who,
	kind,
	text,
	gm: false,
});

export const gm: Present = { actor: "gm", label: "Oscar", gm: true };

export const alice: Present = {
	actor: "key:SHA256:alice",
	label: "Alice",
	gm: false,
};

export const bob: Present = {
	actor: "key:SHA256:bob",
	label: "Bob",
	gm: false,
};
