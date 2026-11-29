import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { BunServices } from "@effect/platform-bun";
import {
	ClientFrameSchema,
	CompletionsFrame,
	HelloFrame,
	KickedFrame,
	PingFrame,
	ServerFrameSchema,
	SubmitFrame,
	TokenActionsFrame,
	WelcomeFrame,
} from "@supervillain/cloud-protocol";
import type { ClientFrame, ServerFrame } from "@supervillain/cloud-protocol";
import { connectClient, loadHostKey } from "@supervillain/ssh";
import { Effect, Function, Layer, Option, Predicate, Schema } from "effect";
import type { Scope } from "effect";
import { FetchHttpClient } from "effect/http";

import {
	ABNORMAL_CLOSURE,
	backoffMs,
	NORMAL_CLOSURE,
	openRemoteSeat,
	reconnectingTransport,
	RemoteSeatError,
} from "../src/cloud/remoteSeat.ts";
import type {
	ReconnectPolicy,
	RemoteSeatOptions,
	RemoteTransport,
} from "../src/cloud/remoteSeat.ts";
import { installHostKey, SeatGateway } from "../src/cloud/seatGateway.ts";
import type { SeatGatewayOptions } from "../src/cloud/seatGateway.ts";

const decodeClientOption = Schema.decodeOption(
	Schema.fromJsonString(ClientFrameSchema)
);

const encodeClientOption = Schema.encodeOption(
	Schema.fromJsonString(ClientFrameSchema)
);

const encodeServerOption = Schema.encodeOption(
	Schema.fromJsonString(ServerFrameSchema)
);

const QUICK: ReconnectPolicy = { initialMs: 5, maxMs: 20, maxAttempts: 3 };

const welcome = (admitted: boolean): ServerFrame =>
	WelcomeFrame.make({
		room: "ford",
		ruleset: "draw-steel",
		role: "player",
		admitted,
		invited: false,
	});

type Responder = (
	frame: ClientFrame,
	emit: (frame: ServerFrame) => void
) => void;

interface FakeLink {
	readonly transport: RemoteTransport;
	readonly sent: Array<ClientFrame>;
	readonly emit: (frame: ServerFrame) => void;
	readonly drop: (code: number) => void;
	readonly closedByClient: () => boolean;
}

const fakeLink = (respond: Responder = Function.constVoid): FakeLink => {
	const messages = new Set<(text: string) => void>();
	const closes = new Set<(code: number) => void>();
	const sent: Array<ClientFrame> = [];
	let closedByClient = false;

	const emit = (frame: ServerFrame) => {
		const encoded = encodeServerOption(frame);

		if (Option.isSome(encoded)) {
			for (const listener of messages) {
				listener(encoded.value);
			}
		}
	};

	return {
		sent,
		emit,
		drop: (code) => {
			for (const listener of closes) {
				listener(code);
			}
		},
		closedByClient: () => closedByClient,
		transport: {
			send: (text) => {
				const decoded = decodeClientOption(text);

				if (Option.isSome(decoded)) {
					sent.push(decoded.value);
					respond(decoded.value, emit);
				}
			},
			onMessage: (listener) => {
				messages.add(listener);

				return () => {
					messages.delete(listener);
				};
			},
			onClose: (listener) => {
				closes.add(listener);

				return () => {
					closes.delete(listener);
				};
			},
			close: () => {
				closedByClient = true;
			},
		},
	};
};

const welcomesHello =
	(admitted: boolean): Responder =>
	(frame, emit) => {
		if (Predicate.isTagged(frame, "Hello")) {
			emit(welcome(admitted));
		}
	};

const seatOptions = (
	overrides: Partial<RemoteSeatOptions> = {}
): RemoteSeatOptions => ({
	actor: "key:player",
	fingerprint: "SHA256:player",
	bucket: "127.0.0.1",
	cols: 80,
	rows: 24,
	leave: Function.constVoid,
	...overrides,
});

const textOf = (frame: ClientFrame): string =>
	Option.getOrElse(encodeClientOption(frame), () => "");

const tagsOf = (frames: ReadonlyArray<ClientFrame>): ReadonlyArray<string> =>
	frames.map((frame) => frame._tag);

const run = async <A, E>(
	program: Effect.Effect<A, E, Scope.Scope>
): Promise<A> => await Effect.runPromise(Effect.scoped(program));

describe("openRemoteSeat bounds", () => {
	test("a silent table fails the Welcome wait with RemoteSeatError", async () => {
		const link = fakeLink();

		const failure = await run(
			Effect.flip(
				openRemoteSeat(link.transport, seatOptions({ welcomeTimeoutMs: 30 }))
			)
		);

		expect(failure).toBeInstanceOf(RemoteSeatError);
		expect(failure.message).toBe(
			"The hosted table did not welcome this seat in time."
		);
		expect(tagsOf(link.sent)).toEqual(["Hello"]);
	});

	test("an open seat sends a Ping on every heartbeat", async () => {
		const link = fakeLink(welcomesHello(true));

		await run(
			Effect.gen(function* () {
				yield* openRemoteSeat(link.transport, seatOptions({ heartbeatMs: 15 }));
				yield* Effect.sleep("80 millis");
			})
		);

		const pings = link.sent.filter((frame) =>
			Predicate.isTagged(frame, "Ping")
		);

		expect(pings.length).toBeGreaterThanOrEqual(3);
	});

	test("a silent connection asks the transport to redial", async () => {
		const link = fakeLink(welcomesHello(true));
		let redials = 0;

		const transport: RemoteTransport = {
			...link.transport,
			redial: () => {
				redials += 1;
			},
		};

		await run(
			Effect.gen(function* () {
				yield* openRemoteSeat(transport, seatOptions({ heartbeatMs: 10 }));
				yield* Effect.sleep("80 millis");
			})
		);

		expect(redials).toBeGreaterThanOrEqual(1);
	});

	test("a transport that closes settles pending submits instead of hanging", async () => {
		const link = fakeLink(welcomesHello(true));
		let left = 0;

		const outcome = await run(
			Effect.gen(function* () {
				const seat = yield* openRemoteSeat(
					link.transport,
					seatOptions({
						leave: () => {
							left += 1;
						},
					})
				);

				const view = seat.tableView();

				const pending =
					view === undefined
						? Promise.resolve("no view")
						: view.submit("/hero");

				yield* Effect.sleep("5 millis");
				link.drop(ABNORMAL_CLOSURE);

				const during = yield* Effect.promise(async () => await pending);

				const after = yield* Effect.promise(async () =>
					view === undefined ? "no view" : await view.submit("/hero")
				);

				yield* seat.closed;

				return { during, after };
			})
		);

		expect(outcome.during).toBe("The hosted table connection closed.");
		expect(outcome.after).toBe("The hosted table connection closed.");
		expect(tagsOf(link.sent)).toEqual(["Hello", "Submit"]);
		expect(left).toBe(1);
	});

	test("complete and actions answer from the hosted table once it replies", async () => {
		const link = fakeLink((frame, emit) => {
			if (Predicate.isTagged(frame, "Hello")) {
				emit(welcome(true));
			}

			if (Predicate.isTagged(frame, "Complete")) {
				emit(CompletionsFrame.make({ id: frame.id, items: ["/hero brann"] }));
			}

			if (Predicate.isTagged(frame, "Actions")) {
				emit(
					TokenActionsFrame.make({
						id: frame.id,
						items: [{ label: "Strike", pick: "target", line: "/strike" }],
					})
				);
			}
		});

		const outcome = await run(
			Effect.gen(function* () {
				const seat = yield* openRemoteSeat(link.transport, seatOptions());
				const view = seat.tableView();
				const firstComplete = view?.complete("/hero b");
				const firstActions = view?.actions?.("brann");
				yield* Effect.sleep("10 millis");

				return {
					firstComplete,
					firstActions,
					complete: view?.complete("/hero b"),
					actions: view?.actions?.("brann"),
				};
			})
		);

		expect(outcome.firstComplete).toEqual([]);
		expect(outcome.firstActions).toBeUndefined();
		expect(outcome.complete).toEqual(["/hero brann"]);
		expect(outcome.actions).toEqual([
			{ label: "Strike", pick: "target", line: "/strike" },
		]);
		expect(
			link.sent.filter((frame) => Predicate.isTagged(frame, "Complete"))
		).toHaveLength(1);
		expect(
			link.sent.filter((frame) => Predicate.isTagged(frame, "Actions"))
		).toHaveLength(1);
	});
});

const hello = HelloFrame.make({
	actor: "key:player",
	fingerprint: "SHA256:player",
	bucket: "127.0.0.1",
	cols: 80,
	rows: 24,
});

describe("reconnectingTransport", () => {
	test("backs off exponentially up to the cap", () => {
		expect(
			[0, 1, 2, 3, 4, 5].map((attempt) =>
				backoffMs({ initialMs: 500, maxMs: 5000, maxAttempts: 8 }, attempt)
			)
		).toEqual([500, 1000, 2000, 4000, 5000, 5000]);
	});

	test("redials on an unexpected drop, re-sends Hello, and flushes after Welcome", async () => {
		const links: Array<FakeLink> = [];
		let released = 0;

		const outcome = await run(
			Effect.gen(function* () {
				const transport = yield* reconnectingTransport(
					Effect.acquireRelease(
						Effect.sync(() => {
							const link = fakeLink();
							links.push(link);

							return link.transport;
						}),
						() =>
							Effect.sync(() => {
								released += 1;
							})
					),
					QUICK
				);

				const received: Array<string> = [];
				transport.onMessage((text) => {
					received.push(text);
				});
				transport.send(textOf(hello));
				links[0]?.drop(ABNORMAL_CLOSURE);
				transport.send(textOf(PingFrame.make({ at: 1 })));
				transport.send(
					textOf(SubmitFrame.make({ id: "r1", line: "/hero", surface: "seat" }))
				);
				yield* Effect.sleep("30 millis");
				const beforeWelcome = tagsOf(links[1]?.sent ?? []);
				links[1]?.emit(welcome(true));

				return {
					beforeWelcome,
					afterWelcome: tagsOf(links[1]?.sent ?? []),
					received: received.length,
					releasedWhileOpen: released,
				};
			})
		);

		expect(links).toHaveLength(2);
		expect(outcome.beforeWelcome).toEqual(["Hello"]);
		expect(outcome.afterWelcome).toEqual(["Hello", "Submit"]);
		expect(outcome.received).toBe(1);
		expect(outcome.releasedWhileOpen).toBe(1);
		expect(released).toBe(2);
	});

	test("an intentional close or a normal server closure never redials", async () => {
		const links: Array<FakeLink> = [];
		const codes: Array<number> = [];

		await run(
			Effect.gen(function* () {
				const dial = Effect.sync(() => {
					const link = fakeLink();
					links.push(link);

					return link.transport;
				});

				const left = yield* reconnectingTransport(dial, QUICK);
				left.onClose((code) => {
					codes.push(code);
				});
				left.close();
				links[0]?.drop(ABNORMAL_CLOSURE);

				const ended = yield* reconnectingTransport(dial, QUICK);
				ended.onClose((code) => {
					codes.push(code);
				});
				links[1]?.drop(NORMAL_CLOSURE);
				yield* Effect.sleep("30 millis");
			})
		);

		expect(links).toHaveLength(2);
		expect(links[0]?.closedByClient()).toBe(true);
		expect(codes).toEqual([NORMAL_CLOSURE, NORMAL_CLOSURE]);
	});

	test("a kicked seat stops reconnecting", async () => {
		const links: Array<FakeLink> = [];
		let left = 0;

		await run(
			Effect.gen(function* () {
				const transport = yield* reconnectingTransport(
					Effect.sync(() => {
						const link = fakeLink(welcomesHello(true));
						links.push(link);

						return link.transport;
					}),
					QUICK
				);

				const seat = yield* openRemoteSeat(
					transport,
					seatOptions({
						leave: () => {
							left += 1;
						},
					})
				);

				links[0]?.emit(KickedFrame.make({ reason: "Out of the game." }));
				yield* Effect.sleep("5 millis");
				links[0]?.drop(ABNORMAL_CLOSURE);
				yield* seat.closed;
				yield* Effect.sleep("30 millis");
			})
		);

		expect(links).toHaveLength(1);
		expect(left).toBeGreaterThanOrEqual(1);
	});

	test("gives up with an abnormal close after the last attempt", async () => {
		let dials = 0;
		const codes: Array<number> = [];

		await run(
			Effect.gen(function* () {
				const first = fakeLink();

				const transport = yield* reconnectingTransport(
					Effect.suspend(() => {
						dials += 1;

						return dials === 1
							? Effect.succeed(first.transport)
							: Effect.fail(new RemoteSeatError({ message: "refused" }));
					}),
					QUICK
				);

				transport.onClose((code) => {
					codes.push(code);
				});
				first.drop(ABNORMAL_CLOSURE);
				yield* Effect.sleep("80 millis");
			})
		);

		expect(dials).toBe(1 + QUICK.maxAttempts);
		expect(codes).toEqual([ABNORMAL_CLOSURE]);
	});
});

describe("installHostKey", () => {
	test("writes an injected host key owner-only and serve can load it", async () => {
		const dir = mkdtempSync(path.join(tmpdir(), "sv-hostkey-"));

		try {
			const generated = await loadHostKey(path.join(dir, "generated"));
			const target = path.join(dir, "keys", "ssh_host_ed25519_key");

			await Effect.runPromise(
				installHostKey(target, generated.pem.toString()).pipe(
					Effect.provide(BunServices.layer)
				)
			);

			const installed = await loadHostKey(target);
			expect(installed.fingerprint).toBe(generated.fingerprint);
			expect(statSync(target).mode % 0o1000).toBe(0o600);
			expect(statSync(path.dirname(target)).mode % 0o1000).toBe(0o700);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

const bucketAtEdge = async (
	trust: Pick<SeatGatewayOptions, "proxyProtocol">,
	prelude: string
): Promise<string | null> => {
	const dir = mkdtempSync(path.join(tmpdir(), "sv-gateway-"));
	const dialed: Array<URL> = [];

	const edge = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch: (request, server) => {
			dialed.push(new URL(request.url));

			return server.upgrade(request)
				? undefined
				: new Response("not a socket", { status: 400 });
		},
		websocket: {
			message: (ws) => {
				ws.close(1000, "seen");
			},
		},
	});

	try {
		const player = await loadHostKey(path.join(dir, "player_key"));

		await Effect.runPromise(
			Effect.gen(function* () {
				const gateway = yield* SeatGateway.make({
					edgeUrl: `http://127.0.0.1:${edge.port}`,
					hostKeyPath: path.join(dir, "host_key"),
					port: 0,
					bind: "127.0.0.1",
					execTimeoutMs: 2000,
					...trust,
				});

				const socket = connect(gateway.port, "127.0.0.1");
				socket.write(prelude);

				const link = yield* connectClient({
					socket,
					username: "alice/crypt",
					privateKey: player.pem,
					verifyHostKey: async () => await Promise.resolve(true),
				});

				const session = yield* Effect.promise(
					async () =>
						await link.open({ kind: "exec", command: "who" }, {}, false)
				);

				session.stream.resume();
				session.stderr.resume();
				yield* Effect.promise(async () => await session.ended);
			}).pipe(
				Effect.scoped,
				Effect.provide(Layer.merge(BunServices.layer, FetchHttpClient.layer))
			)
		);
	} finally {
		await edge.stop(true);
		rmSync(dir, { recursive: true, force: true });
	}

	return dialed[0]?.searchParams.get("bucket") ?? null;
};

describe("SeatGateway behind a PROXY v1 proxy", () => {
	test("hands the edge the bucket of the proxied client", async () => {
		expect(
			await bucketAtEdge(
				{ proxyProtocol: true },
				"PROXY TCP6 2001:db8:1:2::5 ::1 54321 22\r\n"
			)
		).toBe("2001:db8:1:2::/64");
		expect(
			await bucketAtEdge(
				{ proxyProtocol: true },
				"PROXY TCP4 203.0.113.42 127.0.0.1 54321 22\r\n"
			)
		).toBe("203.0.113.42");
	});

	test("hands the edge the peer address when no proxy is trusted", async () => {
		expect(await bucketAtEdge({}, "")).toBe("127.0.0.1");
	});
});
