import type { CliRenderer } from "@opentui/core";
import { render } from "@opentui/solid";
import {
	ActionsFrame,
	ClientFrameSchema,
	CompleteFrame,
	DebugFrame,
	HelloFrame,
	KnockFrame,
	PingFrame,
	ReloadFrame,
	ReplyFrame,
	ServerFrameSchema,
	SubmitFrame,
} from "@supervillain/cloud-protocol";
import type {
	ClientFrame,
	KnockStatusFrame,
	SeatRole,
	SeatSnapshot,
	ServerFrame,
	WelcomeFrame,
} from "@supervillain/cloud-protocol";
import { commandsFor, ifDefined, shortFingerprint } from "@supervillain/domain";
import type {
	CombatView,
	FeedLine,
	MapView,
	PartyMember,
	PrepItem,
	PrepSection,
	PrepView,
	Prose,
	RulesetName,
	StageView,
	TokenAction,
} from "@supervillain/domain";
import {
	Cause,
	Clock,
	Deferred,
	Effect,
	Exit,
	FiberSet,
	Function,
	Match,
	Option,
	Predicate,
	Result,
	Schema,
	Scope,
} from "effect";
import type { Types } from "effect";
import {
	catchError,
	createComponent,
	createRoot,
	createSignal,
} from "solid-js";
import type { Accessor } from "solid-js";

import { mountTable } from "../host/Seat.ts";
import { Doorway } from "../table/Doorway.tsx";
import type {
	KnockShown,
	KnockStatus,
	KnockView,
	PrepSource,
	Present,
	TableView,
} from "../table/view.ts";

export class RemoteSeatError extends Schema.TaggedError<RemoteSeatError>()(
	"RemoteSeatError",
	{
		message: Schema.String,
		cause: Schema.optionalKey(Schema.Defect()),
	}
) {}

export interface RemoteTransport {
	readonly send: (text: string) => void;
	readonly onMessage: (listener: (text: string) => void) => () => void;
	readonly onClose: (listener: (code: number) => void) => () => void;
	readonly close: () => void;
	readonly redial?: () => void;
}

export interface ReconnectPolicy {
	readonly initialMs: number;
	readonly maxMs: number;
	readonly maxAttempts: number;
}

export const DEFAULT_RECONNECT: ReconnectPolicy = {
	initialMs: 500,
	maxMs: 5000,
	maxAttempts: 8,
};

export const NORMAL_CLOSURE = 1000;

export const ABNORMAL_CLOSURE = 1006;

const QUEUE_LIMIT = 64;

const DEFAULT_HEARTBEAT_MS = 25_000;

const DEFAULT_WELCOME_TIMEOUT_MS = 15_000;

const STALE_BEATS = 2;

const COMPLETION_CACHE_LIMIT = 64;

const CLOSED_TEXT = "The hosted table connection closed.";

const encodeClientOption = Schema.encodeOption(
	Schema.fromJsonString(ClientFrameSchema)
);

const decodeClientOption = Schema.decodeOption(
	Schema.fromJsonString(ClientFrameSchema)
);

const decodeServerOption = Schema.decodeOption(
	Schema.fromJsonString(ServerFrameSchema)
);

export const connectWebSocket = (
	url: string,
	headers: Readonly<Record<string, string>> = {}
): Effect.Effect<RemoteTransport, RemoteSeatError, Scope.Scope> =>
	Effect.acquireRelease(
		Effect.callback<WebSocket, RemoteSeatError>((resume) => {
			const ws = new WebSocket(url, { headers });

			const cleanup = () => {
				ws.removeEventListener("open", onOpen);
				ws.removeEventListener("error", onError);
			};

			const onOpen = () => {
				cleanup();
				resume(Effect.succeed(ws));
			};

			const onError = () => {
				cleanup();
				resume(
					Effect.fail(
						new RemoteSeatError({
							message: `cannot connect to table endpoint ${url}`,
						})
					)
				);
			};

			ws.addEventListener("open", onOpen);
			ws.addEventListener("error", onError);

			return Effect.sync(() => {
				cleanup();

				if (ws.readyState === WebSocket.CONNECTING) {
					ws.close();
				}
			});
		}),
		(ws) =>
			Effect.sync(() => {
				if (
					ws.readyState === WebSocket.OPEN ||
					ws.readyState === WebSocket.CONNECTING
				) {
					ws.close(NORMAL_CLOSURE, "seat closed");
				}
			})
	).pipe(
		Effect.map((ws): RemoteTransport => ({
			send: (text) => {
				if (ws.readyState === WebSocket.OPEN) {
					ws.send(text);
				}
			},
			onMessage: (listener) => {
				const handler = (event: MessageEvent) => {
					if (Predicate.isString(event.data)) {
						listener(event.data);
					}
				};

				ws.addEventListener("message", handler);

				return () => {
					ws.removeEventListener("message", handler);
				};
			},
			onClose: (listener) => {
				const handler = (event: CloseEvent) => {
					listener(event.code);
				};

				ws.addEventListener("close", handler);

				return () => {
					ws.removeEventListener("close", handler);
				};
			},
			close: () => {
				if (
					ws.readyState === WebSocket.OPEN ||
					ws.readyState === WebSocket.CONNECTING
				) {
					ws.close(NORMAL_CLOSURE, "leave");
				}
			},
		})),
		Effect.withSpan("remoteSeat.connectWebSocket")
	);

export const backoffMs = (policy: ReconnectPolicy, attempt: number): number =>
	Math.min(policy.initialMs * 2 ** attempt, policy.maxMs);

const isWelcomeText = (text: string): boolean =>
	Option.exists(decodeServerOption(text), (frame) =>
		Predicate.isTagged(frame, "Welcome")
	);

interface Link {
	readonly transport: RemoteTransport;
	readonly scope: Scope.Closeable;
	readonly release: () => void;
}

export const reconnectingTransport = (
	dial: Effect.Effect<RemoteTransport, RemoteSeatError, Scope.Scope>,
	policy: ReconnectPolicy = DEFAULT_RECONNECT
): Effect.Effect<RemoteTransport, RemoteSeatError, Scope.Scope> =>
	Effect.gen(function* () {
		const parent = yield* Effect.scope;
		const fork = yield* FiberSet.makeRuntime();
		const messageListeners = new Set<(text: string) => void>();
		const closeListeners = new Set<(code: number) => void>();
		const queue: Array<string> = [];
		let link: Link | undefined;
		let hello: string | undefined;
		let ready = true;
		let finished = false;

		const flush = () => {
			const current = link;

			if (current === undefined) {
				return;
			}

			for (const text of queue.splice(0)) {
				current.transport.send(text);
			}
		};

		const unlink = () => {
			const current = link;
			link = undefined;

			if (current === undefined) {
				return;
			}

			current.release();
			current.transport.close();
			fork(Scope.close(current.scope, Exit.void));
		};

		const finish = (code: number) => {
			if (finished) {
				return;
			}

			finished = true;
			queue.length = 0;
			unlink();

			for (const listener of closeListeners) {
				listener(code);
			}
		};

		const dialOnce = Effect.gen(function* () {
			const scope = yield* Scope.fork(parent, "sequential");

			const transport = yield* dial.pipe(
				Scope.provide(scope),
				Effect.onError(() => Scope.close(scope, Exit.void))
			);

			return { scope, transport };
		});

		const attach = (scope: Scope.Closeable, transport: RemoteTransport) => {
			const offMessage = transport.onMessage((text) => {
				if (!ready && isWelcomeText(text)) {
					ready = true;
					flush();
				}

				for (const listener of messageListeners) {
					listener(text);
				}
			});

			const offClose = transport.onClose((code) => {
				if (link?.transport === transport) {
					dropped(code);
				}
			});

			link = {
				transport,
				scope,
				release: () => {
					offMessage();
					offClose();
				},
			};
		};

		const reconnect = Effect.gen(function* () {
			for (let attempt = 0; attempt < policy.maxAttempts; attempt += 1) {
				yield* Effect.sleep(backoffMs(policy, attempt));

				if (finished) {
					return;
				}

				const outcome = yield* Effect.result(dialOnce);

				if (Result.isSuccess(outcome)) {
					const { scope, transport } = outcome.success;

					if (finished) {
						transport.close();
						yield* Scope.close(scope, Exit.void);

						return;
					}

					attach(scope, transport);

					if (hello === undefined) {
						ready = true;
						flush();
					} else {
						transport.send(hello);
					}

					return;
				}
			}

			finish(ABNORMAL_CLOSURE);
		});

		const dropped = (code: number) => {
			if (finished) {
				return;
			}

			if (code === NORMAL_CLOSURE) {
				finish(code);

				return;
			}

			unlink();
			ready = false;
			fork(reconnect);
		};

		const first = yield* dialOnce;
		attach(first.scope, first.transport);

		yield* Effect.addFinalizer(() =>
			Effect.sync(() => {
				finished = true;
				queue.length = 0;
				link?.release();
				link = undefined;
			})
		);

		return {
			send: (text) => {
				if (finished) {
					return;
				}

				const frame = decodeClientOption(text);

				if (
					Option.exists(frame, (value) => Predicate.isTagged(value, "Hello"))
				) {
					hello = text;
				}

				if (link !== undefined && ready) {
					link.transport.send(text);

					return;
				}

				if (
					Option.exists(frame, (value) => Predicate.isTagged(value, "Ping"))
				) {
					return;
				}

				queue.push(text);

				if (queue.length > QUEUE_LIMIT) {
					queue.shift();
				}
			},
			onMessage: (listener) => {
				messageListeners.add(listener);

				return () => {
					messageListeners.delete(listener);
				};
			},
			onClose: (listener) => {
				closeListeners.add(listener);

				return () => {
					closeListeners.delete(listener);
				};
			},
			close: () => {
				finish(NORMAL_CLOSURE);
			},
			redial: () => {
				if (link !== undefined) {
					dropped(ABNORMAL_CLOSURE);
				}
			},
		} satisfies RemoteTransport;
	}).pipe(Effect.withSpan("remoteSeat.reconnectingTransport"));

export const connectReconnectingWebSocket = (
	url: string,
	headers: Readonly<Record<string, string>> = {},
	policy: ReconnectPolicy = DEFAULT_RECONNECT
): Effect.Effect<RemoteTransport, RemoteSeatError, Scope.Scope> =>
	reconnectingTransport(connectWebSocket(url, headers), policy);

const knockStatusOf = (frame: KnockStatusFrame): KnockStatus =>
	Match.value(frame).pipe(
		Match.tagsExhaustive({
			Waiting: (waiting): KnockStatus => ({
				kind: "waiting",
				name: waiting.name,
			}),
			Turned: (turned): KnockStatus => ({ kind: "turned", text: turned.text }),
			Naming: (naming): KnockStatus => ({
				kind: "naming",
				invited: naming.invited,
				...ifDefined(naming.said, (said) => ({ said })),
			}),
		})
	);

const localCompletions = (
	line: string,
	ruleset: RulesetName,
	role: SeatRole,
	knocks: ReadonlyArray<KnockShown>
): ReadonlyArray<string> => {
	const trimmed = line.trimStart();

	if (!trimmed.startsWith("/")) {
		return [];
	}

	const lower = trimmed.toLowerCase();

	if (
		role === "gm" &&
		(lower.startsWith("/admit ") || lower.startsWith("/deny "))
	) {
		const space = trimmed.indexOf(" ");
		const verb = trimmed.slice(0, space).toLowerCase();

		const typed = trimmed
			.slice(space + 1)
			.trim()
			.toLowerCase();

		return knocks.flatMap((knock) =>
			knock.name.toLowerCase().startsWith(typed)
				? [`${verb} ${knock.name}`]
				: []
		);
	}

	if (trimmed.includes(" ")) {
		return [];
	}

	const typed = trimmed.slice(1).toLowerCase();

	return commandsFor(ruleset).flatMap((spec) =>
		(role === "gm" || !spec.gmOnly) && spec.type.startsWith(typed)
			? [`/${spec.type}`]
			: []
	);
};

export interface RemoteSeatOptions {
	readonly actor: string;
	readonly fingerprint: string;
	readonly bucket: string;
	readonly invite?: string;
	readonly cols: number;
	readonly rows: number;
	readonly leave: () => void;
	readonly joinHint?: string;
	readonly heartbeatMs?: number;
	readonly welcomeTimeoutMs?: number;
}

interface ActionEntry {
	readonly epoch: number;
	readonly items: ReadonlyArray<TokenAction> | undefined;
}

const tokenIdsOf = (snapshot: SeatSnapshot): ReadonlySet<string> => {
	const ids = new Set<string>();

	for (const token of snapshot.map?.tokens ?? []) {
		ids.add(token.id);
	}

	for (const combatant of snapshot.combat?.combatants ?? []) {
		ids.add(combatant.id);
	}

	return ids;
};

export interface OpenedRemoteSeat {
	readonly room: string;
	readonly role: SeatRole;
	readonly ruleset: RulesetName;
	readonly admitted: Accessor<boolean>;
	readonly tableView: Accessor<TableView | undefined>;
	readonly knockView: KnockView;
	readonly requestCompletions: (line: string) => Promise<ReadonlyArray<string>>;
	readonly requestActions: (
		tokenId: string
	) => Promise<ReadonlyArray<TokenAction> | undefined>;
	readonly closed: Effect.Effect<void>;
}

const createSeatSignals = () =>
	createRoot((dispose) => {
		const [feed, setFeed] = createSignal<ReadonlyArray<FeedLine>>([]);
		const [present, setPresent] = createSignal<ReadonlyArray<Present>>([]);
		const [myName, setMyName] = createSignal<string | undefined>(undefined);
		const [combat, setCombat] = createSignal<CombatView | undefined>(undefined);
		const [map, setMap] = createSignal<MapView | undefined>(undefined);
		const [stage, setStage] = createSignal<StageView | undefined>(undefined);
		const [party, setParty] = createSignal<ReadonlyArray<PartyMember>>([]);
		const [prep, setPrep] = createSignal<PrepView | undefined>(undefined);

		const [prepStage, setPrepStage] = createSignal<ReadonlyArray<PrepSection>>(
			[]
		);

		const [sync, setSync] = createSignal<PrepItem | undefined>(undefined);
		const [knocks, setKnocks] = createSignal<ReadonlyArray<KnockShown>>([]);

		const [gmNotes, setGmNotes] = createSignal<Readonly<Record<string, Prose>>>(
			{}
		);

		const [contentProblems, setContentProblems] = createSignal<
			ReadonlyArray<string>
		>([]);

		const [lastDebug, setLastDebug] = createSignal(
			"Run /state to inspect the hosted table's state."
		);

		return {
			dispose,
			feed,
			setFeed,
			present,
			setPresent,
			myName,
			setMyName,
			combat,
			setCombat,
			map,
			setMap,
			stage,
			setStage,
			party,
			setParty,
			prep,
			setPrep,
			prepStage,
			setPrepStage,
			sync,
			setSync,
			knocks,
			setKnocks,
			gmNotes,
			setGmNotes,
			contentProblems,
			setContentProblems,
			lastDebug,
			setLastDebug,
		};
	});

export const openRemoteSeat = (
	transport: RemoteTransport,
	options: RemoteSeatOptions
): Effect.Effect<OpenedRemoteSeat, RemoteSeatError, Scope.Scope> =>
	Effect.gen(function* () {
		const fork = yield* FiberSet.makeRuntime();
		const runPromise = yield* FiberSet.makeRuntimePromise();
		const heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;

		const welcomeTimeoutMs =
			options.welcomeTimeoutMs ?? DEFAULT_WELCOME_TIMEOUT_MS;

		const welcomeDeferred = yield* Deferred.make<
			WelcomeFrame,
			RemoteSeatError
		>();

		const closedDeferred = yield* Deferred.make<true>();

		let nextId = 1;
		let closed = false;
		let silentBeats = 0;
		let epoch = 0;
		let roomName = "";
		let seatRole: SeatRole = "player";
		let seatRuleset: RulesetName = "draw-steel";

		const pendingReplies = new Map<string, Deferred.Deferred<ReplyFrame>>();

		const pendingCompletions = new Map<
			string,
			Deferred.Deferred<ReadonlyArray<string>>
		>();

		const pendingActions = new Map<
			string,
			Deferred.Deferred<ReadonlyArray<TokenAction> | undefined>
		>();

		const completionCache = new Map<string, ReadonlyArray<string>>();
		const completionsInFlight = new Set<string>();
		const actionsInFlight = new Set<string>();

		const sendFrame = (frame: ClientFrame) => {
			const encoded = encodeClientOption(frame);

			if (Option.isSome(encoded)) {
				transport.send(encoded.value);
			}
		};

		const [admitted, setAdmitted] = createSignal(false);
		const [tableView, setTableView] = createSignal<TableView>();

		const [actionCache, setActionCache] = createSignal<
			ReadonlyMap<string, ActionEntry>
		>(new Map());

		const [knockStatus, setKnockStatus] = createSignal<KnockStatus>({
			kind: "naming",
			invited: false,
		});

		const signals = createSeatSignals();
		yield* Effect.addFinalizer(() => Effect.sync(signals.dispose));

		const askReply = async (
			build: (id: string) => ClientFrame
		): Promise<ReplyFrame> =>
			await runPromise(
				Effect.gen(function* () {
					const id = `r${nextId}`;
					nextId += 1;

					if (closed) {
						return ReplyFrame.make({ id, error: CLOSED_TEXT });
					}

					const deferred = yield* Deferred.make<ReplyFrame>();
					pendingReplies.set(id, deferred);
					sendFrame(build(id));

					const outcome = yield* Deferred.await(deferred).pipe(
						Effect.timeoutOption("10 seconds"),
						Effect.ensuring(
							Effect.sync(() => {
								pendingReplies.delete(id);
							})
						)
					);

					return Option.getOrElse(outcome, () =>
						ReplyFrame.make({ id, error: "The hosted table timed out." })
					);
				})
			);

		const askCompletions = (
			line: string
		): Effect.Effect<Option.Option<ReadonlyArray<string>>> =>
			Effect.gen(function* () {
				const id = `c${nextId}`;
				nextId += 1;

				if (closed) {
					return Option.none();
				}

				const deferred = yield* Deferred.make<ReadonlyArray<string>>();
				pendingCompletions.set(id, deferred);
				sendFrame(CompleteFrame.make({ id, line }));

				return yield* Deferred.await(deferred).pipe(
					Effect.timeoutOption("2 seconds"),
					Effect.ensuring(
						Effect.sync(() => {
							pendingCompletions.delete(id);
						})
					)
				);
			});

		const askActions = (
			tokenId: string
		): Effect.Effect<Option.Option<ReadonlyArray<TokenAction> | undefined>> =>
			Effect.gen(function* () {
				const id = `a${nextId}`;
				nextId += 1;

				if (closed) {
					return Option.none();
				}

				const deferred = yield* Deferred.make<
					ReadonlyArray<TokenAction> | undefined
				>();

				pendingActions.set(id, deferred);
				sendFrame(ActionsFrame.make({ id, tokenId }));

				return yield* Deferred.await(deferred).pipe(
					Effect.timeoutOption("2 seconds"),
					Effect.ensuring(
						Effect.sync(() => {
							pendingActions.delete(id);
						})
					)
				);
			});

		const requestCompletions = async (
			line: string
		): Promise<ReadonlyArray<string>> =>
			await runPromise(
				askCompletions(line).pipe(Effect.map(Option.getOrElse(() => [])))
			);

		const requestActions = async (
			tokenId: string
		): Promise<ReadonlyArray<TokenAction> | undefined> =>
			await runPromise(
				askActions(tokenId).pipe(Effect.map(Option.getOrUndefined))
			);

		const fetchCompletions = (line: string) => {
			if (closed || completionsInFlight.has(line)) {
				return;
			}

			completionsInFlight.add(line);
			const asked = epoch;

			fork(
				askCompletions(line).pipe(
					Effect.tap((outcome) =>
						Effect.sync(() => {
							if (Option.isNone(outcome) || asked !== epoch) {
								return;
							}

							const [oldest] = completionCache.keys();

							if (
								completionCache.size >= COMPLETION_CACHE_LIMIT &&
								oldest !== undefined
							) {
								completionCache.delete(oldest);
							}

							completionCache.set(line, outcome.value);
						})
					),
					Effect.ensuring(
						Effect.sync(() => {
							completionsInFlight.delete(line);
						})
					)
				)
			);
		};

		const fetchActions = (tokenId: string) => {
			if (closed || actionsInFlight.has(tokenId)) {
				return;
			}

			actionsInFlight.add(tokenId);
			const asked = epoch;

			fork(
				askActions(tokenId).pipe(
					Effect.tap((outcome) =>
						Effect.sync(() => {
							actionsInFlight.delete(tokenId);

							if (Option.isSome(outcome)) {
								setActionCache((previous) =>
									new Map(previous).set(tokenId, {
										epoch: asked,
										items: outcome.value,
									})
								);
							}

							if (asked !== epoch) {
								fetchActions(tokenId);
							}
						})
					),
					Effect.onInterrupt(() =>
						Effect.sync(() => {
							actionsInFlight.delete(tokenId);
						})
					)
				)
			);
		};

		const cachedActions = (
			tokenId: string
		): ReadonlyArray<TokenAction> | undefined => {
			const entry = actionCache().get(tokenId);

			if (entry === undefined || entry.epoch !== epoch) {
				fetchActions(tokenId);
			}

			return entry?.items;
		};

		const cachedCompletions = (line: string): ReadonlyArray<string> => {
			const cached = completionCache.get(line);

			if (cached !== undefined) {
				return cached;
			}

			fetchCompletions(line);

			return localCompletions(line, seatRuleset, seatRole, signals.knocks());
		};

		const applySnapshot = (snapshot: SeatSnapshot) => {
			epoch += 1;
			completionCache.clear();
			signals.setFeed(() => snapshot.feed);
			signals.setPresent(() => snapshot.present);
			signals.setMyName(() => snapshot.myName);
			signals.setCombat(() => snapshot.combat);
			signals.setMap(() => snapshot.map);
			signals.setStage(() => snapshot.stage);
			signals.setParty(() => snapshot.party);

			if (snapshot.prep !== undefined) {
				signals.setPrep(() => snapshot.prep);
			}

			if (snapshot.prepStage !== undefined) {
				signals.setPrepStage(() => snapshot.prepStage ?? []);
			}

			signals.setSync(() => snapshot.sync);

			if (snapshot.knocks !== undefined) {
				signals.setKnocks(() => snapshot.knocks ?? []);
			}

			if (snapshot.gmNotes !== undefined) {
				signals.setGmNotes(() => snapshot.gmNotes ?? {});
			}

			if (snapshot.contentProblems !== undefined) {
				signals.setContentProblems(() => snapshot.contentProblems ?? []);
			}

			for (const tokenId of tokenIdsOf(snapshot)) {
				fetchActions(tokenId);
			}
		};

		const buildTableView = (): TableView => {
			const prepSource: PrepSource = {
				view: signals.prep,
				reload: async () => {
					const reply = await askReply((id) => ReloadFrame.make({ id }));

					return reply.error ?? reply.text;
				},
				stage: signals.prepStage,
				sync: signals.sync,
			};

			const view: Types.Mutable<TableView> = {
				me: seatRole === "gm" ? "gm" : options.actor,
				room: roomName,
				feed: signals.feed,
				present: signals.present,
				myName: signals.myName,
				combat: signals.combat,
				map: signals.map,
				stage: signals.stage,
				party: signals.party,
				submit: async (line) => {
					const reply = await askReply((id) =>
						SubmitFrame.make({ id, line, surface: "seat" })
					);

					return reply.error ?? reply.text;
				},
				complete: cachedCompletions,
				actions: cachedActions,
				debug: () => {
					fork(
						Effect.promise(async () => {
							const reply = await askReply((id) => DebugFrame.make({ id }));

							if (reply.text !== undefined) {
								signals.setLastDebug(() => reply.text ?? "");
							}
						})
					);

					return signals.lastDebug();
				},
				leave: () => {
					transport.close();
					options.leave();
				},
			};

			if (seatRole === "gm") {
				view.prep = prepSource;
				view.knocks = signals.knocks;
				view.gmNotes = (key) => signals.gmNotes()[key];
				view.contentProblems = signals.contentProblems;
			}

			if (options.joinHint !== undefined) {
				view.joinHint = options.joinHint;
			}

			return view;
		};

		const admit = () => {
			if (!admitted()) {
				setAdmitted(true);
				setTableView(() => buildTableView());
			}
		};

		const settle = <A>(
			pending: Map<string, Deferred.Deferred<A>>,
			value: (id: string) => A
		) => {
			for (const [id, deferred] of pending) {
				fork(Deferred.succeed(deferred, value(id)));
			}

			pending.clear();
		};

		const handleServerFrame = (frame: ServerFrame): Effect.Effect<void> =>
			Match.value(frame).pipe(
				Match.tagsExhaustive({
					Welcome: (msg) =>
						Effect.sync(() => {
							roomName = msg.room;
							seatRole = msg.role;
							seatRuleset = msg.ruleset;

							if (msg.snapshot !== undefined) {
								applySnapshot(msg.snapshot);
							}

							if (msg.admitted) {
								admit();
							} else if (!admitted()) {
								setKnockStatus({ kind: "naming", invited: msg.invited });
							}
						}).pipe(
							Effect.andThen(Deferred.succeed(welcomeDeferred, msg)),
							Effect.asVoid
						),
					Snapshot: (msg) =>
						Effect.sync(() => {
							applySnapshot(msg.snapshot);
							admit();
						}),
					Reply: (msg) => {
						const deferred = pendingReplies.get(msg.id);

						if (deferred === undefined) {
							return Effect.void;
						}

						pendingReplies.delete(msg.id);

						return Deferred.succeed(deferred, msg).pipe(Effect.asVoid);
					},
					Completions: (msg) => {
						const deferred = pendingCompletions.get(msg.id);

						if (deferred === undefined) {
							return Effect.void;
						}

						pendingCompletions.delete(msg.id);

						return Deferred.succeed(deferred, msg.items).pipe(Effect.asVoid);
					},
					TokenActions: (msg) => {
						const deferred = pendingActions.get(msg.id);

						if (deferred === undefined) {
							return Effect.void;
						}

						pendingActions.delete(msg.id);

						return Deferred.succeed(deferred, msg.items).pipe(Effect.asVoid);
					},
					KnockStatus: (msg) =>
						Effect.sync(() => {
							setKnockStatus(knockStatusOf(msg.status));
						}),
					Kicked: (msg) =>
						Effect.sync(() => {
							setKnockStatus({ kind: "turned", text: msg.reason });
							transport.close();
							options.leave();
						}),
					Pong: () => Effect.void,
				})
			);

		const unsubMessage = transport.onMessage((raw) => {
			silentBeats = 0;
			const decoded = decodeServerOption(raw);

			if (Option.isNone(decoded)) {
				return;
			}

			fork(handleServerFrame(decoded.value));
		});

		const unsubClose = transport.onClose(() => {
			closed = true;
			settle(pendingReplies, (id) =>
				ReplyFrame.make({ id, error: CLOSED_TEXT })
			);
			settle(pendingCompletions, () => []);
			settle(pendingActions, Function.constUndefined);
			fork(
				Deferred.fail(
					welcomeDeferred,
					new RemoteSeatError({
						message: "connection closed before welcome",
					})
				)
			);
			fork(Deferred.succeed(closedDeferred, true));
			options.leave();
		});

		yield* Effect.addFinalizer(() =>
			Effect.sync(() => {
				closed = true;
				unsubMessage();
				unsubClose();
			})
		);

		const beat = Effect.gen(function* () {
			if (silentBeats >= STALE_BEATS) {
				silentBeats = 0;
				transport.redial?.();
			}

			silentBeats += 1;
			const at = yield* Clock.currentTimeMillis;
			sendFrame(PingFrame.make({ at }));
		});

		fork(
			Effect.sleep(heartbeatMs).pipe(
				Effect.andThen(beat),
				Effect.repeat({ until: () => closed })
			)
		);

		sendFrame(
			HelloFrame.make({
				actor: options.actor,
				fingerprint: options.fingerprint,
				bucket: options.bucket,
				cols: options.cols,
				rows: options.rows,
				...ifDefined(options.invite, (invite) => ({ invite })),
			})
		);

		const welcome = yield* Deferred.await(welcomeDeferred).pipe(
			Effect.timeoutOption(welcomeTimeoutMs),
			Effect.flatMap(
				Option.match({
					onNone: () =>
						Effect.fail(
							new RemoteSeatError({
								message: "The hosted table did not welcome this seat in time.",
							})
						),
					onSome: Effect.succeed,
				})
			)
		);

		const knockView: KnockView = {
			room: welcome.room,
			me: shortFingerprint(options.fingerprint),
			status: knockStatus,
			knock: async (name) => {
				const reply = await askReply((id) => KnockFrame.make({ id, name }));

				return reply.error;
			},
			leave: () => {
				transport.close();
				options.leave();
			},
		};

		return {
			room: welcome.room,
			role: welcome.role,
			ruleset: welcome.ruleset,
			admitted,
			tableView,
			knockView,
			requestCompletions,
			requestActions,
			closed: Effect.asVoid(Deferred.await(closedDeferred)),
		};
	}).pipe(Effect.withSpan("remoteSeat.openRemoteSeat"));

export const mountRemoteSeat = (
	renderer: CliRenderer,
	transport: RemoteTransport,
	options: RemoteSeatOptions
): Effect.Effect<void, RemoteSeatError, Scope.Scope> =>
	Effect.gen(function* () {
		const opened = yield* openRemoteSeat(transport, options);
		const current = opened.tableView();

		if (current !== undefined) {
			yield* mountTable(renderer, current);
			yield* opened.closed;

			return;
		}

		const fork = yield* FiberSet.makeRuntime();

		const report = (cause: unknown) => {
			fork(
				Effect.logError(
					`remote seat ${opened.knockView.me}: couldn't draw doorway`,
					Cause.die(cause)
				)
			);
		};

		yield* Effect.promise(async () => {
			await render(
				() =>
					catchError(
						() =>
							createComponent(Doorway, {
								knock: opened.knockView,
								table: opened.tableView,
							}),
						report
					),
				renderer
			);
		});

		yield* opened.closed;
	}).pipe(Effect.withSpan("remoteSeat.mountRemoteSeat"));
