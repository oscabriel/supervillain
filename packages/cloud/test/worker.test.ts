import { Database } from "bun:sqlite";
import { afterEach, describe, expect, setSystemTime, test } from "bun:test";

import {
	ActionsFrame,
	CompleteFrame,
	CompletionsFrame,
	decodeServerFrame,
	emptyCompiledCampaign,
	encodeClientFrame,
	encodeOpenSshEd25519PublicBlob,
	fingerprintOfPublicBlob,
	HEADER_INTERNAL_SECRET,
	HelloFrame,
	isSandboxId,
	KnockFrame,
	KnockStatusMessage,
	PingFrame,
	PongFrame,
	PushRequestSchema,
	ReplyFrame,
	sha256Hex,
	signRequest,
	SubmitFrame,
	TokenActionsFrame,
	TurnedKnockStatus,
} from "@supervillain/cloud-protocol";
import type {
	ClientFrame,
	PushRequest,
	ServerFrame,
	SyncedFile,
} from "@supervillain/cloud-protocol";
import { ifDefined } from "@supervillain/domain";
import { SqlEngine, SqlRowSchema } from "@supervillain/platform-do";
import type { SqlRow } from "@supervillain/platform-do";
import { Effect, Layer, Option, Predicate, Schema } from "effect";

import type {
	CloudEnv,
	ContainerTcpPortLike,
	DoContainerLike,
	DoNamespaceLike,
	DoStateLike,
	DoStorageLike,
	DoWebSocketLike,
	R2BucketLike,
	TcpSocketLike,
} from "../src/index.ts";
import {
	cloudWorker,
	RegistryDO,
	SeatContainerDO,
	TableDO,
	TableEngine,
} from "../src/index.ts";
import {
	proxyV1Header,
	SEAT_DIAL_POLICY,
	seatDialDelayMs,
} from "../src/worker.ts";

const SECRET = "correct horse battery staple";

const HOST_KEY = "-----BEGIN OPENSSH PRIVATE KEY-----test";

const FULL_SECRETS = {
	INTERNAL_SECRET: SECRET,
	EDGE_PUBLIC_URL: "https://edge.test",
	SEAT_HOST_KEY: HOST_KEY,
} as const;

const KNOCK_FIRST = "Knock first to join the table.";

const textEncoder = new TextEncoder();

const textDecoder = new TextDecoder();

const decodeRow = Schema.decodeUnknownOption(SqlRowSchema);

const encodePush = Schema.encodeEffect(
	Schema.fromJsonString(PushRequestSchema)
);

type Secrets = Partial<
	Pick<CloudEnv, "INTERNAL_SECRET" | "EDGE_PUBLIC_URL" | "SEAT_HOST_KEY">
>;

type Attachment = NonNullable<
	ReturnType<DoWebSocketLike["deserializeAttachment"]>
>;

afterEach(() => {
	setSystemTime();
});

const drain = async (pending: Array<Promise<void>>): Promise<void> => {
	if (pending.length === 0) {
		return;
	}

	await Promise.all(pending.splice(0));
	await drain(pending);
};

const inSequence = async <A, B>(
	items: ReadonlyArray<A>,
	run: (item: A) => Promise<B>,
	done: ReadonlyArray<B> = []
): Promise<ReadonlyArray<B>> => {
	const [first, ...rest] = items;

	if (first === undefined) {
		return done;
	}

	const next = await run(first);

	return await inSequence(rest, run, [...done, next]);
};

const pendingCtx = () => {
	const pending: Array<Promise<void>> = [];

	return {
		ctx: {
			waitUntil: (promise: Promise<void>) => {
				pending.push(promise);
			},
		},
		settle: async () => {
			await drain(pending);
		},
	};
};

const sqliteRows = (
	db: Database,
	query: string,
	bindings: ReadonlyArray<unknown>
) =>
	db
		.prepare(query)
		.all(
			...bindings.flatMap((value) =>
				Predicate.isString(value) || Predicate.isNumber(value) || value === null
					? [value]
					: []
			)
		)
		.flatMap((row): ReadonlyArray<SqlRow> => {
			const parsed = decodeRow(row);

			return Option.isSome(parsed) ? [parsed.value] : [];
		});

interface AlarmBox {
	at: number | null;
	deletedAll: number;
}

const sqliteStorage = (db: Database, alarm: AlarmBox): DoStorageLike => ({
	sql: {
		exec: (query, ...bindings) => ({
			toArray: () => sqliteRows(db, query, bindings),
		}),
	},
	transactionSync: <A>(closure: () => A): A => db.transaction(closure)(),
	getAlarm: async () => await Promise.resolve(alarm.at),
	setAlarm: async (scheduledTime) => {
		alarm.at = scheduledTime;
		await Promise.resolve();
	},
	deleteAlarm: async () => {
		alarm.at = null;
		await Promise.resolve();
	},
	deleteAll: async () => {
		const names = sqliteRows(
			db,
			"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
			[]
		).flatMap((row) => (Predicate.isString(row.name) ? [row.name] : []));

		for (const name of names) {
			db.prepare(`DROP TABLE IF EXISTS ${name}`).run();
		}

		alarm.at = null;
		alarm.deletedAll += 1;
		await Promise.resolve();
	},
});

interface FakeSocket extends DoWebSocketLike {
	readonly sent: Array<string>;
	readonly closes: Array<number>;
}

const fakeSocket = (initial: Attachment | null): FakeSocket => {
	let attachment = initial;
	const sent: Array<string> = [];
	const closes: Array<number> = [];

	return {
		sent,
		closes,
		send: (message) => {
			sent.push(message);
		},
		close: (code = 1000) => {
			closes.push(code);
		},
		serializeAttachment: (value) => {
			attachment = value;
		},
		deserializeAttachment: () => attachment,
	};
};

interface Room {
	readonly name: string;
	readonly db: Database;
	readonly alarm: AlarmBox;
	readonly sockets: Array<FakeSocket>;
	readonly state: DoStateLike;
	readonly pending: Array<Promise<void>>;
	current: TableDO;
}

const memoryBucket = () => {
	const objects = new Map<string, string>();

	const bucket: R2BucketLike = {
		get: async (key) => {
			const value = objects.get(key);

			return await Promise.resolve(
				value === undefined
					? null
					: {
							text: async () => await Promise.resolve(value),
							arrayBuffer: async () =>
								await Promise.resolve(textEncoder.encode(value).buffer),
						}
			);
		},
		put: async (key, value) => {
			objects.set(
				key,
				Predicate.isString(value) ? value : textDecoder.decode(value)
			);
			await Promise.resolve();
		},
		delete: async (keys) => {
			for (const key of Predicate.isString(keys) ? [keys] : keys) {
				objects.delete(key);
			}

			await Promise.resolve();
		},
		list: async (options) =>
			await Promise.resolve({
				objects: [...objects.entries()].flatMap(([key, value]) =>
					key.startsWith(options?.prefix ?? "")
						? [{ key, size: value.length }]
						: []
				),
				truncated: false,
			}),
	};

	return { bucket, objects };
};

const namespaceOf = (
	resolve: (name: string) => {
		readonly fetch: (request: Request) => Promise<Response>;
	}
): DoNamespaceLike => ({
	idFromName: (name) => ({ toString: () => name }),
	get: (id) => ({
		fetch: async (input, init) =>
			await resolve(id.toString()).fetch(
				Predicate.isString(input) ? new Request(input, init) : input
			),
	}),
});

interface Faults {
	refusePurge: boolean;
	refuseRegister: boolean;
}

const makeWorld = (secrets: Secrets = FULL_SECRETS) => {
	const { bucket, objects } = memoryBucket();
	const faults: Faults = { refusePurge: false, refuseRegister: false };
	const rooms = new Map<string, Room>();
	const registryHits: Array<string> = [];
	const registryPending: Array<Promise<void>> = [];
	const registryDb = new Database(":memory:");
	const registryAlarm: AlarmBox = { at: null, deletedAll: 0 };

	const registryState: DoStateLike = {
		id: { toString: () => "global" },
		storage: sqliteStorage(registryDb, registryAlarm),
		acceptWebSocket: () => {},
		getWebSockets: () => [],
		waitUntil: (promise) => {
			registryPending.push(promise);
		},
	};

	const env: CloudEnv = {
		TABLE_DO: namespaceOf((name) => ({
			fetch: async (request) =>
				faults.refusePurge &&
				new URL(request.url).pathname === "/internal/purge"
					? new Response("refused", { status: 500 })
					: await roomOf(name).current.fetch(request),
		})),
		REGISTRY_DO: namespaceOf(() => ({
			fetch: async (request) => {
				const { pathname } = new URL(request.url);
				registryHits.push(pathname);

				return faults.refuseRegister && pathname === "/internal/register-table"
					? new Response("refused", { status: 500 })
					: await registry.fetch(request);
			},
		})),
		SEAT_CONTAINER_DO: namespaceOf(() => ({
			fetch: async () => await Promise.resolve(new Response("seat")),
		})),
		CAMPAIGNS: bucket,
		...secrets,
	};

	const registry = new RegistryDO(registryState, env);

	const roomOf = (name: string): Room => {
		const existing = rooms.get(name);

		if (existing !== undefined) {
			return existing;
		}

		const db = new Database(":memory:");
		const alarm: AlarmBox = { at: null, deletedAll: 0 };
		const sockets: Array<FakeSocket> = [];
		const pending: Array<Promise<void>> = [];

		const state: DoStateLike = {
			id: { toString: () => name },
			storage: sqliteStorage(db, alarm),
			acceptWebSocket: () => {},
			getWebSockets: () => sockets.filter((ws) => ws.closes.length === 0),
			waitUntil: (promise) => {
				pending.push(promise);
			},
		};

		const room: Room = {
			name,
			db,
			alarm,
			sockets,
			state,
			pending,
			current: new TableDO(state, env),
		};

		rooms.set(name, room);

		return room;
	};

	const wake = (name: string): TableDO => {
		const room = roomOf(name);
		room.current = new TableDO(room.state, env);

		return room.current;
	};

	const settleRegistry = async () => {
		await drain(registryPending);
	};

	return {
		env,
		faults,
		objects,
		registry,
		registryAlarm,
		registryHits,
		roomOf,
		wake,
		settleRegistry,
	};
};

const generateSigner = async () => {
	const pair = await crypto.subtle.generateKey("Ed25519", true, [
		"sign",
		"verify",
	]);

	if (!("privateKey" in pair) || !("publicKey" in pair)) {
		throw new Error("expected Ed25519 key pair");
	}

	const rawPublic = new Uint8Array(
		await crypto.subtle.exportKey("raw", pair.publicKey)
	);

	const publicKeyBlob = await Effect.runPromise(
		encodeOpenSshEd25519PublicBlob(rawPublic)
	);

	const fingerprint = await Effect.runPromise(
		fingerprintOfPublicBlob(publicKeyBlob)
	);

	return {
		privateKey: pair.privateKey,
		publicKeyBlob,
		fingerprint,
		actor: `key:${fingerprint}`,
	};
};

type Signer = Awaited<ReturnType<typeof generateSigner>>;

interface SignOptions {
	readonly body?: string;
	readonly signedBody?: string;
	readonly signedHost?: string;
	readonly headers?: Readonly<Record<string, string>>;
}

const signedRequests = async (
	signer: Signer,
	method: string,
	path: string,
	options: SignOptions,
	copies: number
): Promise<ReadonlyArray<Request>> => {
	const signedBody = options.signedBody ?? options.body ?? "";

	const signed = await Effect.runPromise(
		signRequest({
			privateKey: signer.privateKey,
			publicKeyBlob: signer.publicKeyBlob,
			method,
			pathAndQuery: path,
			body: textEncoder.encode(signedBody),
			host: options.signedHost ?? "edge.test",
		})
	);

	const headers = new Headers(options.headers);

	for (const [key, value] of Object.entries(signed)) {
		if (Predicate.isString(value)) {
			headers.set(key, value);
		}
	}

	return Array.from(
		{ length: copies },
		() =>
			new Request(`https://edge.test${path}`, {
				method,
				headers,
				...ifDefined(options.body, (body) => ({ body })),
			})
	);
};

const signedRequest = async (
	signer: Signer,
	method: string,
	path: string,
	options: SignOptions = {}
): Promise<Request> => {
	const [request] = await signedRequests(signer, method, path, options, 1);

	if (request === undefined) {
		throw new Error("expected a signed request");
	}

	return request;
};

const syncedFile = async (
	path: string,
	content: string
): Promise<SyncedFile> => ({
	path,
	content,
	sha256: await Effect.runPromise(sha256Hex(content)),
});

const pushBody = async (request: Partial<PushRequest>): Promise<string> =>
	await Effect.runPromise(
		encodePush({
			compiled: emptyCompiledCampaign("draw-steel"),
			files: [],
			...request,
		})
	);

const GM_LINES = ["The lanterns gutter.", "Rain drums on the roof."];

const buildLog = async (): Promise<string> => {
	const db = new Database(":memory:");

	const storage = sqliteStorage(db, { at: null, deletedAll: 0 });

	const layer = TableEngine.layer({ handle: "scratch", table: "log" }).pipe(
		Layer.provide(SqlEngine.layer(storage.sql, storage))
	);

	const jsonl = await Effect.runPromise(
		Effect.gen(function* () {
			const engine = yield* TableEngine;

			for (const line of GM_LINES) {
				yield* engine.handleLine("gm", "key:scratch", line);
			}

			return yield* engine.exportLog;
		}).pipe(Effect.provide(layer))
	);

	db.close();

	return jsonl;
};

const decodeFrames = async (
	ws: FakeSocket
): Promise<ReadonlyArray<ServerFrame>> =>
	await Promise.all(
		ws.sent.map(async (raw) => await Effect.runPromise(decodeServerFrame(raw)))
	);

const lastFrame = async (ws: FakeSocket): Promise<ServerFrame | undefined> => {
	const frames = await decodeFrames(ws);

	return frames.at(-1);
};

const lastTag = async (ws: FakeSocket): Promise<string | undefined> => {
	const frame = await lastFrame(ws);

	return frame?._tag;
};

const encodeFrame = async (frame: ClientFrame): Promise<string> =>
	await Effect.runPromise(encodeClientFrame(frame));

const attach = (room: Room, attachment: Attachment): FakeSocket => {
	const ws = fakeSocket(attachment);
	room.sockets.push(ws);

	return ws;
};

const seat = (
	actor: string,
	role: "gm" | "player",
	admitted: boolean,
	handle = "ana",
	table = "den"
): Attachment => ({
	seatId: crypto.randomUUID(),
	handle,
	table,
	actor,
	role,
	fingerprint: actor.slice("key:".length),
	bucket: "203.0.113.7",
	admitted,
});

const tableDo = "table:ana/den";

const setUpTable = async (world: ReturnType<typeof makeWorld>, gm: Signer) => {
	const { ctx, settle } = pendingCtx();

	const claim = await cloudWorker.fetch(
		await signedRequest(gm, "POST", "/api/handles/ana/claim"),
		world.env,
		ctx
	);

	const push = await cloudWorker.fetch(
		await signedRequest(gm, "PUT", "/api/tables/ana/den/push", {
			body: await pushBody({
				files: [await syncedFile("scenes/ford.md", "# The Ford")],
				logJsonl: await buildLog(),
			}),
		}),
		world.env,
		ctx
	);

	await settle();

	return { claim, push, ctx, settle };
};

const recordingNamespace = (hits: Array<string>): DoNamespaceLike => ({
	idFromName: (name) => ({ toString: () => name }),
	get: () => ({
		fetch: async (input) => {
			hits.push(Predicate.isString(input) ? input : input.url);

			return await Promise.resolve(
				Response.json({ ok: true, exists: true, owner: false })
			);
		},
	}),
});

const emptyBucket: R2BucketLike = {
	get: async () => await Promise.resolve(null),
	put: async () => {
		await Promise.resolve();
	},
	delete: async () => {
		await Promise.resolve();
	},
	list: async () => await Promise.resolve({ objects: [], truncated: false }),
};

const makeEnv = (hits: Array<string>, secrets: Secrets): CloudEnv => ({
	TABLE_DO: recordingNamespace(hits),
	REGISTRY_DO: recordingNamespace(hits),
	SEAT_CONTAINER_DO: recordingNamespace(hits),
	CAMPAIGNS: emptyBucket,
	...secrets,
});

const INTERNAL_ROUTES: ReadonlyArray<{
	readonly method: string;
	readonly path: string;
	readonly hits: number;
}> = [
	{ method: "GET", path: "/api/resolve/main?actor=guest:anon", hits: 1 },
	{ method: "POST", path: "/api/sandbox", hits: 1 },
	{ method: "GET", path: "/ws/tables/ana/main?actor=guest:anon", hits: 2 },
];

const call = async (
	env: CloudEnv,
	method: string,
	path: string,
	header?: string
): Promise<Response> =>
	await cloudWorker.fetch(
		new Request(`https://edge.test${path}`, {
			method,
			headers: header === undefined ? {} : { [HEADER_INTERNAL_SECRET]: header },
		}),
		env,
		pendingCtx().ctx
	);

describe("edge internal secret fails closed", () => {
	for (const route of INTERNAL_ROUTES) {
		test(`${route.method} ${route.path} answers 503 when INTERNAL_SECRET is unset or empty`, async () => {
			const hits: Array<string> = [];

			const unset = await call(makeEnv(hits, {}), route.method, route.path);

			const empty = await call(
				makeEnv(hits, { INTERNAL_SECRET: "" }),
				route.method,
				route.path,
				""
			);

			const guessed = await call(
				makeEnv(hits, { INTERNAL_SECRET: "" }),
				route.method,
				route.path,
				"anything"
			);

			expect([unset.status, empty.status, guessed.status]).toEqual([
				503, 503, 503,
			]);
			expect(hits).toEqual([]);
		});

		test(`${route.method} ${route.path} answers 401 for a missing or wrong secret`, async () => {
			const hits: Array<string> = [];
			const env = makeEnv(hits, { INTERNAL_SECRET: SECRET });

			const missing = await call(env, route.method, route.path);
			const blank = await call(env, route.method, route.path, "");
			const wrong = await call(env, route.method, route.path, `${SECRET}!`);
			const prefix = await call(env, route.method, route.path, "correct");

			expect([
				missing.status,
				blank.status,
				wrong.status,
				prefix.status,
			]).toEqual([401, 401, 401, 401]);
			expect(hits).toEqual([]);
		});

		test(`${route.method} ${route.path} forwards only with the matching secret`, async () => {
			const hits: Array<string> = [];
			const env = makeEnv(hits, { INTERNAL_SECRET: SECRET });

			const res = await call(env, route.method, route.path, SECRET);

			expect(res.status).toBe(200);
			expect(hits.length).toBe(route.hits);
		});
	}

	test("the lobby never trusts the internal header when the secret is unset", async () => {
		const hits: Array<string> = [];

		const unset = await call(
			makeEnv(hits, {}),
			"GET",
			"/api/lobby/tables?actor=key:victim",
			"anything"
		);

		const empty = await call(
			makeEnv(hits, { INTERNAL_SECRET: "" }),
			"GET",
			"/api/lobby/tables?actor=key:victim",
			""
		);

		expect([unset.status, empty.status]).toEqual([401, 401]);
		expect(hits).toEqual([]);
	});

	test("the lobby takes the internal path only with the matching secret", async () => {
		const hits: Array<string> = [];
		const env = makeEnv(hits, { INTERNAL_SECRET: SECRET });

		const wrong = await call(
			env,
			"GET",
			"/api/lobby/tables?actor=key:victim",
			"nope"
		);

		const right = await call(
			env,
			"GET",
			"/api/lobby/tables?actor=key:victim",
			SECRET
		);

		expect([wrong.status, right.status]).toEqual([401, 200]);
		expect(hits).toEqual([
			"https://registry.internal/internal/lobby?actor=key%3Avictim",
		]);
	});

	test("ws addresses are validated before any object is touched", async () => {
		const hits: Array<string> = [];
		const env = makeEnv(hits, { INTERNAL_SECRET: SECRET });

		const statuses = await Promise.all(
			[
				"/ws/tables/sandbox/try",
				"/ws/tables/sandbox/sb-XYZ",
				"/ws/tables/9bad/main",
				"/ws/tables/ana/Main_Room",
			].map(async (path) => {
				const res = await call(env, "GET", path, SECRET);

				return res.status;
			})
		);

		expect(statuses).toEqual([400, 400, 400, 400]);
		expect(hits).toEqual([]);
	});
});

const closingStreams = () => ({
	readable: new ReadableStream<Uint8Array>({
		start: (controller) => {
			controller.close();
		},
	}),
	writable: new WritableStream<Uint8Array>(),
});

type SocketInfo = Awaited<TcpSocketLike["opened"]>;

const tcpSocket = (
	closes: Array<true>,
	opened: Promise<SocketInfo> = Promise.resolve({})
): TcpSocketLike => ({
	...closingStreams(),
	opened,
	closed: Promise.resolve(),
	close: async () => {
		closes.push(true);

		await Promise.resolve();
	},
});

interface ContainerLog {
	readonly starts: Array<Readonly<Record<string, string>>>;
	readonly images: Array<string | undefined>;
	readonly fetched: Array<string>;
	dials: number;
}

const fakeContainer = (
	log: ContainerLog,
	port: (attempt: number) => TcpSocketLike
): DoContainerLike => {
	const tcp: ContainerTcpPortLike = {
		connect: () => {
			log.dials += 1;

			return port(log.dials);
		},
		fetch: async (request) => {
			log.fetched.push(request.url);

			return await Promise.resolve(new Response("ok", { status: 200 }));
		},
	};

	return {
		running: false,
		images: { SeatContainer: "registry.test/seat@sha256:abc" },
		start: (options) => {
			log.starts.push(options?.env ?? {});
			log.images.push(options?.image);
		},
		getTcpPort: () => tcp,
	};
};

const containerLog = (): ContainerLog => ({
	starts: [],
	images: [],
	fetched: [],
	dials: 0,
});

const seatState = (container: DoContainerLike): DoStateLike => ({
	id: { toString: () => "seat-pool:default" },
	storage: sqliteStorage(new Database(":memory:"), { at: null, deletedAll: 0 }),
	container,
	acceptWebSocket: () => {},
	getWebSockets: () => [],
	waitUntil: () => {},
});

const FAST_DIAL = { attempts: 40, baseMs: 1, capMs: 2 } as const;

describe("SeatContainerDO", () => {
	const MISSING: ReadonlyArray<Secrets> = [
		{},
		{ INTERNAL_SECRET: SECRET, EDGE_PUBLIC_URL: "https://edge.test" },
		{ INTERNAL_SECRET: SECRET, SEAT_HOST_KEY: HOST_KEY },
		{ EDGE_PUBLIC_URL: "https://edge.test", SEAT_HOST_KEY: HOST_KEY },
		{ ...FULL_SECRETS, EDGE_PUBLIC_URL: "" },
		{ ...FULL_SECRETS, INTERNAL_SECRET: "" },
		{ ...FULL_SECRETS, SEAT_HOST_KEY: "" },
	];

	for (const secrets of MISSING) {
		test(`refuses to start the container with ${JSON.stringify(Object.keys(secrets))}`, async () => {
			const log = containerLog();
			const closes: Array<true> = [];

			const seatDo = new SeatContainerDO(
				seatState(fakeContainer(log, () => tcpSocket([]))),
				makeEnv([], secrets)
			);

			const res = await seatDo.fetch(new Request("https://seat.test/health"));
			await seatDo.proxySsh(tcpSocket(closes));

			expect(res.status).toBe(503);
			expect(log.starts).toEqual([]);
			expect(log.fetched).toEqual([]);
			expect(log.dials).toBe(0);
			expect(closes).toEqual([true]);
		});
	}

	test("starts its own image with all three settings", async () => {
		const log = containerLog();

		const seatDo = new SeatContainerDO(
			seatState(fakeContainer(log, () => tcpSocket([]))),
			makeEnv([], FULL_SECRETS)
		);

		const res = await seatDo.fetch(new Request("https://seat.test/health"));

		expect(res.status).toBe(200);
		expect(log.starts).toEqual([
			{
				SUPERVILLAIN_EDGE_URL: "https://edge.test",
				SUPERVILLAIN_INTERNAL_SECRET: SECRET,
				SUPERVILLAIN_SEAT_HOST_KEY: HOST_KEY,
				SUPERVILLAIN_CONTAINER: "1",
			},
		]);
		expect(log.images).toEqual(["registry.test/seat@sha256:abc"]);
		expect(log.fetched).toEqual(["https://seat.test/health"]);
	});

	test("retries the seat port while a cold container boots", async () => {
		const log = containerLog();
		const upstreamCloses: Array<true> = [];

		const container = fakeContainer(log, (attempt) => {
			if (attempt === 1) {
				throw new Error("port not listening");
			}

			return attempt === 2
				? tcpSocket(upstreamCloses, Promise.reject(new Error("refused")))
				: tcpSocket(upstreamCloses);
		});

		const seatDo = new SeatContainerDO(
			seatState(container),
			makeEnv([], FULL_SECRETS),
			FAST_DIAL
		);

		const inboundCloses: Array<true> = [];

		await seatDo.proxySsh(tcpSocket(inboundCloses));

		expect(log.dials).toBe(3);
		expect(log.starts).toHaveLength(1);
		expect(upstreamCloses).toEqual([true, true]);
		expect(inboundCloses).toEqual([true]);
	});

	test("gives up and closes the player socket after bounded retries", async () => {
		const log = containerLog();

		const container = fakeContainer(log, () => {
			throw new Error("port not listening");
		});

		const seatDo = new SeatContainerDO(
			seatState(container),
			makeEnv([], FULL_SECRETS),
			{ ...FAST_DIAL, attempts: 10 }
		);

		const inboundCloses: Array<true> = [];

		await seatDo.proxySsh(tcpSocket(inboundCloses));

		expect(log.dials).toBe(10);
		expect(inboundCloses).toEqual([true]);
	});

	test("the default dial budget gives a cold container about 20 seconds", () => {
		const delays = Array.from(
			{ length: SEAT_DIAL_POLICY.attempts - 1 },
			(_, index) => seatDialDelayMs(SEAT_DIAL_POLICY, index + 1)
		);

		const total = delays.reduce((sum, delay) => sum + delay, 0);

		expect(delays.slice(0, 4)).toEqual([150, 300, 500, 500]);
		expect(total).toBeGreaterThan(18_000);
		expect(total).toBeLessThan(21_000);
	});

	test("proxySsh writes a PROXY v1 line before any of the player's bytes", async () => {
		const log = containerLog();
		const written: Array<string> = [];

		const upstream: TcpSocketLike = {
			readable: closingStreams().readable,
			writable: new WritableStream<Uint8Array>({
				write: (chunk) => {
					written.push(textDecoder.decode(chunk));
				},
			}),
			opened: Promise.resolve({}),
			closed: Promise.resolve(),
			close: async () => {
				await Promise.resolve();
			},
		};

		const inbound: TcpSocketLike = {
			...tcpSocket([]),
			readable: new ReadableStream<Uint8Array>({
				start: (controller) => {
					controller.enqueue(textEncoder.encode("SSH-2.0-player\r\n"));
					controller.close();
				},
			}),
		};

		const seatDo = new SeatContainerDO(
			seatState(fakeContainer(log, () => upstream)),
			makeEnv([], FULL_SECRETS),
			FAST_DIAL
		);

		await seatDo.proxySsh(inbound, "203.0.113.9:51234");

		expect(written).toEqual([
			"PROXY TCP4 203.0.113.9 127.0.0.1 51234 2222\r\n",
			"SSH-2.0-player\r\n",
		]);
	});

	const PROXY_LINES: ReadonlyArray<readonly [string | undefined, string]> = [
		["203.0.113.9:51234", "PROXY TCP4 203.0.113.9 127.0.0.1 51234 2222\r\n"],
		["203.0.113.9", "PROXY TCP4 203.0.113.9 127.0.0.1 0 2222\r\n"],
		["203.0.113.9:99999", "PROXY TCP4 203.0.113.9 127.0.0.1 0 2222\r\n"],
		["[2001:db8::1]:443", "PROXY TCP6 2001:db8::1 ::1 443 2222\r\n"],
		["2001:db8::1", "PROXY TCP6 2001:db8::1 ::1 0 2222\r\n"],
		["[fe80::1%eth0]:22", "PROXY UNKNOWN\r\n"],
		["999.1.1.1:22", "PROXY UNKNOWN\r\n"],
		["not an address", "PROXY UNKNOWN\r\n"],
		["1.2.3.4 5.6.7.8:1\r\n", "PROXY UNKNOWN\r\n"],
		[undefined, "PROXY UNKNOWN\r\n"],
	];

	for (const [remote, line] of PROXY_LINES) {
		test(`the PROXY line for ${JSON.stringify(remote)} is ${JSON.stringify(line)}`, () => {
			expect(proxyV1Header(remote)).toBe(line);
		});
	}

	const forwardingEnv = (
		forwarded: Array<readonly [TcpSocketLike, string | undefined]>
	): CloudEnv => ({
		...makeEnv([], FULL_SECRETS),
		SEAT_CONTAINER_DO: {
			idFromName: (name) => ({ toString: () => name }),
			get: () => ({
				fetch: async () => await Promise.resolve(new Response("seat")),
				proxySsh: async (inbound, remoteAddress) => {
					forwarded.push([inbound, remoteAddress]);
					await Promise.resolve();
				},
			}),
		},
	});

	test("the worker connect handler waits for the socket to open, then forwards its address", async () => {
		const forwarded: Array<readonly [TcpSocketLike, string | undefined]> = [];
		const gate = Promise.withResolvers<SocketInfo>();
		const socket = tcpSocket([], gate.promise);

		const connecting = cloudWorker.connect(
			socket,
			forwardingEnv(forwarded),
			pendingCtx().ctx
		);

		await Promise.resolve();
		const beforeOpen = forwarded.length;

		gate.resolve({ remoteAddress: "198.51.100.2:40000" });
		await connecting;

		expect(beforeOpen).toBe(0);
		expect(forwarded).toHaveLength(1);
		expect(forwarded[0]?.[0]).toBe(socket);
		expect(forwarded[0]?.[1]).toBe("198.51.100.2:40000");
	});

	test("the worker connect handler closes a socket that never opens", async () => {
		const forwarded: Array<readonly [TcpSocketLike, string | undefined]> = [];
		const closes: Array<true> = [];
		const socket = tcpSocket(closes, Promise.reject(new Error("reset")));

		await cloudWorker.connect(
			socket,
			forwardingEnv(forwarded),
			pendingCtx().ctx
		);

		expect(forwarded).toEqual([]);
		expect(closes).toEqual([true]);
	});
});

describe("signed HTTP binds host, nonce, and raw body bytes", () => {
	test("a replayed request is refused with 401", async () => {
		const world = makeWorld();
		const gm = await generateSigner();

		const [request, replay] = await signedRequests(
			gm,
			"POST",
			"/api/handles/ana/claim",
			{},
			2
		);

		if (request === undefined || replay === undefined) {
			throw new Error("expected two copies of one signed request");
		}

		const first = await cloudWorker.fetch(request, world.env, pendingCtx().ctx);
		const second = await cloudWorker.fetch(replay, world.env, pendingCtx().ctx);

		expect(first.status).toBe(200);
		expect(second.status).toBe(401);
		expect(await second.json()).toEqual({ error: "replayed request nonce" });
	});

	test("a request signed for another host or another body is refused", async () => {
		const world = makeWorld();
		const gm = await generateSigner();

		const otherHost = await cloudWorker.fetch(
			await signedRequest(gm, "POST", "/api/handles/ana/claim", {
				signedHost: "evil.test",
			}),
			world.env,
			pendingCtx().ctx
		);

		const otherBody = await cloudWorker.fetch(
			await signedRequest(gm, "PUT", "/api/tables/ana/den/push", {
				body: await pushBody({}),
				signedBody: await pushBody({ lobby: false }),
			}),
			world.env,
			pendingCtx().ctx
		);

		const unsigned = await cloudWorker.fetch(
			new Request("https://edge.test/api/handles/ana/claim", {
				method: "POST",
			}),
			world.env,
			pendingCtx().ctx
		);

		expect([otherHost.status, otherBody.status, unsigned.status]).toEqual([
			401, 401, 401,
		]);
		expect(world.registryHits).toEqual([]);
	});

	test("claims are rate limited per client address", async () => {
		const world = makeWorld();

		const statuses = await inSequence(
			["ana", "bea", "cyd", "dov", "eli", "fay"],
			async (handle) => {
				const signer = await generateSigner();

				const res = await cloudWorker.fetch(
					await signedRequest(signer, "POST", `/api/handles/${handle}/claim`, {
						headers: { "cf-connecting-ip": "198.51.100.4" },
					}),
					world.env,
					pendingCtx().ctx
				);

				return res.status;
			}
		);

		expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
	});
});

describe("DO-first push", () => {
	test("commits to the table first, then stores files and registers the table", async () => {
		const world = makeWorld();
		const gm = await generateSigner();
		const { claim, push } = await setUpTable(world, gm);

		expect(claim.status).toBe(200);
		expect(push.status).toBe(200);
		expect(await push.json()).toMatchObject({
			importedEvents: GM_LINES.length,
			stored: 1,
		});
		expect([...world.objects.keys()]).toEqual([
			"campaigns/ana/den/files/scenes/ford.md",
		]);
		expect(world.registryHits).toContain("/internal/register-table");
		expect(world.registryHits).toContain("/internal/touch");
	});

	test("a refused --with-log push leaves R2 untouched", async () => {
		const world = makeWorld();
		const gm = await generateSigner();
		await setUpTable(world, gm);

		const before = [...world.objects.entries()];

		const conflict = await cloudWorker.fetch(
			await signedRequest(gm, "PUT", "/api/tables/ana/den/push", {
				body: await pushBody({
					files: [await syncedFile("scenes/new.md", "# New")],
					deletePaths: ["scenes/ford.md"],
					logJsonl: await buildLog(),
				}),
			}),
			world.env,
			pendingCtx().ctx
		);

		expect(conflict.status).toBe(409);
		expect([...world.objects.entries()]).toEqual(before);
	});

	test("a log that cannot replay is refused by the dry run and imports nothing", async () => {
		const world = makeWorld();
		const gm = await generateSigner();
		const { ctx } = pendingCtx();

		await cloudWorker.fetch(
			await signedRequest(gm, "POST", "/api/handles/ana/claim"),
			world.env,
			ctx
		);

		const valid = await buildLog();

		const broken = valid
			.split("\n")
			.map((line) => line.replace(/"type":"[^"]+"/u, '"type":"NoSuchEvent"'))
			.join("\n");

		const refused = await cloudWorker.fetch(
			await signedRequest(gm, "PUT", "/api/tables/ana/den/push", {
				body: await pushBody({ logJsonl: broken }),
			}),
			world.env,
			ctx
		);

		const log = await world
			.roomOf(tableDo)
			.current.fetch(
				new Request("https://table.internal/internal/log?handle=ana&table=den")
			);

		expect(refused.status).toBe(409);
		expect(await log.text()).toBe("");
		expect(world.objects.size).toBe(0);
	});

	test("a full push prunes the R2 files it no longer names", async () => {
		const world = makeWorld();
		const gm = await generateSigner();
		await setUpTable(world, gm);

		const full = await cloudWorker.fetch(
			await signedRequest(gm, "PUT", "/api/tables/ana/den/push", {
				body: await pushBody({
					files: [await syncedFile("scenes/new.md", "# New")],
				}),
			}),
			world.env,
			pendingCtx().ctx
		);

		expect(full.status).toBe(200);
		expect(await full.json()).toMatchObject({ stored: 1, deleted: 1 });
		expect([...world.objects.keys()]).toEqual([
			"campaigns/ana/den/files/scenes/new.md",
		]);
	});

	test("an incremental push deletes only the paths it names", async () => {
		const world = makeWorld();
		const gm = await generateSigner();
		await setUpTable(world, gm);

		const incremental = await cloudWorker.fetch(
			await signedRequest(gm, "PUT", "/api/tables/ana/den/push", {
				body: await pushBody({
					files: [await syncedFile("scenes/new.md", "# New")],
					deletePaths: [],
				}),
			}),
			world.env,
			pendingCtx().ctx
		);

		expect(incremental.status).toBe(200);
		expect(await incremental.json()).toMatchObject({ stored: 1, deleted: 0 });
		expect([...world.objects.keys()].toSorted()).toEqual([
			"campaigns/ana/den/files/scenes/ford.md",
			"campaigns/ana/den/files/scenes/new.md",
		]);
	});

	test("a file name with a double dot is stored", async () => {
		const world = makeWorld();
		const gm = await generateSigner();
		await setUpTable(world, gm);

		const push = await cloudWorker.fetch(
			await signedRequest(gm, "PUT", "/api/tables/ana/den/push", {
				body: await pushBody({
					files: [await syncedFile("notes..md", "# Notes")],
					deletePaths: [],
				}),
			}),
			world.env,
			pendingCtx().ctx
		);

		expect(push.status).toBe(200);
		expect(world.objects.get("campaigns/ana/den/files/notes..md")).toBe(
			"# Notes"
		);
	});

	test("a push the registry refuses to register answers 502", async () => {
		const world = makeWorld();
		const gm = await generateSigner();
		const { ctx } = pendingCtx();

		await cloudWorker.fetch(
			await signedRequest(gm, "POST", "/api/handles/ana/claim"),
			world.env,
			ctx
		);

		world.faults.refuseRegister = true;

		const push = await cloudWorker.fetch(
			await signedRequest(gm, "PUT", "/api/tables/ana/den/push", {
				body: await pushBody({}),
			}),
			world.env,
			ctx
		);

		expect(push.status).toBe(502);
		expect(await push.json()).toEqual({ error: "failed to register table" });
	});

	const UNSAFE_PATHS = [
		"/etc/passwd",
		".git/config",
		"notes/.secret",
		"a/../b",
		"..",
		"a/..",
		"a\\b",
		"a//b",
		"tab\tname.md",
		"trailing/",
		"",
	];

	for (const unsafe of UNSAFE_PATHS) {
		test(`refuses the unsafe path ${JSON.stringify(unsafe)}`, async () => {
			const world = makeWorld();
			const gm = await generateSigner();
			await setUpTable(world, gm);

			const before = [...world.objects.entries()];

			const asFile = await cloudWorker.fetch(
				await signedRequest(gm, "PUT", "/api/tables/ana/den/push", {
					body: await pushBody({ files: [await syncedFile(unsafe, "x")] }),
				}),
				world.env,
				pendingCtx().ctx
			);

			const asDelete = await cloudWorker.fetch(
				await signedRequest(gm, "PUT", "/api/tables/ana/den/push", {
					body: await pushBody({ deletePaths: [unsafe] }),
				}),
				world.env,
				pendingCtx().ctx
			);

			expect([asFile.status, asDelete.status]).toEqual([400, 400]);
			expect([...world.objects.entries()]).toEqual(before);
		});
	}
});

describe("TableDO hibernation durability", () => {
	test("a fresh instance snapshots to R2 under the real handle and table", async () => {
		const world = makeWorld();
		const gm = await generateSigner();
		await setUpTable(world, gm);

		const room = world.roomOf(tableDo);
		const firstAlarm = room.alarm.at;

		expect(firstAlarm).not.toBeNull();

		await world.wake(tableDo).alarm();

		const snapshot = world.objects.get("campaigns/ana/den/events.jsonl") ?? "";

		expect(snapshot.split("\n").filter((line) => line !== "")).toHaveLength(
			GM_LINES.length
		);
		expect(
			[...world.objects.keys()].some((key) => key.includes("sandbox"))
		).toBe(false);
	});

	test("continuous play keeps the earliest snapshot alarm instead of pushing it back", async () => {
		const world = makeWorld();
		const gm = await generateSigner();
		await setUpTable(world, gm);

		const room = world.roomOf(tableDo);
		const firstAlarm = room.alarm.at;
		const gmSeat = attach(room, seat(gm.actor, "gm", true));

		setSystemTime(new Date(Date.now() + 60_000));

		await world.wake(tableDo).webSocketMessage(
			gmSeat,
			await encodeFrame(
				SubmitFrame.make({
					id: "s1",
					line: "The rain picks up.",
					surface: "seat",
				})
			)
		);

		expect(room.alarm.at).toBe(firstAlarm);
	});

	test("Hello keeps the edge-verified identity and loads the persisted table", async () => {
		const world = makeWorld();
		const gm = await generateSigner();
		await setUpTable(world, gm);

		const room = world.roomOf(tableDo);
		const gmSeat = attach(room, seat(gm.actor, "gm", true));
		const playerSeat = attach(room, seat("key:SHA256:player", "player", false));

		const spoof = await encodeFrame(
			HelloFrame.make({
				cols: 80,
				rows: 24,
				actor: gm.actor,
				fingerprint: gm.fingerprint,
				bucket: "10.0.0.1",
			})
		);

		await world.wake(tableDo).webSocketMessage(gmSeat, spoof);
		await world.wake(tableDo).webSocketMessage(playerSeat, spoof);

		const gmFrames = await decodeFrames(gmSeat);

		const gmWelcome = gmFrames.find((frame) =>
			Predicate.isTagged(frame, "Welcome")
		);

		const playerWelcome = await lastFrame(playerSeat);

		expect(gmWelcome).toMatchObject({
			room: "den",
			role: "gm",
			admitted: true,
		});
		expect(playerWelcome?._tag).toBe("Welcome");
		expect(playerWelcome).toMatchObject({
			room: "den",
			role: "player",
			admitted: false,
		});
		expect(playerSeat.deserializeAttachment()).toMatchObject({
			actor: "key:SHA256:player",
			fingerprint: "SHA256:player",
			bucket: "203.0.113.7",
			admitted: false,
		});
	});

	test("an unadmitted seat cannot submit, complete, list actions, debug, or reload", async () => {
		const world = makeWorld();
		const gm = await generateSigner();
		await setUpTable(world, gm);

		const room = world.roomOf(tableDo);
		const playerSeat = attach(room, seat("key:SHA256:player", "player", false));
		const table = world.wake(tableDo);

		const frames: ReadonlyArray<ClientFrame> = [
			SubmitFrame.make({ id: "s", line: "/door close", surface: "seat" }),
			CompleteFrame.make({ id: "c", line: "/do" }),
			ActionsFrame.make({ id: "a", tokenId: "anything" }),
		];

		await inSequence(frames, async (frame) => {
			await table.webSocketMessage(playerSeat, await encodeFrame(frame));
		});

		const replies = await decodeFrames(playerSeat);

		expect(replies).toEqual([
			ReplyFrame.make({ id: "s", error: KNOCK_FIRST }),
			CompletionsFrame.make({ id: "c", items: [] }),
			TokenActionsFrame.make({ id: "a" }),
		]);

		const status = await table.fetch(
			new Request("https://table.internal/internal/status?handle=ana&table=den")
		);

		expect(await status.json()).toMatchObject({ seq: GM_LINES.length });
	});
});

const oversized = (bytes: number) => "x".repeat(bytes + 1);

const streamed = (bytes: number) =>
	new ReadableStream<Uint8Array>({
		start: (controller) => {
			const half = Math.ceil((bytes + 1) / 2);
			controller.enqueue(textEncoder.encode("y".repeat(half)));
			controller.enqueue(textEncoder.encode("y".repeat(half)));
			controller.close();
		},
	});

describe("request bodies are capped before they are buffered", () => {
	const CAPS: ReadonlyArray<{
		readonly method: string;
		readonly path: string;
		readonly bytes: number;
	}> = [
		{ method: "PUT", path: "/api/tables/ana/den/push", bytes: 4 * 1024 * 1024 },
		{ method: "POST", path: "/mcp/ana/den", bytes: 256 * 1024 },
		{ method: "POST", path: "/api/handles/ana/claim", bytes: 16 * 1024 },
		{ method: "POST", path: "/api/tables/ana/den/reset", bytes: 16 * 1024 },
	];

	for (const cap of CAPS) {
		test(`${cap.method} ${cap.path} answers 413 past ${cap.bytes} bytes`, async () => {
			const world = makeWorld();

			const declared = await cloudWorker.fetch(
				new Request(`https://edge.test${cap.path}`, {
					method: cap.method,
					body: oversized(cap.bytes),
				}),
				world.env,
				pendingCtx().ctx
			);

			const undeclared = await cloudWorker.fetch(
				new Request(`https://edge.test${cap.path}`, {
					method: cap.method,
					body: streamed(cap.bytes),
				}),
				world.env,
				pendingCtx().ctx
			);

			expect([declared.status, undeclared.status]).toEqual([413, 413]);
			expect(world.registryHits).toEqual([]);
		});
	}

	test("a sandbox body past 4 MiB answers 413 without minting a table", async () => {
		const world = makeWorld();

		const res = await cloudWorker.fetch(
			new Request("https://edge.test/api/sandbox", {
				method: "POST",
				headers: { [HEADER_INTERNAL_SECRET]: SECRET },
				body: oversized(4 * 1024 * 1024),
			}),
			world.env,
			pendingCtx().ctx
		);

		expect(res.status).toBe(413);
	});
});

describe("table addressing", () => {
	test("an unpushed table answers 404 on ws and mcp without creating an object", async () => {
		const world = makeWorld();
		const gm = await generateSigner();
		await setUpTable(world, gm);

		const ws = await cloudWorker.fetch(
			new Request("https://edge.test/ws/tables/ana/nope?actor=guest:anon", {
				headers: { [HEADER_INTERNAL_SECRET]: SECRET, upgrade: "websocket" },
			}),
			world.env,
			pendingCtx().ctx
		);

		const mcp = await cloudWorker.fetch(
			await signedRequest(gm, "POST", "/mcp/ana/nope", {
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
			}),
			world.env,
			pendingCtx().ctx
		);

		expect([ws.status, mcp.status]).toEqual([404, 404]);
	});

	test("a sandbox ws is refused until initialized and after it expires", async () => {
		const world = makeWorld();

		const wsTo = async (table: string) =>
			await cloudWorker.fetch(
				new Request(
					`https://edge.test/ws/tables/sandbox/${table}?actor=guest:anon`,
					{
						headers: { [HEADER_INTERNAL_SECRET]: SECRET, upgrade: "websocket" },
					}
				),
				world.env,
				pendingCtx().ctx
			);

		const uninitialized = await wsTo("sb-0123456789ab");

		const created = await cloudWorker.fetch(
			new Request("https://edge.test/api/sandbox", {
				method: "POST",
				headers: { [HEADER_INTERNAL_SECRET]: SECRET },
				body: await pushBody({}),
			}),
			world.env,
			pendingCtx().ctx
		);

		const body = await created.json();

		const id =
			Predicate.hasProperty(body, "id") && Predicate.isString(body.id)
				? body.id
				: "";

		const room = world.roomOf(`sandbox:${id}`);

		const visitor = attach(
			room,
			seat("guest:visitor", "gm", true, "sandbox", id)
		);

		setSystemTime(new Date(Date.now() + 21 * 60_000));

		const expired = await wsTo(id);

		await world.wake(`sandbox:${id}`).alarm();

		expect(uninitialized.status).toBe(410);
		expect(created.status).toBe(200);
		expect(isSandboxId(id)).toBe(true);
		expect(expired.status).toBe(410);
		expect(await lastTag(visitor)).toBe("Kicked");
		expect(visitor.closes).toEqual([1000]);
		expect(room.alarm.deletedAll).toBe(1);
	});
});

describe("log export and owner-signed reset", () => {
	test("a bricked table still exports its log and resets to empty", async () => {
		const world = makeWorld();
		const gm = await generateSigner();
		await setUpTable(world, gm);

		const room = world.roomOf(tableDo);
		await world.wake(tableDo).alarm();

		room.db
			.prepare(
				"INSERT INTO sv_events (seq, actor, timestamp, type, payload, command_id, at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)"
			)
			.run(
				GM_LINES.length + 1,
				gm.actor,
				new Date().toISOString(),
				"NoSuchEvent",
				"{}",
				"cmd-bricked",
				Date.now()
			);

		world.wake(tableDo);
		const gmSeat = attach(room, seat(gm.actor, "gm", true));

		const ownerGet = async (action: string) =>
			await cloudWorker.fetch(
				await signedRequest(gm, "GET", `/api/tables/ana/den/${action}`),
				world.env,
				pendingCtx().ctx
			);

		const bricked = await ownerGet("status");
		const log = await ownerGet("log");
		const pull = await ownerGet("pull");

		const reset = await cloudWorker.fetch(
			await signedRequest(gm, "POST", "/api/tables/ana/den/reset"),
			world.env,
			pendingCtx().ctx
		);

		const recovered = await ownerGet("status");
		const emptyLog = await ownerGet("log");

		expect(bricked.status).toBe(500);
		expect(log.status).toBe(200);
		expect(await log.text()).toContain("NoSuchEvent");
		expect(pull.status).toBe(200);
		expect(reset.status).toBe(200);
		expect(await lastTag(gmSeat)).toBe("Kicked");
		expect(world.objects.has("campaigns/ana/den/events.jsonl")).toBe(false);
		expect(world.objects.has("campaigns/ana/den/files/scenes/ford.md")).toBe(
			true
		);
		expect(recovered.status).toBe(200);
		expect(await recovered.json()).toMatchObject({
			handle: "ana",
			table: "den",
			seq: 0,
		});
		expect(await emptyLog.text()).toBe("");
	});

	test("pull, log, status, and snapshot answer 404 for a table that was never pushed", async () => {
		const world = makeWorld();
		const gm = await generateSigner();
		await setUpTable(world, gm);

		const statuses = await inSequence(
			[
				["GET", "pull"],
				["GET", "log"],
				["GET", "status"],
				["POST", "snapshot"],
			],
			async ([method = "GET", action = ""]) => {
				const res = await cloudWorker.fetch(
					await signedRequest(gm, method, `/api/tables/ana/nope/${action}`),
					world.env,
					pendingCtx().ctx
				);

				return res.status;
			}
		);

		expect(statuses).toEqual([404, 404, 404, 404]);
		expect(world.roomOf("table:ana/nope").alarm.at).toBeNull();
	});

	test("a stranger cannot reset a table", async () => {
		const world = makeWorld();
		const gm = await generateSigner();
		const stranger = await generateSigner();
		await setUpTable(world, gm);

		const reset = await cloudWorker.fetch(
			await signedRequest(stranger, "POST", "/api/tables/ana/den/reset"),
			world.env,
			pendingCtx().ctx
		);

		expect(reset.status).toBe(403);
	});
});

const rpc = (
	id: number | undefined,
	method: string,
	params?: Schema.JsonObject
) =>
	JSON.stringify({
		jsonrpc: "2.0",
		method,
		...ifDefined(id, (value) => ({ id: value })),
		...ifDefined(params, (value) => ({ params: value })),
	});

describe("MCP and seat lifecycle", () => {
	test("a Ping is answered without building the table", async () => {
		const world = makeWorld();
		const queries: Array<string> = [];
		const db = new Database(":memory:");
		const storage = sqliteStorage(db, { at: null, deletedAll: 0 });

		const state: DoStateLike = {
			id: { toString: () => tableDo },
			storage: {
				...storage,
				sql: {
					exec: (query) => {
						queries.push(query);

						throw new Error("the table should stay asleep");
					},
				},
			},
			acceptWebSocket: () => {},
			getWebSockets: () => [],
			waitUntil: () => {},
		};

		const table = new TableDO(state, world.env);
		const ws = fakeSocket(seat("key:SHA256:pip", "player", true));

		await table.webSocketMessage(
			ws,
			await encodeFrame(PingFrame.make({ at: 42 }))
		);

		expect(await decodeFrames(ws)).toEqual([PongFrame.make({ at: 42 })]);
		expect(queries).toEqual([]);
	});

	test("a seat attachment carries its table, and a woken object serves it", async () => {
		const world = makeWorld();
		const gm = await generateSigner();
		await setUpTable(world, gm);

		const room = world.roomOf(tableDo);
		const gmSeat = attach(room, seat(gm.actor, "gm", true));

		await world
			.wake(tableDo)
			.webSocketMessage(
				gmSeat,
				await encodeFrame(
					SubmitFrame.make({ id: "s", line: "The fog lifts.", surface: "seat" })
				)
			);

		const status = await world
			.wake(tableDo)
			.fetch(
				new Request(
					"https://table.internal/internal/status?handle=ana&table=den"
				)
			);

		expect(await status.json()).toMatchObject({
			handle: "ana",
			table: "den",
			seq: GM_LINES.length + 1,
		});
	});

	test("a knock with a stale invite clears it from the seat", async () => {
		const world = makeWorld();
		const gm = await generateSigner();
		await setUpTable(world, gm);

		const room = world.roomOf(tableDo);

		const pip = attach(room, {
			...seat("key:SHA256:pip", "player", false),
			invite: "stale-invite",
		});

		await world
			.wake(tableDo)
			.webSocketMessage(
				pip,
				await encodeFrame(KnockFrame.make({ id: "k1", name: "Pip" }))
			);

		const after = pip.deserializeAttachment();
		const frames = await decodeFrames(pip);

		const replies = frames.filter((frame) =>
			Predicate.isTagged(frame, "Reply")
		);

		const status = await world
			.wake(tableDo)
			.fetch(
				new Request(
					"https://table.internal/internal/status?handle=ana&table=den"
				)
			);

		expect(after?.invite).toBeUndefined();
		expect(after).toMatchObject({ handle: "ana", table: "den" });
		expect(replies).toEqual([ReplyFrame.make({ id: "k1" })]);
		expect(await status.json()).toMatchObject({ knocks: 1 });
	});

	test("an MCP /deny turns the knocker away", async () => {
		const world = makeWorld();
		const gm = await generateSigner();
		await setUpTable(world, gm);

		const room = world.roomOf(tableDo);
		const bob = attach(room, seat("key:SHA256:bob", "player", false));

		await world
			.wake(tableDo)
			.webSocketMessage(
				bob,
				await encodeFrame(KnockFrame.make({ id: "k", name: "Bob" }))
			);

		world.wake(tableDo);

		const denied = await cloudWorker.fetch(
			await signedRequest(gm, "POST", "/mcp/ana/den", {
				body: rpc(3, "tools/call", {
					name: "send_line",
					arguments: { line: "/deny Bob" },
				}),
			}),
			world.env,
			pendingCtx().ctx
		);

		expect(denied.status).toBe(200);
		expect(await lastFrame(bob)).toEqual(
			KnockStatusMessage.make({
				status: TurnedKnockStatus.make({ text: "The GM turned you away." }),
			})
		);
		expect(bob.closes).toEqual([1000]);
	});

	test("a purged table ignores the closes of the seats it kicked", async () => {
		const world = makeWorld();
		const gm = await generateSigner();
		await setUpTable(world, gm);

		const room = world.roomOf(tableDo);
		const gmSeat = attach(room, seat(gm.actor, "gm", true));
		const table = world.wake(tableDo);

		const purged = await table.fetch(
			new Request(
				"https://table.internal/internal/purge?handle=ana&table=den",
				{ method: "POST" }
			)
		);

		await table.webSocketClose(gmSeat);
		await table.webSocketError(gmSeat);

		const tables = room.db
			.prepare(
				"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
			)
			.all();

		expect(purged.status).toBe(200);
		expect(gmSeat.closes).toEqual([1000]);
		expect(tables).toEqual([]);
	});

	test("a notification answers 202 and broadcasts nothing", async () => {
		const world = makeWorld();
		const gm = await generateSigner();
		await setUpTable(world, gm);

		const room = world.roomOf(tableDo);
		const gmSeat = attach(room, seat(gm.actor, "gm", true));

		const notified = await cloudWorker.fetch(
			await signedRequest(gm, "POST", "/mcp/ana/den", {
				body: rpc(undefined, "notifications/initialized"),
			}),
			world.env,
			pendingCtx().ctx
		);

		const listed = await cloudWorker.fetch(
			await signedRequest(gm, "POST", "/mcp/ana/den", {
				body: rpc(1, "tools/list"),
			}),
			world.env,
			pendingCtx().ctx
		);

		expect(notified.status).toBe(202);
		expect(await notified.text()).toBe("");
		expect(listed.status).toBe(200);
		expect(gmSeat.sent).toEqual([]);
	});

	test("an MCP kick disconnects the kicked seat", async () => {
		const world = makeWorld();
		const gm = await generateSigner();
		await setUpTable(world, gm);

		const room = world.roomOf(tableDo);
		const gmSeat = attach(room, seat(gm.actor, "gm", true));
		const playerSeat = attach(room, seat("key:SHA256:pip", "player", false));
		const table = world.wake(tableDo);

		await table.webSocketMessage(
			playerSeat,
			await encodeFrame(KnockFrame.make({ id: "k", name: "Pip" }))
		);
		await table.webSocketMessage(
			gmSeat,
			await encodeFrame(
				SubmitFrame.make({ id: "a", line: "/admit Pip", surface: "seat" })
			)
		);

		const admitted = playerSeat.deserializeAttachment()?.admitted;

		const kicked = await cloudWorker.fetch(
			await signedRequest(gm, "POST", "/mcp/ana/den", {
				body: rpc(2, "tools/call", {
					name: "send_line",
					arguments: { line: "/kick Pip" },
				}),
			}),
			world.env,
			pendingCtx().ctx
		);

		expect(admitted).toBe(true);
		expect(kicked.status).toBe(200);
		expect(await lastTag(playerSeat)).toBe("Kicked");
		expect(playerSeat.closes).toEqual([1000]);
	});

	test("a denied knock is told and disconnected, and a closed knock is dropped", async () => {
		const world = makeWorld();
		const gm = await generateSigner();
		await setUpTable(world, gm);

		const room = world.roomOf(tableDo);
		const gmSeat = attach(room, seat(gm.actor, "gm", true));
		const bob = attach(room, seat("key:SHA256:bob", "player", false));
		const cy = attach(room, seat("key:SHA256:cy", "player", false));
		const table = world.wake(tableDo);

		await table.webSocketMessage(
			bob,
			await encodeFrame(KnockFrame.make({ id: "k1", name: "Bob" }))
		);
		await table.webSocketMessage(
			cy,
			await encodeFrame(KnockFrame.make({ id: "k2", name: "Cy" }))
		);
		await table.webSocketMessage(
			gmSeat,
			await encodeFrame(
				SubmitFrame.make({ id: "d", line: "/deny Bob", surface: "seat" })
			)
		);

		const bobFrames = await decodeFrames(bob);

		cy.close(1000);
		await world.wake(tableDo).webSocketClose(cy);

		const status = await world
			.wake(tableDo)
			.fetch(
				new Request(
					"https://table.internal/internal/status?handle=ana&table=den"
				)
			);

		expect(bobFrames.at(-1)).toEqual(
			KnockStatusMessage.make({
				status: TurnedKnockStatus.make({ text: "The GM turned you away." }),
			})
		);
		expect(bob.closes).toEqual([1000]);
		expect(await status.json()).toMatchObject({ knocks: 0 });
	});
});

const LAPSE_MS = 200 * 24 * 60 * 60 * 1000;

const claimAs = async (
	world: ReturnType<typeof makeWorld>,
	signer: Signer,
	handle = "ana"
): Promise<number> => {
	const res = await cloudWorker.fetch(
		await signedRequest(signer, "POST", `/api/handles/${handle}/claim`),
		world.env,
		pendingCtx().ctx
	);

	await world.settleRegistry();

	return res.status;
};

const oldTableKeys = (world: ReturnType<typeof makeWorld>) =>
	[...world.objects.keys()].filter((key) =>
		key.startsWith("campaigns/ana/den/")
	);

describe("handle lapse purges tables", () => {
	test("a claim never refreshes the handle it claims", async () => {
		const world = makeWorld();
		const gm = await generateSigner();

		expect(await claimAs(world, gm)).toBe(200);
		expect(world.registryHits).toEqual([
			"/internal/consume-nonce",
			"/internal/claim",
		]);
	});

	test("a lapsed handle answers 503 until its old table and R2 objects are gone", async () => {
		const world = makeWorld();
		const gm = await generateSigner();
		await setUpTable(world, gm);
		await world.wake(tableDo).alarm();

		const room = world.roomOf(tableDo);

		expect(oldTableKeys(world)).toHaveLength(2);

		setSystemTime(new Date(Date.now() + LAPSE_MS));

		const newcomer = await generateSigner();
		const first = await claimAs(world, newcomer);
		const purgedKeys = oldTableKeys(world);
		const second = await claimAs(world, newcomer);

		expect(first).toBe(503);
		expect(room.alarm.deletedAll).toBe(1);
		expect(purgedKeys).toEqual([]);
		expect(second).toBe(200);
	});

	test("a failed purge stays queued and retries on a short alarm", async () => {
		const world = makeWorld();
		const gm = await generateSigner();
		await setUpTable(world, gm);

		setSystemTime(new Date(Date.now() + LAPSE_MS));

		world.faults.refusePurge = true;

		const newcomer = await generateSigner();

		const refused = [
			await claimAs(world, newcomer),
			await claimAs(world, newcomer),
		];

		const keptKeys = oldTableKeys(world);
		const retryAt = world.registryAlarm.at ?? 0;

		world.faults.refusePurge = false;
		await world.registry.alarm();

		const claimed = await claimAs(world, newcomer);

		expect(refused).toEqual([503, 503]);
		expect(keptKeys).toEqual(["campaigns/ana/den/files/scenes/ford.md"]);
		expect(retryAt - Date.now()).toBeLessThanOrEqual(5 * 60_000);
		expect(oldTableKeys(world)).toEqual([]);
		expect(claimed).toBe(200);
	});
});
