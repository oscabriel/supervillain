import { Context, Effect, Layer, Option, Predicate, Schema } from "effect";

import { batchesOf, DoLogError, epochOf } from "./codec.ts";
import type { Batch } from "./codec.ts";
import { formatJsonl, parseJsonl } from "./envelope.ts";
import type { Line } from "./envelope.ts";
import { SqlEngine } from "./SqlEngine.ts";
import type { SqlRow, SqlStatement } from "./SqlEngine.ts";

const RECEIPT_LIMIT = 1024;

const INIT_EVENTS = `CREATE TABLE IF NOT EXISTS sv_events (
	seq INTEGER PRIMARY KEY,
	actor TEXT NOT NULL,
	timestamp TEXT NOT NULL,
	type TEXT NOT NULL,
	payload TEXT NOT NULL,
	command_id TEXT NOT NULL,
	at_ms INTEGER NOT NULL
)`;

const INIT_RECEIPTS = `CREATE TABLE IF NOT EXISTS sv_receipts (
	command_id TEXT PRIMARY KEY,
	receipt_json TEXT NOT NULL,
	last_seq INTEGER NOT NULL
)`;

const INIT_RECEIPT_INDEX =
	"CREATE INDEX IF NOT EXISTS sv_receipts_seq_idx ON sv_receipts (last_seq)";

const PayloadJson = Schema.fromJsonString(Schema.Unknown);

const decodePayload = Schema.decodeUnknownEffect(PayloadJson);

const encodePayload = Schema.encodeEffect(PayloadJson);

const stringField = (
	row: SqlRow,
	key: string
): Effect.Effect<string, DoLogError> => {
	const value = row[key];

	return Predicate.isString(value)
		? Effect.succeed(value)
		: Effect.fail(
				new DoLogError({ message: `sql row missing string column ${key}` })
			);
};

const numberField = (
	row: SqlRow,
	key: string
): Effect.Effect<number, DoLogError> => {
	const value = row[key];

	return Predicate.isNumber(value)
		? Effect.succeed(value)
		: Effect.fail(
				new DoLogError({ message: `sql row missing number column ${key}` })
			);
};

export interface StoredRow {
	readonly line: Line;
	readonly commandId: string;
	readonly atMs: number;
}

const decodeRow = Effect.fn("DoLog.decodeRow")(function* (row: SqlRow) {
	const seq = yield* numberField(row, "seq");
	const actor = yield* stringField(row, "actor");
	const timestamp = yield* stringField(row, "timestamp");
	const type = yield* stringField(row, "type");
	const payloadText = yield* stringField(row, "payload");
	const commandId = yield* stringField(row, "command_id");
	const atMs = yield* numberField(row, "at_ms");

	const payload = yield* decodePayload(payloadText).pipe(
		Effect.mapError(
			(cause) =>
				new DoLogError({
					message: `seq ${seq}: corrupt payload JSON: ${cause.message}`,
					cause,
				})
		)
	);

	const stored: StoredRow = {
		line: { actor, seq, timestamp, type, payload },
		commandId,
		atMs,
	};

	return stored;
});

const groupRows = (rows: ReadonlyArray<StoredRow>): ReadonlyArray<Batch> => {
	const batches: Array<Batch> = [];
	let current: Array<Line> = [];
	let currentCommand = "";
	let currentAt = 0;

	for (const row of rows) {
		const same =
			current.length > 0 &&
			row.commandId === currentCommand &&
			row.atMs === currentAt;

		if (!same && current.length > 0) {
			batches.push({
				commandId: currentCommand,
				at: currentAt,
				lines: current,
			});
			current = [];
		}

		currentCommand = row.commandId;
		currentAt = row.atMs;
		current.push(row.line);
	}

	if (current.length > 0) {
		batches.push({
			commandId: currentCommand,
			at: currentAt,
			lines: current,
		});
	}

	return batches;
};

export type ImportValidator = (
	lines: ReadonlyArray<Line>
) => Effect.Effect<void, DoLogError>;

export class DoLog extends Context.Service<
	DoLog,
	{
		readonly append: (
			commandId: string,
			atMs: number,
			lines: ReadonlyArray<Line>,
			receiptJson?: string
		) => Effect.Effect<void, DoLogError>;
		readonly receipt: (
			commandId: string
		) => Effect.Effect<Option.Option<string>, DoLogError>;
		readonly lines: (
			after: number
		) => Effect.Effect<ReadonlyArray<Line>, DoLogError>;
		readonly batches: (
			after: number
		) => Effect.Effect<ReadonlyArray<Batch>, DoLogError>;
		readonly recent: (
			count: number
		) => Effect.Effect<ReadonlyArray<Line>, DoLogError>;
		readonly lastSeq: Effect.Effect<number, DoLogError>;
		readonly exportJsonl: Effect.Effect<string, DoLogError>;
		readonly importJsonl: (
			text: string,
			validate?: ImportValidator
		) => Effect.Effect<number, DoLogError>;
		readonly clear: (
			also?: ReadonlyArray<SqlStatement>
		) => Effect.Effect<void, DoLogError>;
	}
>()("@supervillain/platform-do/DoLog") {
	static readonly make = Effect.gen(function* () {
		const sql = yield* SqlEngine;

		yield* sql.batch([
			{ query: INIT_EVENTS },
			{ query: INIT_RECEIPTS },
			{ query: INIT_RECEIPT_INDEX },
		]);

		const queryRows = Effect.fn("DoLog.queryRows")(function* (after: number) {
			const raw = yield* sql.exec(
				"SELECT seq, actor, timestamp, type, payload, command_id, at_ms FROM sv_events WHERE seq > ? ORDER BY seq ASC",
				[after]
			);

			return yield* Effect.forEach(raw, decodeRow, { concurrency: 1 });
		});

		const lastSeq = Effect.gen(function* () {
			const rows = yield* sql.exec(
				"SELECT COALESCE(MAX(seq), 0) AS max_seq FROM sv_events"
			);

			const [first] = rows;

			return first === undefined ? 0 : yield* numberField(first, "max_seq");
		}).pipe(Effect.withSpan("DoLog.lastSeq"));

		const append = Effect.fn("DoLog.append")(function* (
			commandId: string,
			atMs: number,
			entries: ReadonlyArray<Line>,
			receiptJson?: string
		): Effect.fn.Return<void, DoLogError> {
			const expectedStart = (yield* lastSeq) + 1;
			const statements: Array<SqlStatement> = [];

			for (const [index, entry] of entries.entries()) {
				const expectedSeq = expectedStart + index;

				if (entry.seq !== expectedSeq) {
					return yield* new DoLogError({
						message: `seq ${entry.seq} out of order (expected ${expectedSeq})`,
					});
				}

				const payloadJson = yield* encodePayload(entry.payload).pipe(
					Effect.mapError(
						(cause) =>
							new DoLogError({
								message: `seq ${entry.seq}: cannot encode payload: ${cause.message}`,
								cause,
							})
					)
				);

				statements.push({
					query:
						"INSERT INTO sv_events (seq, actor, timestamp, type, payload, command_id, at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)",
					params: [
						entry.seq,
						entry.actor,
						entry.timestamp,
						entry.type,
						payloadJson,
						commandId,
						atMs,
					],
				});
			}

			const tailSeq = entries.at(-1)?.seq ?? expectedStart - 1;

			if (receiptJson !== undefined) {
				statements.push(
					{
						query:
							"INSERT OR REPLACE INTO sv_receipts (command_id, receipt_json, last_seq) VALUES (?, ?, ?)",
						params: [commandId, receiptJson, tailSeq],
					},
					{
						query:
							"DELETE FROM sv_receipts WHERE command_id NOT IN (SELECT command_id FROM sv_receipts ORDER BY last_seq DESC LIMIT ?)",
						params: [RECEIPT_LIMIT],
					}
				);
			}

			if (statements.length > 0) {
				yield* sql.batch(statements);
			}

			return undefined;
		});

		const receipt = Effect.fn("DoLog.receipt")(function* (commandId: string) {
			const rows = yield* sql.exec(
				"SELECT receipt_json FROM sv_receipts WHERE command_id = ?",
				[commandId]
			);

			const [first] = rows;

			if (first === undefined) {
				return Option.none<string>();
			}

			return Option.some(yield* stringField(first, "receipt_json"));
		});

		const lines = Effect.fn("DoLog.lines")(function* (after: number) {
			const rows = yield* queryRows(after);

			return rows.map((row) => row.line);
		});

		const batches = Effect.fn("DoLog.batches")(function* (after: number) {
			const rows = yield* queryRows(after);

			return groupRows(rows);
		});

		const recent = Effect.fn("DoLog.recent")(function* (count: number) {
			if (count <= 0) {
				return [];
			}

			const raw = yield* sql.exec(
				"SELECT seq, actor, timestamp, type, payload, command_id, at_ms FROM sv_events ORDER BY seq DESC LIMIT ?",
				[Math.floor(count)]
			);

			const decoded = yield* Effect.forEach(raw, decodeRow, { concurrency: 1 });

			return decoded.toReversed().map((row) => row.line);
		});

		const exportJsonl = Effect.gen(function* () {
			const all = yield* lines(0);

			return formatJsonl(all);
		}).pipe(Effect.withSpan("DoLog.exportJsonl"));

		const importJsonl = Effect.fn("DoLog.importJsonl")(function* (
			text: string,
			validate?: ImportValidator
		) {
			const existing = yield* lastSeq;

			if (existing > 0) {
				return yield* new DoLogError({
					message: `cannot import JSONL into a table that already has ${existing} events`,
				});
			}

			const parsed = parseJsonl(text);
			const [problem] = parsed.problems;

			if (problem !== undefined) {
				return yield* new DoLogError({
					message: `line ${problem.line}: ${problem.message}`,
				});
			}

			if (parsed.lines.length === 0) {
				return 0;
			}

			const grouped = yield* batchesOf(parsed.lines);
			const statements: Array<SqlStatement> = [];
			let expected = 1;

			for (const batch of grouped) {
				for (const entry of batch.lines) {
					if (entry.seq !== expected) {
						return yield* new DoLogError({
							message: `import seq ${entry.seq} out of order (expected ${expected})`,
						});
					}

					const atMs = yield* epochOf(entry);

					const payloadJson = yield* encodePayload(entry.payload).pipe(
						Effect.mapError(
							(cause) =>
								new DoLogError({
									message: `seq ${entry.seq}: cannot encode payload: ${cause.message}`,
									cause,
								})
						)
					);

					statements.push({
						query:
							"INSERT INTO sv_events (seq, actor, timestamp, type, payload, command_id, at_ms) VALUES (?, ?, ?, ?, ?, ?, ?)",
						params: [
							entry.seq,
							entry.actor,
							entry.timestamp,
							entry.type,
							payloadJson,
							batch.commandId,
							atMs,
						],
					});

					expected += 1;
				}
			}

			if (validate !== undefined) {
				yield* validate(parsed.lines);
			}

			yield* sql.batch(statements);

			return parsed.lines.length;
		});

		const clear = Effect.fn("DoLog.clear")(function* (
			also: ReadonlyArray<SqlStatement> = []
		) {
			const wipe: ReadonlyArray<SqlStatement> = [
				{ query: "DELETE FROM sv_events" },
				{ query: "DELETE FROM sv_receipts" },
			];

			yield* sql.batch([...wipe, ...also]);
		});

		return DoLog.of({
			append,
			receipt,
			lines,
			batches,
			recent,
			lastSeq,
			exportJsonl,
			importJsonl,
			clear,
		});
	});

	static readonly layer = Layer.effect(DoLog, DoLog.make);
}
