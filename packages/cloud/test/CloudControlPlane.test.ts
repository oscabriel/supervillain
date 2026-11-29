import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { emptyCompiledCampaign } from "@supervillain/cloud-protocol";
import { parseJsonl, SqlEngine, SqlRowSchema } from "@supervillain/platform-do";
import type {
	DoSqlStorageLike,
	DoTransactionSyncLike,
	SqlRow,
} from "@supervillain/platform-do";
import { Effect, Layer, Option, Schema } from "effect";

import {
	handleMcpJsonRpc,
	handleMcpRequest,
	RegistryEngine,
	TableEngine,
} from "../src/index.ts";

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

const FP_GM = "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

const FP_OTHER = "SHA256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

const FP_PLAYER = "SHA256:CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC";

const PLAYER_ACTOR = `key:${FP_PLAYER}`;

describe("Cloud Control Plane (RegistryEngine + TableEngine + MCP)", () => {
	test("claims handles, prevents hijacking, pairs a second key, and resolves shorthand tables", async () => {
		const db = new Database(":memory:");

		try {
			const layer = RegistryEngine.layer.pipe(Layer.provide(sqliteLayer(db)));

			const outcome = await Effect.runPromise(
				Effect.gen(function* () {
					const registry = yield* RegistryEngine;

					const claimed = yield* registry.claimHandle("ana", FP_GM);
					const hijack = yield* registry.claimHandle("ana", FP_OTHER);

					yield* registry.mintPairing("ana", FP_GM, "sv-abcdefghijklmnopqrst");

					const paired = yield* registry.redeemPairing(
						"ana",
						FP_OTHER,
						"sv-abcdefghijklmnopqrst"
					);

					yield* registry.registerTable({
						handle: "ana",
						table: "den",
						ruleset: "draw-steel",
						lobby: true,
						seated: 2,
					});

					yield* registry.recordKnownActor("ana", "den", PLAYER_ACTOR);

					const resolved = yield* registry.resolveShorthand(
						"den",
						PLAYER_ACTOR
					);

					const lobby = yield* registry.listKnownTables(PLAYER_ACTOR);

					return { claimed, hijack, paired, resolved, lobby };
				}).pipe(Effect.provide(layer))
			);

			expect(outcome.claimed.kind).toBe("claimed");
			expect(outcome.hijack.kind).toBe("held");
			expect(outcome.paired).toEqual([FP_GM, FP_OTHER]);
			expect(outcome.resolved).toEqual([
				{
					handle: "ana",
					table: "den",
					ruleset: "draw-steel",
					seated: 2,
					owner: false,
				},
			]);
			expect(outcome.lobby).toHaveLength(1);
		} finally {
			db.close();
		}
	});

	test("projects player-safe snapshots without GM notes while GM sees prep, knocks, and GM notes", async () => {
		const db = new Database(":memory:");

		try {
			const layer = TableEngine.layer({ handle: "ana", table: "den" }).pipe(
				Layer.provide(sqliteLayer(db))
			);

			const result = await Effect.runPromise(
				Effect.gen(function* () {
					const engine = yield* TableEngine;

					const compiled = {
						...emptyCompiledCampaign("draw-steel"),
						cards: {
							"scene:ford": {
								key: "scene:ford",
								kind: "scene" as const,
								title: "The Ford",
								body: [{ kind: "para" as const, text: "Muddy crossing." }],
							},
						},
						gmNotes: {
							"scene:ford": [
								{
									kind: "para" as const,
									text: "SECRET: Three bandits hide in the reeds.",
								},
							],
						},
						gmNotesText: {
							"scene:ford": "SECRET: Three bandits hide in the reeds.",
						},
					};

					yield* engine.updateContent({ compiled });

					yield* engine.registerSeat({
						seatId: "gm-1",
						actor: `key:${FP_GM}`,
						role: "gm",
						fingerprint: FP_GM,
						bucket: "127.0.0.1",
						admitted: true,
					});

					const knock = yield* engine.handleKnock({
						actor: PLAYER_ACTOR,
						fingerprint: FP_PLAYER,
						bucket: "127.0.0.2",
						name: "Pip",
					});

					const gmBeforeAdmit = yield* engine.projectSnapshot(
						"gm",
						`key:${FP_GM}`
					);

					const admitReply = yield* engine.handleLine(
						"gm",
						`key:${FP_GM}`,
						"/admit Pip"
					);

					yield* engine.registerSeat({
						seatId: "p-1",
						actor: PLAYER_ACTOR,
						role: "player",
						fingerprint: FP_PLAYER,
						bucket: "127.0.0.2",
						admitted: true,
					});

					yield* engine.handleLine("gm", `key:${FP_GM}`, "/show scene:ford");
					yield* engine.handleLine("player", PLAYER_ACTOR, "Hello table!");

					const gmSnap = yield* engine.projectSnapshot("gm", `key:${FP_GM}`);

					const playerSnap = yield* engine.projectSnapshot(
						"player",
						PLAYER_ACTOR
					);

					const logJsonl = yield* engine.exportLog;

					return {
						knock,
						gmBeforeAdmit,
						admitReply,
						gmSnap,
						playerSnap,
						logJsonl,
					};
				}).pipe(Effect.provide(layer))
			);

			expect(result.knock.kind).toBe("status");
			expect(result.gmBeforeAdmit.knocks).toHaveLength(1);
			expect(result.admitReply.kind).toBe("done");

			expect(result.gmSnap.gmNotes?.["scene:ford"]).toBeDefined();
			expect(result.gmSnap.prep).toBeDefined();
			expect(result.gmSnap.knocks).toEqual([]);

			expect(result.playerSnap.gmNotes).toBeUndefined();
			expect(result.playerSnap.prep).toBeUndefined();
			expect(result.playerSnap.knocks).toBeUndefined();
			expect(result.playerSnap.contentProblems).toBeUndefined();
			expect(JSON.stringify(result.playerSnap)).not.toContain("SECRET:");
			expect(result.playerSnap.myName).toBe("Pip");
			expect(
				result.playerSnap.feed.some((line) => line.text === "Hello table!")
			).toBe(true);

			const parsedLog = parseJsonl(result.logJsonl);
			expect(parsedLog.problems).toEqual([]);
			expect(parsedLog.lines.length).toBeGreaterThanOrEqual(3);
		} finally {
			db.close();
		}
	});

	test("serves Streamable HTTP MCP directly from TableEngine with role isolation and host-fact stripping", async () => {
		const db = new Database(":memory:");

		try {
			const layer = TableEngine.layer({ handle: "ana", table: "den" }).pipe(
				Layer.provide(sqliteLayer(db))
			);

			const initReq = rpcBody(1, "initialize");
			const toolsReq = rpcBody(2, "tools/list");

			const forgedReq = rpcBody(3, "tools/call", {
				name: "cmd_name",
				arguments: { name: "Hacker", seated: ["gm"] },
			});

			const chatReq = rpcBody(4, "tools/call", {
				name: "cmd_say",
				arguments: { text: "Rolling in via HTTP MCP!" },
			});

			const playerLogReq = rpcBody(5, "resources/read", {
				uri: "supervillain://table/log",
			});

			const gmLogReq = rpcBody(6, "resources/read", {
				uri: "supervillain://table/log",
			});

			const outcome = await Effect.runPromise(
				Effect.gen(function* () {
					const engine = yield* TableEngine;

					yield* engine.handleLine("gm", `key:${FP_GM}`, "/door open");
					yield* engine.handleLine("player", PLAYER_ACTOR, "/name Pip");

					const init = yield* handleMcpJsonRpc("player", PLAYER_ACTOR, initReq);

					const tools = yield* handleMcpJsonRpc(
						"player",
						PLAYER_ACTOR,
						toolsReq
					);

					const forgedHostFact = yield* handleMcpJsonRpc(
						"player",
						PLAYER_ACTOR,
						forgedReq
					);

					const chatCall = yield* handleMcpJsonRpc(
						"player",
						PLAYER_ACTOR,
						chatReq
					);

					const playerLogRead = yield* handleMcpJsonRpc(
						"player",
						PLAYER_ACTOR,
						playerLogReq
					);

					const gmLogRead = yield* handleMcpJsonRpc(
						"gm",
						`key:${FP_GM}`,
						gmLogReq
					);

					return {
						init,
						tools,
						forgedHostFact,
						chatCall,
						playerLogRead,
						gmLogRead,
					};
				}).pipe(Effect.provide(layer))
			);

			expect(outcome.init.error).toBeUndefined();
			expect(JSON.stringify(outcome.tools.result)).not.toContain("cmd_admit");
			expect(outcome.forgedHostFact.result?.isError).toBe(true);
			expect(outcome.chatCall.result?.isError).toBe(false);
			expect(outcome.playerLogRead.error?.code).toBe(-32_003);
			expect(outcome.gmLogRead.error).toBeUndefined();
		} finally {
			db.close();
		}
	});

	test("reports which MCP requests mutate the table so the edge broadcasts only then", async () => {
		const db = new Database(":memory:");

		try {
			const layer = TableEngine.layer({ handle: "ana", table: "den" }).pipe(
				Layer.provide(sqliteLayer(db))
			);

			const notificationBody = JSON.stringify({
				jsonrpc: "2.0",
				method: "notifications/initialized",
			});

			const outcome = await Effect.runPromise(
				Effect.gen(function* () {
					const notification = yield* handleMcpRequest(
						"gm",
						`key:${FP_GM}`,
						notificationBody
					);

					const listed = yield* handleMcpRequest(
						"gm",
						`key:${FP_GM}`,
						rpcBody(1, "tools/list")
					);

					const spoken = yield* handleMcpRequest(
						"gm",
						`key:${FP_GM}`,
						rpcBody(2, "tools/call", {
							name: "send_line",
							arguments: { line: "The bridge creaks." },
						})
					);

					return { notification, listed, spoken };
				}).pipe(Effect.provide(layer))
			);

			expect(outcome.notification.response).toBeUndefined();
			expect(outcome.notification.mutated).toBe(false);
			expect(outcome.listed.response?.error).toBeUndefined();
			expect(outcome.listed.mutated).toBe(false);
			expect(outcome.listed.events).toEqual([]);
			expect(outcome.spoken.mutated).toBe(true);
			expect(outcome.spoken.events.length).toBeGreaterThan(0);
		} finally {
			db.close();
		}
	});

	test("the registry consumes each request nonce once and knows which tables exist", async () => {
		const db = new Database(":memory:");

		try {
			const layer = RegistryEngine.layer.pipe(Layer.provide(sqliteLayer(db)));

			const outcome = await Effect.runPromise(
				Effect.gen(function* () {
					const registry = yield* RegistryEngine;

					yield* registry.claimHandle("ana", FP_GM, "198.51.100.4");

					const first = yield* registry.consumeNonce(
						FP_GM,
						"nonce-one",
						600_000
					);

					const replay = yield* registry.consumeNonce(
						FP_GM,
						"nonce-one",
						600_000
					);

					const other = yield* registry.consumeNonce(
						FP_OTHER,
						"nonce-one",
						600_000
					);

					const before = yield* registry.hasTable("ana", "den");

					yield* registry.registerTable({
						handle: "ana",
						table: "den",
						ruleset: "draw-steel",
						lobby: true,
					});

					yield* registry.touchHandle("ana");

					const after = yield* registry.hasTable("ana", "den");
					const stranger = yield* registry.hasTable("bea", "den");

					return { first, replay, other, before, after, stranger };
				}).pipe(Effect.provide(layer))
			);

			expect(outcome).toEqual({
				first: true,
				replay: false,
				other: true,
				before: false,
				after: true,
				stranger: false,
			});
		} finally {
			db.close();
		}
	});
});
