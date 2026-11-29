import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { SqlEngine, SqlRowSchema } from "@supervillain/platform-do";
import type {
	DoSqlStorageLike,
	DoTransactionSyncLike,
	SqlRow,
} from "@supervillain/platform-do";
import { Effect, Layer, Option, Result, Schema } from "effect";
import { TestClock } from "effect/testing";

import { REGISTRY_POLICY, RegistryEngine } from "../src/RegistryEngine.ts";

const decodeRow = Schema.decodeUnknownOption(SqlRowSchema);

const sqliteLayer = (db: Database) => {
	const sql: DoSqlStorageLike = {
		exec: (query, ...bindings) => ({
			toArray: (): ReadonlyArray<SqlRow> =>
				db
					.query(query)
					.all(...bindings)
					.flatMap((row) => {
						const parsed = decodeRow(row);

						return Option.isSome(parsed) ? [parsed.value] : [];
					}),
		}),
	};

	const tx: DoTransactionSyncLike = {
		transactionSync: <A>(closure: () => A): A => {
			const run = db.transaction(closure);

			return run();
		},
	};

	return SqlEngine.layer(sql, tx);
};

const DAY_MS = 24 * 60 * 60 * 1000;

const START_MS = Date.UTC(2026, 0, 1);

const FP_GM = "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

const FP_OTHER = "SHA256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

const PLAYER_ACTOR = "key:SHA256:CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC";

const runRegistry = async <A, E>(
	db: Database,
	program: Effect.Effect<A, E, RegistryEngine>
): Promise<A> => {
	const layer = Layer.merge(
		RegistryEngine.layer.pipe(Layer.provide(sqliteLayer(db))),
		TestClock.layer()
	);

	return await Effect.runPromise(
		Effect.scoped(
			Effect.flatMap(Layer.build(layer), (ctx) =>
				Effect.provideContext(
					Effect.gen(function* () {
						yield* TestClock.setTime(START_MS);

						return yield* program;
					}),
					ctx
				)
			)
		)
	);
};

const withDb = async (body: (db: Database) => Promise<void>) => {
	const db = new Database(":memory:");

	try {
		await body(db);
	} finally {
		db.close();
	}
};

const countRows = (db: Database, query: string): number =>
	db.query(query).all().length;

const advanceDays = (days: number) => TestClock.adjust(days * DAY_MS);

describe("RegistryEngine", () => {
	test("touchHandle keeps an active handle alive past 210 days", async () => {
		await withDb(async (db) => {
			const outcome = await runRegistry(
				db,
				Effect.gen(function* () {
					const registry = yield* RegistryEngine;

					yield* registry.claimHandle("ana", FP_GM);
					yield* registry.claimHandle("idle", FP_OTHER);
					yield* registry.touchHandle("ana");

					for (let step = 0; step < 4; step += 1) {
						yield* advanceDays(100);
						yield* registry.touchHandle("ana");
					}

					const swept = yield* registry.sweepExpired;
					const owner = yield* registry.isOwner("ana", FP_GM);
					const idle = yield* registry.getHandle("idle");

					return { swept, owner, idle };
				})
			);

			expect(outcome.owner).toBe(true);
			expect(outcome.swept.expiredHandles).toEqual(["idle"]);
			expect(Option.isNone(outcome.idle)).toBe(true);
		});
	});

	test("touchHandle never revives a lapsed handle", async () => {
		await withDb(async (db) => {
			const outcome = await runRegistry(
				db,
				Effect.gen(function* () {
					const registry = yield* RegistryEngine;

					yield* registry.claimHandle("ana", FP_GM);
					yield* registry.touchHandle("ana");
					yield* advanceDays(REGISTRY_POLICY.claimDays + 1);
					yield* registry.touchHandle("ana");

					const owner = yield* registry.isOwner("ana", FP_GM);
					const swept = yield* registry.sweepExpired;

					return { owner, swept };
				})
			);

			expect(outcome.owner).toBe(false);
			expect(outcome.swept.expiredHandles).toEqual(["ana"]);
		});
	});

	test("sweepExpired purges a lapsed handle's tables, actors and pairings", async () => {
		await withDb(async (db) => {
			const outcome = await runRegistry(
				db,
				Effect.gen(function* () {
					const registry = yield* RegistryEngine;

					yield* registry.claimHandle("ana", FP_GM);

					for (const table of ["den", "keep"]) {
						yield* registry.registerTable({
							handle: "ana",
							table,
							ruleset: "draw-steel",
							lobby: true,
						});
						yield* registry.recordKnownActor("ana", table, PLAYER_ACTOR);
					}

					yield* registry.mintPairing("ana", FP_GM, "sv-abcdefghijklmnopqrst");
					yield* advanceDays(REGISTRY_POLICY.claimDays + 1);

					const swept = yield* registry.sweepExpired;
					yield* registry.completePurge("ana", "den");
					yield* registry.completePurge("ana", "keep");
					const reclaimed = yield* registry.claimHandle("ana", FP_OTHER);
					const lobby = yield* registry.listKnownTables(PLAYER_ACTOR);
					const ownerLobby = yield* registry.listKnownTables(`key:${FP_OTHER}`);
					const hasDen = yield* registry.hasTable("ana", "den");

					return { swept, reclaimed, lobby, ownerLobby, hasDen };
				})
			);

			expect(outcome.swept).toEqual({
				expiredHandles: ["ana"],
				purgedTables: [
					{ handle: "ana", table: "den" },
					{ handle: "ana", table: "keep" },
				],
			});
			expect(outcome.reclaimed).toEqual({
				kind: "claimed",
				handle: "ana",
				keys: [FP_OTHER],
				purgedTables: [],
			});
			expect(outcome.lobby).toEqual([]);
			expect(outcome.ownerLobby).toEqual([]);
			expect(outcome.hasDen).toBe(false);
			expect(countRows(db, "SELECT * FROM sv_tables")).toBe(0);
			expect(countRows(db, "SELECT * FROM sv_known_actors")).toBe(0);
			expect(countRows(db, "SELECT * FROM sv_pairings")).toBe(0);
			expect(countRows(db, "SELECT * FROM sv_pending_purges")).toBe(0);
		});
	});

	test("a lapsed handle stays unclaimable until every table purge completes", async () => {
		await withDb(async (db) => {
			const outcome = await runRegistry(
				db,
				Effect.gen(function* () {
					const registry = yield* RegistryEngine;

					yield* registry.claimHandle("ana", FP_GM);

					for (const table of ["den", "keep"]) {
						yield* registry.registerTable({
							handle: "ana",
							table,
							ruleset: "pf2e",
							lobby: false,
						});
					}

					yield* advanceDays(REGISTRY_POLICY.claimDays + 1);

					const refused = yield* Effect.result(
						registry.claimHandle("ana", FP_OTHER)
					);

					const pending = yield* registry.listPendingPurges;
					const retried = yield* registry.sweepExpired;

					yield* registry.completePurge("ana", "den");

					const stillRefused = yield* Effect.result(
						registry.claimHandle("ana", FP_OTHER)
					);

					const partial = yield* registry.sweepExpired;

					yield* registry.completePurge("ana", "keep");

					const drained = yield* registry.sweepExpired;
					const reclaimed = yield* registry.claimHandle("ana", FP_OTHER);
					const record = yield* registry.getHandle("ana");

					return {
						refused,
						pending,
						retried,
						stillRefused,
						partial,
						drained,
						reclaimed,
						record,
					};
				})
			);

			const both = [
				{ handle: "ana", table: "den" },
				{ handle: "ana", table: "keep" },
			];

			expect(
				Result.isFailure(outcome.refused) ? outcome.refused.failure.status : 0
			).toBe(503);
			expect(outcome.pending).toEqual(both);
			expect(outcome.retried).toEqual({
				expiredHandles: [],
				purgedTables: both,
			});
			expect(
				Result.isFailure(outcome.stillRefused)
					? outcome.stillRefused.failure.status
					: 0
			).toBe(503);
			expect(outcome.partial.purgedTables).toEqual([
				{ handle: "ana", table: "keep" },
			]);
			expect(outcome.drained.purgedTables).toEqual([]);
			expect(outcome.reclaimed).toEqual({
				kind: "claimed",
				handle: "ana",
				keys: [FP_OTHER],
				purgedTables: [],
			});
			expect(
				Option.map(outcome.record, (held) => held.seenAt - held.claimedAt)
			).toEqual(Option.some(0));
			expect(countRows(db, "SELECT * FROM sv_tables")).toBe(0);
			expect(countRows(db, "SELECT * FROM sv_pending_purges")).toBe(0);
		});
	});

	test("a pending purge never blocks other handles", async () => {
		await withDb(async (db) => {
			const outcome = await runRegistry(
				db,
				Effect.gen(function* () {
					const registry = yield* RegistryEngine;

					yield* registry.claimHandle("ana", FP_GM);
					yield* registry.registerTable({
						handle: "ana",
						table: "den",
						ruleset: "draw-steel",
						lobby: true,
					});
					yield* advanceDays(REGISTRY_POLICY.claimDays + 1);

					return yield* registry.claimHandle("bo", FP_OTHER);
				})
			);

			expect(outcome).toEqual({
				kind: "claimed",
				handle: "bo",
				keys: [FP_OTHER],
				purgedTables: [{ handle: "ana", table: "den" }],
			});
		});
	});

	test("hasTable is false until the table is pushed", async () => {
		await withDb(async (db) => {
			const outcome = await runRegistry(
				db,
				Effect.gen(function* () {
					const registry = yield* RegistryEngine;

					yield* registry.claimHandle("ana", FP_GM);

					const before = yield* registry.hasTable("ana", "den");

					yield* registry.registerTable({
						handle: "ana",
						table: "den",
						ruleset: "draw-steel",
						lobby: true,
					});

					const after = yield* registry.hasTable("ana", "den");
					const other = yield* registry.hasTable("ana", "keep");
					const unclaimed = yield* registry.hasTable("bo", "den");
					const invalid = yield* registry.hasTable("ana", "../den");

					return { before, after, other, unclaimed, invalid };
				})
			);

			expect(outcome).toEqual({
				before: false,
				after: true,
				other: false,
				unclaimed: false,
				invalid: false,
			});
		});
	});

	test("claimHandle rate-limits new claims per bucket but not relinks", async () => {
		await withDb(async (db) => {
			const outcome = await runRegistry(
				db,
				Effect.gen(function* () {
					const registry = yield* RegistryEngine;
					const bucket = "203.0.113.0/24";

					const names = ["ana", "bo", "cy", "di", "ed"];

					const accepted = yield* Effect.forEach(
						names,
						(name) => registry.claimHandle(name, FP_GM, bucket),
						{ concurrency: 1 }
					);

					const limited = yield* Effect.result(
						registry.claimHandle("fy", FP_GM, bucket)
					);

					const relink = yield* registry.claimHandle("ana", FP_GM, bucket);

					const elsewhere = yield* registry.claimHandle(
						"fy",
						FP_GM,
						"198.51.100.0/24"
					);

					yield* TestClock.adjust(REGISTRY_POLICY.claimWindowMs + 1);
					yield* registry.sweepExpired;

					const later = yield* registry.claimHandle("gu", FP_GM, bucket);

					return { accepted, limited, relink, elsewhere, later };
				})
			);

			expect(outcome.accepted.map((claim) => claim.kind)).toEqual([
				"claimed",
				"claimed",
				"claimed",
				"claimed",
				"claimed",
			]);
			expect(
				Result.isFailure(outcome.limited) ? outcome.limited.failure.status : 0
			).toBe(429);
			expect(outcome.relink.kind).toBe("holds");
			expect(outcome.elsewhere.kind).toBe("claimed");
			expect(outcome.later.kind).toBe("claimed");
			expect(countRows(db, "SELECT * FROM sv_claim_rate")).toBe(1);
		});
	});

	test("claimHandle refuses reserved handles", async () => {
		await withDb(async (db) => {
			const refused = await runRegistry(
				db,
				Effect.result(
					Effect.flatMap(RegistryEngine, (registry) =>
						registry.claimHandle("sandbox", FP_GM)
					)
				)
			);

			expect(Result.isFailure(refused) ? refused.failure.status : 0).toBe(400);
		});
	});

	test("consumeNonce accepts once, refuses a replay, and accepts again after expiry", async () => {
		await withDb(async (db) => {
			const outcome = await runRegistry(
				db,
				Effect.gen(function* () {
					const registry = yield* RegistryEngine;
					const ttlMs = 60_000;

					const first = yield* registry.consumeNonce(FP_GM, "n-1", ttlMs);
					const replay = yield* registry.consumeNonce(FP_GM, "n-1", ttlMs);
					const otherKey = yield* registry.consumeNonce(FP_OTHER, "n-1", ttlMs);

					yield* TestClock.adjust(ttlMs - 1);

					const stillFresh = yield* registry.consumeNonce(FP_GM, "n-1", ttlMs);

					yield* TestClock.adjust(1);

					const expired = yield* registry.consumeNonce(FP_GM, "n-1", ttlMs);
					const replayAgain = yield* registry.consumeNonce(FP_GM, "n-1", ttlMs);

					const invalid = yield* Effect.result(
						registry.consumeNonce(FP_GM, "", ttlMs)
					);

					yield* TestClock.adjust(ttlMs);
					yield* registry.sweepExpired;

					return {
						first,
						replay,
						otherKey,
						stillFresh,
						expired,
						replayAgain,
						invalid,
					};
				})
			);

			expect(outcome.first).toBe(true);
			expect(outcome.replay).toBe(false);
			expect(outcome.otherKey).toBe(true);
			expect(outcome.stillFresh).toBe(false);
			expect(outcome.expired).toBe(true);
			expect(outcome.replayAgain).toBe(false);
			expect(
				Result.isFailure(outcome.invalid) ? outcome.invalid.failure.status : 0
			).toBe(400);
			expect(countRows(db, "SELECT * FROM sv_nonces")).toBe(0);
		});
	});
});
