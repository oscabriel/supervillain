import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import {
	CompiledCampaignJson,
	emptyCompiledCampaign,
	WaitingKnockStatus,
} from "@supervillain/cloud-protocol";
import type { CompiledCampaign } from "@supervillain/cloud-protocol";
import { SqlEngine, SqlRowSchema } from "@supervillain/platform-do";
import type {
	DoSqlStorageLike,
	DoTransactionSyncLike,
	SqlRow,
} from "@supervillain/platform-do";
import { Effect, Exit, Layer, Option, Predicate, Schema } from "effect";
import { TestClock } from "effect/testing";

import { PLAYER_RATE, TableEngine } from "../src/TableEngine.ts";
import type { LineReply, TableEngineOptions } from "../src/TableEngine.ts";

const decodeRow = Schema.decodeUnknownOption(SqlRowSchema);

const encodeLegacy = Schema.encodeSync(CompiledCampaignJson);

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

const runEngine = async <A, E>(
	db: Database,
	options: TableEngineOptions,
	program: Effect.Effect<A, E, TableEngine>
): Promise<A> =>
	await Effect.runPromise(
		program.pipe(
			Effect.provide(
				Layer.merge(
					TableEngine.layer(options).pipe(Layer.provide(sqliteLayer(db))),
					TestClock.layer()
				)
			)
		)
	);

const rowsOf = (db: Database, query: string): ReadonlyArray<SqlRow> =>
	db
		.query(query)
		.all()
		.flatMap((row) => {
			const parsed = decodeRow(row);

			return Option.isSome(parsed) ? [parsed.value] : [];
		});

const countOf = (db: Database, tableName: string): number => {
	const value = rowsOf(db, `SELECT COUNT(*) AS n FROM ${tableName}`)[0]?.n;

	return Predicate.isNumber(value) ? value : -1;
};

const usesOf = (db: Database, token: string): number => {
	const value = rowsOf(
		db,
		`SELECT uses FROM sv_invites WHERE token = '${token}'`
	)[0]?.uses;

	return Predicate.isNumber(value) ? value : 0;
};

const fingerprint = (letter: string): string => `SHA256:${letter.repeat(43)}`;

const FP_GM = fingerprint("A");

const GM_ACTOR = `key:${FP_GM}`;

const knocker = (letter: string, name: string, bucket: string) => ({
	actor: `key:${fingerprint(letter)}`,
	fingerprint: fingerprint(letter),
	bucket,
	name,
});

const PIP = knocker("C", "Pip", "10.0.0.2");

const QUILL = knocker("D", "Quill", "10.0.0.3");

const textOf = (reply: LineReply): string =>
	reply.kind === "message" || reply.kind === "refusal" ? reply.text : "";

const tokenOf = (reply: LineReply): string =>
	/~(?<token>[0-9a-z]{16})/u.exec(textOf(reply))?.groups?.token ?? "";

const campaign: CompiledCampaign = {
	...emptyCompiledCampaign("draw-steel"),
	cards: {
		"scene:ford": {
			key: "scene:ford",
			kind: "scene",
			title: "The Ford",
			body: [{ kind: "para", text: "Muddy crossing." }],
		},
		"scene:mill": {
			key: "scene:mill",
			kind: "scene",
			title: "The Mill",
			body: [{ kind: "para", text: "A creaking wheel." }],
		},
	},
	gmNotes: {
		"scene:ford": [{ kind: "para", text: "SECRET: bandits in the reeds." }],
	},
	gmNotesText: { "scene:ford": "SECRET: bandits in the reeds." },
	problems: ["scenes/mill.md: no map yet"],
};

describe("TableEngine durability", () => {
	test("a woken engine keeps identity, content, knocks, and cooldowns", async () => {
		const db = new Database(":memory:");

		try {
			const first = await runEngine(
				db,
				{ handle: "ana", table: "den" },
				Effect.gen(function* () {
					const engine = yield* TableEngine;
					yield* engine.updateContent({ compiled: campaign, lobby: false });
					yield* engine.handleKnock(PIP);
					yield* engine.handleKnock(QUILL);

					return yield* engine.handleLine("gm", GM_ACTOR, "/deny Quill");
				})
			);

			expect(first.kind).toBe("message");
			expect(first.kind === "message" ? first.turnedActor : "").toBe(
				QUILL.actor
			);
			expect(countOf(db, "sv_content_items")).toBe(4);
			expect(
				rowsOf(db, "SELECT key FROM sv_table_meta WHERE key = 'compiled'")
			).toEqual([]);

			const wake = async (options: TableEngineOptions) =>
				await runEngine(
					db,
					options,
					Effect.gen(function* () {
						const engine = yield* TableEngine;
						const meta = yield* engine.meta;
						const compiled = yield* engine.compiled;
						const knocks = yield* engine.pendingKnocks;
						const again = yield* engine.handleKnock(QUILL);
						const twice = yield* engine.handleKnock(PIP);

						return { meta, compiled, knocks, again, twice };
					})
				);

			const wakes = [
				await wake({}),
				await wake({ handle: "sandbox", table: "try" }),
			];

			for (const woken of wakes) {
				expect(woken.meta).toEqual({
					handle: "ana",
					table: "den",
					ruleset: "draw-steel",
					lobby: false,
					hasContent: true,
				});
				expect(woken.compiled).toEqual(campaign);
				expect(woken.knocks.map((knock): string => knock.actor)).toEqual([
					PIP.actor,
				]);
				expect(woken.again.kind).toBe("error");
				expect(
					woken.again.kind === "error" ? woken.again.message : ""
				).toContain("turned you away");
				expect(
					woken.twice.kind === "error" ? woken.twice.message : ""
				).toContain("already knocking");
			}
		} finally {
			db.close();
		}
	});

	test("a legacy single-row campaign loads and migrates to item rows", async () => {
		const db = new Database(":memory:");

		try {
			db.run(
				"CREATE TABLE sv_table_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)"
			);
			db.run("INSERT INTO sv_table_meta (key, value) VALUES (?, ?)", [
				"compiled",
				encodeLegacy(campaign),
			]);

			const loaded = await runEngine(
				db,
				{ handle: "ana", table: "den" },
				Effect.gen(function* () {
					const engine = yield* TableEngine;
					const meta = yield* engine.meta;
					const compiled = yield* engine.compiled;

					return { meta, compiled };
				})
			);

			expect(loaded.meta.hasContent).toBe(true);
			expect(loaded.compiled).toEqual(campaign);
			expect(countOf(db, "sv_content_items")).toBe(4);
			expect(
				rowsOf(db, "SELECT key FROM sv_table_meta WHERE key = 'compiled'")
			).toEqual([]);

			const reloaded = await runEngine(
				db,
				{},
				TableEngine.use((engine) => engine.compiled)
			);

			expect(reloaded).toEqual(campaign);
		} finally {
			db.close();
		}
	});

	test("removeKnock clears a knock and frees the per-address cap", async () => {
		const db = new Database(":memory:");

		try {
			const bucket = "10.0.0.9";
			const first = knocker("E", "Rook", bucket);
			const second = knocker("F", "Sage", bucket);
			const third = knocker("G", "Tam", bucket);
			const fourth = knocker("H", "Umber", bucket);

			const outcome = await runEngine(
				db,
				{ handle: "ana", table: "den" },
				Effect.gen(function* () {
					const engine = yield* TableEngine;
					yield* engine.handleKnock(first);
					yield* engine.handleKnock(second);
					yield* engine.handleKnock(third);
					const capped = yield* engine.handleKnock(fourth);
					const removed = yield* engine.removeKnock(first.actor);
					const removedAgain = yield* engine.removeKnock(first.actor);
					const freed = yield* engine.handleKnock(fourth);
					yield* engine.removeKnock(second.actor);
					const back = yield* engine.handleKnock(first);
					const knocks = yield* engine.pendingKnocks;

					return { capped, removed, removedAgain, freed, back, knocks };
				})
			);

			expect(
				outcome.capped.kind === "error" ? outcome.capped.message : ""
			).toContain("Too many knocks from your address");
			expect(outcome.removed).toBe(true);
			expect(outcome.removedAgain).toBe(false);
			expect(outcome.freed.kind).toBe("status");
			expect(outcome.back.kind).toBe("status");
			expect(
				outcome.knocks.map((knock): string => knock.actor).toSorted()
			).toEqual([third.actor, fourth.actor, first.actor].toSorted());
			expect(countOf(db, "sv_knocks")).toBe(3);

			const woken = await runEngine(
				db,
				{},
				TableEngine.use((engine) => engine.pendingKnocks)
			);

			expect(woken.map((knock): string => knock.actor).toSorted()).toEqual(
				[third.actor, fourth.actor, first.actor].toSorted()
			);
		} finally {
			db.close();
		}
	});

	test("/deny cools down across a restart and prunes expired cooldowns", async () => {
		const db = new Database(":memory:");

		try {
			const denied = await runEngine(
				db,
				{ handle: "ana", table: "den" },
				Effect.gen(function* () {
					const engine = yield* TableEngine;
					yield* engine.handleKnock(QUILL);

					const reply = yield* engine.handleLine("gm", GM_ACTOR, "/deny Quill");
					const knocks = yield* engine.pendingKnocks;

					const player = yield* engine.handleLine(
						"player",
						PIP.actor,
						"/deny Quill"
					);

					return { reply, knocks, player };
				})
			);

			expect(denied.reply).toMatchObject({
				kind: "message",
				turnedActor: QUILL.actor,
			});
			expect(denied.knocks).toEqual([]);
			expect(denied.player.kind).toBe("refusal");
			expect(countOf(db, "sv_cooldowns")).toBe(2);
			expect(countOf(db, "sv_knocks")).toBe(0);

			const later = await runEngine(
				db,
				{},
				Effect.gen(function* () {
					const engine = yield* TableEngine;
					const blocked = yield* engine.handleKnock(QUILL);

					const sameAddress = yield* engine.handleKnock(
						knocker("J", "Vale", QUILL.bucket)
					);

					yield* TestClock.adjust("11 minutes");
					const allowed = yield* engine.handleKnock(QUILL);

					return { blocked, sameAddress, allowed };
				})
			);

			expect(
				later.blocked.kind === "error" ? later.blocked.message : ""
			).toContain("turned you away");
			expect(
				later.sameAddress.kind === "error" ? later.sameAddress.message : ""
			).toContain("turned you away");
			expect(later.allowed.kind).toBe("status");
			expect(countOf(db, "sv_cooldowns")).toBe(0);
		} finally {
			db.close();
		}
	});
});

describe("TableEngine limits", () => {
	test("PLAYER_RATE refuses a player burst while the GM is exempt", async () => {
		const db = new Database(":memory:");

		try {
			const outcome = await runEngine(
				db,
				{ handle: "ana", table: "den" },
				Effect.gen(function* () {
					const engine = yield* TableEngine;
					yield* engine.handleLine("gm", GM_ACTOR, "/door open");

					const player = yield* Effect.forEach(
						Array.from(
							{ length: PLAYER_RATE.burst + 2 },
							(_unused, index) => index
						),
						(index) => engine.handleLine("player", PIP.actor, `hello ${index}`),
						{ concurrency: 1 }
					);

					const gm = yield* Effect.forEach(
						Array.from(
							{ length: PLAYER_RATE.burst * 3 },
							(_unused, index) => index
						),
						(index) => engine.handleLine("gm", GM_ACTOR, `narration ${index}`),
						{ concurrency: 1 }
					);

					const other = yield* engine.handleLine("player", QUILL.actor, "hi");
					yield* TestClock.adjust("1 second");
					const rested = yield* engine.handleLine("player", PIP.actor, "back");

					return { player, gm, other, rested };
				})
			);

			const slowed = (replies: ReadonlyArray<LineReply>) =>
				replies.map((reply) => textOf(reply) === "Slow down a moment.");

			expect(slowed(outcome.player)).toEqual([
				...Array.from({ length: PLAYER_RATE.burst }, () => false),
				true,
				true,
			]);
			expect(slowed(outcome.gm).some(Boolean)).toBe(false);
			expect(outcome.gm.every((reply) => reply.kind === "done")).toBe(true);
			expect(textOf(outcome.other)).not.toBe("Slow down a moment.");
			expect(textOf(outcome.rested)).not.toBe("Slow down a moment.");
		} finally {
			db.close();
		}
	});

	test("an invite is spent only when its admission succeeds", async () => {
		const db = new Database(":memory:");

		try {
			const outcome = await runEngine(
				db,
				{ handle: "ana", table: "den" },
				Effect.gen(function* () {
					const engine = yield* TableEngine;
					const minted = yield* engine.handleLine("gm", GM_ACTOR, "/invite 3");
					const token = tokenOf(minted);
					const admitted = yield* engine.handleKnock({ ...PIP, invite: token });
					const afterAdmit = usesOf(db, token);
					const refused = yield* engine.handleKnock({ ...PIP, invite: token });
					const afterRefusal = usesOf(db, token);
					const held = yield* engine.holdsInvite(token);

					return {
						minted,
						token,
						admitted,
						afterAdmit,
						refused,
						afterRefusal,
						held,
					};
				})
			);

			expect(outcome.minted.kind).toBe("message");
			expect(textOf(outcome.minted)).toContain("ssh ana/den~");
			expect(outcome.token).toHaveLength(16);
			expect(outcome.admitted).toEqual({ kind: "admitted", actor: PIP.actor });
			expect(outcome.afterAdmit).toBe(2);
			expect(outcome.refused.kind).toBe("error");
			expect(
				outcome.refused.kind === "error" ? outcome.refused.message : ""
			).toContain("already at the table");
			expect(outcome.afterRefusal).toBe(2);
			expect(outcome.held).toBe(true);
		} finally {
			db.close();
		}
	});

	test("a stale or spent invite falls through to an ordinary knock", async () => {
		const db = new Database(":memory:");

		try {
			const outcome = await runEngine(
				db,
				{ handle: "ana", table: "den" },
				Effect.gen(function* () {
					const engine = yield* TableEngine;
					const minted = yield* engine.handleLine("gm", GM_ACTOR, "/invite 1");
					const token = tokenOf(minted);
					const admitted = yield* engine.handleKnock({ ...PIP, invite: token });
					const spent = yield* engine.handleKnock({ ...QUILL, invite: token });

					const unknown = yield* engine.handleKnock({
						...knocker("E", "Rook", "10.0.0.4"),
						invite: "0000000000000000",
					});

					const plain = yield* engine.handleKnock(
						knocker("F", "Sage", "10.0.0.5")
					);

					const knocks = yield* engine.pendingKnocks;

					return { admitted, spent, unknown, plain, knocks };
				})
			);

			expect(outcome.admitted).toEqual({ kind: "admitted", actor: PIP.actor });
			expect(outcome.spent).toMatchObject({
				kind: "status",
				status: WaitingKnockStatus.make({ name: "Quill" }),
				inviteCleared: true,
			});
			expect(outcome.unknown).toMatchObject({
				kind: "status",
				inviteCleared: true,
			});
			expect(outcome.plain.kind).toBe("status");
			expect("inviteCleared" in outcome.plain).toBe(false);
			expect(outcome.knocks.map((knock): string => knock.name)).toEqual([
				"Quill",
				"Rook",
				"Sage",
			]);
		} finally {
			db.close();
		}
	});

	test("a kicked player's invite knocks plainly and keeps its uses", async () => {
		const db = new Database(":memory:");

		try {
			const outcome = await runEngine(
				db,
				{ handle: "ana", table: "den" },
				Effect.gen(function* () {
					const engine = yield* TableEngine;
					const first = yield* engine.handleLine("gm", GM_ACTOR, "/invite 1");
					yield* engine.handleKnock({ ...PIP, invite: tokenOf(first) });
					yield* engine.handleLine("gm", GM_ACTOR, "/kick Pip");
					const second = yield* engine.handleLine("gm", GM_ACTOR, "/invite 2");
					const token = tokenOf(second);
					const back = yield* engine.handleKnock({ ...PIP, invite: token });
					const knocks = yield* engine.pendingKnocks;

					return { back, knocks, uses: usesOf(db, token) };
				})
			);

			expect(outcome.back).toMatchObject({
				kind: "status",
				status: WaitingKnockStatus.make({ name: "Pip" }),
				inviteCleared: true,
			});
			expect(outcome.knocks.map((knock): string => knock.actor)).toEqual([
				PIP.actor,
			]);
			expect(outcome.uses).toBe(2);
		} finally {
			db.close();
		}
	});

	test("syncSeats drops knocks whose actor has no live socket", async () => {
		const db = new Database(":memory:");

		try {
			const outcome = await runEngine(
				db,
				{ handle: "ana", table: "den" },
				Effect.gen(function* () {
					const engine = yield* TableEngine;
					yield* engine.handleKnock(PIP);
					yield* engine.handleKnock(QUILL);
					yield* engine.syncSeats([
						{
							seatId: "seat-gm",
							actor: GM_ACTOR,
							role: "gm",
							fingerprint: FP_GM,
							bucket: "10.0.0.1",
							admitted: true,
						},
						{
							seatId: "seat-quill",
							actor: QUILL.actor,
							role: "player",
							fingerprint: QUILL.fingerprint,
							bucket: QUILL.bucket,
							admitted: false,
						},
					]);
					const afterSync = yield* engine.pendingKnocks;
					const again = yield* engine.handleKnock(PIP);

					return { afterSync, again };
				})
			);

			expect(outcome.afterSync.map((knock): string => knock.actor)).toEqual([
				QUILL.actor,
			]);
			expect(outcome.again.kind).toBe("status");
			expect(countOf(db, "sv_knocks")).toBe(2);

			const emptied = await runEngine(
				db,
				{},
				Effect.gen(function* () {
					const engine = yield* TableEngine;
					yield* engine.syncSeats([]);

					return yield* engine.pendingKnocks;
				})
			);

			expect(emptied).toEqual([]);
			expect(countOf(db, "sv_knocks")).toBe(0);
		} finally {
			db.close();
		}
	});
});

describe("TableEngine identity", () => {
	test("a table with no stored or given identity fails closed", async () => {
		const db = new Database(":memory:");

		try {
			const unset: ReadonlyArray<TableEngineOptions> = [
				{},
				{ handle: "", table: "" },
				{ handle: "ana" },
			];

			const failures = await Promise.all(
				unset.map(
					async (options) =>
						await Effect.runPromiseExit(
							TableEngine.use((engine) => engine.meta).pipe(
								Effect.provide(
									TableEngine.layer(options).pipe(
										Layer.provide(sqliteLayer(db))
									)
								)
							)
						)
				)
			);

			expect(
				failures.map((exit) =>
					Option.match(Exit.findErrorOption(exit), {
						onNone: () => "booted",
						onSome: (error) => error.message,
					})
				)
			).toEqual(unset.map(() => "table identity is not initialized"));

			expect(
				rowsOf(
					db,
					"SELECT key FROM sv_table_meta WHERE key IN ('handle', 'table')"
				)
			).toEqual([]);
		} finally {
			db.close();
		}
	});

	test("given options persist and stored identity wins on later boots", async () => {
		const db = new Database(":memory:");

		try {
			const first = await runEngine(
				db,
				{ handle: "ana", table: "den" },
				TableEngine.use((engine) => engine.meta)
			);

			const later = await runEngine(
				db,
				{ handle: "bo", table: "keep" },
				TableEngine.use((engine) => engine.meta)
			);

			expect([first.handle, first.table]).toEqual(["ana", "den"]);
			expect([later.handle, later.table]).toEqual(["ana", "den"]);
		} finally {
			db.close();
		}
	});
});
