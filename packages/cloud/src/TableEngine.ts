import {
	compiledCatalogLayer,
	CompiledCampaignJson,
	CompiledCampaignSchema,
	compiledSheetsLayer,
	emptyCompiledCampaign,
	WaitingKnockStatus,
} from "@supervillain/cloud-protocol";
import type {
	CompiledCampaign,
	KnockStatusFrame,
	SeatKnock,
	SeatPresent,
	SeatRole,
	SeatSnapshot,
} from "@supervillain/cloud-protocol";
import {
	ActorId,
	actionsOf,
	ambiguousKnocker,
	bandOf,
	cardLines,
	checkName,
	codexText,
	commandFromInput,
	completeLine,
	CurrentActor,
	Entropy,
	feedLines,
	fightLinesOf,
	GM,
	helpText,
	ifDefined,
	intake,
	isMember,
	isRefused,
	knockerNamed,
	Knocks as KnocksPort,
	MapForge,
	mapOf,
	MapWriteFailed,
	MemberAdmitted,
	MemberRemoved,
	nameOf,
	namesInPlay,
	parseInputLine,
	partyOf,
	playerActor,
	prepOf,
	prepStage,
	quote,
	Seating,
	SetWorld,
	SetWorldError,
	sheetOf,
	shortFingerprint,
	stagedCardOf,
	stageOf,
	Supervillain,
	Table,
	tableLabel,
	THE_TABLE,
	toTableCommand,
	unknownHelpTopic,
} from "@supervillain/domain";
import type {
	Command,
	FeedLine,
	Knocker,
	RulesetName,
	Surface,
	TableCommand,
	TableEvent,
	TableState,
	TokenAction,
} from "@supervillain/domain";
import { DoLog, DoPlatform, SqlEngine } from "@supervillain/platform-do";
import type {
	DoLogError,
	Line,
	SqlRow,
	SqlStatement,
} from "@supervillain/platform-do";
import {
	Clock,
	Context,
	Effect,
	Layer,
	Match,
	Option,
	Predicate,
	Ref,
	Result,
	Schema,
	Semaphore,
	SubscriptionRef,
} from "effect";
import type { Types } from "effect";
import { SecureRandom } from "effect/crypto";

const INIT_META = `CREATE TABLE IF NOT EXISTS sv_table_meta (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
)`;

const INIT_INVITES = `CREATE TABLE IF NOT EXISTS sv_invites (
	token TEXT PRIMARY KEY,
	uses INTEGER NOT NULL,
	until_ms INTEGER NOT NULL
)`;

const INIT_CONTENT = `CREATE TABLE IF NOT EXISTS sv_content_items (
	kind TEXT NOT NULL,
	key TEXT NOT NULL,
	json TEXT NOT NULL,
	PRIMARY KEY (kind, key)
)`;

const INIT_KNOCKS = `CREATE TABLE IF NOT EXISTS sv_knocks (
	actor TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	fingerprint TEXT NOT NULL,
	bucket TEXT NOT NULL,
	knocked_at INTEGER NOT NULL
)`;

const INIT_COOLDOWNS = `CREATE TABLE IF NOT EXISTS sv_cooldowns (
	key TEXT PRIMARY KEY,
	until INTEGER NOT NULL
)`;

const UPSERT_META =
	"INSERT OR REPLACE INTO sv_table_meta (key, value) VALUES (?, ?)";

const CONTENT_KINDS = [
	"heroes",
	"monsters",
	"pfHeroes",
	"pfMonsters",
	"ffHeroes",
	"ffMonsters",
	"maps",
	"cards",
	"gmNotes",
	"gmNotesText",
] as const;

const CONTENT_FORMAT = "rows";

export const PLAYER_RATE = { burst: 10, perSecond: 2 } as const;

const RATE_PRUNE_AT = 1024;

const SLOW_DOWN = "Slow down a moment.";

const SEED_TOP = 0xff_ff_ff_ff;

const RECENT_LIMIT = 8;

const MINUTE_MS = 60_000;

const KNOCK_COOLDOWN_MS = 10 * MINUTE_MS;

const KNOCK_PENDING_MAX = 16;

const KNOCK_PER_BUCKET_MAX = 3;

const INVITE_DEFAULT_USES = 1;

const INVITE_DEFAULT_MINUTES = 60;

const INVITE_MAX_USES = 32;

const INVITE_MAX_MINUTES = 24 * 60;

const CROCKFORD = "0123456789abcdefghjkmnpqrstvwxyz";

export class TableEngineError extends Schema.TaggedError<TableEngineError>()(
	"TableEngineError",
	{
		message: Schema.String,
		cause: Schema.optionalKey(Schema.Defect()),
	}
) {}

export interface ActiveSeat {
	readonly seatId: string;
	readonly actor: string;
	readonly role: SeatRole;
	readonly fingerprint: string;
	readonly bucket: string;
	readonly admitted: boolean;
}

export interface PendingKnock extends Knocker {
	readonly bucket: string;
	readonly at: number;
}

export type LineReply =
	| {
			readonly kind: "done";
			readonly seqs: ReadonlyArray<number>;
			readonly lines: ReadonlyArray<FeedLine>;
			readonly events: ReadonlyArray<TableEvent>;
	  }
	| {
			readonly kind: "message";
			readonly text: string;
			readonly turnedActor?: string;
	  }
	| { readonly kind: "refusal"; readonly text: string }
	| { readonly kind: "empty" };

export type KnockOutcome =
	| { readonly kind: "admitted"; readonly actor: string }
	| {
			readonly kind: "status";
			readonly status: KnockStatusFrame;
			readonly inviteCleared?: boolean;
	  }
	| {
			readonly kind: "error";
			readonly message: string;
			readonly inviteCleared?: boolean;
	  };

type KnockingOutcome = Extract<
	KnockOutcome,
	{ readonly kind: "status" | "error" }
>;

export interface TableMetaInfo {
	readonly handle: string;
	readonly table: string;
	readonly ruleset: RulesetName;
	readonly lobby: boolean;
	readonly hasContent: boolean;
	readonly sandboxExpiresAt?: number;
}

const decodeActor = Schema.decodeUnknownEffect(ActorId);

const isActorId = Schema.is(ActorId);

const isRemoval = Schema.is(MemberRemoved);

const isAdmission = Schema.is(MemberAdmitted);

const decodeLegacyCompiled = Schema.decodeUnknownEffect(CompiledCampaignJson);

const decodeCompiled = Schema.decodeUnknownEffect(CompiledCampaignSchema);

const encodeCompiled = Schema.encodeEffect(CompiledCampaignSchema);

const decodeJson = Schema.decodeUnknownEffect(
	Schema.fromJsonString(Schema.Json)
);

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const pruneCooldowns = (now: number): SqlStatement => ({
	query: "DELETE FROM sv_cooldowns WHERE until <= ?",
	params: [now],
});

const isTableCommand = (
	command: Command | TableCommand
): command is TableCommand => "_tag" in command;

const commandOf = (command: Command | TableCommand) =>
	isTableCommand(command) ? Effect.succeed(command) : toTableCommand(command);

const str = (row: SqlRow, key: string): string => {
	const value = row[key];

	return Predicate.isString(value) ? value : "";
};

const num = (row: SqlRow, key: string): number => {
	const value = row[key];

	return Predicate.isNumber(value) ? value : 0;
};

const crockford = (bytes: Uint8Array, length: number): string => {
	let bits = 0;
	let value = 0;
	let text = "";

	for (const byte of bytes) {
		if (text.length >= length) {
			break;
		}

		value = value * 256 + byte;
		bits += 8;

		while (bits >= 5 && text.length < length) {
			bits -= 5;
			const unit = 2 ** bits;
			text += CROCKFORD[Math.floor(value / unit)] ?? "0";
			value %= unit;
		}
	}

	return text.padEnd(length, "0");
};

const clamp = (value: number, low: number, high: number): number =>
	Math.min(high, Math.max(low, Math.floor(value)));

const mapSql = (cause: DoLogError): TableEngineError =>
	new TableEngineError({ message: cause.message, cause });

const knockCompletions = (
	line: string,
	knocks: ReadonlyArray<Knocker>
): ReadonlyArray<string> | undefined => {
	const groups = /^\s*\/(?<verb>admit|deny)\s+(?<partial>.*)$/iu.exec(
		line
	)?.groups;

	if (groups === undefined) {
		return undefined;
	}

	const verb = (groups.verb ?? "").toLowerCase();
	const typed = (groups.partial ?? "").trim().toLowerCase();

	return knocks.flatMap((knock) =>
		knock.name.toLowerCase().startsWith(typed) ? [`/${verb} ${knock.name}`] : []
	);
};

const effectiveActorOf = (role: SeatRole, actor: string): string =>
	role === "gm" ? GM : actor;

const withNotes = (text: string, notes: string | undefined): string =>
	notes === undefined
		? text
		: `${text}\n\nGM notes (only you see these):\n${notes}`;

const shownState = (state: TableState) => ({
	seq: state.seq,
	door: state.core.door,
	names: state.core.names,
	members: state.core.members,
	actors: state.actors,
});

const debugSummary = (state: TableState, recent: ReadonlyArray<Line>): string =>
	[
		JSON.stringify(shownState(state), null, 2),
		"",
		`last ${recent.length} envelopes:`,
		...recent.map((line) => JSON.stringify(line)),
	].join("\n");

export interface TableEngineOptions {
	readonly handle?: string;
	readonly table?: string;
	readonly defaultRuleset?: RulesetName;
}

interface Bucket {
	readonly tokens: number;
	readonly at: number;
}

const refilled = (bucket: Bucket, now: number): number =>
	Math.min(
		PLAYER_RATE.burst,
		bucket.tokens +
			(Math.max(0, now - bucket.at) / 1000) * PLAYER_RATE.perSecond
	);

const upsertMeta = (key: string, value: string): SqlStatement => ({
	query: UPSERT_META,
	params: [key, value],
});

const realOf = (value: Option.Option<string>): Option.Option<string> =>
	Option.filter(value, (text) => text.trim() !== "");

const contentFailure = (cause: Schema.SchemaError): TableEngineError =>
	new TableEngineError({
		message: `cannot encode campaign content: ${cause.message}`,
		cause,
	});

const contentStatements = Effect.fn("TableEngine.contentStatements")(function* (
	compiled: CompiledCampaign
) {
	const encoded = yield* encodeCompiled(compiled);

	const entries = CONTENT_KINDS.flatMap((kind) =>
		Object.entries<unknown>(encoded[kind]).map(([key, value]) => ({
			kind,
			key,
			value,
		}))
	);

	const items = yield* Effect.forEach(
		entries,
		(entry) =>
			Effect.map(encodeJson(entry.value), (json): SqlStatement => ({
				query:
					"INSERT INTO sv_content_items (kind, key, json) VALUES (?, ?, ?)",
				params: [entry.kind, entry.key, json],
			})),
		{ concurrency: 1 }
	);

	const problems = yield* encodeJson(encoded.problems);
	const prep = yield* encodeJson(encoded.catalog);

	const statements: ReadonlyArray<SqlStatement> = [
		{ query: "DELETE FROM sv_content_items" },
		...items,
		upsertMeta("content_format", CONTENT_FORMAT),
		upsertMeta("content_ruleset", encoded.ruleset),
		upsertMeta("content_problems", problems),
		upsertMeta("content_prep", prep),
		{
			query: "DELETE FROM sv_table_meta WHERE key = ?",
			params: ["compiled"],
		},
	];

	return statements;
}, Effect.mapError(contentFailure));

const assembleContent = Effect.fn("TableEngine.assembleContent")(function* (
	rows: ReadonlyArray<SqlRow>,
	ruleset: string,
	problems: string,
	prep: string
) {
	const records = new Map<string, Record<string, Schema.Json>>(
		CONTENT_KINDS.map(
			(kind): readonly [string, Record<string, Schema.Json>] => [kind, {}]
		)
	);

	for (const row of rows) {
		const record = records.get(str(row, "kind"));
		const value = yield* decodeJson(str(row, "json"));

		if (record !== undefined) {
			record[str(row, "key")] = value;
		}
	}

	return yield* decodeCompiled({
		...Object.fromEntries(records),
		ruleset,
		problems: yield* decodeJson(problems),
		catalog: yield* decodeJson(prep),
	});
});

export class TableEngine extends Context.Service<
	TableEngine,
	{
		readonly meta: Effect.Effect<TableMetaInfo>;
		readonly state: Effect.Effect<TableState>;
		readonly compiled: Effect.Effect<CompiledCampaign>;
		readonly recent: (
			count: number
		) => Effect.Effect<ReadonlyArray<Line>, TableEngineError>;
		readonly seats: Effect.Effect<ReadonlyArray<ActiveSeat>>;
		readonly pendingKnocks: Effect.Effect<ReadonlyArray<PendingKnock>>;
		readonly registerSeat: (seat: ActiveSeat) => Effect.Effect<void>;
		readonly unregisterSeat: (seatId: string) => Effect.Effect<void>;
		readonly syncSeats: (
			seats: ReadonlyArray<ActiveSeat>
		) => Effect.Effect<void>;
		readonly projectSnapshot: (
			role: SeatRole,
			actor: string
		) => Effect.Effect<SeatSnapshot>;
		readonly handleLine: (
			role: SeatRole,
			actor: string,
			line: string,
			surface?: Surface
		) => Effect.Effect<LineReply>;
		readonly handleCommandInput: (
			role: SeatRole,
			actor: string,
			type: string,
			args: Schema.JsonObject
		) => Effect.Effect<LineReply>;
		readonly handleKnock: (input: {
			readonly actor: string;
			readonly fingerprint: string;
			readonly bucket: string;
			readonly name: string;
			readonly invite?: string;
		}) => Effect.Effect<KnockOutcome>;
		readonly removeKnock: (
			actor: string
		) => Effect.Effect<boolean, TableEngineError>;
		readonly holdsInvite: (
			token: string
		) => Effect.Effect<boolean, TableEngineError>;
		readonly complete: (
			role: SeatRole,
			actor: string,
			line: string
		) => Effect.Effect<ReadonlyArray<string>>;
		readonly actions: (
			role: SeatRole,
			actor: string,
			tokenId: string
		) => Effect.Effect<ReadonlyArray<TokenAction> | undefined>;
		readonly debug: (role: SeatRole) => Effect.Effect<string>;
		readonly updateContent: (input: {
			readonly compiled: CompiledCampaign;
			readonly lobby?: boolean;
			readonly sandboxExpiresAt?: number;
		}) => Effect.Effect<void, TableEngineError>;
		readonly exportLog: Effect.Effect<string, TableEngineError>;
	}
>()("@supervillain/cloud/TableEngine") {
	static readonly make = (options: TableEngineOptions) =>
		Effect.gen(function* () {
			const sql = yield* SqlEngine;
			const log = yield* DoLog;
			const table = yield* Table;
			const random = yield* SecureRandom.SecureRandom;

			yield* sql
				.batch([
					{ query: INIT_META },
					{ query: INIT_INVITES },
					{ query: INIT_CONTENT },
					{ query: INIT_KNOCKS },
					{ query: INIT_COOLDOWNS },
				])
				.pipe(Effect.mapError(mapSql));

			const readMeta = (key: string) =>
				sql.exec("SELECT value FROM sv_table_meta WHERE key = ?", [key]).pipe(
					Effect.map((rows) =>
						rows[0] === undefined
							? Option.none<string>()
							: Option.some(str(rows[0], "value"))
					),
					Effect.mapError(mapSql)
				);

			const writeMeta = (entries: ReadonlyArray<readonly [string, string]>) =>
				sql
					.batch(entries.map(([key, value]) => upsertMeta(key, value)))
					.pipe(Effect.mapError(mapSql));

			const fallbackCompiled = emptyCompiledCampaign(
				options.defaultRuleset ?? "draw-steel"
			);

			const storedIdentity = Option.zipWith(
				realOf(yield* readMeta("handle")),
				realOf(yield* readMeta("table")),
				(handle, name) => ({ handle, table: name })
			);

			const givenIdentity = Option.zipWith(
				realOf(Option.fromUndefinedOr(options.handle)),
				realOf(Option.fromUndefinedOr(options.table)),
				(handle, name) => ({ handle, table: name })
			);

			const resolvedIdentity = Option.orElse(
				storedIdentity,
				() => givenIdentity
			);

			if (Option.isNone(resolvedIdentity)) {
				return yield* new TableEngineError({
					message: "table identity is not initialized",
				});
			}

			const identityRef = yield* Ref.make(resolvedIdentity.value);

			if (Option.isNone(storedIdentity)) {
				yield* writeMeta([
					["handle", resolvedIdentity.value.handle],
					["table", resolvedIdentity.value.table],
				]);
			}

			const storedFormat = yield* readMeta("content_format");
			const storedLegacy = yield* readMeta("compiled");

			const loadRows = Effect.gen(function* () {
				const rows = yield* sql
					.exec("SELECT kind, key, json FROM sv_content_items")
					.pipe(Effect.mapError(mapSql));

				const ruleset = yield* readMeta("content_ruleset");
				const problems = yield* readMeta("content_problems");
				const prep = yield* readMeta("content_prep");

				return yield* assembleContent(
					rows,
					Option.getOrElse(ruleset, () => fallbackCompiled.ruleset),
					Option.getOrElse(problems, () => "[]"),
					Option.getOrElse(prep, () => JSON.stringify(fallbackCompiled.catalog))
				).pipe(Effect.orElseSucceed(() => fallbackCompiled));
			});

			const migrateLegacy = Effect.fn("TableEngine.migrateLegacy")(function* (
				json: string
			) {
				const decoded = yield* Effect.option(decodeLegacyCompiled(json));

				if (Option.isNone(decoded)) {
					return fallbackCompiled;
				}

				const statements = yield* contentStatements(decoded.value);
				yield* sql.batch(statements).pipe(Effect.mapError(mapSql));

				return decoded.value;
			});

			const loadContent = Effect.gen(function* () {
				if (Option.isSome(storedFormat)) {
					return yield* loadRows;
				}

				if (Option.isSome(storedLegacy)) {
					return yield* migrateLegacy(storedLegacy.value);
				}

				return fallbackCompiled;
			});

			const initialCompiled = yield* loadContent;

			const storedLobby = yield* readMeta("lobby");
			const storedExpires = yield* readMeta("sandbox_expires_at");

			const compiledRef = yield* Ref.make(initialCompiled);

			const hasContentRef = yield* Ref.make(
				Option.isSome(storedFormat) || Option.isSome(storedLegacy)
			);

			const lobbyRef = yield* Ref.make(
				Option.getOrElse(storedLobby, () => "1") !== "0"
			);

			const expiresRef = yield* Ref.make<Option.Option<number>>(
				Option.flatMap(storedExpires, (raw) => {
					const parsed = Number(raw);

					return Number.isFinite(parsed) ? Option.some(parsed) : Option.none();
				})
			);

			const dropKnocks = (actors: ReadonlyArray<string>) =>
				sql
					.batch(
						actors.map((actor) => ({
							query: "DELETE FROM sv_knocks WHERE actor = ?",
							params: [actor],
						}))
					)
					.pipe(Effect.mapError(mapSql));

			const saveKnock = (knock: PendingKnock) =>
				sql
					.exec(
						"INSERT OR REPLACE INTO sv_knocks (actor, name, fingerprint, bucket, knocked_at) VALUES (?, ?, ?, ?, ?)",
						[knock.actor, knock.name, knock.fingerprint, knock.bucket, knock.at]
					)
					.pipe(Effect.mapError(mapSql));

			const initialState = yield* table.get(THE_TABLE);

			const knockRows = yield* sql
				.exec(
					"SELECT actor, name, fingerprint, bucket, knocked_at FROM sv_knocks ORDER BY knocked_at, actor"
				)
				.pipe(Effect.mapError(mapSql));

			const storedKnocks = knockRows.flatMap(
				(row): ReadonlyArray<PendingKnock> => {
					const actor = str(row, "actor");

					return isActorId(actor) && !isMember(initialState, actor)
						? [
								{
									actor,
									name: str(row, "name"),
									fingerprint: str(row, "fingerprint"),
									bucket: str(row, "bucket"),
									at: num(row, "knocked_at"),
								},
							]
						: [];
				}
			);

			const kept = new Set<string>(storedKnocks.map((knock) => knock.actor));

			const staleKnocks = knockRows
				.map((row) => str(row, "actor"))
				.filter((actor) => !kept.has(actor));

			if (staleKnocks.length > 0) {
				yield* dropKnocks(staleKnocks);
			}

			const seatsRef = yield* Ref.make<ReadonlyArray<ActiveSeat>>([]);

			const knocksRef =
				yield* Ref.make<ReadonlyArray<PendingKnock>>(storedKnocks);

			const inviteLock = yield* Semaphore.make(1);
			const buckets = new Map<string, Bucket>();

			const takeToken = (key: string, now: number): boolean => {
				if (buckets.size > RATE_PRUNE_AT) {
					for (const [held, bucket] of buckets) {
						if (refilled(bucket, now) >= PLAYER_RATE.burst) {
							buckets.delete(held);
						}
					}
				}

				const held = buckets.get(key);

				const tokens =
					held === undefined ? PLAYER_RATE.burst : refilled(held, now);

				const allowed = tokens >= 1;

				buckets.set(key, { tokens: allowed ? tokens - 1 : tokens, at: now });

				return allowed;
			};

			const setCooldowns = Effect.fn("TableEngine.setCooldowns")(function* (
				keys: ReadonlyArray<string>,
				until: number,
				now: number
			) {
				yield* sql
					.batch([
						pruneCooldowns(now),
						...keys.map((key): SqlStatement => ({
							query:
								"INSERT OR REPLACE INTO sv_cooldowns (key, until) VALUES (?, ?)",
							params: [key, until],
						})),
					])
					.pipe(Effect.mapError(mapSql));
			});

			const cooldownUntil = Effect.fn("TableEngine.cooldownUntil")(function* (
				actor: string,
				bucket: string,
				now: number
			) {
				const prune = pruneCooldowns(now);

				yield* sql.exec(prune.query, prune.params);

				const rows = yield* sql.exec(
					"SELECT MAX(until) AS until FROM sv_cooldowns WHERE key = ? OR key = ?",
					[actor, `bucket:${bucket}`]
				);

				return rows[0] === undefined ? 0 : num(rows[0], "until");
			}, Effect.mapError(mapSql));

			const stateRef = yield* SubscriptionRef.make(initialState);

			const refreshState = Effect.gen(function* () {
				const latest = yield* table.get(THE_TABLE);
				yield* SubscriptionRef.set(stateRef, latest);

				return latest;
			});

			const sweepInvites = Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis;

				yield* sql
					.exec("DELETE FROM sv_invites WHERE until_ms <= ? OR uses <= 0", [
						now,
					])
					.pipe(Effect.mapError(mapSql));
			});

			const holdsInvite = Effect.fn("TableEngine.holdsInvite")(function* (
				token: string
			) {
				yield* sweepInvites;

				const rows = yield* sql
					.exec("SELECT uses FROM sv_invites WHERE token = ?", [token])
					.pipe(Effect.mapError(mapSql));

				return rows[0] !== undefined && num(rows[0], "uses") > 0;
			});

			const redeemInvite = Effect.fn("TableEngine.redeemInvite")(function* (
				token: string
			) {
				yield* sweepInvites;

				const rows = yield* sql
					.exec("SELECT uses FROM sv_invites WHERE token = ?", [token])
					.pipe(Effect.mapError(mapSql));

				const [row] = rows;

				if (row === undefined || num(row, "uses") <= 0) {
					return false;
				}

				const left = num(row, "uses") - 1;

				yield* (
					left <= 0
						? sql.exec("DELETE FROM sv_invites WHERE token = ?", [token])
						: sql.exec("UPDATE sv_invites SET uses = ? WHERE token = ?", [
								left,
								token,
							])
				).pipe(Effect.mapError(mapSql));

				return true;
			});

			const mintInvite = Effect.fn("TableEngine.mintInvite")(function* (ask: {
				readonly uses?: number;
				readonly minutes?: number;
			}) {
				yield* sweepInvites;
				const uses = clamp(ask.uses ?? INVITE_DEFAULT_USES, 1, INVITE_MAX_USES);

				const minutes = clamp(
					ask.minutes ?? INVITE_DEFAULT_MINUTES,
					1,
					INVITE_MAX_MINUTES
				);

				const bytes = yield* random.randomBytes(10);
				const token = crockford(bytes, 16);
				const now = yield* Clock.currentTimeMillis;
				const until = now + minutes * MINUTE_MS;

				yield* sql
					.exec(
						"INSERT INTO sv_invites (token, uses, until_ms) VALUES (?, ?, ?)",
						[token, uses, until]
					)
					.pipe(Effect.mapError(mapSql));

				return { token, uses, minutes };
			});

			const seatingLayer = Seating.toLayer(
				Effect.succeed({
					here: Effect.fn("CloudSeating.here")(function* () {
						const seats = yield* Ref.get(seatsRef);

						return [
							...new Set(
								seats
									.filter((seat) => seat.admitted)
									.map((seat) => seat.actor)
									.filter(isActorId)
							),
						];
					}),
				})
			);

			const knocksLayer = KnocksPort.toLayer(
				Effect.succeed({
					pending: Effect.fn("CloudKnocks.pending")(function* () {
						const current = yield* Ref.get(knocksRef);

						return current.map((knock) => ({
							actor: knock.actor,
							name: knock.name,
							fingerprint: knock.fingerprint,
						}));
					}),
				})
			);

			const mapForgeLayer = MapForge.toLayer(
				Effect.succeed({
					generate: Effect.fn("CloudMapForge.generate")(function* ({
						kind,
						seed,
					}: {
						readonly kind: string;
						readonly seed?: number;
					}) {
						return yield* new MapWriteFailed({
							reason: "write",
							id: `${kind}-${seed ?? 0}`,
							message:
								"generate maps locally with supervillain map and sync them with supervillain cloud push",
						});
					}),
				})
			);

			const setWorldLayer = SetWorld.toLayer(
				Effect.succeed({
					roll: Effect.fn("CloudSetWorld.roll")(function* (input: {
						readonly seed?: number;
					}) {
						return yield* new SetWorldError({
							seed: input.seed ?? 0,
							message: "set.world live rolling is disabled on this table",
						});
					}),
				})
			);

			const portsLayer = Layer.mergeAll(
				compiledSheetsLayer(Ref.get(compiledRef)),
				compiledCatalogLayer(Ref.get(compiledRef)),
				seatingLayer,
				knocksLayer,
				mapForgeLayer,
				setWorldLayer
			);

			const portsContext = yield* Layer.build(portsLayer);

			const submitCommand = Effect.fn("TableEngine.submitCommand")(function* (
				effectiveActor: string,
				command: Command | TableCommand
			): Effect.fn.Return<LineReply> {
				const id = yield* Effect.result(decodeActor(effectiveActor));

				if (Result.isFailure(id)) {
					return {
						kind: "refusal",
						text: `${effectiveActor} can't sit at this table.`,
					};
				}

				if (id.success !== GM) {
					const now = yield* Clock.currentTimeMillis;

					if (!takeToken(id.success, now)) {
						return { kind: "refusal", text: SLOW_DOWN };
					}
				}

				const before = yield* SubscriptionRef.get(stateRef);
				const { ruleset } = yield* Ref.get(compiledRef);

				const toSend = isTableCommand(command)
					? Effect.succeed(command)
					: intake(id.success, command, before).pipe(
							Effect.provideContext(portsContext),
							Effect.flatMap(commandOf)
						);

				const filled = yield* Effect.result(toSend);

				if (Result.isFailure(filled)) {
					return { kind: "refusal", text: filled.failure.message };
				}

				const seed = yield* random.intBetween(0, SEED_TOP);

				const sent = yield* Effect.result(
					table
						.send(THE_TABLE, filled.success)
						.pipe(
							Effect.provideService(CurrentActor, playerActor(id.success)),
							Effect.provideService(Entropy, { seed })
						)
				);

				if (Result.isFailure(sent)) {
					return { kind: "refusal", text: sent.failure.message };
				}

				const after = yield* refreshState;
				const { events, version } = sent.success;
				const first = version - events.length + 1;
				const seqs = events.map((_event, index) => first + index);
				const seqSet = new Set(seqs);

				const admittedActors = new Set(
					events.flatMap((event) => (isAdmission(event) ? [event.member] : []))
				);

				if (admittedActors.size > 0) {
					yield* dropKnocks([...admittedActors]).pipe(
						Effect.ignore({ log: true })
					);
					yield* Ref.update(knocksRef, (list) =>
						list.filter((knock) => !admittedActors.has(knock.actor))
					);
					yield* Ref.update(seatsRef, (list) =>
						list.map((seat) =>
							admittedActors.has(seat.actor)
								? { ...seat, admitted: true }
								: seat
						)
					);
				}

				const removedActors = new Set(
					events.flatMap((event) => (isRemoval(event) ? [event.member] : []))
				);

				if (removedActors.size > 0) {
					yield* Ref.update(seatsRef, (list) =>
						list.filter((seat) => !removedActors.has(seat.actor))
					);
				}

				const lines = feedLines(after, tableLabel(after, ruleset)).filter(
					(line) => seqSet.has(line.seq)
				);

				return { kind: "done", seqs, lines, events };
			});

			const handleCodex = Effect.fn("TableEngine.handleCodex")(function* (
				role: SeatRole,
				ref: string | undefined
			): Effect.fn.Return<LineReply> {
				const current = yield* SubscriptionRef.get(stateRef);
				const text = codexText(current, ref);

				if (role !== "gm" || ref === undefined) {
					return isRefused(text)
						? { kind: "refusal", text: text.refusal }
						: { kind: "message", text };
				}

				const bundle = yield* Ref.get(compiledRef);
				const staged = stagedCardOf(current, ref);

				if (staged !== undefined) {
					return {
						kind: "message",
						text: withNotes(
							cardLines(staged).join("\n"),
							bundle.gmNotesText[staged.key]
						),
					};
				}

				const card = Object.values(bundle.cards).find(
					(entry) =>
						entry.key.toLowerCase() === ref.toLowerCase() ||
						entry.title.toLowerCase() === ref.toLowerCase()
				);

				if (card === undefined) {
					return {
						kind: "refusal",
						text: `no card "${quote(ref)}" in the synced campaign content`,
					};
				}

				return {
					kind: "message",
					text: withNotes(
						`${cardLines(card).join("\n")}\n\n(Not shown to the table: /show or /reveal it.)`,
						bundle.gmNotesText[card.key]
					),
				};
			});

			const handleDeny = Effect.fn("TableEngine.handleDeny")(function* (
				role: SeatRole,
				who: string
			): Effect.fn.Return<LineReply> {
				if (role !== "gm") {
					return { kind: "refusal", text: "Only the GM can use /deny." };
				}

				const pending = yield* Ref.get(knocksRef);
				const ambiguous = ambiguousKnocker(pending, who, "deny");

				if (ambiguous !== undefined) {
					return { kind: "refusal", text: ambiguous };
				}

				const match = knockerNamed(pending, who);

				if (match === undefined) {
					return {
						kind: "refusal",
						text: `Nobody called "${quote(who)}" is knocking.`,
					};
				}

				const found = pending.find((entry) => entry.actor === match.actor);
				const now = yield* Clock.currentTimeMillis;

				const keys =
					found === undefined ? [] : [found.actor, `bucket:${found.bucket}`];

				const turned = yield* Effect.result(
					Effect.andThen(
						setCooldowns(keys, now + KNOCK_COOLDOWN_MS, now),
						dropKnocks([match.actor])
					)
				);

				if (Result.isFailure(turned)) {
					return {
						kind: "refusal",
						text: `Couldn't turn ${match.name} away: ${turned.failure.message}`,
					};
				}

				yield* Ref.update(knocksRef, (list) =>
					list.filter((entry) => entry.actor !== match.actor)
				);

				return {
					kind: "message",
					text: `Turned away ${match.name} (${shortFingerprint(match.fingerprint)}); they can't knock again for ${KNOCK_COOLDOWN_MS / MINUTE_MS} minutes.`,
					turnedActor: match.actor,
				};
			});

			const handleLine = Effect.fn("TableEngine.handleLine")(function* (
				role: SeatRole,
				actor: string,
				line: string,
				surface: Surface = "seat"
			): Effect.fn.Return<LineReply> {
				const effective = effectiveActorOf(role, actor);
				const { ruleset } = yield* Ref.get(compiledRef);
				const parsed = parseInputLine(line, "chat", ruleset);

				return yield* Match.value(parsed).pipe(
					Match.discriminatorsExhaustive("kind")({
						empty: (): Effect.Effect<LineReply> =>
							Effect.succeed({ kind: "empty" }),
						refusal: (refused): Effect.Effect<LineReply> =>
							Effect.succeed({ kind: "refusal", text: refused.message }),
						help: (help): Effect.Effect<LineReply> => {
							const unknown = unknownHelpTopic(help.topic, ruleset);

							return Effect.succeed(
								unknown === undefined
									? {
											kind: "message",
											text: helpText(effective, help.topic, surface, ruleset),
										}
									: { kind: "refusal", text: unknown }
							);
						},
						sheet: (sheet) =>
							Effect.map(
								SubscriptionRef.get(stateRef),
								(current): LineReply => {
									const text = sheetOf(current, sheet.who, ruleset);

									return isRefused(text)
										? { kind: "refusal", text: text.refusal }
										: { kind: "message", text };
								}
							),
						state: (): Effect.Effect<LineReply> =>
							Effect.gen(function* () {
								if (role !== "gm") {
									return {
										kind: "refusal",
										text: "Only the GM can use /state.",
									};
								}

								const recent = yield* log
									.recent(RECENT_LIMIT)
									.pipe(Effect.orElseSucceed((): ReadonlyArray<Line> => []));

								return {
									kind: "message",
									text: debugSummary(
										yield* SubscriptionRef.get(stateRef),
										recent
									),
								};
							}),
						codex: (codex) => handleCodex(role, codex.ref),
						auto: (): Effect.Effect<LineReply> =>
							Effect.succeed({
								kind: "refusal",
								text: "/auto foes is only available on a local set.world host.",
							}),
						deny: (deny) => handleDeny(role, deny.who),
						invite: (ask): Effect.Effect<LineReply> =>
							Effect.gen(function* () {
								if (role !== "gm") {
									return {
										kind: "refusal",
										text: "Only the GM can use /invite.",
									};
								}

								const made = yield* Effect.result(mintInvite(ask));

								if (Result.isFailure(made)) {
									return {
										kind: "refusal",
										text: made.failure.message,
									};
								}

								const { token, uses, minutes } = made.success;
								const identity = yield* Ref.get(identityRef);
								const plural = uses === 1 ? "" : "s";

								return {
									kind: "message",
									text: `Invite ~${token} (${uses} use${plural}, ${minutes} min): players join with ssh ${identity.handle}/${identity.table}~${token}@<host>.`,
								};
							}),
						quit: (): Effect.Effect<LineReply> =>
							Effect.succeed({
								kind: "refusal",
								text: "There's no seat to leave: this command ends by itself.",
							}),
						command: (command) => submitCommand(effective, command.command),
					})
				);
			});

			const handleCommandInput = Effect.fn("TableEngine.handleCommandInput")(
				function* (
					role: SeatRole,
					actor: string,
					type: string,
					args: Schema.JsonObject
				): Effect.fn.Return<LineReply> {
					const effective = effectiveActorOf(role, actor);
					const { ruleset } = yield* Ref.get(compiledRef);

					const built = yield* Effect.result(
						commandFromInput(type, args, ruleset)
					);

					if (Result.isFailure(built)) {
						return { kind: "refusal", text: built.failure.message };
					}

					return yield* submitCommand(effective, built.success);
				}
			);

			const admitByInvite = Effect.fn("TableEngine.admitByInvite")(function* (
				actor: string,
				name: string,
				token: string
			): Effect.fn.Return<Option.Option<KnockOutcome>> {
				const held = yield* holdsInvite(token).pipe(
					Effect.orElseSucceed(() => false)
				);

				if (!held) {
					return Option.none();
				}

				const admitted = yield* submitCommand(GM, {
					type: "admit",
					who: actor,
					member: actor,
					name,
					by: "invite",
				});

				if (admitted.kind === "refusal") {
					return Option.some<KnockOutcome>({
						kind: "error",
						message: admitted.text,
					});
				}

				if (admitted.kind !== "done") {
					return Option.some<KnockOutcome>({
						kind: "error",
						message: "could not admit with invite",
					});
				}

				yield* redeemInvite(token).pipe(Effect.ignore({ log: true }));

				return Option.some<KnockOutcome>({ kind: "admitted", actor });
			});

			const removeKnock = Effect.fn("TableEngine.removeKnock")(function* (
				actor: string
			) {
				const pending = yield* Ref.get(knocksRef);
				yield* dropKnocks([actor]);
				yield* Ref.update(knocksRef, (list) =>
					list.filter((entry) => entry.actor !== actor)
				);

				return pending.some((entry) => entry.actor === actor);
			});

			const knockPlainly = Effect.fn("TableEngine.knockPlainly")(function* (
				input: {
					readonly actor: Knocker["actor"];
					readonly bucket: string;
					readonly fingerprint: string;
				},
				checked: string
			): Effect.fn.Return<KnockingOutcome> {
				const now = yield* Clock.currentTimeMillis;

				const blocked = yield* Effect.result(
					cooldownUntil(input.actor, input.bucket, now)
				);

				if (Result.isFailure(blocked)) {
					return {
						kind: "error",
						message: "The door is stuck right now; try again in a bit.",
					};
				}

				const blockedUntil = blocked.success;

				if (blockedUntil > now) {
					return {
						kind: "error",
						message: `The GM turned you away; try again in ${Math.ceil((blockedUntil - now) / MINUTE_MS)} min.`,
					};
				}

				const pending = yield* Ref.get(knocksRef);

				if (pending.some((entry) => entry.actor === input.actor)) {
					return {
						kind: "error",
						message: "You're already knocking from another terminal.",
					};
				}

				if (pending.length >= KNOCK_PENDING_MAX) {
					return {
						kind: "error",
						message:
							"Too many people are knocking right now; try again in a bit.",
					};
				}

				if (
					pending.filter((entry) => entry.bucket === input.bucket).length >=
					KNOCK_PER_BUCKET_MAX
				) {
					return {
						kind: "error",
						message: "Too many knocks from your address; try again in a bit.",
					};
				}

				const entry: PendingKnock = {
					actor: input.actor,
					name: checked,
					fingerprint: input.fingerprint,
					bucket: input.bucket,
					at: now,
				};

				const saved = yield* Effect.result(saveKnock(entry));

				if (Result.isFailure(saved)) {
					return {
						kind: "error",
						message: "The door is stuck right now; try again in a bit.",
					};
				}

				yield* Ref.update(knocksRef, (list) => [...list, entry]);

				return {
					kind: "status",
					status: WaitingKnockStatus.make({ name: checked }),
				};
			});

			const handleKnock = Effect.fn("TableEngine.handleKnock")(
				function* (input: {
					readonly actor: string;
					readonly fingerprint: string;
					readonly bucket: string;
					readonly name: string;
					readonly invite?: string;
				}): Effect.fn.Return<KnockOutcome> {
					const current = yield* SubscriptionRef.get(stateRef);
					const seats = yield* Ref.get(seatsRef);

					const seated = seats.flatMap((seat) =>
						seat.admitted ? [seat.actor] : []
					);

					const { [input.actor]: _held, ...others } = current.core.names;

					const fresh = {
						...current,
						core: { ...current.core, names: others },
					};

					const checked = checkName(fresh, input.actor, input.name, {
						seated,
						cast: namesInPlay(current),
					});

					if (isRefused(checked)) {
						return { kind: "error", message: checked.refusal };
					}

					if (!isActorId(input.actor)) {
						return {
							kind: "error",
							message: `${input.actor} can't sit at this table.`,
						};
					}

					const removed = current.core.members[input.actor] === "out";

					if (input.invite !== undefined && !removed) {
						const byInvite = yield* inviteLock.withPermits(1)(
							admitByInvite(input.actor, checked, input.invite)
						);

						if (Option.isSome(byInvite)) {
							return byInvite.value;
						}
					}

					const outcome = yield* knockPlainly(
						{
							actor: input.actor,
							bucket: input.bucket,
							fingerprint: input.fingerprint,
						},
						checked
					);

					return input.invite === undefined
						? outcome
						: { ...outcome, inviteCleared: true };
				}
			);

			const projectSnapshot = Effect.fn("TableEngine.projectSnapshot")(
				function* (
					role: SeatRole,
					actor: string
				): Effect.fn.Return<SeatSnapshot> {
					const effective = effectiveActorOf(role, actor);
					const current = yield* SubscriptionRef.get(stateRef);
					const bundle = yield* Ref.get(compiledRef);
					const { ruleset } = bundle;
					const seats = yield* Ref.get(seatsRef);
					const label = tableLabel(current, ruleset);

					const presentActors = [
						...new Set(
							seats.flatMap((seat) =>
								seat.admitted ? [effectiveActorOf(seat.role, seat.actor)] : []
							)
						),
					];

					const present: ReadonlyArray<SeatPresent> = presentActors.map(
						(who) => ({
							actor: who,
							label: label(who),
							gm: who === GM,
						})
					);

					const myName = nameOf(current, effective);
					const combat = bandOf(current, effective, ruleset);
					const map = mapOf(current, effective, ruleset);
					const stage = stageOf(current, effective, ruleset);
					const party = partyOf(current, effective, ruleset);
					const feed = feedLines(current, label);

					const snapshot: Types.Mutable<SeatSnapshot> = {
						seq: current.seq,
						ruleset,
						present,
						feed,
						party,
						stage,
						...ifDefined(myName, (value) => ({ myName: value })),
						...ifDefined(combat, (value) => ({ combat: value })),
						...ifDefined(map, (value) => ({ map: value })),
					};

					if (role === "gm") {
						const pending = yield* Ref.get(knocksRef);

						const knocks: ReadonlyArray<SeatKnock> = pending.map((knock) => ({
							actor: knock.actor,
							name: knock.name,
							short: shortFingerprint(knock.fingerprint),
						}));

						snapshot.prep = prepOf(current, bundle.catalog, ruleset);
						snapshot.prepStage = prepStage(
							current.stage,
							bundle.catalog,
							(encounter) => fightLinesOf(encounter, ruleset)
						);
						snapshot.knocks = knocks;
						snapshot.gmNotes = bundle.gmNotes;
						snapshot.contentProblems = bundle.problems;
					}

					return snapshot;
				}
			);

			const complete = Effect.fn("TableEngine.complete")(function* (
				role: SeatRole,
				actor: string,
				line: string
			) {
				const effective = effectiveActorOf(role, actor);
				const current = yield* SubscriptionRef.get(stateRef);
				const { ruleset } = yield* Ref.get(compiledRef);
				const pending = yield* Ref.get(knocksRef);

				return (
					(role === "gm" ? knockCompletions(line, pending) : undefined) ??
					completeLine(current, effective, line, ruleset)
				);
			});

			const actions = Effect.fn("TableEngine.actions")(function* (
				role: SeatRole,
				actor: string,
				tokenId: string
			) {
				const effective = effectiveActorOf(role, actor);
				const current = yield* SubscriptionRef.get(stateRef);
				const { ruleset } = yield* Ref.get(compiledRef);

				return actionsOf(current, effective, ruleset, tokenId);
			});

			const debug = Effect.fn("TableEngine.debug")(function* (role: SeatRole) {
				if (role !== "gm") {
					return "Only the GM can see the table's state.";
				}

				const current = yield* SubscriptionRef.get(stateRef);

				const recent = yield* log
					.recent(RECENT_LIMIT)
					.pipe(Effect.orElseSucceed((): ReadonlyArray<Line> => []));

				return debugSummary(current, recent);
			});

			const updateContent = Effect.fn("TableEngine.updateContent")(
				function* (input: {
					readonly compiled: CompiledCampaign;
					readonly lobby?: boolean;
					readonly sandboxExpiresAt?: number;
				}) {
					const content = yield* contentStatements(input.compiled);
					const identity = yield* Ref.get(identityRef);

					const statements: Array<SqlStatement> = [
						...content,
						upsertMeta("handle", identity.handle),
						upsertMeta("table", identity.table),
					];

					if (input.lobby !== undefined) {
						statements.push(upsertMeta("lobby", input.lobby ? "1" : "0"));
					}

					if (input.sandboxExpiresAt !== undefined) {
						statements.push(
							upsertMeta("sandbox_expires_at", String(input.sandboxExpiresAt))
						);
					}

					yield* sql.batch(statements).pipe(Effect.mapError(mapSql));
					yield* Ref.set(compiledRef, input.compiled);
					yield* Ref.set(hasContentRef, true);

					if (input.lobby !== undefined) {
						yield* Ref.set(lobbyRef, input.lobby);
					}

					if (input.sandboxExpiresAt !== undefined) {
						yield* Ref.set(expiresRef, Option.some(input.sandboxExpiresAt));
					}
				}
			);

			const registerSeat = Effect.fn("TableEngine.registerSeat")(function* (
				seat: ActiveSeat
			) {
				const current = yield* SubscriptionRef.get(stateRef);

				const admitted =
					seat.role === "gm" || isMember(current, seat.actor) || seat.admitted;

				const normalized: ActiveSeat = { ...seat, admitted };

				yield* Ref.update(seatsRef, (list) => [
					...list.filter((entry) => entry.seatId !== seat.seatId),
					normalized,
				]);
			});

			const unregisterSeat = Effect.fn("TableEngine.unregisterSeat")(function* (
				seatId: string
			) {
				yield* Ref.update(seatsRef, (list) =>
					list.filter((entry) => entry.seatId !== seatId)
				);
			});

			const syncSeats = Effect.fn("TableEngine.syncSeats")(function* (
				seats: ReadonlyArray<ActiveSeat>
			) {
				yield* Ref.set(seatsRef, seats);

				const live = new Set(seats.map((seat) => seat.actor));
				const pending = yield* Ref.get(knocksRef);

				const orphaned = pending
					.filter((knock) => !live.has(knock.actor))
					.map((knock) => knock.actor);

				if (orphaned.length === 0) {
					return;
				}

				const gone = new Set(orphaned);

				yield* dropKnocks(orphaned).pipe(Effect.ignore({ log: true }));
				yield* Ref.update(knocksRef, (list) =>
					list.filter((knock) => !gone.has(knock.actor))
				);
			});

			const meta = Effect.gen(function* () {
				const compiled = yield* Ref.get(compiledRef);
				const lobby = yield* Ref.get(lobbyRef);
				const hasContent = yield* Ref.get(hasContentRef);
				const sandboxExpiresAt = yield* Ref.get(expiresRef);
				const identity = yield* Ref.get(identityRef);

				const info: TableMetaInfo = {
					handle: identity.handle,
					table: identity.table,
					ruleset: compiled.ruleset,
					lobby,
					hasContent,
					...ifDefined(Option.getOrUndefined(sandboxExpiresAt), (value) => ({
						sandboxExpiresAt: value,
					})),
				};

				return info;
			}).pipe(Effect.withSpan("TableEngine.meta"));

			const recent = Effect.fn("TableEngine.recent")(function* (count: number) {
				return yield* log.recent(count).pipe(Effect.mapError(mapSql));
			});

			const exportLog = log.exportJsonl.pipe(
				Effect.mapError(mapSql),
				Effect.withSpan("TableEngine.exportLog")
			);

			return TableEngine.of({
				meta,
				state: SubscriptionRef.get(stateRef),
				compiled: Ref.get(compiledRef),
				recent,
				seats: Ref.get(seatsRef),
				pendingKnocks: Ref.get(knocksRef),
				registerSeat,
				unregisterSeat,
				syncSeats,
				projectSnapshot,
				handleLine,
				handleCommandInput,
				handleKnock,
				removeKnock,
				holdsInvite,
				complete,
				actions,
				debug,
				updateContent,
				exportLog,
			});
		});

	static readonly layer = (options: TableEngineOptions) =>
		Layer.effect(TableEngine, TableEngine.make(options)).pipe(
			Layer.provideMerge(
				Supervillain.layer(Layer.empty).pipe(
					Layer.provideMerge(DoPlatform.layer({ tableId: THE_TABLE })),
					Layer.provideMerge(SecureRandom.layerWebCrypto)
				)
			)
		);
}
