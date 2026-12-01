import { describe, expect } from "bun:test";

import { GM } from "@supervillain/domain";
import type { TableState } from "@supervillain/domain";
import { Effect, Layer } from "effect";

import { runLine } from "../../src/host/line.ts";
import { prepareSandbox } from "../../src/host/sandbox.ts";
import { sandboxServices } from "../../src/host/services.ts";
import { TableRoom } from "../../src/host/TableRoom.ts";
import { SAMPLE } from "./campaign.ts";
import { effect } from "./effect.ts";

const state = Effect.flatMap(TableRoom, (room) => room.state);

const until = (what: string, holds: (s: TableState) => boolean) =>
	Effect.gen(function* () {
		for (let tries = 0; tries < 400; tries += 1) {
			const now = yield* state;

			if (holds(now)) {
				return now;
			}

			yield* Effect.sleep("5 millis");
		}

		return yield* Effect.die(new Error(`never came: ${what}`));
	});

describe("sandbox hero bots", () => {
	effect(
		"play Brann and Ilsa on hero turns and pause cleanly for the GM's bandits",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const context = yield* Layer.build(
						sandboxServices(SAMPLE, {
							playerRate: { burst: 100, perSecond: 100 },
						})
					);

					yield* Effect.gen(function* () {
						const bots = yield* prepareSandbox("test-sandbox", {
							pause: "5 millis",
						});

						expect(yield* bots.on.get).toBe(true);
						const before = yield* state;
						expect(before.ds.heroes.map((h) => h.id)).toEqual([
							"brann",
							"ilsa",
						]);
						expect(before.ds.creatures.map((c) => c.id)).toEqual([
							"bandit-chief",
							"bandit-bruiser",
						]);

						expect((yield* runLine(GM, "/start")).kind).toBe("done");
						const started = yield* state;

						if (started.ds.combat.first === undefined) {
							expect((yield* runLine(GM, "/first heroes")).kind).toBe("done");
						}

						const afterBrann = yield* until(
							"Brann finished his turn",
							(s) =>
								s.ds.combat.acted.includes("brann") &&
								s.ds.combat.acting === undefined
						);

						const brannAt = afterBrann.ds.map?.tokens.brann;
						expect(brannAt).toBeDefined();
						expect(brannAt?.x).toBeGreaterThan(1);

						const bruiser = afterBrann.ds.creatures.find(
							(c) => c.id === "bandit-bruiser"
						);

						expect(bruiser?.stamina).toBeLessThan(bruiser?.max ?? 20);

						yield* Effect.sleep("40 millis");
						const waitingForGm = yield* state;
						expect(waitingForGm.seq).toBe(afterBrann.seq);
						expect(waitingForGm.ds.combat.acting).toBeUndefined();

						expect((yield* runLine(GM, "/turn bandit-bruiser")).kind).toBe(
							"done"
						);
						expect((yield* runLine(GM, "/done")).kind).toBe("done");

						const afterIlsa = yield* until(
							"Ilsa finished her turn",
							(s) =>
								s.ds.combat.acted.includes("ilsa") &&
								s.ds.combat.acting === undefined
						);

						const ilsaAt = afterIlsa.ds.map?.tokens.ilsa;
						expect(ilsaAt).toBeDefined();
						expect(ilsaAt?.x).toBeGreaterThan(1);
					}).pipe(Effect.provideContext(context));
				})
			),
		20_000
	);

	effect(
		"pausing stops hero turns, and GM-started hero turns are never hijacked",
		() =>
			Effect.scoped(
				Effect.gen(function* () {
					const context = yield* Layer.build(
						sandboxServices(SAMPLE, {
							playerRate: { burst: 100, perSecond: 100 },
						})
					);

					yield* Effect.gen(function* () {
						const bots = yield* prepareSandbox("test-sandbox", {
							pause: "5 millis",
						});

						yield* bots.set(false);
						expect(yield* bots.on.get).toBe(false);
						expect((yield* runLine(GM, "/start")).kind).toBe("done");
						expect((yield* runLine(GM, "/first heroes")).kind).toBe("done");

						const paused = yield* state;
						yield* Effect.sleep("40 millis");
						expect((yield* state).seq).toBe(paused.seq);

						expect((yield* runLine(GM, "/turn brann")).kind).toBe("done");
						yield* bots.set(true);
						const manual = yield* state;
						yield* Effect.sleep("40 millis");
						expect((yield* state).seq).toBe(manual.seq);
						expect((yield* state).ds.combat.acting).toBe("brann");

						expect((yield* runLine(GM, "/done")).kind).toBe("done");
						expect((yield* runLine(GM, "/turn bandit-bruiser")).kind).toBe(
							"done"
						);
						expect((yield* runLine(GM, "/done")).kind).toBe("done");

						const afterIlsa = yield* until(
							"Ilsa runs after bots resume",
							(s) =>
								s.ds.combat.acted.includes("ilsa") &&
								s.ds.combat.acting === undefined
						);

						expect(afterIlsa.ds.combat.acted).toContain("ilsa");
					}).pipe(Effect.provideContext(context));
				})
			),
		20_000
	);
});
