import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import * as Domain from "@alchemy.run/domain";
import { Platform } from "@alchemy.run/domain/Platform";
import type { AggregateStore, ModelHost } from "@alchemy.run/domain/Platform";
import {
	Cause,
	DateTime,
	Deferred,
	Effect,
	Exit,
	Fiber,
	Layer,
	Option,
	Schema,
	Stream,
} from "effect";
import { SecureRandom } from "effect/crypto";
import { TestClock } from "effect/testing";

import {
	DoLog,
	DoLogError,
	DoPlatform,
	formatJsonl,
	parseJsonl,
	SqlEngine,
	SqlRowSchema,
} from "../src/index.ts";
import type {
	DoSqlStorageLike,
	DoTransactionSyncLike,
	Line,
	SqlRow,
} from "../src/index.ts";

class Refused extends Domain.Rejection("Refused", {
	message: Schema.String,
}) {}

class Added extends Domain.Event("Added", {
	actor: Schema.String,
	n: Schema.Int,
}) {}

class Poisoned extends Domain.Event("Poisoned", {
	actor: Schema.String,
}) {}

class Add extends Domain.Command("Add", {
	target: Schema.String,
	input: { actor: Schema.String, n: Schema.Int },
	events: [Added],
	rejects: [Refused],
	reply: { total: Schema.Int },
}) {}

class Double extends Domain.Command("Double", {
	target: Schema.String,
	input: { actor: Schema.String, n: Schema.Int },
	events: [Added],
	rejects: [Refused],
}) {}

class Poison extends Domain.Command("Poison", {
	target: Schema.String,
	input: { actor: Schema.String },
	events: [Added, Poisoned],
	rejects: [Refused],
}) {}

class Tally extends Domain.Aggregate("Tally", {
	id: Schema.String,
	state: Schema.Struct({ total: Schema.Int }),
	initial: { total: 0 },
	commands: [Add, Double, Poison],
	decide: {
		Add: (_state, command) =>
			command.n < 0
				? new Refused({ message: "not today" })
				: [new Added({ actor: command.actor, n: command.n })],
		Double: (_state, command) => [
			new Added({ actor: command.actor, n: command.n }),
			new Added({ actor: command.actor, n: command.n }),
		],
		Poison: (_state, command) => [
			new Added({ actor: command.actor, n: 1 }),
			new Poisoned({ actor: command.actor }),
		],
	},
	evolve: {
		Added: (state, event) => ({ total: state.total + event.n }),
		Poisoned: () => {
			throw new Error("evolve blew up");
		},
	},
	reply: {
		Add: (state) => ({ total: state.total }),
	},
}) {}

class ToyModel extends Domain.Model("ToyModel", { aggregates: [Tally] }) {}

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

const capture = (stores: Deferred.Deferred<AggregateStore>) =>
	Layer.effect(
		Platform,
		Effect.gen(function* () {
			const inner = yield* Platform;

			return Platform.of({
				model: (hosted) =>
					Effect.map(inner.model(hosted), (host): ModelHost => ({
						...host,
						aggregate: (aggregate, kit) =>
							Effect.tap(host.aggregate(aggregate, kit), (store) =>
								Deferred.succeed(stores, store)
							),
					})),
			});
		})
	);

const withSqlite = <A, E, R>(
	db: Database,
	body: (store: AggregateStore) => Effect.Effect<A, E, R>
) =>
	Effect.gen(function* () {
		const stores = yield* Deferred.make<AggregateStore>();
		const sqlLayer = sqliteLayer(db);

		const doPlatform = DoPlatform.layer({ tableId: "table" }).pipe(
			Layer.provide(sqlLayer)
		);

		const layer = ToyModel.layer(Layer.empty).pipe(
			Layer.provide(capture(stores)),
			Layer.provideMerge(doPlatform),
			Layer.provide(SecureRandom.layerWebCrypto)
		);

		return yield* Effect.scoped(
			Effect.flatMap(Layer.build(layer), (context) =>
				Effect.provideContext(
					Effect.flatMap(Deferred.await(stores), body),
					context
				)
			)
		);
	});

const add = (n: number, actor = "gm") => new Add({ actor, n });

const withLog = <A, E>(
	db: Database,
	body: (log: DoLog["Service"]) => Effect.Effect<A, E>
) =>
	Effect.scoped(
		Effect.flatMap(
			Layer.build(DoLog.layer.pipe(Layer.provide(sqliteLayer(db)))),
			(context) => Effect.provideContext(Effect.flatMap(DoLog, body), context)
		)
	);

const Count = Schema.Struct({ n: Schema.Finite });

const decodeCount = Schema.decodeUnknownSync(Count);

const countOf = (db: Database, table: string) =>
	decodeCount(db.query(`SELECT COUNT(*) AS n FROM ${table}`).get()).n;

const goodLines: ReadonlyArray<Line> = [
	{
		actor: "gm",
		seq: 1,
		timestamp: "2026-11-28T10:00:00.000Z",
		type: "Added",
		payload: { n: 3 },
	},
	{
		actor: "key:alice",
		seq: 2,
		timestamp: "2026-11-28T10:00:01.000Z",
		type: "Added",
		payload: { n: 7 },
	},
];

const poisonedLines: ReadonlyArray<Line> = [
	{
		actor: "gm",
		seq: 1,
		timestamp: "2026-11-28T10:00:00.000Z",
		type: "Added",
		payload: { n: 1 },
	},
	{
		actor: "gm",
		seq: 2,
		timestamp: "2026-11-28T10:00:01.000Z",
		type: "Teleported",
		payload: { to: "moon" },
	},
];

const decodeAdded = Schema.decodeUnknownEffect(
	Schema.Struct({ actor: Schema.String, n: Schema.Int })
);

describe("DoPlatform", () => {
	test("writes an accepted command to SQLite, exports verbatim JSONL, and emits changes", async () => {
		const db = new Database(":memory:");

		try {
			const result = await Effect.runPromise(
				withSqlite(db, (store) =>
					Effect.gen(function* () {
						const tally = yield* Tally;
						const log = yield* DoLog;
						const watching = yield* Deferred.make<boolean>();

						const changes = yield* Effect.forkChild(
							store.changes("table").pipe(
								Stream.tap(() => Deferred.succeed(watching, true)),
								Stream.take(2),
								Stream.runCollect
							)
						);

						yield* Deferred.await(watching);
						const receipt = yield* tally.send("table", add(4, "key:alice"));

						return {
							receipt,
							total: yield* tally.get("table"),
							stored: yield* store.state("table"),
							seen: yield* Fiber.join(changes),
							jsonl: yield* log.exportJsonl,
						};
					})
				)
			);

			expect(result.receipt.reply).toEqual({ total: 4 });
			expect(result.receipt.version).toBe(1);
			expect(result.total).toEqual({ total: 4 });
			expect(result.stored).toEqual({ state: { total: 4 }, version: 1 });
			expect(result.seen).toEqual([
				{ state: null, version: 0 },
				{ state: { total: 4 }, version: 1 },
			]);

			const parsed = parseJsonl(result.jsonl);
			expect(parsed.problems).toEqual([]);
			expect(parsed.lines).toHaveLength(1);
			const [first] = parsed.lines;
			expect(first).toMatchObject({
				actor: "key:alice",
				seq: 1,
				type: "Added",
				payload: { n: 4 },
			});
			expect(formatJsonl(parsed.lines)).toBe(result.jsonl);
			const stamp = first?.timestamp ?? "not a time";
			expect(Option.map(DateTime.make(stamp), DateTime.formatIso)).toEqual(
				Option.some(stamp)
			);
		} finally {
			db.close();
		}
	});

	test("replays persisted SQLite events across Durable Object restarts and keeps idempotent receipts", async () => {
		const dir = mkdtempSync(path.join(tmpdir(), "sv-do-"));
		const dbPath = path.join(dir, "table.sqlite");

		try {
			const firstDb = new Database(dbPath);

			const firstReceipt = await Effect.runPromise(
				withSqlite(firstDb, () =>
					Effect.gen(function* () {
						const tally = yield* Tally;

						const r1 = yield* tally.send("table", add(1), {
							commandId: "cmd-1",
						});

						yield* tally.send("table", new Double({ actor: "key:bob", n: 2 }), {
							commandId: "cmd-2",
						});

						return r1;
					})
				)
			);

			firstDb.close();

			const secondDb = new Database(dbPath);

			const reopened = await Effect.runPromise(
				withSqlite(secondDb, (store) =>
					Effect.gen(function* () {
						const tally = yield* Tally;

						const duplicate = yield* tally.send("table", add(1), {
							commandId: "cmd-1",
						});

						const total = yield* tally.get("table");

						const replayed = yield* store
							.tail("table", 0)
							.pipe(Stream.take(3), Stream.runCollect);

						const fields = yield* Effect.forEach(
							replayed,
							(stored) => decodeAdded(stored.event),
							{ concurrency: 1 }
						);

						const next = yield* tally.send("table", add(10));

						return { duplicate, total, replayed, fields, next };
					})
				)
			);

			secondDb.close();

			expect(reopened.duplicate).toEqual(firstReceipt);
			expect(reopened.total).toEqual({ total: 5 });
			expect(reopened.next.version).toBe(4);
			expect(reopened.fields).toEqual([
				{ actor: "gm", n: 1 },
				{ actor: "key:bob", n: 2 },
				{ actor: "key:bob", n: 2 },
			]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("imports verbatim events.jsonl into an empty DO log and exports identically", async () => {
		const db = new Database(":memory:");

		try {
			const seedLines: ReadonlyArray<Line> = [
				{
					actor: "gm",
					seq: 1,
					timestamp: "2026-11-28T10:00:00.000Z",
					type: "Added",
					payload: { n: 3 },
				},
				{
					actor: "key:alice",
					seq: 2,
					timestamp: "2026-11-28T10:00:01.000Z",
					type: "Added",
					payload: { n: 7 },
				},
			];

			const seedJsonl = formatJsonl(seedLines);
			const sqlLayer = sqliteLayer(db);

			const imported = await Effect.runPromise(
				Effect.flatMap(DoLog, (log) => log.importJsonl(seedJsonl)).pipe(
					Effect.provide(DoLog.layer.pipe(Layer.provide(sqlLayer)))
				)
			);

			expect(imported).toBe(2);

			const outcome = await Effect.runPromise(
				withSqlite(db, () =>
					Effect.gen(function* () {
						const tally = yield* Tally;
						const log = yield* DoLog;

						return {
							total: yield* tally.get("table"),
							exported: yield* log.exportJsonl,
						};
					})
				)
			);

			expect(outcome.total).toEqual({ total: 10 });
			expect(outcome.exported).toBe(seedJsonl);
		} finally {
			db.close();
		}
	});

	test("stamps each command monotonically even when the clock stands still", async () => {
		const db = new Database(":memory:");

		try {
			const sqlLayer = sqliteLayer(db);

			await Effect.runPromise(
				Effect.flatMap(DoLog, (log) =>
					log.importJsonl(
						formatJsonl([
							{
								actor: "gm",
								seq: 1,
								timestamp: "1970-01-01T00:00:05.000Z",
								type: "Added",
								payload: { n: 1 },
							},
						])
					)
				).pipe(Effect.provide(DoLog.layer.pipe(Layer.provide(sqlLayer))))
			);

			const exported = await Effect.runPromise(
				withSqlite(db, () =>
					Effect.gen(function* () {
						const tally = yield* Tally;
						const log = yield* DoLog;
						yield* tally.send("table", add(1));
						yield* tally.send("table", add(1));
						yield* TestClock.adjust("10 seconds");
						yield* tally.send("table", add(1));

						return yield* log.exportJsonl;
					}).pipe((program) =>
						Effect.scoped(
							Effect.flatMap(Layer.build(TestClock.layer()), (ctx) =>
								Effect.provideContext(program, ctx)
							)
						)
					)
				)
			);

			expect(
				parseJsonl(exported).lines.map((entry) => entry.timestamp)
			).toEqual([
				"1970-01-01T00:00:05.000Z",
				"1970-01-01T00:00:05.001Z",
				"1970-01-01T00:00:05.002Z",
				"1970-01-01T00:00:10.000Z",
			]);
		} finally {
			db.close();
		}
	});

	test("halts strictly on an unknown event during replay", async () => {
		const db = new Database(":memory:");

		try {
			const sqlLayer = sqliteLayer(db);

			await Effect.runPromise(
				Effect.flatMap(DoLog, (log) =>
					log.importJsonl(
						formatJsonl([
							{
								actor: "gm",
								seq: 1,
								timestamp: "2026-11-28T10:00:00.000Z",
								type: "Added",
								payload: { n: 1 },
							},
							{
								actor: "gm",
								seq: 2,
								timestamp: "2026-11-28T10:00:01.000Z",
								type: "Teleported",
								payload: { to: "moon" },
							},
						])
					)
				).pipe(Effect.provide(DoLog.layer.pipe(Layer.provide(sqlLayer))))
			);

			const exit = await Effect.runPromiseExit(
				withSqlite(db, () => Effect.void)
			);

			expect(Exit.isFailure(exit)).toBe(true);

			const squashed = Exit.isFailure(exit)
				? Cause.squash(exit.cause)
				: undefined;

			expect(squashed).toBeInstanceOf(DoLogError);

			expect(
				squashed instanceof DoLogError ? squashed.message : ""
			).toStartWith("Replay halted at seq 2:");
		} finally {
			db.close();
		}
	});

	test("writes nothing when a rule throws or refuses and keeps the room open", async () => {
		const db = new Database(":memory:");

		try {
			const outcome = await Effect.runPromise(
				withSqlite(db, () =>
					Effect.gen(function* () {
						const tally = yield* Tally;
						const log = yield* DoLog;
						yield* tally.send("table", add(2));

						const thrown = yield* Effect.flip(
							tally.send("table", new Poison({ actor: "gm" }))
						);

						const refused = yield* Effect.flip(tally.send("table", add(-1)));
						const total = yield* tally.get("table");
						const next = yield* tally.send("table", add(1));

						return {
							thrown,
							refused,
							total,
							next,
							lines: yield* log.lines(0),
						};
					})
				)
			);

			expect(outcome.thrown.message).toBe(
				"Rule error, nothing written: evolve blew up"
			);
			expect(outcome.refused.message).toBe("not today");
			expect(outcome.total).toEqual({ total: 2 });
			expect(outcome.next.version).toBe(2);
			expect(outcome.lines.map((entry) => entry.seq)).toEqual([1, 2]);
		} finally {
			db.close();
		}
	});

	test("tails SQLite history then live PubSub events with each seq once", async () => {
		const db = new Database(":memory:");

		try {
			const seen = await Effect.runPromise(
				withSqlite(db, (store) =>
					Effect.gen(function* () {
						const tally = yield* Tally;
						yield* tally.send("table", add(1));
						yield* tally.send("table", add(2));
						yield* tally.send("table", add(3));

						const tail = yield* Effect.forkChild(
							store.tail("table", 1).pipe(Stream.take(4), Stream.runCollect)
						);

						yield* tally.send("table", add(4));
						yield* tally.send("table", add(5));

						return yield* Fiber.join(tail);
					})
				)
			);

			expect(seen.map((stored) => stored.envelope.seq)).toEqual([2, 3, 4, 5]);
		} finally {
			db.close();
		}
	});
	test("dry-runs an import through the model and commits nothing when replay would halt", async () => {
		const db = new Database(":memory:");

		try {
			const outcome = await Effect.runPromise(
				withSqlite(db, () =>
					Effect.gen(function* () {
						const tally = yield* Tally;
						const log = yield* DoLog;
						const platform = yield* DoPlatform;

						const refused = yield* Effect.flip(
							log.importJsonl(formatJsonl(poisonedLines), platform.verifyImport)
						);

						const afterRefusal = {
							last: yield* log.lastSeq,
							events: countOf(db, "sv_events"),
							receipts: countOf(db, "sv_receipts"),
						};

						const verified = yield* Effect.exit(
							platform.verifyImport(goodLines)
						);

						const next = yield* tally.send("table", add(2));

						return { refused, afterRefusal, verified, next };
					})
				)
			);

			expect(outcome.refused).toBeInstanceOf(DoLogError);
			expect(outcome.refused.message).toStartWith(
				"Import dry run halted at seq 2:"
			);
			expect(outcome.afterRefusal).toEqual({
				last: 0,
				events: 0,
				receipts: 0,
			});
			expect(Exit.isSuccess(outcome.verified)).toBe(true);
			expect(outcome.next.version).toBe(1);
			expect(countOf(db, "sv_events")).toBe(1);
		} finally {
			db.close();
		}
	});

	test("runs a validator after parsing and before any row is written", async () => {
		const db = new Database(":memory:");

		try {
			const seen: Array<number> = [];

			const refused = await Effect.runPromise(
				withLog(db, (log) =>
					Effect.flip(
						log.importJsonl(formatJsonl(goodLines), (lines) => {
							seen.push(...lines.map((line) => line.seq));

							return Effect.fail(new DoLogError({ message: "not this log" }));
						})
					)
				)
			);

			expect(refused.message).toBe("not this log");
			expect(seen).toEqual([1, 2]);
			expect(countOf(db, "sv_events")).toBe(0);

			const imported = await Effect.runPromise(
				withLog(db, (log) =>
					log.importJsonl(formatJsonl(goodLines), () => Effect.void)
				)
			);

			expect(imported).toBe(2);
		} finally {
			db.close();
		}
	});

	test("clears events, receipts, and caller tables in one transaction", async () => {
		const db = new Database(":memory:");

		try {
			await Effect.runPromise(
				withSqlite(db, () =>
					Effect.gen(function* () {
						const tally = yield* Tally;
						yield* tally.send("table", add(1), { commandId: "cmd-1" });
						yield* tally.send("table", add(2), { commandId: "cmd-2" });
					})
				)
			);

			db.run(
				"CREATE TABLE sv_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)"
			);
			db.run("INSERT INTO sv_meta (key, value) VALUES ('compiled', '{}')");

			const torn = await Effect.runPromise(
				withLog(db, (log) =>
					Effect.flip(
						log.clear([
							{ query: "DELETE FROM sv_meta" },
							{ query: "DELETE FROM sv_missing" },
						])
					)
				)
			);

			expect(torn).toBeInstanceOf(DoLogError);
			expect(countOf(db, "sv_events")).toBe(2);
			expect(countOf(db, "sv_receipts")).toBe(2);
			expect(countOf(db, "sv_meta")).toBe(1);

			await Effect.runPromise(
				withLog(db, (log) => log.clear([{ query: "DELETE FROM sv_meta" }]))
			);

			expect(countOf(db, "sv_events")).toBe(0);
			expect(countOf(db, "sv_receipts")).toBe(0);
			expect(countOf(db, "sv_meta")).toBe(0);

			const imported = await Effect.runPromise(
				withLog(db, (log) => log.importJsonl(formatJsonl(goodLines)))
			);

			expect(imported).toBe(2);

			const total = await Effect.runPromise(
				withSqlite(db, () =>
					Effect.gen(function* () {
						const tally = yield* Tally;
						yield* tally.send("table", add(1), { commandId: "cmd-1" });

						return yield* tally.get("table");
					})
				)
			);

			expect(total).toEqual({ total: 11 });
		} finally {
			db.close();
		}
	});

	test("exports and resets a log that would halt replay without opening DoPlatform", async () => {
		const db = new Database(":memory:");

		try {
			const poisoned = formatJsonl(poisonedLines);

			await Effect.runPromise(withLog(db, (log) => log.importJsonl(poisoned)));

			const halted = await Effect.runPromiseExit(
				withSqlite(db, () => Effect.void)
			);

			expect(Exit.isFailure(halted)).toBe(true);

			const exported = await Effect.runPromise(
				withLog(db, (log) => log.exportJsonl)
			);

			expect(exported).toBe(poisoned);

			await Effect.runPromise(withLog(db, (log) => log.clear()));

			const reopened = await Effect.runPromise(
				withSqlite(db, () =>
					Effect.gen(function* () {
						const tally = yield* Tally;

						return yield* tally.send("table", add(5));
					})
				)
			);

			expect(reopened.version).toBe(1);
		} finally {
			db.close();
		}
	});
});
