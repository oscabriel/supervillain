import {
	CompletionsFrame,
	decodeClientFrame,
	encodeServerFrame,
	HEADER_INTERNAL_SECRET,
	isHandle,
	isSandboxId,
	isTableName,
	KickedFrame,
	KnockStatusMessage,
	PongFrame,
	PushRequestSchema,
	randomSandboxId,
	ReplyFrame,
	SANDBOX_HANDLE,
	sandboxDoName,
	sha256Hex,
	SnapshotFrame,
	tableDoName,
	TokenActionsFrame,
	TurnedKnockStatus,
	verifyRequest,
	WelcomeFrame,
} from "@supervillain/cloud-protocol";
import type {
	ClaimHandleResponse,
	ClientFrame,
	LobbyTablesResponse,
	PullResponse,
	PushRequest,
	PushResponse,
	ResolveResponse,
	SeatRole,
	ServerFrame,
	SyncedFile,
	TableStatus,
	VerifiedRequest,
} from "@supervillain/cloud-protocol";
import {
	ifDefined,
	isMember,
	MemberAdmitted,
	MemberRemoved,
} from "@supervillain/domain";
import type { TableEvent } from "@supervillain/domain";
import { DoLog, DoPlatform, SqlEngine } from "@supervillain/platform-do";
import type { SqlRow, SqlStatement } from "@supervillain/platform-do";
import {
	Duration,
	Effect,
	Function,
	Layer,
	ManagedRuntime,
	Match,
	Option,
	Predicate,
	Result,
	Schedule,
	Schema,
} from "effect";

import type {
	CloudEnv,
	ContainerTcpPortLike,
	DoContainerLike,
	DoStateLike,
	DoStorageLike,
	DoWebSocketLike,
	R2ListedObjectLike,
	TcpSocketLike,
	WorkerExecutionCtxLike,
} from "./env.ts";
import { stubByName } from "./env.ts";
import { handleMcpRequest } from "./mcp.ts";
import { RegistryEngine } from "./RegistryEngine.ts";
import type {
	PurgedTable,
	RegistryError,
	SweepResult,
} from "./RegistryEngine.ts";
import { TableEngine } from "./TableEngine.ts";
import type {
	ActiveSeat,
	TableEngineOptions,
	TableMetaInfo,
} from "./TableEngine.ts";

const REGISTRY_OBJECT_NAME = "global";

const REGISTRY_BASE = "https://registry.internal/internal";

const TABLE_BASE = "https://table.internal/internal";

const SEAT_CONTAINER_PORT = 2222;

const SEAT_CONTAINER_IMAGE = "SeatContainer";

const SANDBOX_TTL_MS = 20 * 60_000;

const SNAPSHOT_INTERVAL_MS = 5 * 60_000;

const REGISTRY_SWEEP_MS = 60 * 60_000;

const PURGE_RETRY_MS = 5 * 60_000;

const NONCE_TTL_MS = 11 * 60_000;

const MAX_CONTENT_BYTES = 4 * 1024 * 1024;

const MAX_MCP_BYTES = 256 * 1024;

const MAX_CONTROL_BYTES = 16 * 1024;

const R2_DELETE_BATCH = 1000;

const KNOCK_FIRST = "Knock first to join the table.";

const TABLE_STATE_TABLES: ReadonlyArray<string> = [
	"sv_table_meta",
	"sv_content_items",
	"sv_knocks",
	"sv_cooldowns",
	"sv_invites",
];

const DROP_TABLE_STATE: ReadonlyArray<SqlStatement> = TABLE_STATE_TABLES.map(
	(name) => ({ query: `DROP TABLE IF EXISTS ${name}` })
);

const decodePushRequest = Schema.decodeEffect(
	Schema.fromJsonString(PushRequestSchema)
);

const decodeOwnerPayload = Schema.decodeEffect(
	Schema.fromJsonString(Schema.Struct({ owner: Schema.Boolean }))
);

const decodeExistsPayload = Schema.decodeEffect(
	Schema.fromJsonString(Schema.Struct({ exists: Schema.Boolean }))
);

const decodeOkPayload = Schema.decodeEffect(
	Schema.fromJsonString(Schema.Struct({ ok: Schema.Boolean }))
);

const decodePushDoResult = Schema.decodeEffect(
	Schema.fromJsonString(
		Schema.Struct({ seq: Schema.Int, importedEvents: Schema.Int })
	)
);

const decodeStatusSummary = Schema.decodeEffect(
	Schema.fromJsonString(
		Schema.Struct({
			ruleset: Schema.Literals(["draw-steel", "set-world", "pf2e", "freeform"]),
			seq: Schema.Int,
		})
	)
);

const isAdmission = Schema.is(MemberAdmitted);

const isRemoval = Schema.is(MemberRemoved);

type JsonBody =
	| string
	| ClaimHandleResponse
	| LobbyTablesResponse
	| PullResponse
	| PushResponse
	| ResolveResponse
	| TableStatus
	| { readonly ok: boolean }
	| { readonly exists: boolean }
	| { readonly ok: boolean; readonly runtime: string }
	| { readonly ok: boolean; readonly expiresAt: number }
	| { readonly id: string; readonly handle: string; readonly table: string }
	| { readonly error: string }
	| { readonly owner: boolean }
	| {
			readonly seq: number;
			readonly importedEvents: number;
			readonly ruleset: string;
			readonly problems: ReadonlyArray<string>;
	  };

const jsonResponse = (body: JsonBody, status = 200): Response =>
	new Response(Predicate.isString(body) ? body : JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json; charset=utf-8" },
	});

const errorResponse = (message: string, status: number): Response =>
	jsonResponse({ error: message }, status);

const textResponse = (text: string, status = 200): Response =>
	new Response(text, {
		status,
		headers: { "content-type": "text/plain; charset=utf-8" },
	});

const causeMessage = (cause: unknown): string =>
	Predicate.isError(cause) ? cause.message : String(cause);

const configuredText = (value: string | undefined): Option.Option<string> =>
	value === undefined || value === "" ? Option.none() : Option.some(value);

const textEncoder = new TextEncoder();

const textDecoder = new TextDecoder();

const sha256Bytes = async (text: string): Promise<Uint8Array> =>
	new Uint8Array(
		await crypto.subtle.digest("SHA-256", textEncoder.encode(text))
	);

const constantTimeTextEqual = async (
	presented: string,
	expected: string
): Promise<boolean> => {
	const [left, right] = await Promise.all([
		sha256Bytes(presented),
		sha256Bytes(expected),
	]);

	let difference = (left.length - right.length) ** 2;

	for (let index = 0; index < left.length; index += 1) {
		difference += ((left[index] ?? 0) - (right[index] ?? 0)) ** 2;
	}

	return difference === 0;
};

type InternalAuth = "authorized" | "unauthorized" | "unconfigured";

const internalAuth = async (
	request: Request,
	env: CloudEnv
): Promise<InternalAuth> => {
	const expected = configuredText(env.INTERNAL_SECRET);

	if (Option.isNone(expected)) {
		return "unconfigured";
	}

	const presented = request.headers.get(HEADER_INTERNAL_SECRET) ?? "";
	const matches = await constantTimeTextEqual(presented, expected.value);

	return matches && presented !== "" ? "authorized" : "unauthorized";
};

const internalDenial = async (
	request: Request,
	env: CloudEnv
): Promise<Option.Option<Response>> =>
	Match.value(await internalAuth(request, env)).pipe(
		Match.when("authorized", () => Option.none()),
		Match.when("unauthorized", () =>
			Option.some(errorResponse("unauthorized", 401))
		),
		Match.when("unconfigured", () =>
			Option.some(errorResponse("internal secret is not configured", 503))
		),
		Match.exhaustive
	);

const seatContainerEnv = (
	env: CloudEnv
): Option.Option<Readonly<Record<string, string>>> =>
	Option.all({
		SUPERVILLAIN_EDGE_URL: configuredText(env.EDGE_PUBLIC_URL),
		SUPERVILLAIN_INTERNAL_SECRET: configuredText(env.INTERNAL_SECRET),
		SUPERVILLAIN_SEAT_HOST_KEY: configuredText(env.SEAT_HOST_KEY),
	}).pipe(Option.map((values) => ({ ...values, SUPERVILLAIN_CONTAINER: "1" })));

const hasControlCharacter = (text: string): boolean =>
	Array.from(
		{ length: text.length },
		(_, index) => text.codePointAt(index) ?? 0
	).some((code) => code < 0x20 || code === 0x7f);

const safeRelativePath = (filePath: string): boolean =>
	filePath !== "" &&
	!filePath.startsWith("/") &&
	!filePath.includes("\\") &&
	!hasControlCharacter(filePath) &&
	!filePath
		.split("/")
		.some(
			(segment) => segment === "" || segment === ".." || segment.startsWith(".")
		);

const tableQuery = (handle: string, table: string): string =>
	new URLSearchParams({ handle, table }).toString();

const r2TablePrefix = (handle: string, table: string): string =>
	`campaigns/${handle}/${table}/`;

const r2FileKey = (handle: string, table: string, filePath: string): string =>
	`${r2TablePrefix(handle, table)}files/${filePath}`;

const r2SnapshotKey = (handle: string, table: string): string =>
	`${r2TablePrefix(handle, table)}events.jsonl`;

const collectPageObjects = async (
	env: CloudEnv,
	prefix: string,
	cursor: string | undefined,
	acc: Array<R2ListedObjectLike>
): Promise<ReadonlyArray<R2ListedObjectLike>> => {
	const page = await env.CAMPAIGNS.list(
		cursor === undefined ? { prefix } : { prefix, cursor }
	);

	acc.push(...page.objects);

	if (!page.truncated || page.cursor === undefined) {
		return acc;
	}

	return await collectPageObjects(env, prefix, page.cursor, acc);
};

const listR2Files = async (
	env: CloudEnv,
	handle: string,
	table: string
): Promise<ReadonlyArray<SyncedFile>> => {
	const prefix = `${r2TablePrefix(handle, table)}files/`;
	const objects = await collectPageObjects(env, prefix, undefined, []);

	const entries = await Promise.all(
		objects.map(async (obj): Promise<SyncedFile | undefined> => {
			const rel = obj.key.slice(prefix.length);

			if (!safeRelativePath(rel)) {
				return undefined;
			}

			const body = await env.CAMPAIGNS.get(obj.key);

			if (body === null) {
				return undefined;
			}

			const content = await body.text();

			const hash = await Effect.runPromise(
				sha256Hex(content).pipe(Effect.orElseSucceed(() => ""))
			);

			return { path: rel, content, sha256: hash };
		})
	);

	return entries.filter((entry): entry is SyncedFile => entry !== undefined);
};

const deleteR2Keys = async (
	env: CloudEnv,
	keys: ReadonlyArray<string>
): Promise<void> => {
	const chunks = Array.from(
		{ length: Math.ceil(keys.length / R2_DELETE_BATCH) },
		(_, index) =>
			keys.slice(index * R2_DELETE_BATCH, (index + 1) * R2_DELETE_BATCH)
	);

	await Promise.all(
		chunks.map(async (chunk) => {
			await env.CAMPAIGNS.delete(chunk);
		})
	);
};

const deleteR2Prefix = async (env: CloudEnv, prefix: string): Promise<void> => {
	const objects = await collectPageObjects(env, prefix, undefined, []);

	await deleteR2Keys(
		env,
		objects.map((obj) => obj.key)
	);
};

const purgeTable = async (
	env: CloudEnv,
	handle: string,
	table: string
): Promise<boolean> =>
	await Effect.runPromise(
		Effect.tryPromise({
			try: async () => {
				const stub = stubByName(env.TABLE_DO, tableDoName(handle, table));

				const res = await stub.fetch(
					`${TABLE_BASE}/purge?${tableQuery(handle, table)}`,
					{ method: "POST" }
				);

				if (!res.ok) {
					return false;
				}

				await deleteR2Prefix(env, r2TablePrefix(handle, table));

				return true;
			},
			catch: causeMessage,
		}).pipe(Effect.orElseSucceed(() => false))
	);

const drainPendingPurges = async (
	runtime: RegistryRuntime,
	env: CloudEnv,
	tables: ReadonlyArray<PurgedTable>
): Promise<number> => {
	const outcomes = await Promise.all(
		tables.map(async (entry): Promise<number> => {
			if (!(await purgeTable(env, entry.handle, entry.table))) {
				return 1;
			}

			const completed = await runtime.runPromise(
				Effect.flatMap(RegistryEngine, (registry) =>
					registry.completePurge(entry.handle, entry.table).pipe(
						Effect.as(true),
						Effect.orElseSucceed(() => false)
					)
				)
			);

			return completed ? 0 : 1;
		})
	);

	return outcomes.reduce((sum, count) => sum + count, 0);
};

const armRegistryAlarm = async (
	state: DoStateLike,
	delayMs: number
): Promise<void> => {
	const at = Date.now() + delayMs;
	const scheduled = await state.storage.getAlarm();

	if (scheduled === null || scheduled > at) {
		await state.storage.setAlarm(at);
	}
};

const PROXY_UNKNOWN = "PROXY UNKNOWN\r\n";

const IPV4 =
	/^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/u;

const IPV6_TEXT = /^[\da-f:.]+$/iu;

const PORT_TEXT = /^(?:0|[1-9]\d{0,4})$/u;

const BRACKETED_PEER = /^\[(?<ip>[^\]]+)\](?::(?<port>[^:]*))?$/u;

const isIpv4 = (text: string): boolean => IPV4.test(text);

const isIpv6 = (text: string): boolean =>
	text.includes(":") &&
	IPV6_TEXT.test(text) &&
	URL.canParse(`http://[${text}]/`);

const peerPort = (text: string | undefined): number => {
	if (text === undefined || !PORT_TEXT.test(text)) {
		return 0;
	}

	const port = Number(text);

	return port <= 65_535 ? port : 0;
};

interface PeerAddress {
	readonly ip: string;
	readonly port: number;
}

const peerOf = (remote: string): PeerAddress => {
	const bracketed = BRACKETED_PEER.exec(remote);

	if (bracketed?.groups?.ip !== undefined) {
		return { ip: bracketed.groups.ip, port: peerPort(bracketed.groups.port) };
	}

	const parts = remote.split(":");

	if (parts.length === 2) {
		const [ip = "", port] = parts;

		return { ip, port: peerPort(port) };
	}

	return { ip: remote, port: 0 };
};

export const proxyV1Header = (remoteAddress: string | undefined): string => {
	if (remoteAddress === undefined) {
		return PROXY_UNKNOWN;
	}

	const peer = peerOf(remoteAddress.trim());

	if (isIpv4(peer.ip)) {
		return `PROXY TCP4 ${peer.ip} 127.0.0.1 ${peer.port} ${SEAT_CONTAINER_PORT}\r\n`;
	}

	if (isIpv6(peer.ip)) {
		return `PROXY TCP6 ${peer.ip} ::1 ${peer.port} ${SEAT_CONTAINER_PORT}\r\n`;
	}

	return PROXY_UNKNOWN;
};

const writeProxyHeader = async (
	upstream: TcpSocketLike,
	remoteAddress: string | undefined
): Promise<boolean> =>
	await Effect.runPromise(
		Effect.tryPromise({
			try: async () => {
				const writer = upstream.writable.getWriter();

				try {
					await writer.write(textEncoder.encode(proxyV1Header(remoteAddress)));
				} finally {
					writer.releaseLock();
				}

				return true;
			},
			catch: causeMessage,
		}).pipe(Effect.orElseSucceed(() => false))
	);

const pipeBidirectional = async (
	incoming: TcpSocketLike,
	outgoing: TcpSocketLike
): Promise<void> => {
	await Promise.allSettled([
		incoming.readable.pipeTo(outgoing.writable).catch(Function.constVoid),
		outgoing.readable.pipeTo(incoming.writable).catch(Function.constVoid),
	]);
	await Promise.allSettled([
		incoming.close().catch(Function.constVoid),
		outgoing.close().catch(Function.constVoid),
	]);
};

const closeTcpQuietly = (socket: TcpSocketLike) =>
	Effect.promise(async () => {
		await socket.close().catch(Function.constVoid);
	});

const openSeatSocket = (port: ContainerTcpPortLike) =>
	Effect.gen(function* () {
		const socket = yield* Effect.try({
			try: () => port.connect(`127.0.0.1:${SEAT_CONTAINER_PORT}`),
			catch: causeMessage,
		});

		yield* Effect.tryPromise({
			try: async () => {
				await socket.opened;
			},
			catch: causeMessage,
		}).pipe(Effect.tapError(() => closeTcpQuietly(socket)));

		return socket;
	});

export interface SeatDialPolicy {
	readonly attempts: number;
	readonly baseMs: number;
	readonly capMs: number;
}

export const SEAT_DIAL_POLICY: SeatDialPolicy = {
	attempts: 40,
	baseMs: 150,
	capMs: 500,
};

export const seatDialDelayMs = (
	policy: SeatDialPolicy,
	attempt: number
): number =>
	Math.min(policy.baseMs * 2 ** Math.max(attempt - 1, 0), policy.capMs);

const dialSchedule = (policy: SeatDialPolicy) =>
	Schedule.spaced(Duration.millis(policy.baseMs)).pipe(
		Schedule.modifyDelay(({ attempt }) =>
			Effect.succeed(Duration.millis(seatDialDelayMs(policy, attempt)))
		)
	);

const dialSeat = async (
	port: ContainerTcpPortLike,
	policy: SeatDialPolicy
): Promise<Option.Option<TcpSocketLike>> =>
	await Effect.runPromise(
		openSeatSocket(port).pipe(
			Effect.retry({
				schedule: dialSchedule(policy),
				times: Math.max(policy.attempts - 1, 0),
			}),
			Effect.option
		)
	);

const sendSocketFrame = async (
	ws: DoWebSocketLike,
	frame: ServerFrame
): Promise<void> => {
	const encoded = await Effect.runPromise(
		encodeServerFrame(frame).pipe(Effect.option)
	);

	if (Option.isSome(encoded)) {
		try {
			ws.send(encoded.value);
		} catch {
			ws.close(1011, "send failed");
		}
	}
};

const closeSocket = (
	ws: DoWebSocketLike,
	code: number,
	reason: string
): boolean => {
	try {
		ws.close(code, reason);

		return true;
	} catch {
		return false;
	}
};

const kickSocket = async (ws: DoWebSocketLike, reason: string) => {
	await sendSocketFrame(ws, KickedFrame.make({ reason }));
	closeSocket(ws, 1000, "kicked");
};

const membershipOf = (events: ReadonlyArray<TableEvent>) => ({
	admitted: events.flatMap((event) =>
		isAdmission(event) ? [event.member] : []
	),
	removed: new Set(
		events.flatMap((event) => (isRemoval(event) ? [event.member] : []))
	),
});

const sqlLayerOf = (storage: DoStorageLike) =>
	SqlEngine.layer(storage.sql, storage);

const metaOf = async (runtime: TableRuntime): Promise<TableMetaInfo> =>
	await runtime.runPromise(
		Effect.flatMap(TableEngine, (engine) => engine.meta)
	);

const importVerified = async (runtime: TableRuntime, text: string) =>
	await runtime.runPromise(
		Effect.gen(function* () {
			const platform = yield* DoPlatform;
			const log = yield* DoLog;

			return yield* log.importJsonl(text, platform.verifyImport);
		}).pipe(Effect.result)
	);

const tableLayerOf = (storage: DoStorageLike, options: TableEngineOptions) =>
	TableEngine.layer(options).pipe(Layer.provide(sqlLayerOf(storage)));

const logLayerOf = (storage: DoStorageLike) =>
	DoLog.layer.pipe(Layer.provideMerge(sqlLayerOf(storage)));

type TableLayer = ReturnType<typeof tableLayerOf>;

type LogLayer = ReturnType<typeof logLayerOf>;

type TableRuntime = ManagedRuntime.ManagedRuntime<
	Layer.Success<TableLayer>,
	Layer.Error<TableLayer>
>;

type LogRuntime = ManagedRuntime.ManagedRuntime<
	Layer.Success<LogLayer>,
	Layer.Error<LogLayer>
>;

type RegistryRuntime = ManagedRuntime.ManagedRuntime<
	RegistryEngine,
	RegistryError
>;

type SeatAttachment = NonNullable<
	ReturnType<DoWebSocketLike["deserializeAttachment"]>
>;

const withoutInvite = ({
	invite: _invite,
	...rest
}: SeatAttachment): SeatAttachment => rest;

interface StoredMeta {
	readonly handle?: string;
	readonly table?: string;
	readonly sandboxExpiresAt?: number;
}

const storedText = (
	rows: ReadonlyArray<SqlRow>,
	key: string
): string | undefined => {
	const row = rows.find((entry) => entry.key === key);
	const value = row?.value;

	return Predicate.isString(value) && value.trim() !== "" ? value : undefined;
};

const readStoredMeta = async (storage: DoStorageLike): Promise<StoredMeta> => {
	const sql = SqlEngine.fromDoStorage(storage.sql, storage);

	const rows = await Effect.runPromise(
		sql
			.exec(
				"SELECT key, value FROM sv_table_meta WHERE key IN ('handle', 'table', 'sandbox_expires_at')"
			)
			.pipe(Effect.orElseSucceed((): ReadonlyArray<SqlRow> => []))
	);

	const expires = Number(storedText(rows, "sandbox_expires_at") ?? "");

	const sandboxExpiresAt =
		Number.isFinite(expires) && expires > 0 ? expires : undefined;

	return {
		...ifDefined(storedText(rows, "handle"), (handle) => ({ handle })),
		...ifDefined(storedText(rows, "table"), (table) => ({ table })),
		...ifDefined(sandboxExpiresAt, (value) => ({ sandboxExpiresAt: value })),
	};
};

const registryUrl = (
	path: string,
	params: Readonly<Record<string, string>>
): string =>
	`${REGISTRY_BASE}/${path}?${new URLSearchParams(params).toString()}`;

const registryFlag = async (
	env: CloudEnv,
	url: string,
	init: RequestInit | undefined,
	decode: (text: string) => Effect.Effect<boolean, Schema.SchemaError>
): Promise<boolean> => {
	const registry = stubByName(env.REGISTRY_DO, REGISTRY_OBJECT_NAME);

	return await Effect.runPromise(
		Effect.tryPromise({
			try: async () => {
				const res = await registry.fetch(url, init);

				return res.ok ? await res.text() : "";
			},
			catch: causeMessage,
		}).pipe(
			Effect.flatMap(decode),
			Effect.orElseSucceed(() => false)
		)
	);
};

const isOwnerOf = async (
	env: CloudEnv,
	handle: string,
	fingerprint: string
): Promise<boolean> =>
	await registryFlag(
		env,
		registryUrl("is-owner", { handle, fingerprint }),
		undefined,
		(text) => Effect.map(decodeOwnerPayload(text), (body) => body.owner)
	);

const tableExists = async (
	env: CloudEnv,
	handle: string,
	table: string
): Promise<boolean> =>
	await registryFlag(
		env,
		registryUrl("has-table", { handle, table }),
		undefined,
		(text) => Effect.map(decodeExistsPayload(text), (body) => body.exists)
	);

const consumeNonce = async (
	env: CloudEnv,
	fingerprint: string,
	nonce: string
): Promise<boolean> =>
	await registryFlag(
		env,
		registryUrl("consume-nonce", {
			fingerprint,
			nonce,
			ttlMs: String(NONCE_TTL_MS),
		}),
		{ method: "POST" },
		(text) => Effect.map(decodeOkPayload(text), (body) => body.ok)
	);

const touchHandle = (
	env: CloudEnv,
	ctx: WorkerExecutionCtxLike,
	handle: string
): void => {
	const registry = stubByName(env.REGISTRY_DO, REGISTRY_OBJECT_NAME);

	ctx.waitUntil(
		registry
			.fetch(registryUrl("touch", { handle }), { method: "POST" })
			.then(Function.constVoid)
			.catch(Function.constVoid)
	);
};

const roleParam = (url: URL): SeatRole =>
	url.searchParams.get("role") === "gm" ? "gm" : "player";

const searchParam = (url: URL, name: string): string =>
	url.searchParams.get(name) ?? "";

const drainAndRearm = async (
	runtime: RegistryRuntime,
	state: DoStateLike,
	env: CloudEnv,
	tables: ReadonlyArray<PurgedTable>
): Promise<void> => {
	const remaining = await drainPendingPurges(runtime, env, tables);

	if (remaining > 0) {
		await armRegistryAlarm(state, PURGE_RETRY_MS);
	}
};

const handleRegistryClaim = async (
	runtime: RegistryRuntime,
	state: DoStateLike,
	env: CloudEnv,
	url: URL
): Promise<Response> => {
	const handle = searchParam(url, "handle");
	const fingerprint = searchParam(url, "fingerprint");
	const bucket = searchParam(url, "bucket");

	const result = await runtime.runPromise(
		Effect.flatMap(RegistryEngine, (registry) =>
			Effect.result(registry.claimHandle(handle, fingerprint, bucket))
		)
	);

	if (Result.isFailure(result)) {
		const status = result.failure.status ?? 400;

		if (status === 503) {
			const pending = await runtime.runPromise(
				Effect.flatMap(RegistryEngine, (registry) =>
					registry.listPendingPurges.pipe(
						Effect.orElseSucceed((): ReadonlyArray<PurgedTable> => [])
					)
				)
			);

			const remaining = await drainPendingPurges(runtime, env, pending);

			await armRegistryAlarm(
				state,
				remaining > 0 ? PURGE_RETRY_MS : REGISTRY_SWEEP_MS
			);
		}

		return errorResponse(result.failure.message, status);
	}

	const outcome = result.success;

	if (outcome.kind === "full") {
		return errorResponse("this host has reached its handle cap", 503);
	}

	if (outcome.kind === "held") {
		return errorResponse(
			`the handle ${handle} is already held by another GM key`,
			409
		);
	}

	if (outcome.kind === "claimed" && outcome.purgedTables.length > 0) {
		state.waitUntil(drainAndRearm(runtime, state, env, outcome.purgedTables));
	}

	const response: ClaimHandleResponse = {
		handle: outcome.handle,
		claimed: outcome.kind === "claimed",
		fingerprint,
		keys: [...outcome.keys],
	};

	await armRegistryAlarm(state, REGISTRY_SWEEP_MS);

	return jsonResponse(response);
};

const rulesetOf = (text: string) =>
	text === "set-world" || text === "pf2e" || text === "freeform"
		? text
		: "draw-steel";

const handleRegistryTableOp = async (
	runtime: RegistryRuntime,
	path: string,
	url: URL
): Promise<Response | undefined> => {
	const handle = searchParam(url, "handle");
	const table = searchParam(url, "table");

	if (path === "/internal/register-table") {
		const ruleset = rulesetOf(url.searchParams.get("ruleset") ?? "draw-steel");
		const lobby = url.searchParams.get("lobby") !== "0";

		const registered = await runtime.runPromise(
			Effect.flatMap(RegistryEngine, (registry) =>
				Effect.result(registry.registerTable({ handle, table, ruleset, lobby }))
			)
		);

		return Result.isFailure(registered)
			? errorResponse(
					registered.failure.message,
					registered.failure.status ?? 400
				)
			: jsonResponse({ ok: true });
	}

	if (path === "/internal/known-actor") {
		const actor = searchParam(url, "actor");
		const remove = url.searchParams.get("action") === "remove";

		await runtime.runPromise(
			Effect.flatMap(RegistryEngine, (registry) =>
				(remove
					? registry.removeKnownActor(handle, table, actor)
					: registry.recordKnownActor(handle, table, actor)
				).pipe(Effect.ignore)
			)
		);

		return jsonResponse({ ok: true });
	}

	if (path === "/internal/seated") {
		const count = Number(url.searchParams.get("count") ?? "0");

		await runtime.runPromise(
			Effect.flatMap(RegistryEngine, (registry) =>
				registry.setSeated(handle, table, count).pipe(Effect.ignore)
			)
		);

		return jsonResponse({ ok: true });
	}

	if (path === "/internal/touch") {
		await runtime.runPromise(
			Effect.flatMap(RegistryEngine, (registry) =>
				registry.touchHandle(handle).pipe(Effect.ignore)
			)
		);

		return jsonResponse({ ok: true });
	}

	if (path === "/internal/consume-nonce") {
		const ttlMs = Number(url.searchParams.get("ttlMs") ?? String(NONCE_TTL_MS));

		const fresh = await runtime.runPromise(
			Effect.flatMap(RegistryEngine, (registry) =>
				registry
					.consumeNonce(
						searchParam(url, "fingerprint"),
						searchParam(url, "nonce"),
						Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : NONCE_TTL_MS
					)
					.pipe(Effect.orElseSucceed(() => false))
			)
		);

		return jsonResponse({ ok: fresh });
	}

	return undefined;
};

const handleRegistryRead = async (
	runtime: RegistryRuntime,
	path: string,
	url: URL
): Promise<Response | undefined> => {
	if (path === "/internal/is-owner") {
		const owner = await runtime.runPromise(
			Effect.flatMap(RegistryEngine, (registry) =>
				registry
					.isOwner(searchParam(url, "handle"), searchParam(url, "fingerprint"))
					.pipe(Effect.orElseSucceed(() => false))
			)
		);

		return jsonResponse({ owner });
	}

	if (path === "/internal/has-table") {
		const exists = await runtime.runPromise(
			Effect.flatMap(RegistryEngine, (registry) =>
				registry
					.hasTable(searchParam(url, "handle"), searchParam(url, "table"))
					.pipe(Effect.orElseSucceed(() => false))
			)
		);

		return jsonResponse({ exists });
	}

	if (path === "/internal/lobby") {
		const tables = await runtime.runPromise(
			Effect.flatMap(RegistryEngine, (registry) =>
				registry
					.listKnownTables(searchParam(url, "actor"))
					.pipe(Effect.orElseSucceed(() => []))
			)
		);

		const body: LobbyTablesResponse = { tables: [...tables] };

		return jsonResponse(body);
	}

	if (path === "/internal/resolve") {
		const matches = await runtime.runPromise(
			Effect.flatMap(RegistryEngine, (registry) =>
				registry
					.resolveShorthand(
						searchParam(url, "table"),
						searchParam(url, "actor")
					)
					.pipe(Effect.orElseSucceed(() => []))
			)
		);

		const body: ResolveResponse = { matches: [...matches] };

		return jsonResponse(body);
	}

	return undefined;
};

const EMPTY_SWEEP: SweepResult = { expiredHandles: [], purgedTables: [] };

export class RegistryDO {
	readonly #state: DoStateLike;
	readonly #env: CloudEnv;
	readonly #runtime: RegistryRuntime;

	constructor(state: DoStateLike, env: CloudEnv) {
		this.#state = state;
		this.#env = env;

		this.#runtime = ManagedRuntime.make(
			RegistryEngine.layer.pipe(Layer.provide(sqlLayerOf(state.storage)))
		);
	}

	async alarm(): Promise<void> {
		const swept = await this.#runtime.runPromise(
			Effect.flatMap(RegistryEngine, (registry) =>
				registry.sweepExpired.pipe(Effect.orElseSucceed(() => EMPTY_SWEEP))
			)
		);

		const remaining = await drainPendingPurges(
			this.#runtime,
			this.#env,
			swept.purgedTables
		);

		await this.#state.storage.setAlarm(
			Date.now() + (remaining > 0 ? PURGE_RETRY_MS : REGISTRY_SWEEP_MS)
		);
	}

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		const path = url.pathname;

		if (request.method === "POST" && path === "/internal/claim") {
			return await handleRegistryClaim(
				this.#runtime,
				this.#state,
				this.#env,
				url
			);
		}

		const handled =
			request.method === "POST"
				? await handleRegistryTableOp(this.#runtime, path, url)
				: await handleRegistryRead(this.#runtime, path, url);

		return handled ?? errorResponse("not found", 404);
	}
}

interface BroadcastOptions {
	readonly removed?: ReadonlySet<string>;
	readonly excludeSeat?: string;
}

const isLive = (ws: DoWebSocketLike, excludeSeat: string | undefined) => {
	const att = ws.deserializeAttachment();

	return att !== null && att.seatId !== excludeSeat
		? Option.some(att)
		: Option.none();
};

export class TableDO {
	readonly #state: DoStateLike;
	readonly #env: CloudEnv;
	#runtime: TableRuntime | undefined;
	#logRuntime: LogRuntime | undefined;
	#handle: string | undefined;
	#table: string | undefined;
	#purged = false;

	constructor(state: DoStateLike, env: CloudEnv) {
		this.#state = state;
		this.#env = env;
	}

	#adopt(handle: string | null, table: string | null): void {
		if (handle !== null && handle !== "") {
			this.#handle = handle;
		}

		if (table !== null && table !== "") {
			this.#table = table;
		}
	}

	#remember(url: URL): void {
		this.#adopt(url.searchParams.get("handle"), url.searchParams.get("table"));
	}

	#ensureRuntime(seatHandle?: string, seatTable?: string): TableRuntime {
		this.#adopt(seatHandle ?? null, seatTable ?? null);

		if (this.#runtime !== undefined) {
			return this.#runtime;
		}

		const options: TableEngineOptions = {
			...ifDefined(this.#handle, (handle) => ({ handle })),
			...ifDefined(this.#table, (table) => ({ table })),
		};

		this.#runtime = ManagedRuntime.make(
			tableLayerOf(this.#state.storage, options)
		);

		return this.#runtime;
	}

	#ensureLogRuntime(): LogRuntime {
		if (this.#logRuntime !== undefined) {
			return this.#logRuntime;
		}

		this.#logRuntime = ManagedRuntime.make(logLayerOf(this.#state.storage));

		return this.#logRuntime;
	}

	async #disposeRuntimes(): Promise<void> {
		const runtime = this.#runtime;
		const logRuntime = this.#logRuntime;

		this.#runtime = undefined;
		this.#logRuntime = undefined;

		await Promise.all([
			runtime === undefined ? Promise.resolve() : runtime.dispose(),
			logRuntime === undefined ? Promise.resolve() : logRuntime.dispose(),
		]);
	}

	async #disposeTableRuntime(): Promise<void> {
		const runtime = this.#runtime;
		this.#runtime = undefined;

		if (runtime !== undefined) {
			await runtime.dispose();
		}
	}

	async #restoreSeats(
		runtime: TableRuntime,
		excludeSeat?: string
	): Promise<void> {
		const active = this.#state
			.getWebSockets()
			.flatMap((ws): Array<ActiveSeat> => {
				const att = isLive(ws, excludeSeat);

				return Option.isSome(att)
					? [
							{
								seatId: att.value.seatId,
								actor: att.value.actor,
								role: att.value.role,
								fingerprint: att.value.fingerprint,
								bucket: att.value.bucket,
								admitted: att.value.admitted,
							},
						]
					: [];
			});

		await runtime.runPromise(
			Effect.flatMap(TableEngine, (engine) => engine.syncSeats(active))
		);
	}

	async #broadcastSnapshots(
		runtime: TableRuntime,
		options: BroadcastOptions = {}
	): Promise<void> {
		const removed = options.removed ?? new Set<string>();

		const currentState = await runtime.runPromise(
			Effect.flatMap(TableEngine, (engine) => engine.state)
		);

		const outcomes = await Promise.all(
			this.#state.getWebSockets().map(async (ws): Promise<number> => {
				const live = isLive(ws, options.excludeSeat);

				if (Option.isNone(live)) {
					return 0;
				}

				const att = live.value;

				if (att.role !== "gm" && removed.has(att.actor)) {
					await kickSocket(ws, "You were removed from the table.");

					return 0;
				}

				const nowAdmitted =
					att.role === "gm" || isMember(currentState, att.actor);

				if (nowAdmitted !== att.admitted) {
					ws.serializeAttachment({ ...att, admitted: nowAdmitted });
				}

				if (!nowAdmitted) {
					return 0;
				}

				const snapshot = await runtime.runPromise(
					Effect.flatMap(TableEngine, (engine) =>
						engine.projectSnapshot(att.role, att.actor)
					)
				);

				await sendSocketFrame(ws, SnapshotFrame.make({ snapshot }));

				return 1;
			})
		);

		const seatedCount = outcomes.reduce((sum, count) => sum + count, 0);
		const meta = await metaOf(runtime);

		if (meta.handle !== SANDBOX_HANDLE) {
			const registry = stubByName(this.#env.REGISTRY_DO, REGISTRY_OBJECT_NAME);

			this.#state.waitUntil(
				registry
					.fetch(
						registryUrl("seated", {
							handle: meta.handle,
							table: meta.table,
							count: String(seatedCount),
						}),
						{ method: "POST" }
					)
					.then(Function.constVoid)
					.catch(Function.constVoid)
			);
		}
	}

	async #notifyMembership(
		runtime: TableRuntime,
		admitted: ReadonlyArray<string>,
		removed: ReadonlySet<string>
	): Promise<void> {
		const meta = await metaOf(runtime);

		if (meta.handle === SANDBOX_HANDLE) {
			return;
		}

		const registry = stubByName(this.#env.REGISTRY_DO, REGISTRY_OBJECT_NAME);

		const changes = [
			...admitted.map((member) => ({ member, action: "add" })),
			...[...removed].map((member) => ({ member, action: "remove" })),
		];

		for (const change of changes) {
			this.#state.waitUntil(
				registry
					.fetch(
						registryUrl("known-actor", {
							handle: meta.handle,
							table: meta.table,
							actor: change.member,
							action: change.action,
						}),
						{ method: "POST" }
					)
					.then(Function.constVoid)
					.catch(Function.constVoid)
			);
		}
	}

	async #scheduleSnapshot(runtime: TableRuntime): Promise<void> {
		const meta = await metaOf(runtime);

		if (meta.handle === SANDBOX_HANDLE) {
			return;
		}

		const scheduled = await this.#state.storage.getAlarm();

		if (scheduled === null) {
			await this.#state.storage.setAlarm(Date.now() + SNAPSHOT_INTERVAL_MS);
		}
	}

	async #afterMutation(
		runtime: TableRuntime,
		events: ReadonlyArray<TableEvent>
	): Promise<ReadonlySet<string>> {
		const { admitted, removed } = membershipOf(events);

		await this.#notifyMembership(runtime, admitted, removed);
		await this.#scheduleSnapshot(runtime);

		return removed;
	}

	async #kickAll(reason: string): Promise<void> {
		await Promise.all(
			this.#state.getWebSockets().map(async (ws) => {
				await kickSocket(ws, reason);
			})
		);
	}

	async #wipeTableState(): Promise<Option.Option<string>> {
		await this.#disposeTableRuntime();

		const cleared = await this.#ensureLogRuntime().runPromise(
			Effect.flatMap(DoLog, (log) => Effect.result(log.clear(DROP_TABLE_STATE)))
		);

		await this.#state.storage.deleteAlarm();

		return Result.isFailure(cleared)
			? Option.some(cleared.failure.message)
			: Option.none();
	}

	async #purge(reason: string): Promise<Option.Option<string>> {
		await this.#kickAll(reason);

		const wiped = await this.#wipeTableState();

		await this.#disposeRuntimes();

		if (this.#state.storage.deleteAll !== undefined) {
			await this.#state.storage.deleteAll();
		}

		return wiped;
	}

	async #writeSnapshot(stored: StoredMeta): Promise<void> {
		const { handle, table } = stored;

		if (
			handle === undefined ||
			table === undefined ||
			handle === SANDBOX_HANDLE
		) {
			return;
		}

		const jsonl = await this.#ensureLogRuntime().runPromise(
			Effect.flatMap(DoLog, (log) =>
				log.exportJsonl.pipe(Effect.orElseSucceed(() => ""))
			)
		);

		if (jsonl !== "") {
			await this.#env.CAMPAIGNS.put(r2SnapshotKey(handle, table), jsonl);
		}
	}

	async alarm(): Promise<void> {
		const stored = await readStoredMeta(this.#state.storage);
		const handle = stored.handle ?? this.#handle;

		if (handle !== SANDBOX_HANDLE) {
			await this.#writeSnapshot(stored);

			return;
		}

		const expiresAt = stored.sandboxExpiresAt;

		if (expiresAt !== undefined && Date.now() < expiresAt) {
			await this.#state.storage.setAlarm(expiresAt);

			return;
		}

		this.#purged = true;
		await this.#purge("This sandbox table reached its 20-minute limit.");
	}

	async #turnAway(actor: string): Promise<void> {
		await Promise.all(
			this.#state.getWebSockets().map(async (ws) => {
				const att = ws.deserializeAttachment();

				if (att === null || att.role === "gm" || att.actor !== actor) {
					return;
				}

				await sendSocketFrame(
					ws,
					KnockStatusMessage.make({
						status: TurnedKnockStatus.make({
							text: "The GM turned you away.",
						}),
					})
				);

				closeSocket(ws, 1000, "turned away");
			})
		);
	}

	async #handleHello(
		ws: DoWebSocketLike,
		runtime: TableRuntime,
		att: SeatAttachment,
		helloInvite: string | undefined
	): Promise<void> {
		const invite = att.invite ?? helloInvite;

		const currentState = await runtime.runPromise(
			Effect.flatMap(TableEngine, (engine) => engine.state)
		);

		const meta = await metaOf(runtime);
		const admitted = att.role === "gm" || isMember(currentState, att.actor);

		const invited =
			invite !== undefined &&
			currentState.core.members[att.actor] !== "out" &&
			(await runtime.runPromise(
				Effect.flatMap(TableEngine, (engine) =>
					engine.holdsInvite(invite).pipe(Effect.orElseSucceed(() => false))
				)
			));

		ws.serializeAttachment({
			...att,
			admitted,
			...ifDefined(invite, (value) => ({ invite: value })),
		});

		await runtime.runPromise(
			Effect.flatMap(TableEngine, (engine) =>
				engine.registerSeat({
					seatId: att.seatId,
					actor: att.actor,
					role: att.role,
					fingerprint: att.fingerprint,
					bucket: att.bucket,
					admitted,
				})
			)
		);

		const snapshot = admitted
			? await runtime.runPromise(
					Effect.flatMap(TableEngine, (engine) =>
						engine.projectSnapshot(att.role, att.actor)
					)
				)
			: undefined;

		await sendSocketFrame(
			ws,
			WelcomeFrame.make({
				room: meta.table,
				ruleset: meta.ruleset,
				role: att.role,
				admitted,
				invited,
				...ifDefined(snapshot, (value) => ({ snapshot: value })),
			})
		);

		if (admitted) {
			await this.#broadcastSnapshots(runtime);
		}
	}

	async #handleKnock(
		ws: DoWebSocketLike,
		runtime: TableRuntime,
		att: SeatAttachment,
		id: string,
		name: string
	): Promise<void> {
		const outcome = await runtime.runPromise(
			Effect.flatMap(TableEngine, (engine) =>
				engine.handleKnock({
					actor: att.actor,
					fingerprint: att.fingerprint,
					bucket: att.bucket,
					name,
					...ifDefined(att.invite, (invite) => ({ invite })),
				})
			)
		);

		if (outcome.kind !== "admitted" && outcome.inviteCleared === true) {
			ws.serializeAttachment(withoutInvite(att));
		}

		if (outcome.kind === "error") {
			await sendSocketFrame(
				ws,
				ReplyFrame.make({ id, error: outcome.message })
			);

			return;
		}

		if (outcome.kind === "admitted") {
			ws.serializeAttachment({ ...att, admitted: true });
			await sendSocketFrame(ws, ReplyFrame.make({ id }));
			await this.#notifyMembership(runtime, [att.actor], new Set());
			await this.#scheduleSnapshot(runtime);
			await this.#broadcastSnapshots(runtime);

			return;
		}

		await sendSocketFrame(ws, ReplyFrame.make({ id }));
		await sendSocketFrame(
			ws,
			KnockStatusMessage.make({ status: outcome.status })
		);
		await this.#broadcastSnapshots(runtime);
	}

	async #handleSubmit(
		ws: DoWebSocketLike,
		runtime: TableRuntime,
		att: SeatAttachment,
		id: string,
		line: string,
		surface: "seat" | "exec"
	): Promise<void> {
		const reply = await runtime.runPromise(
			Effect.flatMap(TableEngine, (engine) =>
				engine.handleLine(att.role, att.actor, line, surface)
			)
		);

		if (reply.kind === "done") {
			const removed = await this.#afterMutation(runtime, reply.events);

			await sendSocketFrame(
				ws,
				ReplyFrame.make({ id, lines: [...reply.lines] })
			);
			await this.#broadcastSnapshots(runtime, { removed });

			return;
		}

		if (reply.kind === "message") {
			await sendSocketFrame(ws, ReplyFrame.make({ id, text: reply.text }));

			if (reply.turnedActor !== undefined) {
				await this.#turnAway(reply.turnedActor);
				await this.#broadcastSnapshots(runtime);
			}

			return;
		}

		if (reply.kind === "refusal") {
			await sendSocketFrame(ws, ReplyFrame.make({ id, error: reply.text }));

			return;
		}

		await sendSocketFrame(ws, ReplyFrame.make({ id }));
	}

	async #dispatchFrame(
		ws: DoWebSocketLike,
		runtime: TableRuntime,
		att: SeatAttachment,
		frame: ClientFrame
	): Promise<void> {
		const seated = att.role === "gm" || att.admitted;

		await Match.value(frame).pipe(
			Match.tagsExhaustive({
				Ping: async (ping) => {
					await sendSocketFrame(ws, PongFrame.make({ at: ping.at }));
				},
				Hello: async (hello) => {
					await this.#handleHello(ws, runtime, att, hello.invite);
				},
				Knock: async (knock) => {
					await this.#handleKnock(ws, runtime, att, knock.id, knock.name);
				},
				Submit: async (submit) => {
					if (!seated) {
						await sendSocketFrame(
							ws,
							ReplyFrame.make({ id: submit.id, error: KNOCK_FIRST })
						);

						return;
					}

					await this.#handleSubmit(
						ws,
						runtime,
						att,
						submit.id,
						submit.line,
						submit.surface
					);
				},
				Complete: async (complete) => {
					const items = seated
						? await runtime.runPromise(
								Effect.flatMap(TableEngine, (engine) =>
									engine.complete(att.role, att.actor, complete.line)
								)
							)
						: [];

					await sendSocketFrame(
						ws,
						CompletionsFrame.make({ id: complete.id, items: [...items] })
					);
				},
				Actions: async (actions) => {
					const items = seated
						? await runtime.runPromise(
								Effect.flatMap(TableEngine, (engine) =>
									engine.actions(att.role, att.actor, actions.tokenId)
								)
							)
						: undefined;

					await sendSocketFrame(
						ws,
						TokenActionsFrame.make({
							id: actions.id,
							...ifDefined(items, (list) => ({ items: [...list] })),
						})
					);
				},
				Debug: async (debug) => {
					if (!seated) {
						await sendSocketFrame(
							ws,
							ReplyFrame.make({ id: debug.id, error: KNOCK_FIRST })
						);

						return;
					}

					const text = await runtime.runPromise(
						Effect.flatMap(TableEngine, (engine) => engine.debug(att.role))
					);

					await sendSocketFrame(ws, ReplyFrame.make({ id: debug.id, text }));
				},
				Reload: async (reload) => {
					if (!seated) {
						await sendSocketFrame(
							ws,
							ReplyFrame.make({ id: reload.id, error: KNOCK_FIRST })
						);

						return;
					}

					await sendSocketFrame(ws, ReplyFrame.make({ id: reload.id }));
					await this.#broadcastSnapshots(runtime);
				},
			})
		);
	}

	async webSocketMessage(
		ws: DoWebSocketLike,
		message: string | ArrayBuffer
	): Promise<void> {
		if (!Predicate.isString(message)) {
			return;
		}

		const decoded = await Effect.runPromise(
			Effect.result(decodeClientFrame(message))
		);

		if (Result.isFailure(decoded)) {
			return;
		}

		const frame = decoded.success;

		if (Predicate.isTagged(frame, "Ping")) {
			await sendSocketFrame(ws, PongFrame.make({ at: frame.at }));

			return;
		}

		const att = ws.deserializeAttachment();

		if (att === null) {
			return;
		}

		const runtime = this.#ensureRuntime(att.handle, att.table);
		await this.#restoreSeats(runtime);
		await this.#dispatchFrame(ws, runtime, att, frame);
	}

	async #releaseSeat(ws: DoWebSocketLike): Promise<void> {
		const att = ws.deserializeAttachment();

		if (att === null || this.#purged) {
			return;
		}

		const runtime = this.#ensureRuntime(att.handle, att.table);

		const stillSeated = this.#state.getWebSockets().some((other) => {
			const live = isLive(other, att.seatId);

			return Option.isSome(live) && live.value.actor === att.actor;
		});

		await this.#restoreSeats(runtime, att.seatId);

		if (!stillSeated && att.role !== "gm") {
			await runtime.runPromise(
				Effect.flatMap(TableEngine, (engine) =>
					engine.removeKnock(att.actor).pipe(Effect.orElseSucceed(() => false))
				)
			);
		}

		await this.#broadcastSnapshots(runtime, { excludeSeat: att.seatId });
	}

	async webSocketClose(ws: DoWebSocketLike): Promise<void> {
		await this.#releaseSeat(ws);
	}

	async webSocketError(ws: DoWebSocketLike): Promise<void> {
		await this.#releaseSeat(ws);
	}

	async #handlePush(request: Request): Promise<Response> {
		const parsed = await Effect.runPromise(
			Effect.result(decodePushRequest(await request.text()))
		);

		if (Result.isFailure(parsed)) {
			return errorResponse(parsed.failure.message, 400);
		}

		this.#purged = false;

		const payload: PushRequest = parsed.success;
		const logJsonl = payload.logJsonl ?? "";
		let importedEvents = 0;

		if (logJsonl.trim() !== "") {
			const imported = await importVerified(this.#ensureRuntime(), logJsonl);

			if (Result.isFailure(imported)) {
				return errorResponse(imported.failure.message, 409);
			}

			importedEvents = imported.success;
			await this.#disposeTableRuntime();
		}

		const liveRuntime = this.#ensureRuntime();

		const updated = await liveRuntime.runPromise(
			Effect.flatMap(TableEngine, (engine) =>
				Effect.result(
					engine.updateContent({
						compiled: payload.compiled,
						...ifDefined(payload.lobby, (value) => ({ lobby: value })),
					})
				)
			)
		);

		if (Result.isFailure(updated)) {
			return errorResponse(updated.failure.message, 500);
		}

		const state = await liveRuntime.runPromise(
			Effect.flatMap(TableEngine, (engine) => engine.state)
		);

		await this.#scheduleSnapshot(liveRuntime);
		await this.#restoreSeats(liveRuntime);
		await this.#broadcastSnapshots(liveRuntime);

		return jsonResponse({
			seq: state.seq,
			importedEvents,
			ruleset: payload.compiled.ruleset,
			problems: [...payload.compiled.problems],
		});
	}

	async #handleWsUpgrade(request: Request, url: URL): Promise<Response> {
		if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
			return errorResponse("expected websocket upgrade", 426);
		}

		if (this.#handle === SANDBOX_HANDLE) {
			const stored = await readStoredMeta(this.#state.storage);

			if (
				stored.handle !== SANDBOX_HANDLE ||
				stored.sandboxExpiresAt === undefined ||
				Date.now() >= stored.sandboxExpiresAt
			) {
				return errorResponse("sandbox expired or not initialized", 410);
			}
		}

		const role = roleParam(url);
		const actor = url.searchParams.get("actor") ?? "guest:anon";
		const fingerprint = url.searchParams.get("fingerprint") ?? actor;
		const bucket = url.searchParams.get("bucket") ?? "unknown";
		const invite = url.searchParams.get("invite") ?? undefined;
		const seatId = crypto.randomUUID();
		const [client, server] = new WebSocketPair();

		this.#state.acceptWebSocket(server, [`role:${role}`, `actor:${actor}`]);
		server.serializeAttachment({
			seatId,
			handle: searchParam(url, "handle"),
			table: searchParam(url, "table"),
			actor,
			role,
			fingerprint,
			bucket,
			admitted: role === "gm",
			...ifDefined(invite, (value) => ({ invite: value })),
		});

		return new Response(null, { status: 101, webSocket: client });
	}

	async #handleSandboxInit(request: Request): Promise<Response> {
		if (this.#handle !== SANDBOX_HANDLE || !isSandboxId(this.#table ?? "")) {
			return errorResponse("invalid sandbox id", 400);
		}

		const parsed = await Effect.runPromise(
			Effect.result(decodePushRequest(await request.text()))
		);

		if (Result.isFailure(parsed)) {
			return errorResponse(parsed.failure.message, 400);
		}

		this.#purged = false;

		const expiresAt = Date.now() + SANDBOX_TTL_MS;

		const updated = await this.#ensureRuntime().runPromise(
			Effect.flatMap(TableEngine, (engine) =>
				Effect.result(
					engine.updateContent({
						compiled: parsed.success.compiled,
						lobby: false,
						sandboxExpiresAt: expiresAt,
					})
				)
			)
		);

		if (Result.isFailure(updated)) {
			return errorResponse(updated.failure.message, 500);
		}

		await this.#state.storage.setAlarm(expiresAt);

		return jsonResponse({ ok: true, expiresAt });
	}

	async #handleStatus(): Promise<Response> {
		const runtime = this.#ensureRuntime();
		await this.#restoreSeats(runtime);

		const info = await runtime.runPromise(
			Effect.flatMap(TableEngine, (engine) =>
				Effect.all(
					{
						meta: engine.meta,
						state: engine.state,
						seats: engine.seats,
						knocks: engine.pendingKnocks,
					},
					{ concurrency: 1 }
				)
			)
		);

		const status: TableStatus = {
			handle: info.meta.handle,
			table: info.meta.table,
			ruleset: info.meta.ruleset,
			seq: info.state.seq,
			seated: info.seats.filter((seat) => seat.admitted).length,
			knocks: info.knocks.length,
			lobby: info.meta.lobby,
			hasContent: info.meta.hasContent,
		};

		return jsonResponse(status);
	}

	async #handleLog(): Promise<Response> {
		const log = await this.#ensureLogRuntime().runPromise(
			Effect.flatMap(DoLog, (doLog) => Effect.result(doLog.exportJsonl))
		);

		return Result.isFailure(log)
			? errorResponse(log.failure.message, 500)
			: textResponse(log.success);
	}

	async #handleMcp(request: Request, url: URL): Promise<Response> {
		const role = roleParam(url);
		const runtime = this.#ensureRuntime();
		const actor = url.searchParams.get("actor") ?? "guest:anon";
		const rawBody = await request.text();

		await this.#restoreSeats(runtime);

		const outcome = await runtime.runPromise(
			handleMcpRequest(role, actor, rawBody)
		);

		if (outcome.turnedActor !== undefined) {
			await this.#turnAway(outcome.turnedActor);
		}

		if (outcome.mutated) {
			const removed = await this.#afterMutation(runtime, outcome.events);
			await this.#broadcastSnapshots(runtime, { removed });
		}

		return outcome.response === undefined
			? new Response(null, { status: 202 })
			: jsonResponse(JSON.stringify(outcome.response));
	}

	async #handleReset(): Promise<Response> {
		this.#purged = true;
		await this.#kickAll("The GM reset this table.");

		const wiped = await this.#wipeTableState();

		if (Option.isSome(wiped)) {
			return errorResponse(wiped.value, 500);
		}

		if (this.#handle !== undefined && this.#table !== undefined) {
			await this.#env.CAMPAIGNS.delete(
				r2SnapshotKey(this.#handle, this.#table)
			);
		}

		return jsonResponse({ ok: true });
	}

	async #handlePurge(): Promise<Response> {
		this.#purged = true;
		const wiped = await this.#purge("This table was removed.");

		return Option.isSome(wiped)
			? errorResponse(wiped.value, 500)
			: jsonResponse({ ok: true });
	}

	async #route(request: Request, url: URL): Promise<Response> {
		const route = `${request.method} ${url.pathname}`;

		if (url.pathname === "/internal/ws") {
			return await this.#handleWsUpgrade(request, url);
		}

		return await Match.value(route).pipe(
			Match.when(
				"POST /internal/push",
				async () => await this.#handlePush(request)
			),
			Match.when(
				"POST /internal/sandbox-init",
				async () => await this.#handleSandboxInit(request)
			),
			Match.when("GET /internal/log", async () => await this.#handleLog()),
			Match.when(
				"GET /internal/status",
				async () => await this.#handleStatus()
			),
			Match.when(
				"POST /internal/mcp",
				async () => await this.#handleMcp(request, url)
			),
			Match.when("POST /internal/snapshot", async () => {
				await this.#writeSnapshot(await readStoredMeta(this.#state.storage));

				return jsonResponse({ ok: true });
			}),
			Match.when("POST /internal/reset", async () => await this.#handleReset()),
			Match.when("POST /internal/purge", async () => await this.#handlePurge()),
			Match.orElse(
				async () => await Promise.resolve(errorResponse("not found", 404))
			)
		);
	}

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		this.#remember(url);

		return await Effect.runPromise(
			Effect.tryPromise({
				try: async () => await this.#route(request, url),
				catch: causeMessage,
			}).pipe(
				Effect.catch((error) =>
					Effect.succeed(errorResponse(`table runtime failed: ${error}`, 500))
				)
			)
		);
	}
}

export class SeatContainerDO {
	readonly #state: DoStateLike;
	readonly #env: CloudEnv;
	readonly #dial: SeatDialPolicy;

	constructor(
		state: DoStateLike,
		env: CloudEnv,
		dial: SeatDialPolicy = SEAT_DIAL_POLICY
	) {
		this.#state = state;
		this.#env = env;
		this.#dial = dial;
	}

	#startContainer(): Result.Result<DoContainerLike, string> {
		const { container } = this.#state;

		if (container === undefined) {
			return Result.fail("container binding unavailable");
		}

		const containerEnv = seatContainerEnv(this.#env);

		if (Option.isNone(containerEnv)) {
			return Result.fail(
				"seat container needs EDGE_PUBLIC_URL, INTERNAL_SECRET, and SEAT_HOST_KEY"
			);
		}

		if (container.running) {
			return Result.succeed(container);
		}

		try {
			container.start({
				...ifDefined(container.images?.[SEAT_CONTAINER_IMAGE], (image) => ({
					image,
				})),
				enableInternet: true,
				env: containerEnv.value,
			});
		} catch (error) {
			return Result.fail(
				`seat container failed to start: ${causeMessage(error)}`
			);
		}

		return Result.succeed(container);
	}

	async proxySsh(socket: TcpSocketLike, remoteAddress?: string): Promise<void> {
		const started = this.#startContainer();

		if (Result.isFailure(started)) {
			await socket.close();

			return;
		}

		const upstream = await dialSeat(
			started.success.getTcpPort(SEAT_CONTAINER_PORT),
			this.#dial
		);

		if (Option.isNone(upstream)) {
			await socket.close();

			return;
		}

		if (!(await writeProxyHeader(upstream.value, remoteAddress))) {
			await Promise.allSettled([
				socket.close().catch(Function.constVoid),
				upstream.value.close().catch(Function.constVoid),
			]);

			return;
		}

		await pipeBidirectional(socket, upstream.value);
	}

	async fetch(request: Request): Promise<Response> {
		const started = this.#startContainer();

		if (Result.isFailure(started)) {
			return errorResponse(started.failure, 503);
		}

		return await started.success.getTcpPort(SEAT_CONTAINER_PORT).fetch(request);
	}
}

const joinChunks = (
	chunks: ReadonlyArray<Uint8Array>,
	total: number
): Uint8Array => {
	const joined = new Uint8Array(total);
	let offset = 0;

	for (const chunk of chunks) {
		joined.set(chunk, offset);
		offset += chunk.byteLength;
	}

	return joined;
};

interface ChunkReader {
	readonly read: () => Promise<
		| { readonly done: true; readonly value?: undefined }
		| { readonly done: false; readonly value: Uint8Array }
	>;
	readonly cancel: () => Promise<void>;
}

const readCapped = async (
	reader: ChunkReader,
	maxBytes: number,
	chunks: Array<Uint8Array>,
	total: number
): Promise<Option.Option<Uint8Array>> => {
	const next = await reader.read();

	if (next.done) {
		return Option.some(joinChunks(chunks, total));
	}

	const size = total + next.value.byteLength;

	if (size > maxBytes) {
		await reader.cancel().catch(Function.constVoid);

		return Option.none();
	}

	chunks.push(next.value);

	return await readCapped(reader, maxBytes, chunks, size);
};

const readBodyCapped = async (
	request: Request,
	maxBytes: number
): Promise<Option.Option<Uint8Array>> => {
	if (request.method === "GET" || request.method === "HEAD") {
		return Option.some(new Uint8Array());
	}

	const declared = Number(request.headers.get("content-length") ?? "");

	if (Number.isFinite(declared) && declared > maxBytes) {
		return Option.none();
	}

	const { body } = request;

	if (body === null) {
		return Option.some(new Uint8Array());
	}

	return await readCapped(body.getReader(), maxBytes, [], 0);
};

const tooLarge = (): Response =>
	errorResponse("request body is too large", 413);

const verifySignedHttp = async (
	request: Request,
	env: CloudEnv,
	bodyBytes: Uint8Array
): Promise<Result.Result<VerifiedRequest, Response>> => {
	const url = new URL(request.url);

	const verified = await Effect.runPromise(
		Effect.result(
			verifyRequest({
				headers: request.headers,
				method: request.method,
				host: url.host,
				expectedHost: url.host,
				pathAndQuery: `${url.pathname}${url.search}`,
				body: bodyBytes,
				requireNonce: true,
			})
		)
	);

	if (Result.isFailure(verified)) {
		return Result.fail(errorResponse(verified.failure.message, 401));
	}

	const { fingerprint, nonce } = verified.success;

	if (nonce === undefined) {
		return Result.fail(errorResponse("missing auth nonce", 401));
	}

	const fresh = await consumeNonce(env, fingerprint, nonce);

	return fresh
		? Result.succeed(verified.success)
		: Result.fail(errorResponse("replayed request nonce", 401));
};

const staleFileKeys = async (
	env: CloudEnv,
	handle: string,
	table: string,
	request: PushRequest
): Promise<ReadonlyArray<string>> => {
	if (request.deletePaths !== undefined) {
		return request.deletePaths.map((rel) => r2FileKey(handle, table, rel));
	}

	const prefix = `${r2TablePrefix(handle, table)}files/`;
	const kept = new Set(request.files.map((file) => file.path));
	const existing = await collectPageObjects(env, prefix, undefined, []);

	return existing.flatMap((obj) =>
		kept.has(obj.key.slice(prefix.length)) ? [] : [obj.key]
	);
};

const handleEdgePush = async (
	env: CloudEnv,
	handle: string,
	table: string,
	query: string,
	bodyText: string
): Promise<Response> => {
	const parsed = await Effect.runPromise(
		Effect.result(decodePushRequest(bodyText))
	);

	if (Result.isFailure(parsed)) {
		return errorResponse(parsed.failure.message, 400);
	}

	const deletePaths = parsed.success.deletePaths ?? [];

	const invalidPath = [
		...parsed.success.files.map((file) => file.path),
		...deletePaths,
	].find((filePath) => !safeRelativePath(filePath));

	if (invalidPath !== undefined) {
		return errorResponse(`invalid file path: ${invalidPath}`, 400);
	}

	const doStub = stubByName(env.TABLE_DO, tableDoName(handle, table));

	const doRes = await doStub.fetch(`${TABLE_BASE}/push?${query}`, {
		method: "POST",
		body: bodyText,
	});

	if (!doRes.ok) {
		return doRes;
	}

	const doDecoded = await Effect.runPromise(
		decodePushDoResult(await doRes.text()).pipe(Effect.option)
	);

	await Promise.all(
		parsed.success.files.map(async (file) => {
			await env.CAMPAIGNS.put(
				r2FileKey(handle, table, file.path),
				file.content
			);
		})
	);

	const staleKeys = await staleFileKeys(env, handle, table, parsed.success);

	await deleteR2Keys(env, staleKeys);

	const registry = stubByName(env.REGISTRY_DO, REGISTRY_OBJECT_NAME);

	const regRes = await registry.fetch(
		registryUrl("register-table", {
			handle,
			table,
			ruleset: parsed.success.compiled.ruleset,
			lobby: parsed.success.lobby === false ? "0" : "1",
		}),
		{ method: "POST" }
	);

	if (!regRes.ok) {
		return errorResponse("failed to register table", 502);
	}

	const reply: PushResponse = {
		handle,
		table,
		ruleset: parsed.success.compiled.ruleset,
		stored: parsed.success.files.length,
		deleted: staleKeys.length,
		seq: Option.isSome(doDecoded) ? doDecoded.value.seq : 0,
		importedEvents: Option.isSome(doDecoded)
			? doDecoded.value.importedEvents
			: 0,
		problems: [...parsed.success.compiled.problems],
	};

	return jsonResponse(reply);
};

const handleEdgePull = async (
	env: CloudEnv,
	handle: string,
	table: string,
	query: string
): Promise<Response> => {
	const doStub = stubByName(env.TABLE_DO, tableDoName(handle, table));
	const logRes = await doStub.fetch(`${TABLE_BASE}/log?${query}`);

	if (!logRes.ok) {
		return logRes;
	}

	const statusRes = await doStub.fetch(`${TABLE_BASE}/status?${query}`);

	const statusDecoded = await Effect.runPromise(
		decodeStatusSummary(await statusRes.text()).pipe(Effect.option)
	);

	const logJsonl = await logRes.text();
	const files = await listR2Files(env, handle, table);

	const reply: PullResponse = {
		handle,
		table,
		ruleset: Option.isSome(statusDecoded)
			? statusDecoded.value.ruleset
			: "draw-steel",
		seq: Option.isSome(statusDecoded) ? statusDecoded.value.seq : 0,
		logJsonl,
		files: [...files],
	};

	return jsonResponse(reply);
};

const handleEdgeTableApi = async (
	request: Request,
	env: CloudEnv,
	ctx: WorkerExecutionCtxLike,
	handle: string,
	table: string,
	action: string
): Promise<Response> => {
	if (!isHandle(handle) || !isTableName(table)) {
		return errorResponse("invalid handle or table name", 400);
	}

	const body = await readBodyCapped(
		request,
		action === "push" ? MAX_CONTENT_BYTES : MAX_CONTROL_BYTES
	);

	if (Option.isNone(body)) {
		return tooLarge();
	}

	const bodyBytes = body.value;
	const auth = await verifySignedHttp(request, env, bodyBytes);

	if (Result.isFailure(auth)) {
		return auth.failure;
	}

	const owns = await isOwnerOf(env, handle, auth.success.fingerprint);

	if (!owns) {
		return errorResponse(
			`your SSH key does not hold the handle ${handle}; claim it first with supervillain cloud claim ${handle}`,
			403
		);
	}

	touchHandle(env, ctx, handle);

	if (
		action !== "push" &&
		action !== "reset" &&
		!(await tableExists(env, handle, table))
	) {
		return errorResponse("table not found", 404);
	}

	const query = tableQuery(handle, table);
	const doStub = stubByName(env.TABLE_DO, tableDoName(handle, table));
	const route = `${request.method} ${action}`;

	return await Match.value(route).pipe(
		Match.when(
			"PUT push",
			async () =>
				await handleEdgePush(
					env,
					handle,
					table,
					query,
					textDecoder.decode(bodyBytes)
				)
		),
		Match.when(
			"GET pull",
			async () => await handleEdgePull(env, handle, table, query)
		),
		Match.when(
			"GET log",
			async () => await doStub.fetch(`${TABLE_BASE}/log?${query}`)
		),
		Match.when(
			"GET status",
			async () => await doStub.fetch(`${TABLE_BASE}/status?${query}`)
		),
		Match.when(
			"POST snapshot",
			async () =>
				await doStub.fetch(`${TABLE_BASE}/snapshot?${query}`, {
					method: "POST",
				})
		),
		Match.when(
			"POST reset",
			async () =>
				await doStub.fetch(`${TABLE_BASE}/reset?${query}`, { method: "POST" })
		),
		Match.orElse(
			async () =>
				await Promise.resolve(errorResponse("method not allowed", 405))
		)
	);
};

const validTableAddress = (handle: string, table: string): boolean =>
	handle === SANDBOX_HANDLE
		? isSandboxId(table)
		: isHandle(handle) && isTableName(table);

const handleEdgeWs = async (
	request: Request,
	env: CloudEnv,
	ctx: WorkerExecutionCtxLike,
	url: URL,
	handle: string,
	table: string
): Promise<Response> => {
	const denial = await internalDenial(request, env);

	if (Option.isSome(denial)) {
		return denial.value;
	}

	if (!validTableAddress(handle, table)) {
		return errorResponse("invalid handle or table name", 400);
	}

	const isSandbox = handle === SANDBOX_HANDLE;

	if (!isSandbox && !(await tableExists(env, handle, table))) {
		return errorResponse("table not found", 404);
	}

	const actor = url.searchParams.get("actor") ?? "guest:anon";
	const fingerprint = url.searchParams.get("fingerprint") ?? actor;
	const bucket = url.searchParams.get("bucket") ?? "unknown";
	const invite = url.searchParams.get("invite");

	const owner =
		isSandbox ||
		(actor.startsWith("key:") && (await isOwnerOf(env, handle, fingerprint)));

	if (owner && !isSandbox) {
		touchHandle(env, ctx, handle);
	}

	const role: SeatRole = owner ? "gm" : "player";

	const objectName = isSandbox
		? sandboxDoName(table)
		: tableDoName(handle, table);

	const doStub = stubByName(env.TABLE_DO, objectName);

	const params = new URLSearchParams({
		handle,
		table,
		role,
		actor,
		fingerprint,
		bucket,
	});

	if (invite !== null && invite !== "") {
		params.set("invite", invite);
	}

	return await doStub.fetch(`${TABLE_BASE}/ws?${params.toString()}`, request);
};

const handleEdgeMcp = async (
	request: Request,
	env: CloudEnv,
	ctx: WorkerExecutionCtxLike,
	handle: string,
	table: string
): Promise<Response> => {
	if (!isHandle(handle) || !isTableName(table)) {
		return errorResponse("invalid handle or table name", 400);
	}

	const body = await readBodyCapped(request, MAX_MCP_BYTES);

	if (Option.isNone(body)) {
		return tooLarge();
	}

	const bodyBytes = body.value;
	const auth = await verifySignedHttp(request, env, bodyBytes);

	if (Result.isFailure(auth)) {
		return auth.failure;
	}

	if (!(await tableExists(env, handle, table))) {
		return errorResponse("table not found", 404);
	}

	const owner = await isOwnerOf(env, handle, auth.success.fingerprint);

	if (owner) {
		touchHandle(env, ctx, handle);
	}

	const params = new URLSearchParams({
		handle,
		table,
		role: owner ? "gm" : "player",
		actor: auth.success.actor,
	});

	const doStub = stubByName(env.TABLE_DO, tableDoName(handle, table));

	return await doStub.fetch(`${TABLE_BASE}/mcp?${params.toString()}`, {
		method: "POST",
		body: textDecoder.decode(bodyBytes),
	});
};

const handleEdgeClaim = async (
	request: Request,
	env: CloudEnv,
	handle: string
): Promise<Response> => {
	const body = await readBodyCapped(request, MAX_CONTROL_BYTES);

	if (Option.isNone(body)) {
		return tooLarge();
	}

	const auth = await verifySignedHttp(request, env, body.value);

	if (Result.isFailure(auth)) {
		return auth.failure;
	}

	const registry = stubByName(env.REGISTRY_DO, REGISTRY_OBJECT_NAME);

	return await registry.fetch(
		registryUrl("claim", {
			handle,
			fingerprint: auth.success.fingerprint,
			bucket: request.headers.get("cf-connecting-ip") ?? "unknown",
		}),
		{ method: "POST" }
	);
};

const handleEdgeLobby = async (
	request: Request,
	env: CloudEnv,
	url: URL
): Promise<Response> => {
	const registry = stubByName(env.REGISTRY_DO, REGISTRY_OBJECT_NAME);

	if ((await internalAuth(request, env)) === "authorized") {
		const actor = url.searchParams.get("actor") ?? "";

		return await registry.fetch(
			`${REGISTRY_BASE}/lobby?actor=${encodeURIComponent(actor)}`
		);
	}

	const body = await readBodyCapped(request, MAX_CONTROL_BYTES);

	if (Option.isNone(body)) {
		return tooLarge();
	}

	const auth = await verifySignedHttp(request, env, body.value);

	if (Result.isFailure(auth)) {
		return auth.failure;
	}

	return await registry.fetch(
		`${REGISTRY_BASE}/lobby?actor=${encodeURIComponent(auth.success.actor)}`
	);
};

const handleEdgeResolve = async (
	request: Request,
	env: CloudEnv,
	url: URL,
	table: string
): Promise<Response> => {
	const denial = await internalDenial(request, env);

	if (Option.isSome(denial)) {
		return denial.value;
	}

	const actor = url.searchParams.get("actor") ?? "";
	const registry = stubByName(env.REGISTRY_DO, REGISTRY_OBJECT_NAME);

	return await registry.fetch(
		`${REGISTRY_BASE}/resolve?table=${encodeURIComponent(table)}&actor=${encodeURIComponent(actor)}`
	);
};

const handleEdgeSandbox = async (
	request: Request,
	env: CloudEnv
): Promise<Response> => {
	const denial = await internalDenial(request, env);

	if (Option.isSome(denial)) {
		return denial.value;
	}

	const body = await readBodyCapped(request, MAX_CONTENT_BYTES);

	if (Option.isNone(body)) {
		return tooLarge();
	}

	const id = randomSandboxId();
	const doStub = stubByName(env.TABLE_DO, sandboxDoName(id));

	const initRes = await doStub.fetch(
		`${TABLE_BASE}/sandbox-init?${tableQuery(SANDBOX_HANDLE, id)}`,
		{ method: "POST", body: textDecoder.decode(body.value) }
	);

	return initRes.ok
		? jsonResponse({ id, handle: SANDBOX_HANDLE, table: id })
		: initRes;
};

const routeEdgeApi = async (
	request: Request,
	env: CloudEnv,
	ctx: WorkerExecutionCtxLike,
	url: URL
): Promise<Response | undefined> => {
	const { pathname } = url;

	const claimMatch = /^\/api\/handles\/(?<handle>[^/]+)\/claim$/u.exec(
		pathname
	);

	if (request.method === "POST" && claimMatch?.groups?.handle !== undefined) {
		return await handleEdgeClaim(
			request,
			env,
			claimMatch.groups.handle.toLowerCase()
		);
	}

	if (request.method === "GET" && pathname === "/api/lobby/tables") {
		return await handleEdgeLobby(request, env, url);
	}

	const resolveMatch = /^\/api\/resolve\/(?<table>[^/]+)$/u.exec(pathname);

	if (request.method === "GET" && resolveMatch?.groups?.table !== undefined) {
		return await handleEdgeResolve(
			request,
			env,
			url,
			resolveMatch.groups.table.toLowerCase()
		);
	}

	const tableApi =
		/^\/api\/tables\/(?<handle>[^/]+)\/(?<table>[^/]+)\/(?<action>push|pull|log|status|snapshot|reset)$/u.exec(
			pathname
		);

	const { action, handle, table } = tableApi?.groups ?? {};

	if (handle !== undefined && table !== undefined && action !== undefined) {
		return await handleEdgeTableApi(
			request,
			env,
			ctx,
			handle.toLowerCase(),
			table.toLowerCase(),
			action
		);
	}

	if (request.method === "POST" && pathname === "/api/sandbox") {
		return await handleEdgeSandbox(request, env);
	}

	return undefined;
};

const routeEdgeRealtime = async (
	request: Request,
	env: CloudEnv,
	ctx: WorkerExecutionCtxLike,
	url: URL
): Promise<Response | undefined> => {
	const { pathname } = url;

	const mcpMatch = /^\/mcp\/(?<handle>[^/]+)\/(?<table>[^/]+)$/u.exec(pathname);

	if (
		request.method === "POST" &&
		mcpMatch?.groups?.handle !== undefined &&
		mcpMatch.groups.table !== undefined
	) {
		return await handleEdgeMcp(
			request,
			env,
			ctx,
			mcpMatch.groups.handle.toLowerCase(),
			mcpMatch.groups.table.toLowerCase()
		);
	}

	const wsMatch = /^\/ws\/tables\/(?<handle>[^/]+)\/(?<table>[^/]+)$/u.exec(
		pathname
	);

	if (
		wsMatch?.groups?.handle !== undefined &&
		wsMatch.groups.table !== undefined
	) {
		return await handleEdgeWs(
			request,
			env,
			ctx,
			url,
			wsMatch.groups.handle.toLowerCase(),
			wsMatch.groups.table.toLowerCase()
		);
	}

	return undefined;
};

const workerHandler = {
	async connect(
		socket: TcpSocketLike,
		env: CloudEnv,
		_ctx: WorkerExecutionCtxLike
	): Promise<void> {
		const opened = await Effect.runPromise(
			Effect.tryPromise({
				try: async () => await socket.opened,
				catch: causeMessage,
			}).pipe(Effect.option)
		);

		const shard = env.SEAT_REGION ?? "default";
		const stub = stubByName(env.SEAT_CONTAINER_DO, `seat-pool:${shard}`);

		if (Option.isSome(opened) && stub.proxySsh !== undefined) {
			await stub.proxySsh(socket, opened.value.remoteAddress);

			return;
		}

		await socket.close().catch(Function.constVoid);
	},

	async fetch(
		request: Request,
		env: CloudEnv,
		ctx: WorkerExecutionCtxLike
	): Promise<Response> {
		const url = new URL(request.url);

		if (request.method === "GET" && url.pathname === "/health") {
			return jsonResponse({ ok: true, runtime: "cloudflare-workers" });
		}

		const realtime = await routeEdgeRealtime(request, env, ctx, url);

		if (realtime !== undefined) {
			return realtime;
		}

		const api = await routeEdgeApi(request, env, ctx, url);

		return api ?? errorResponse("not found", 404);
	},
};

export default workerHandler;
