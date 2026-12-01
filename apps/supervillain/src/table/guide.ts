import { listIf } from "@supervillain/domain";

import type { CombatView } from "./view.ts";

const GUIDE_WIDTH = { least: 28, most: 38 } as const;

export const guideWidth = (cols: number): number =>
	Math.min(
		GUIDE_WIDTH.most,
		Math.max(GUIDE_WIDTH.least, Math.floor(cols * 0.34))
	);

export const GUIDE_TABS = ["tour", "keys", "try"] as const;

export type GuideTab = (typeof GUIDE_TABS)[number];

export interface GuideMarks {
	readonly started: boolean;
	readonly firstPicked: boolean;
	readonly tookTurn: boolean;
	readonly acted: boolean;
	readonly inspected: boolean;
	readonly prepped: boolean;
}

export const EMPTY_GUIDE_MARKS: GuideMarks = {
	started: false,
	firstPicked: false,
	tookTurn: false,
	acted: false,
	inspected: false,
	prepped: false,
};

const ACT_COMMANDS = new Set([
	"/move",
	"/pr",
	"/fs",
	"/roll",
	"/dmg",
	"/heal",
	"/cond",
	"/push",
	"/pull",
	"/slide",
	"/recover",
]);

const INSPECT_COMMANDS = new Set([
	"/sheet",
	"/show",
	"/reveal",
	"/codex",
	"/help",
]);

export const markGuideCommand = (
	marks: GuideMarks,
	line: string
): GuideMarks => {
	const word = (line.trim().split(/\s+/u, 1)[0] ?? "").toLowerCase();

	if (word === "/start") {
		return { ...marks, started: true };
	}

	if (word === "/first") {
		return { ...marks, firstPicked: true };
	}

	if (word === "/turn") {
		return { ...marks, tookTurn: true };
	}

	if (ACT_COMMANDS.has(word)) {
		return { ...marks, acted: true };
	}

	if (INSPECT_COMMANDS.has(word)) {
		return { ...marks, inspected: true };
	}

	if (word === "/prep") {
		return { ...marks, prepped: true };
	}

	return marks;
};

export interface GuideChip {
	readonly label: string;
	readonly line: string;
	readonly kind: "send" | "fill";
}

export interface GuideStep {
	readonly id: string;
	readonly title: string;
	readonly body: string;
	readonly done: boolean;
	readonly chips: ReadonlyArray<GuideChip>;
}

const livingBySide = (
	combat: CombatView | undefined,
	side: "heroes" | "director"
) =>
	(combat?.combatants ?? []).filter(
		(c) => c.side === side && c.health !== "dead"
	);

const abilityChip = (
	foeId: string,
	heroId: string,
	heroName: string
): GuideChip => {
	if (foeId === "bandit-chief") {
		return {
			label: `▶ Hooked Blade on ${heroName}`,
			line: `/pr bandit-chief Hooked Blade on ${heroId}`,
			kind: "send",
		};
	}

	return {
		label: `▶ Cudgel on ${heroName}`,
		line: `/pr ${foeId} Cudgel on ${heroId}`,
		kind: "send",
	};
};

export const guideSteps = (
	combat: CombatView | undefined,
	marks: GuideMarks,
	botsOn: boolean
): ReadonlyArray<GuideStep> => {
	const foes = livingBySide(combat, "director");
	const heroes = livingBySide(combat, "heroes");
	const actingFoe = foes.find((c) => c.acting);
	const leadFoe = actingFoe ?? foes[0];
	const foeId = leadFoe?.id ?? "bandit-bruiser";
	const [leadHero] = heroes;
	const heroId = leadHero?.id ?? "brann";
	const heroName = leadHero?.name ?? "Brann";

	const started = marks.started || combat?.active === true;

	const firstDone =
		marks.firstPicked || (combat?.active === true && combat.next !== undefined);

	const turnDone =
		marks.tookTurn ||
		(combat?.combatants.some(
			(c) => c.side === "director" && (c.acting || c.acted)
		) ??
			false);

	const turnChips: ReadonlyArray<GuideChip> =
		foes.length > 0
			? foes.slice(0, 2).map((f) => ({
					label: `▶ /turn ${f.id}`,
					line: `/turn ${f.id}`,
					kind: "send",
				}))
			: [
					{
						label: "▶ /turn bandit-bruiser",
						line: "/turn bandit-bruiser",
						kind: "send",
					},
				];

	return [
		{
			id: "start",
			title: "Start the fight",
			body: "Roll d10 initiative and start round 1 on The Ford Road.",
			done: started,
			chips: [{ label: "▶ /start", line: "/start", kind: "send" }],
		},
		{
			id: "first",
			title: "Pick who goes first",
			body: botsOn
				? "If the Director won the d10, pick which side acts first each round."
				: "Pick which side takes the first turn each round.",
			done: firstDone,
			chips: [
				{ label: "▶ /first director", line: "/first director", kind: "send" },
				{ label: "▶ /first heroes", line: "/first heroes", kind: "send" },
			],
		},
		{
			id: "turn",
			title: "Run a bandit's turn",
			body: "Start a bandit's turn, or click any token on the map to act.",
			done: turnDone,
			chips: turnChips,
		},
		{
			id: "act",
			title: "Move or roll an ability",
			body: "Click a token on the map to move or attack, or send an ability below.",
			done: marks.acted,
			chips: [
				abilityChip(foeId, heroId, heroName),
				{ label: `/move ${foeId} …`, line: `/move ${foeId} `, kind: "fill" },
				...listIf(actingFoe !== undefined, () => [
					{ label: "▶ /done", line: "/done", kind: "send" as const },
				]),
			],
		},
		{
			id: "inspect",
			title: "Check a sheet or handout",
			body: "Read a sheet privately (/sheet), or put a campaign card on the table (/show).",
			done: marks.inspected,
			chips: [
				{ label: "▶ /sheet brann", line: "/sheet brann", kind: "send" },
				{ label: "▶ /show old-mara", line: "/show old-mara", kind: "send" },
			],
		},
		{
			id: "prep",
			title: "Open GM prep (Alt+5)",
			body: "Add Kesh or Wren, spawn monsters, generate maps, or stage handouts.",
			done: marks.prepped,
			chips: [{ label: "▶ /prep", line: "/prep", kind: "send" }],
		},
	];
};

export const botStatus = (
	combat: CombatView | undefined,
	botsOn: boolean
): string => {
	if (!botsOn) {
		return "Paused: you play both sides";
	}

	if (combat === undefined || !combat.active) {
		return "Brann & Ilsa run hero turns";
	}

	const foes = livingBySide(combat, "director");
	const heroes = livingBySide(combat, "heroes");

	if (foes.length === 0) {
		return "Bandits defeated · /end or /prep";
	}

	if (heroes.length === 0) {
		return "Party down · /end or /undo";
	}

	if (combat.next === undefined) {
		return "Waiting for /first (heroes pick on 6+)";
	}

	const acting = combat.combatants.find((c) => c.acting);

	if (acting !== undefined) {
		return acting.side === "heroes"
			? `Playing ${acting.name}'s turn…`
			: `Your turn: ${acting.name} · /done passes`;
	}

	return combat.next === "heroes"
		? "Heroes' turn next…"
		: "Your turn: pick a bandit";
};

export interface KeyRef {
	readonly key: string;
	readonly does: string;
}

export interface KeyGroup {
	readonly title: string;
	readonly rows: ReadonlyArray<KeyRef>;
}

export const KEY_GROUPS: ReadonlyArray<KeyGroup> = [
	{
		title: "mouse",
		rows: [
			{ key: "token", does: "move, attack, end" },
			{ key: "title", does: "hide any panel" },
			{ key: "wheel", does: "scroll feed/pane" },
			{ key: "Shift+drag", does: "select to copy" },
		],
	},
	{
		title: "keyboard",
		rows: [
			{ key: "Tab", does: "complete command" },
			{ key: "↑ / ↓", does: "command history" },
			{ key: "PgUp/PgDn", does: "scroll feed/pane" },
			{ key: "Alt+1-6", does: "show/hide panels" },
			{ key: "Esc", does: "close menu/reply" },
			{ key: "Ctrl-C", does: "leave sandbox" },
		],
	},
	{
		title: "commands",
		rows: [
			{ key: "/view", does: "map, feed, stage" },
			{ key: "/mouse", does: "on or off" },
			{ key: "/bots", does: "on or off" },
			{ key: "/guide", does: "tour, keys, try" },
		],
	},
];

export interface TryGroup {
	readonly title: string;
	readonly note: string;
	readonly chips: ReadonlyArray<GuideChip>;
}

export const TRY_GROUPS: ReadonlyArray<TryGroup> = [
	{
		title: "campaign stage",
		note: "Show NPCs and handouts without revealing GM notes.",
		chips: [
			{ label: "▶ /show old-mara", line: "/show old-mara", kind: "send" },
			{
				label: "▶ /show wanted-poster",
				line: "/show wanted-poster",
				kind: "send",
			},
			{ label: "▶ /view stage", line: "/view stage", kind: "send" },
			{ label: "▶ /view board", line: "/view board", kind: "send" },
		],
	},
	{
		title: "sheets, dice & rewind",
		note: "Inspect characters, measure distance, or undo any roll.",
		chips: [
			{ label: "▶ /sheet brann", line: "/sheet brann", kind: "send" },
			{ label: "▶ /roll 2d10", line: "/roll 2d10", kind: "send" },
			{
				label: "▶ /dist brann bandit-chief",
				line: "/dist brann bandit-chief",
				kind: "send",
			},
			{ label: "▶ /undo", line: "/undo", kind: "send" },
		],
	},
	{
		title: "gm tools",
		note: "Generate maps, spawn more combatants, or read every command.",
		chips: [
			{ label: "▶ /prep", line: "/prep", kind: "send" },
			{ label: "▶ /map new keep", line: "/map new keep", kind: "send" },
			{ label: "▶ /view text", line: "/view text", kind: "send" },
			{ label: "▶ /help", line: "/help", kind: "send" },
		],
	},
];

export const TOUR_DONE_CHIPS: ReadonlyArray<GuideChip> = [
	{ label: "▶ /prep", line: "/prep", kind: "send" },
	{ label: "▶ /show wanted-poster", line: "/show wanted-poster", kind: "send" },
	{ label: "▶ /undo", line: "/undo", kind: "send" },
	{ label: "▶ /help", line: "/help", kind: "send" },
];
