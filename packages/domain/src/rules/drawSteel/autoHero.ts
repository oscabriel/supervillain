import { apart } from "../board/footprint.ts";
import { distance } from "../board/grid.ts";
import type { Square } from "../board/grid.ts";
import { moverWalk, reachable } from "../board/movement.ts";
import { moverOf, occupants, speedOf } from "./board.ts";
import type { DsCommand } from "./commands.ts";
import { actionKindOf, isStrike, isTrait, reachOf } from "./sheets.ts";
import type { Ability } from "./sheets.ts";
import {
	budgetOf,
	creatureHealth,
	everyone,
	findWho,
	footprintOfWho,
	heroHealth,
	isDead,
	nextSide,
	roundOver,
	slotFor,
	waiting,
} from "./state.ts";
import type { DrawSteelState, Who } from "./state.ts";

export interface AutoHeroOptions {
	readonly actingHero?: string | undefined;
}

type HeroWho = Extract<Who, { readonly kind: "hero" }>;

type FoeWho = Extract<Who, { readonly kind: "creature" }>;

const apartWho = (
	slice: DrawSteelState,
	a: Who,
	b: Who
): number | undefined => {
	const from = slice.map?.tokens[a.id];
	const to = slice.map?.tokens[b.id];

	if (from === undefined || to === undefined) {
		return undefined;
	}

	return apart(from, footprintOfWho(slice, a), to, footprintOfWho(slice, b));
};

const nearestFoes = (
	slice: DrawSteelState,
	hero: HeroWho,
	foes: ReadonlyArray<FoeWho>
): ReadonlyArray<FoeWho> => {
	const heroAt = slice.map?.tokens[hero.id];

	const placed =
		heroAt === undefined
			? foes
			: foes.filter((f) => slice.map?.tokens[f.id] !== undefined);

	const pool = placed.length > 0 ? placed : foes;

	return pool.toSorted((a, b) => {
		const da = apartWho(slice, hero, a) ?? 0;
		const db = apartWho(slice, hero, b) ?? 0;

		return da - db || a.creature.stamina - b.creature.stamina;
	});
};

const affordable = (hero: HeroWho, ability: Ability): boolean => {
	const cost = ability.cost ?? 0;
	const min = hero.hero.sheet.resource.min ?? 0;

	return hero.hero.resource - cost >= min;
};

const strikeAbilities = (hero: HeroWho): ReadonlyArray<Ability> =>
	hero.hero.sheet.abilities
		.filter(
			(a) =>
				!isTrait(a) &&
				actionKindOf(a) === "main" &&
				isStrike(a) &&
				affordable(hero, a)
		)
		.toSorted(
			(a, b) =>
				(b.cost ?? 0) - (a.cost ?? 0) || (reachOf(b) ?? 1) - (reachOf(a) ?? 1)
		);

const strikeStep = (
	slice: DrawSteelState,
	hero: HeroWho,
	foes: ReadonlyArray<FoeWho>
): DsCommand | undefined => {
	const budget = budgetOf(slice, hero);

	if (slotFor(budget, "main") === undefined) {
		return undefined;
	}

	const ordered = nearestFoes(slice, hero, foes);

	for (const ability of strikeAbilities(hero)) {
		const reach = reachOf(ability) ?? 1;

		const target = ordered.find((foe) => {
			const away = apartWho(slice, hero, foe);

			return away === undefined || away <= reach;
		});

		if (target !== undefined) {
			return {
				type: "pr",
				who: hero.id,
				ability: ability.name,
				edges: 0,
				banes: 0,
				targets: [target.id],
			};
		}
	}

	return undefined;
};

const blocksAway = (a: Square, b: Square): number =>
	Math.abs(a.x - b.x) + Math.abs(a.y - b.y);

const closerSquare = (
	slice: DrawSteelState,
	hero: HeroWho,
	target: FoeWho,
	squares: ReadonlyArray<Square>,
	from: Square,
	goal: Square
): Square | undefined => {
	const heroFoot = footprintOfWho(slice, hero);
	const foeFoot = footprintOfWho(slice, target);
	const current = apart(from, heroFoot, goal, foeFoot);

	return squares
		.filter((square) => apart(square, heroFoot, goal, foeFoot) < current)
		.toSorted(
			(a, b) =>
				apart(a, heroFoot, goal, foeFoot) - apart(b, heroFoot, goal, foeFoot) ||
				blocksAway(a, goal) - blocksAway(b, goal) ||
				distance(a, from) - distance(b, from)
		)
		.at(0);
};

const moveStep = (
	slice: DrawSteelState,
	hero: HeroWho,
	foes: ReadonlyArray<FoeWho>
): DsCommand | undefined => {
	const board = slice.map;
	const from = board?.tokens[hero.id];
	const target = nearestFoes(slice, hero, foes).at(0);
	const goal = target === undefined ? undefined : board?.tokens[target.id];

	if (
		board === undefined ||
		from === undefined ||
		target === undefined ||
		goal === undefined
	) {
		return undefined;
	}

	const { speed } = speedOf(slice, hero);

	if (speed <= 0) {
		return undefined;
	}

	const budget = budgetOf(slice, hero);

	const moved =
		slice.combat.moved?.id === hero.id ? slice.combat.moved : undefined;

	const firstMove = moved === undefined && budget.move > 0;
	const sprint = moved !== undefined && !moved.main && budget.main > 0;

	if (!firstMove && !sprint) {
		return undefined;
	}

	const allowance = sprint ? 2 * speed - moved.spent : speed;

	if (allowance <= 0) {
		return undefined;
	}

	const blocked = occupants(slice, board, hero.id);
	const mover = moverOf(slice, hero);

	const squares = reachable(
		board.terrain,
		from,
		allowance,
		moverWalk(board.terrain, mover, blocked),
		blocked,
		mover
	);

	const to = closerSquare(slice, hero, target, squares, from, goal);

	if (to === undefined) {
		return undefined;
	}

	return sprint
		? { type: "move", who: hero.id, to, main: true }
		: { type: "move", who: hero.id, to };
};

const livingFoes = (slice: DrawSteelState): ReadonlyArray<FoeWho> =>
	everyone(slice).filter(
		(w): w is FoeWho =>
			w.kind === "creature" && creatureHealth(w.creature) !== "dead"
	);

const livingHeroes = (slice: DrawSteelState): ReadonlyArray<HeroWho> =>
	everyone(slice).filter(
		(w): w is HeroWho => w.kind === "hero" && heroHealth(w.hero) !== "dead"
	);

const nextHero = (
	slice: DrawSteelState,
	heroes: ReadonlyArray<HeroWho>
): HeroWho | undefined => {
	const pool = roundOver(slice) ? heroes : waiting(slice, "heroes");

	return pool.find(
		(w): w is HeroWho => w.kind === "hero" && w.hero.player === undefined
	);
};

export const decideAutoHeroStep = (
	slice: DrawSteelState,
	options: AutoHeroOptions = {}
): DsCommand | undefined => {
	const { combat } = slice;

	if (!combat.active) {
		return undefined;
	}

	const foes = livingFoes(slice);
	const heroes = livingHeroes(slice);

	if (foes.length === 0 || heroes.length === 0) {
		return undefined;
	}

	if (combat.first === undefined) {
		return combat.roll !== undefined && combat.roll >= 6
			? { type: "first", side: "heroes" }
			: undefined;
	}

	if (combat.acting === undefined) {
		if (nextSide(slice) !== "heroes") {
			return undefined;
		}

		const chosen = nextHero(slice, heroes);

		return chosen === undefined ? undefined : { type: "turn", who: chosen.id };
	}

	if (options.actingHero !== combat.acting) {
		return undefined;
	}

	const active = findWho(slice, combat.acting);

	if (active === undefined || active.kind !== "hero" || isDead(active)) {
		return undefined;
	}

	return (
		strikeStep(slice, active, foes) ??
		moveStep(slice, active, foes) ?? { type: "done" }
	);
};
