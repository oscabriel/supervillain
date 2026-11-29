import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { SqlEngine, SqlRowSchema } from "@supervillain/platform-do";
import type {
	DoSqlStorageLike,
	DoTransactionSyncLike,
	SqlRow,
} from "@supervillain/platform-do";
import { Effect, Layer, Option, Predicate, Schema } from "effect";

import { handleMcpJsonRpc, handleMcpRequest } from "../src/mcp.ts";
import type { McpRequestOptions, McpRequestOutcome } from "../src/mcp.ts";
import { TableEngine } from "../src/TableEngine.ts";

const decodeRow = Schema.decodeUnknownOption(SqlRowSchema);

const decodeObject = Schema.decodeUnknownOption(Schema.JsonObject);

const decodeArray = Schema.decodeUnknownOption(Schema.Array(Schema.Json));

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

const rpcBody = (
	id: number,
	method: string,
	params?: Schema.JsonObject
): string =>
	JSON.stringify(
		params === undefined
			? { jsonrpc: "2.0", id, method }
			: { jsonrpc: "2.0", id, method, params }
	);

const GM_ACTOR = "key:SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

const PLAYER_ACTOR = "key:SHA256:CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC";

const withTable = async <A>(
	program: Effect.Effect<A, never, TableEngine>
): Promise<A> => {
	const db = new Database(":memory:");

	try {
		const layer = TableEngine.layer({ handle: "ana", table: "den" }).pipe(
			Layer.provide(sqliteLayer(db))
		);

		return await Effect.runPromise(program.pipe(Effect.provide(layer)));
	} finally {
		db.close();
	}
};

const asGm = (
	body: string,
	options?: McpRequestOptions
): Effect.Effect<McpRequestOutcome, never, TableEngine> =>
	handleMcpRequest("gm", GM_ACTOR, body, options);

const toolsOf = (
	outcome: McpRequestOutcome
): ReadonlyArray<Schema.JsonObject> =>
	Option.match(decodeArray(outcome.response?.result?.tools), {
		onNone: () => [],
		onSome: (tools) =>
			tools.flatMap((tool) => Option.toArray(decodeObject(tool))),
	});

describe("hosted MCP JSON-RPC", () => {
	test("a notification gets no response and mutates nothing", async () => {
		const outcome = await withTable(
			asGm(
				JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })
			)
		);

		expect(outcome.response).toBeUndefined();
		expect(outcome.mutated).toBe(false);
		expect(outcome.events).toEqual([]);
	});

	test("a notification for a non-member is still silent", async () => {
		const outcome = await withTable(
			handleMcpRequest(
				"player",
				PLAYER_ACTOR,
				JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled" })
			)
		);

		expect(outcome.response).toBeUndefined();
		expect(outcome.mutated).toBe(false);
	});

	test("ping answers an empty result", async () => {
		const outcome = await withTable(asGm(rpcBody(7, "ping")));

		expect(outcome.response).toEqual({ jsonrpc: "2.0", id: 7, result: {} });
		expect(outcome.mutated).toBe(false);
	});

	test("initialize reports the caller's server version", async () => {
		const outcome = await withTable(
			asGm(rpcBody(1, "initialize"), { serverVersion: "9.9.9" })
		);

		expect(outcome.response?.result?.serverInfo).toEqual({
			name: "supervillain-cloud",
			version: "9.9.9",
		});
		expect(outcome.mutated).toBe(false);
	});

	test("malformed percent-encoding in a resource URI is invalid params", async () => {
		const outcome = await withTable(
			asGm(
				rpcBody(3, "resources/read", { uri: "supervillain://codex/%E0%A4%A" })
			)
		);

		expect(outcome.response?.error?.code).toBe(-32_602);
		expect(outcome.mutated).toBe(false);
	});

	test("non-JSON is a parse error and a bad envelope is an invalid request", async () => {
		const outcome = await withTable(
			Effect.all([asGm("{not json"), asGm(JSON.stringify({ id: 1 }))], {
				concurrency: 1,
			})
		);

		expect(outcome[0].response?.error?.code).toBe(-32_700);
		expect(outcome[1].response?.error?.code).toBe(-32_600);
	});

	test("tools/list closes every command schema to unknown keys", async () => {
		const outcome = await withTable(asGm(rpcBody(2, "tools/list")));

		const commands = toolsOf(outcome).filter(
			(tool) => Predicate.isString(tool.name) && tool.name.startsWith("cmd_")
		);

		const say = commands.find((tool) => tool.name === "cmd_say");

		expect(outcome.mutated).toBe(false);
		expect(commands.length).toBeGreaterThan(0);
		expect(
			commands.every(
				(tool) =>
					decodeObject(tool.inputSchema).pipe(
						Option.map((schema) => schema.additionalProperties),
						Option.getOrUndefined
					) === false
			)
		).toBe(true);
		expect(JSON.stringify(say?.inputSchema)).toContain('"text"');
	});

	test("a command call that lands reports mutation and its events", async () => {
		const outcome = await withTable(
			Effect.gen(function* () {
				const engine = yield* TableEngine;

				yield* engine.handleLine("gm", GM_ACTOR, "/door open");
				yield* engine.handleLine("player", PLAYER_ACTOR, "/name Pip");

				const said = yield* handleMcpRequest(
					"player",
					PLAYER_ACTOR,
					rpcBody(4, "tools/call", {
						name: "cmd_say",
						arguments: { text: "Hello over MCP" },
					})
				);

				const forged = yield* handleMcpRequest(
					"player",
					PLAYER_ACTOR,
					rpcBody(5, "tools/call", {
						name: "cmd_name",
						arguments: { name: "Hacker", seated: ["gm"] },
					})
				);

				const read = yield* handleMcpRequest(
					"player",
					PLAYER_ACTOR,
					rpcBody(6, "tools/call", { name: "get_table_state" })
				);

				return { said, forged, read };
			})
		);

		expect(outcome.said.mutated).toBe(true);
		expect(outcome.said.events.length).toBeGreaterThan(0);
		expect(outcome.said.response?.result?.isError).toBe(false);
		expect(outcome.forged.mutated).toBe(false);
		expect(outcome.forged.response?.result?.isError).toBe(true);
		expect(outcome.read.mutated).toBe(false);
	});

	test("send_line /deny over MCP surfaces the turned-away actor", async () => {
		const outcome = await withTable(
			Effect.gen(function* () {
				const engine = yield* TableEngine;

				yield* engine.handleKnock({
					actor: PLAYER_ACTOR,
					fingerprint: PLAYER_ACTOR.slice(4),
					bucket: "10.0.0.2",
					name: "Pip",
				});

				const denied = yield* asGm(
					rpcBody(10, "tools/call", {
						name: "send_line",
						arguments: { line: "/deny Pip" },
					})
				);

				const chatted = yield* asGm(
					rpcBody(11, "tools/call", {
						name: "send_line",
						arguments: { line: "/help" },
					})
				);

				const knocks = yield* engine.pendingKnocks;

				return { denied, chatted, knocks };
			})
		);

		expect(outcome.denied.turnedActor).toBe(PLAYER_ACTOR);
		expect(outcome.denied.mutated).toBe(true);
		expect(outcome.denied.events).toEqual([]);
		expect(outcome.denied.response?.result?.isError).toBe(false);
		expect(outcome.chatted.turnedActor).toBeUndefined();
		expect(outcome.chatted.mutated).toBe(false);
		expect(outcome.knocks).toEqual([]);
	});

	test("an unknown tool is invalid params", async () => {
		const outcome = await withTable(
			asGm(rpcBody(8, "tools/call", { name: "nope" }))
		);

		expect(outcome.response?.error?.code).toBe(-32_602);
	});

	test("handleMcpJsonRpc still answers every request", async () => {
		const response = await withTable(
			handleMcpJsonRpc("gm", GM_ACTOR, rpcBody(9, "ping"))
		);

		expect(response).toEqual({ jsonrpc: "2.0", id: 9, result: {} });
	});
});
