import { describe, expect, test } from "bun:test";

import { decideAutoHeroStep } from "../src/rules/drawSteel/autoHero.ts";
import type { HeroSheet, StatBlock } from "../src/rules/drawSteel/sheets.ts";
import { initial } from "../src/rules/drawSteel/state.ts";
import type {
	Combat,
	Creature,
	DrawSteelState,
	Hero,
} from "../src/rules/drawSteel/state.ts";

const BRANN: HeroSheet = {
	id: "brann",
	name: "Brann",
	class: "Censor",
	level: 1,
	characteristics: {
		might: 2,
		agility: -1,
		reason: 1,
		intuition: 1,
		presence: 2,
	},
	stamina: 24,
	recoveries: 12,
	speed: 5,
	stability: 1,
	resource: { name: "wrath", perTurn: 2 },
	victories: 0,
	abilities: [
		{
			name: "Melee Free Strike",
			kind: "free strike",
			characteristics: ["might", "agility"],
			keywords: ["Melee", "Strike", "Weapon"],
			distance: "Melee 1",
			target: "One creature",
			tier1: "2 + M damage",
			tier2: "5 + M damage",
			tier3: "7 + M damage",
		},
		{
			name: "Driving Blow",
			kind: "main action",
			characteristics: ["might"],
			keywords: ["Melee", "Strike", "Weapon"],
			distance: "Melee 1",
			target: "One creature",
			tier1: "3 + M damage",
			tier2: "5 + M damage",
			tier3: "8 + M damage",
		},
		{
			name: "Accusing Glare",
			kind: "main action",
			characteristics: ["presence"],
			cost: 3,
			keywords: ["Ranged", "Strike"],
			distance: "Ranged 10",
			target: "One enemy",
			tier1: "3 + P holy damage",
			tier2: "5 + P holy damage",
			tier3: "8 + P holy damage",
		},
	],
};

const BRUISER: StatBlock = {
	id: "bandit-bruiser",
	name: "Bandit Bruiser",
	level: 1,
	organization: "platoon",
	stamina: 20,
	speed: 5,
	stability: 2,
	freeStrike: 2,
	characteristics: {
		might: 2,
		agility: 0,
		reason: -1,
		intuition: 0,
		presence: -1,
	},
	abilities: [],
};

const hero = (over: Partial<Hero> = {}): Hero => ({
	id: "brann",
	sheet: BRANN,
	stamina: 24,
	temp: 0,
	recoveries: 12,
	resource: 2,
	surges: 0,
	victories: 0,
	xp: 0,
	conditions: [],
	...over,
});

const foe = (id: string, over: Partial<Creature> = {}): Creature => ({
	id,
	name: id,
	block: BRUISER.id,
	stamina: 20,
	max: 20,
	temp: 0,
	conditions: [],
	...over,
});

const road = (tokens: Readonly<Record<string, { x: number; y: number }>>) => ({
	id: "road",
	name: "Road",
	terrain: [
		"................",
		"................",
		"................",
		"................",
	],
	tokens,
});

const stateOf = (
	combat: Combat,
	over: Partial<DrawSteelState> = {}
): DrawSteelState => ({
	...initial,
	heroes: [hero()],
	creatures: [foe("bandit-bruiser")],
	blocks: { [BRUISER.id]: BRUISER },
	combat,
	map: road({
		brann: { x: 1, y: 1 },
		"bandit-bruiser": { x: 7, y: 1 },
	}),
	...over,
});

describe("Draw Steel hero bots", () => {
	test("picks heroes first when players win the initiative d10, and waits when the Director wins", () => {
		expect(
			decideAutoHeroStep(
				stateOf({ active: true, round: 1, roll: 7, acted: [] })
			)
		).toEqual({ type: "first", side: "heroes" });

		expect(
			decideAutoHeroStep(
				stateOf({ active: true, round: 1, roll: 4, acted: [] })
			)
		).toBeUndefined();
	});

	test("starts an unclaimed hero's turn when it is the heroes' turn, and waits when it is the Director's", () => {
		expect(
			decideAutoHeroStep(
				stateOf({ active: true, round: 1, first: "heroes", acted: [] })
			)
		).toEqual({ type: "turn", who: "brann" });

		expect(
			decideAutoHeroStep(
				stateOf({ active: true, round: 1, first: "director", acted: [] })
			)
		).toBeUndefined();

		expect(
			decideAutoHeroStep(
				stateOf(
					{ active: true, round: 1, first: "heroes", acted: [] },
					{ heroes: [hero({ player: "key:SHA256:alice" })] }
				)
			)
		).toBeUndefined();
	});

	test("moves closer when out of reach, then strikes, then ends the turn", () => {
		const moving = stateOf({
			active: true,
			round: 1,
			first: "heroes",
			acted: ["brann"],
			acting: "brann",
			actions: { id: "brann", main: 0, maneuver: 0, move: 0, extra: 0 },
		});

		expect(decideAutoHeroStep(moving, { actingHero: "brann" })).toEqual({
			type: "move",
			who: "brann",
			to: { x: 6, y: 1 },
		});

		const inReach = stateOf(
			{
				active: true,
				round: 1,
				first: "heroes",
				acted: ["brann"],
				acting: "brann",
				moved: { id: "brann", spent: 5, main: false },
				actions: { id: "brann", main: 0, maneuver: 0, move: 1, extra: 0 },
			},
			{
				map: road({
					brann: { x: 6, y: 1 },
					"bandit-bruiser": { x: 7, y: 1 },
				}),
			}
		);

		expect(decideAutoHeroStep(inReach, { actingHero: "brann" })).toEqual({
			type: "pr",
			who: "brann",
			ability: "Driving Blow",
			edges: 0,
			banes: 0,
			targets: ["bandit-bruiser"],
		});

		const done = stateOf(
			{
				active: true,
				round: 1,
				first: "heroes",
				acted: ["brann"],
				acting: "brann",
				moved: { id: "brann", spent: 5, main: false },
				actions: { id: "brann", main: 1, maneuver: 0, move: 1, extra: 0 },
			},
			{
				map: road({
					brann: { x: 6, y: 1 },
					"bandit-bruiser": { x: 7, y: 1 },
				}),
			}
		);

		expect(decideAutoHeroStep(done, { actingHero: "brann" })).toEqual({
			type: "done",
		});
	});

	test("prefers an affordable heroic ranged strike over a free move when in range", () => {
		const charged = stateOf(
			{
				active: true,
				round: 2,
				first: "heroes",
				acted: ["brann"],
				acting: "brann",
				actions: { id: "brann", main: 0, maneuver: 0, move: 0, extra: 0 },
			},
			{ heroes: [hero({ resource: 4 })] }
		);

		expect(decideAutoHeroStep(charged, { actingHero: "brann" })).toEqual({
			type: "pr",
			who: "brann",
			ability: "Accusing Glare",
			edges: 0,
			banes: 0,
			targets: ["bandit-bruiser"],
		});
	});

	test("sprints with the main action when still out of reach after moving", () => {
		const far = stateOf(
			{
				active: true,
				round: 1,
				first: "heroes",
				acted: ["brann"],
				acting: "brann",
				moved: { id: "brann", spent: 5, main: false },
				actions: { id: "brann", main: 0, maneuver: 0, move: 1, extra: 0 },
			},
			{
				map: road({
					brann: { x: 5, y: 1 },
					"bandit-bruiser": { x: 14, y: 1 },
				}),
			}
		);

		expect(decideAutoHeroStep(far, { actingHero: "brann" })).toEqual({
			type: "move",
			who: "brann",
			to: { x: 10, y: 1 },
			main: true,
		});
	});

	test("never hijacks a turn it did not start, and stops outside combat or once foes are down", () => {
		const gmStarted = stateOf({
			active: true,
			round: 1,
			first: "heroes",
			acted: ["brann"],
			acting: "brann",
			actions: { id: "brann", main: 0, maneuver: 0, move: 0, extra: 0 },
		});

		expect(decideAutoHeroStep(gmStarted)).toBeUndefined();
		expect(
			decideAutoHeroStep(stateOf({ active: false, round: 0, acted: [] }))
		).toBeUndefined();
		expect(
			decideAutoHeroStep(
				stateOf(
					{ active: true, round: 1, first: "heroes", acted: [] },
					{ creatures: [foe("bandit-bruiser", { stamina: 0 })] }
				)
			)
		).toBeUndefined();
	});
});
