import {
	HANDLE_RULE,
	isFingerprint,
	isHandle,
	isReservedHandle,
	isTableName,
	RulesetNameSchema,
	TABLE_RULE,
} from "@supervillain/cloud-protocol";
import type { LobbyTableEntry } from "@supervillain/cloud-protocol";
import type { RulesetName } from "@supervillain/domain";
import { SqlEngine } from "@supervillain/platform-do";
import type { DoLogError, SqlRow } from "@supervillain/platform-do";
import {
	Clock,
	Context,
	Effect,
	Layer,
	Option,
	Predicate,
	Schema,
} from "effect";

export class RegistryError extends Schema.TaggedError<RegistryError>()(
	"RegistryError",
	{
		message: Schema.String,
		status: Schema.optionalKey(Schema.Int),
		cause: Schema.optionalKey(Schema.Defect()),
	}
) {}

export const REGISTRY_POLICY = {
	maxHandles: 4096,
	maxKeysPerHandle: 4,
	claimDays: 180,
	unlinkedDays: 30,
	pairingTtlMs: 15 * 60_000,
	claimsPerBucket: 5,
	claimWindowMs: 60 * 60_000,
	maxNonceLength: 128,
} as const;

const DAY_MS = 24 * 60 * 60 * 1000;

const INIT_HANDLES = `CREATE TABLE IF NOT EXISTS sv_handles (
	handle TEXT PRIMARY KEY,
	keys_json TEXT NOT NULL,
	claimed_at INTEGER NOT NULL,
	seen_at INTEGER NOT NULL
)`;

const INIT_PAIRINGS = `CREATE TABLE IF NOT EXISTS sv_pairings (
	code TEXT PRIMARY KEY,
	handle TEXT NOT NULL,
	created_by TEXT NOT NULL,
	expires_at INTEGER NOT NULL
)`;

const INIT_TABLES = `CREATE TABLE IF NOT EXISTS sv_tables (
	handle TEXT NOT NULL,
	table_name TEXT NOT NULL,
	ruleset TEXT NOT NULL,
	lobby INTEGER NOT NULL,
	seated INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (handle, table_name)
)`;

const INIT_KNOWN = `CREATE TABLE IF NOT EXISTS sv_known_actors (
	handle TEXT NOT NULL,
	table_name TEXT NOT NULL,
	actor TEXT NOT NULL,
	PRIMARY KEY (handle, table_name, actor)
)`;

const INIT_KNOWN_IDX =
	"CREATE INDEX IF NOT EXISTS sv_known_actors_actor_idx ON sv_known_actors (actor, table_name)";

const INIT_CLAIM_RATE = `CREATE TABLE IF NOT EXISTS sv_claim_rate (
	bucket TEXT NOT NULL,
	at INTEGER NOT NULL
)`;

const INIT_CLAIM_RATE_IDX =
	"CREATE INDEX IF NOT EXISTS sv_claim_rate_bucket_idx ON sv_claim_rate (bucket, at)";

const INIT_NONCES = `CREATE TABLE IF NOT EXISTS sv_nonces (
	key TEXT PRIMARY KEY,
	expires_at INTEGER NOT NULL
)`;

const INIT_NONCES_IDX =
	"CREATE INDEX IF NOT EXISTS sv_nonces_expires_idx ON sv_nonces (expires_at)";

const INIT_PENDING_PURGES = `CREATE TABLE IF NOT EXISTS sv_pending_purges (
	handle TEXT NOT NULL,
	table_name TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	PRIMARY KEY (handle, table_name)
)`;

const KeysJson = Schema.fromJsonString(Schema.Array(Schema.String));

const decodeKeys = Schema.decodeUnknownEffect(KeysJson);

const encodeKeys = Schema.encodeEffect(KeysJson);

const decodeRuleset = Schema.decodeUnknownOption(RulesetNameSchema);

const mapSql = (cause: DoLogError): RegistryError =>
	new RegistryError({ message: cause.message, status: 500, cause });

const str = (row: SqlRow, key: string): string => {
	const value = row[key];

	return Predicate.isString(value) ? value : "";
};

const num = (row: SqlRow, key: string): number => {
	const value = row[key];

	return Predicate.isNumber(value) ? value : 0;
};

export interface HandleRecord {
	readonly handle: string;
	readonly keys: ReadonlyArray<string>;
	readonly claimedAt: number;
	readonly seenAt: number;
}

export interface PurgedTable {
	readonly handle: string;
	readonly table: string;
}

export interface SweepResult {
	readonly expiredHandles: ReadonlyArray<string>;
	readonly purgedTables: ReadonlyArray<PurgedTable>;
}

export type ClaimResult =
	| {
			readonly kind: "claimed";
			readonly handle: string;
			readonly keys: ReadonlyArray<string>;
			readonly purgedTables: ReadonlyArray<PurgedTable>;
	  }
	| {
			readonly kind: "holds";
			readonly handle: string;
			readonly keys: ReadonlyArray<string>;
	  }
	| {
			readonly kind: "held";
			readonly handle: string;
			readonly keys: ReadonlyArray<string>;
	  }
	| { readonly kind: "full" };

const isLapsed = (record: HandleRecord, now: number): boolean => {
	const days =
		record.seenAt > record.claimedAt
			? REGISTRY_POLICY.claimDays
			: REGISTRY_POLICY.unlinkedDays;

	return now - record.seenAt > days * DAY_MS;
};

const LIVE_HANDLE_CLAUSE = `handle = ? AND (
	(seen_at > claimed_at AND ? - seen_at <= ${REGISTRY_POLICY.claimDays * DAY_MS})
	OR (seen_at <= claimed_at AND ? - seen_at <= ${REGISTRY_POLICY.unlinkedDays * DAY_MS})
)`;

const toEntry = (
	row: SqlRow,
	ownerHandles: ReadonlySet<string>
): LobbyTableEntry => {
	const handle = str(row, "handle");
	const parsedRuleset = decodeRuleset(str(row, "ruleset"));

	return {
		handle,
		table: str(row, "table_name"),
		ruleset: Option.getOrElse(parsedRuleset, () => "draw-steel" as const),
		seated: num(row, "seated"),
		owner: ownerHandles.has(handle),
	};
};

export class RegistryEngine extends Context.Service<
	RegistryEngine,
	{
		readonly claimHandle: (
			handle: string,
			fingerprint: string,
			bucket?: string
		) => Effect.Effect<ClaimResult, RegistryError>;
		readonly touchHandle: (
			handle: string
		) => Effect.Effect<void, RegistryError>;
		readonly hasTable: (
			handle: string,
			table: string
		) => Effect.Effect<boolean, RegistryError>;
		readonly consumeNonce: (
			fingerprint: string,
			nonce: string,
			ttlMs: number
		) => Effect.Effect<boolean, RegistryError>;
		readonly getHandle: (
			handle: string
		) => Effect.Effect<Option.Option<HandleRecord>, RegistryError>;
		readonly isOwner: (
			handle: string,
			fingerprint: string
		) => Effect.Effect<boolean, RegistryError>;
		readonly mintPairing: (
			handle: string,
			fingerprint: string,
			code: string
		) => Effect.Effect<number, RegistryError>;
		readonly redeemPairing: (
			handle: string,
			fingerprint: string,
			code: string
		) => Effect.Effect<ReadonlyArray<string>, RegistryError>;
		readonly registerTable: (input: {
			readonly handle: string;
			readonly table: string;
			readonly ruleset: RulesetName;
			readonly lobby: boolean;
			readonly seated?: number;
		}) => Effect.Effect<void, RegistryError>;
		readonly setSeated: (
			handle: string,
			table: string,
			seated: number
		) => Effect.Effect<void, RegistryError>;
		readonly recordKnownActor: (
			handle: string,
			table: string,
			actor: string
		) => Effect.Effect<void, RegistryError>;
		readonly removeKnownActor: (
			handle: string,
			table: string,
			actor: string
		) => Effect.Effect<void, RegistryError>;
		readonly listKnownTables: (
			actor: string
		) => Effect.Effect<ReadonlyArray<LobbyTableEntry>, RegistryError>;
		readonly resolveShorthand: (
			table: string,
			actor: string
		) => Effect.Effect<ReadonlyArray<LobbyTableEntry>, RegistryError>;
		readonly sweepExpired: Effect.Effect<SweepResult, RegistryError>;
		readonly listPendingPurges: Effect.Effect<
			ReadonlyArray<PurgedTable>,
			RegistryError
		>;
		readonly completePurge: (
			handle: string,
			table: string
		) => Effect.Effect<void, RegistryError>;
	}
>()("@supervillain/cloud/RegistryEngine") {
	static readonly make = Effect.gen(function* () {
		const sql = yield* SqlEngine;

		yield* sql
			.batch([
				{ query: INIT_HANDLES },
				{ query: INIT_PAIRINGS },
				{ query: INIT_TABLES },
				{ query: INIT_KNOWN },
				{ query: INIT_KNOWN_IDX },
				{ query: INIT_CLAIM_RATE },
				{ query: INIT_CLAIM_RATE_IDX },
				{ query: INIT_NONCES },
				{ query: INIT_NONCES_IDX },
				{ query: INIT_PENDING_PURGES },
			])
			.pipe(Effect.mapError(mapSql));

		const decodeHandleRow = Effect.fn("RegistryEngine.decodeHandleRow")(
			function* (row: SqlRow) {
				const keys = yield* decodeKeys(str(row, "keys_json")).pipe(
					Effect.mapError(
						(cause) =>
							new RegistryError({
								message: `corrupt handle keys: ${cause.message}`,
								status: 500,
								cause,
							})
					)
				);

				const record: HandleRecord = {
					handle: str(row, "handle"),
					keys,
					claimedAt: num(row, "claimed_at"),
					seenAt: num(row, "seen_at"),
				};

				return record;
			}
		);

		const getHandle = Effect.fn("RegistryEngine.getHandle")(function* (
			handle: string
		) {
			const rows = yield* sql
				.exec(
					"SELECT handle, keys_json, claimed_at, seen_at FROM sv_handles WHERE handle = ?",
					[handle]
				)
				.pipe(Effect.mapError(mapSql));

			const [first] = rows;

			if (first === undefined) {
				return Option.none<HandleRecord>();
			}

			return Option.some(yield* decodeHandleRow(first));
		});

		const listAllHandles = Effect.fn("RegistryEngine.listAllHandles")(
			function* () {
				const rows = yield* sql
					.exec("SELECT handle, keys_json, claimed_at, seen_at FROM sv_handles")
					.pipe(Effect.mapError(mapSql));

				return yield* Effect.forEach(rows, decodeHandleRow, { concurrency: 1 });
			}
		);

		const listPendingPurges = sql
			.exec(
				"SELECT handle, table_name FROM sv_pending_purges ORDER BY created_at, handle, table_name"
			)
			.pipe(
				Effect.map((rows) =>
					rows.map((row): PurgedTable => ({
						handle: str(row, "handle"),
						table: str(row, "table_name"),
					}))
				),
				Effect.mapError(mapSql),
				Effect.withSpan("RegistryEngine.listPendingPurges")
			);

		const purgePending = Effect.fn("RegistryEngine.purgePending")(function* (
			handle: string
		) {
			const rows = yield* sql
				.exec(
					"SELECT 1 AS pending FROM sv_pending_purges WHERE handle = ? LIMIT 1",
					[handle]
				)
				.pipe(Effect.mapError(mapSql));

			return rows.length > 0;
		});

		const completePurge = Effect.fn("RegistryEngine.completePurge")(function* (
			handle: string,
			table: string
		) {
			yield* sql
				.exec(
					"DELETE FROM sv_pending_purges WHERE handle = ? AND table_name = ?",
					[handle, table]
				)
				.pipe(Effect.mapError(mapSql));
		});

		const sweepExpired = Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis;
			const handles = yield* listAllHandles();

			const expiredHandles = handles
				.filter((record) => isLapsed(record, now))
				.map((record) => record.handle);

			const statements = [
				{
					query: "DELETE FROM sv_pairings WHERE expires_at <= ?",
					params: [now],
				},
				{
					query: "DELETE FROM sv_nonces WHERE expires_at <= ?",
					params: [now],
				},
				{
					query: "DELETE FROM sv_claim_rate WHERE at <= ?",
					params: [now - REGISTRY_POLICY.claimWindowMs],
				},
				...expiredHandles.flatMap((handle) => [
					{
						query:
							"INSERT OR IGNORE INTO sv_pending_purges (handle, table_name, created_at) SELECT handle, table_name, ? FROM sv_tables WHERE handle = ?",
						params: [now, handle],
					},
					{ query: "DELETE FROM sv_tables WHERE handle = ?", params: [handle] },
					{
						query: "DELETE FROM sv_known_actors WHERE handle = ?",
						params: [handle],
					},
					{
						query: "DELETE FROM sv_pairings WHERE handle = ?",
						params: [handle],
					},
					{
						query: "DELETE FROM sv_handles WHERE handle = ?",
						params: [handle],
					},
				]),
			];

			yield* sql.batch(statements).pipe(Effect.mapError(mapSql));

			const result: SweepResult = {
				expiredHandles,
				purgedTables: yield* listPendingPurges,
			};

			return result;
		}).pipe(Effect.withSpan("RegistryEngine.sweepExpired"));

		const recentClaims = Effect.fn("RegistryEngine.recentClaims")(function* (
			bucket: string,
			now: number
		) {
			const rows = yield* sql
				.exec(
					"SELECT COUNT(*) AS total FROM sv_claim_rate WHERE bucket = ? AND at > ?",
					[bucket, now - REGISTRY_POLICY.claimWindowMs]
				)
				.pipe(Effect.mapError(mapSql));

			return rows[0] === undefined ? 0 : num(rows[0], "total");
		});

		const claimHandle = Effect.fn("RegistryEngine.claimHandle")(function* (
			handle: string,
			fingerprint: string,
			bucket?: string
		) {
			if (!isHandle(handle)) {
				return yield* new RegistryError({
					message: `handle must be ${HANDLE_RULE}`,
					status: 400,
				});
			}

			if (isReservedHandle(handle)) {
				return yield* new RegistryError({
					message: `the handle ${handle} is reserved`,
					status: 400,
				});
			}

			if (!isFingerprint(fingerprint)) {
				return yield* new RegistryError({
					message: "invalid SSH key fingerprint",
					status: 400,
				});
			}

			const now = yield* Clock.currentTimeMillis;
			const current = yield* getHandle(handle);

			if (Option.isSome(current)) {
				const held = current.value;

				if (held.keys.includes(fingerprint)) {
					const nextSeen = Math.max(now, held.claimedAt + 1);

					yield* sql
						.exec("UPDATE sv_handles SET seen_at = ? WHERE handle = ?", [
							nextSeen,
							handle,
						])
						.pipe(Effect.mapError(mapSql));

					const result: ClaimResult = {
						kind: "holds",
						handle,
						keys: held.keys,
					};

					return result;
				}

				if (!isLapsed(held, now)) {
					const result: ClaimResult = {
						kind: "held",
						handle,
						keys: held.keys,
					};

					return result;
				}
			}

			const rateBucket = bucket ?? "";

			if (rateBucket !== "") {
				const recent = yield* recentClaims(rateBucket, now);

				if (recent >= REGISTRY_POLICY.claimsPerBucket) {
					return yield* new RegistryError({
						message:
							"too many new handle claims from your address · try again in an hour",
						status: 429,
					});
				}
			}

			const swept = yield* sweepExpired;

			if (yield* purgePending(handle)) {
				return yield* new RegistryError({
					message:
						"previous tables for this handle are still being purged; try again shortly",
					status: 503,
				});
			}

			const countRows = yield* sql
				.exec("SELECT COUNT(*) AS total FROM sv_handles")
				.pipe(Effect.mapError(mapSql));

			const total = countRows[0] === undefined ? 0 : num(countRows[0], "total");

			if (total >= REGISTRY_POLICY.maxHandles) {
				const result: ClaimResult = { kind: "full" };

				return result;
			}

			const keys = [fingerprint];

			const encoded = yield* encodeKeys(keys).pipe(
				Effect.mapError(
					(cause) =>
						new RegistryError({
							message: `cannot encode handle keys: ${cause.message}`,
							status: 500,
							cause,
						})
				)
			);

			const rateStatements =
				rateBucket === ""
					? []
					: [
							{
								query: "INSERT INTO sv_claim_rate (bucket, at) VALUES (?, ?)",
								params: [rateBucket, now],
							},
						];

			const claimStatements = [
				{
					query:
						"INSERT OR REPLACE INTO sv_handles (handle, keys_json, claimed_at, seen_at) VALUES (?, ?, ?, ?)",
					params: [handle, encoded, now, now],
				},
				...rateStatements,
			];

			yield* sql.batch(claimStatements).pipe(Effect.mapError(mapSql));

			const result: ClaimResult = {
				kind: "claimed",
				handle,
				keys,
				purgedTables: swept.purgedTables,
			};

			return result;
		});

		const touchHandle = Effect.fn("RegistryEngine.touchHandle")(function* (
			handle: string
		) {
			if (!isHandle(handle)) {
				return;
			}

			const now = yield* Clock.currentTimeMillis;

			yield* sql
				.exec(
					`UPDATE sv_handles SET seen_at = MAX(seen_at, ?, claimed_at + 1) WHERE ${LIVE_HANDLE_CLAUSE}`,
					[now, handle, now, now]
				)
				.pipe(Effect.mapError(mapSql));
		});

		const hasTable = Effect.fn("RegistryEngine.hasTable")(function* (
			handle: string,
			table: string
		) {
			if (!isHandle(handle) || !isTableName(table)) {
				return false;
			}

			const record = yield* getHandle(handle);
			const now = yield* Clock.currentTimeMillis;

			if (Option.isNone(record) || isLapsed(record.value, now)) {
				return false;
			}

			const rows = yield* sql
				.exec(
					"SELECT 1 AS present FROM sv_tables WHERE handle = ? AND table_name = ? LIMIT 1",
					[handle, table]
				)
				.pipe(Effect.mapError(mapSql));

			return rows.length > 0;
		});

		const consumeNonce = Effect.fn("RegistryEngine.consumeNonce")(function* (
			fingerprint: string,
			nonce: string,
			ttlMs: number
		) {
			if (!isFingerprint(fingerprint)) {
				return yield* new RegistryError({
					message: "invalid SSH key fingerprint",
					status: 400,
				});
			}

			if (nonce === "" || nonce.length > REGISTRY_POLICY.maxNonceLength) {
				return yield* new RegistryError({
					message: `nonce must be 1 to ${REGISTRY_POLICY.maxNonceLength} characters`,
					status: 400,
				});
			}

			if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
				return yield* new RegistryError({
					message: "nonce lifetime must be a positive number of milliseconds",
					status: 400,
				});
			}

			const now = yield* Clock.currentTimeMillis;
			const expiresAt = now + Math.ceil(ttlMs);

			yield* sql
				.exec("DELETE FROM sv_nonces WHERE expires_at <= ?", [now])
				.pipe(Effect.mapError(mapSql));

			const inserted = yield* sql
				.exec(
					`INSERT INTO sv_nonces (key, expires_at) VALUES (?, ?)
					 ON CONFLICT(key) DO UPDATE SET expires_at = excluded.expires_at
					 WHERE sv_nonces.expires_at <= ?
					 RETURNING key`,
					[`${fingerprint}:${nonce}`, expiresAt, now]
				)
				.pipe(Effect.mapError(mapSql));

			return inserted.length > 0;
		});

		const isOwner = Effect.fn("RegistryEngine.isOwner")(function* (
			handle: string,
			fingerprint: string
		) {
			const record = yield* getHandle(handle);

			if (Option.isNone(record)) {
				return false;
			}

			const now = yield* Clock.currentTimeMillis;

			return (
				!isLapsed(record.value, now) && record.value.keys.includes(fingerprint)
			);
		});

		const mintPairing = Effect.fn("RegistryEngine.mintPairing")(function* (
			handle: string,
			fingerprint: string,
			code: string
		) {
			const owns = yield* isOwner(handle, fingerprint);

			if (!owns) {
				return yield* new RegistryError({
					message: `your key does not hold the handle ${handle}`,
					status: 403,
				});
			}

			const now = yield* Clock.currentTimeMillis;
			const expiresAt = now + REGISTRY_POLICY.pairingTtlMs;

			yield* sql
				.batch([
					{
						query: "DELETE FROM sv_pairings WHERE expires_at <= ?",
						params: [now],
					},
					{
						query:
							"INSERT OR REPLACE INTO sv_pairings (code, handle, created_by, expires_at) VALUES (?, ?, ?, ?)",
						params: [code, handle, fingerprint, expiresAt],
					},
				])
				.pipe(Effect.mapError(mapSql));

			return expiresAt;
		});

		const redeemPairing = Effect.fn("RegistryEngine.redeemPairing")(function* (
			handle: string,
			fingerprint: string,
			code: string
		) {
			if (!isFingerprint(fingerprint)) {
				return yield* new RegistryError({
					message: "invalid SSH key fingerprint",
					status: 400,
				});
			}

			const now = yield* Clock.currentTimeMillis;

			const rows = yield* sql
				.exec(
					"SELECT handle, expires_at FROM sv_pairings WHERE code = ? AND handle = ?",
					[code, handle]
				)
				.pipe(Effect.mapError(mapSql));

			const [row] = rows;

			if (row === undefined || num(row, "expires_at") <= now) {
				return yield* new RegistryError({
					message: "pairing code is missing or expired",
					status: 403,
				});
			}

			const current = yield* getHandle(handle);

			if (Option.isNone(current)) {
				return yield* new RegistryError({
					message: `handle ${handle} is no longer claimed`,
					status: 404,
				});
			}

			if (current.value.keys.includes(fingerprint)) {
				yield* sql
					.exec("DELETE FROM sv_pairings WHERE code = ?", [code])
					.pipe(Effect.mapError(mapSql));

				return current.value.keys;
			}

			if (current.value.keys.length >= REGISTRY_POLICY.maxKeysPerHandle) {
				return yield* new RegistryError({
					message: `handle ${handle} already has ${REGISTRY_POLICY.maxKeysPerHandle} keys`,
					status: 409,
				});
			}

			const keys = [...current.value.keys, fingerprint];

			const encoded = yield* encodeKeys(keys).pipe(
				Effect.mapError(
					(cause) =>
						new RegistryError({
							message: `cannot encode handle keys: ${cause.message}`,
							status: 500,
							cause,
						})
				)
			);

			yield* sql
				.batch([
					{
						query:
							"UPDATE sv_handles SET keys_json = ?, seen_at = ? WHERE handle = ?",
						params: [
							encoded,
							Math.max(now, current.value.claimedAt + 1),
							handle,
						],
					},
					{
						query: "DELETE FROM sv_pairings WHERE code = ?",
						params: [code],
					},
				])
				.pipe(Effect.mapError(mapSql));

			return keys;
		});

		const registerTable = Effect.fn("RegistryEngine.registerTable")(
			function* (input: {
				readonly handle: string;
				readonly table: string;
				readonly ruleset: RulesetName;
				readonly lobby: boolean;
				readonly seated?: number;
			}) {
				if (!isHandle(input.handle)) {
					return yield* new RegistryError({
						message: `handle must be ${HANDLE_RULE}`,
						status: 400,
					});
				}

				if (!isTableName(input.table)) {
					return yield* new RegistryError({
						message: `table name must be ${TABLE_RULE}`,
						status: 400,
					});
				}

				const now = yield* Clock.currentTimeMillis;

				const existing = yield* sql
					.exec(
						"SELECT seated FROM sv_tables WHERE handle = ? AND table_name = ?",
						[input.handle, input.table]
					)
					.pipe(Effect.mapError(mapSql));

				const seated =
					input.seated ??
					(existing[0] === undefined ? 0 : num(existing[0], "seated"));

				return yield* sql
					.batch([
						{
							query:
								"INSERT OR REPLACE INTO sv_tables (handle, table_name, ruleset, lobby, seated, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
							params: [
								input.handle,
								input.table,
								input.ruleset,
								input.lobby ? 1 : 0,
								seated,
								now,
							],
						},
						{
							query:
								"UPDATE sv_handles SET seen_at = MAX(seen_at, ?) WHERE handle = ?",
							params: [now, input.handle],
						},
					])
					.pipe(Effect.mapError(mapSql), Effect.asVoid);
			}
		);

		const setSeated = Effect.fn("RegistryEngine.setSeated")(function* (
			handle: string,
			table: string,
			seated: number
		) {
			const now = yield* Clock.currentTimeMillis;

			yield* sql
				.exec(
					"UPDATE sv_tables SET seated = ?, updated_at = ? WHERE handle = ? AND table_name = ?",
					[Math.max(0, Math.floor(seated)), now, handle, table]
				)
				.pipe(Effect.mapError(mapSql));
		});

		const recordKnownActor = Effect.fn("RegistryEngine.recordKnownActor")(
			function* (handle: string, table: string, actor: string) {
				if (!actor.startsWith("key:")) {
					return;
				}

				yield* sql
					.exec(
						"INSERT OR IGNORE INTO sv_known_actors (handle, table_name, actor) VALUES (?, ?, ?)",
						[handle, table, actor]
					)
					.pipe(Effect.mapError(mapSql));
			}
		);

		const removeKnownActor = Effect.fn("RegistryEngine.removeKnownActor")(
			function* (handle: string, table: string, actor: string) {
				yield* sql
					.exec(
						"DELETE FROM sv_known_actors WHERE handle = ? AND table_name = ? AND actor = ?",
						[handle, table, actor]
					)
					.pipe(Effect.mapError(mapSql));
			}
		);

		const ownedHandlesOf = Effect.fn("RegistryEngine.ownedHandlesOf")(
			function* (actor: string) {
				const owned = new Set<string>();

				if (!actor.startsWith("key:")) {
					return owned;
				}

				const fingerprint = actor.slice(4);
				const now = yield* Clock.currentTimeMillis;
				const handles = yield* listAllHandles();

				for (const record of handles) {
					if (!isLapsed(record, now) && record.keys.includes(fingerprint)) {
						owned.add(record.handle);
					}
				}

				return owned;
			}
		);

		const listKnownTables = Effect.fn("RegistryEngine.listKnownTables")(
			function* (actor: string) {
				if (!actor.startsWith("key:")) {
					return [];
				}

				const ownerHandles = yield* ownedHandlesOf(actor);

				const knownRows = yield* sql
					.exec(
						`SELECT t.handle, t.table_name, t.ruleset, t.seated
						 FROM sv_tables t
						 INNER JOIN sv_known_actors k
						   ON t.handle = k.handle AND t.table_name = k.table_name
						 WHERE k.actor = ? AND t.lobby = 1
						 ORDER BY t.updated_at DESC`,
						[actor]
					)
					.pipe(Effect.mapError(mapSql));

				const seen = new Map<string, LobbyTableEntry>();

				for (const row of knownRows) {
					const entry = toEntry(row, ownerHandles);
					seen.set(`${entry.handle}/${entry.table}`, entry);
				}

				for (const handle of ownerHandles) {
					const ownedRows = yield* sql
						.exec(
							`SELECT handle, table_name, ruleset, seated
							 FROM sv_tables
							 WHERE handle = ?
							 ORDER BY updated_at DESC`,
							[handle]
						)
						.pipe(Effect.mapError(mapSql));

					for (const row of ownedRows) {
						const entry = toEntry(row, ownerHandles);
						seen.set(`${entry.handle}/${entry.table}`, entry);
					}
				}

				return [...seen.values()];
			}
		);

		const resolveShorthand = Effect.fn("RegistryEngine.resolveShorthand")(
			function* (table: string, actor: string) {
				if (!isTableName(table) || !actor.startsWith("key:")) {
					return [];
				}

				const all = yield* listKnownTables(actor);

				return all.filter((entry) => entry.table === table);
			}
		);

		return RegistryEngine.of({
			claimHandle,
			touchHandle,
			hasTable,
			consumeNonce,
			getHandle,
			isOwner,
			mintPairing,
			redeemPairing,
			registerTable,
			setSeated,
			recordKnownActor,
			removeKnownActor,
			listKnownTables,
			resolveShorthand,
			sweepExpired,
			listPendingPurges,
			completePurge,
		});
	});

	static readonly layer = Layer.effect(RegistryEngine, RegistryEngine.make);
}
