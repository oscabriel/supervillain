import { formatSquare, GM, ifDefined } from "@supervillain/domain";

import { EMPTY_GUIDE_MARKS, guideWidth, markGuideCommand } from "./guide.ts";
import type { GuideMarks, GuideTab } from "./guide.ts";
import { hanging } from "./hanging.ts";
import { showsWidth } from "./HintRow.ts";
import {
	backspace,
	BOTS_ONLY_IN_TRY,
	cancelCompletion,
	clearToStart,
	complete,
	deleteForward,
	deleteWordBack,
	emptyLine,
	fillLine,
	historyDown,
	historyUp,
	insert,
	insertWord,
	intentFor,
	keyAction,
	modeFor,
	moveEnd,
	moveHome,
	moveLeft,
	moveRight,
	NO_GUIDE,
	PREP_IS_GMS,
	remember,
	restoreDraft,
	submitLine,
	tableCompletions,
} from "./input.ts";
import type {
	KeyAction,
	KeyLike,
	Layout,
	LineEditKind,
	LineState,
	Look,
	Slot,
} from "./input.ts";
import {
	bandRows,
	heights as layoutHeights,
	mapHeights,
	roomFor,
} from "./layout.ts";
import type { BandWant, Heights, Screen } from "./layout.ts";
import {
	focusOf,
	followed,
	MAP_FRAME,
	mapLayout,
	mapRowsWanted,
	tokenAt,
} from "./map.ts";
import type { Focus } from "./map.ts";
import { choose, clickOutcome, menuOf, menuRows, menuStands } from "./mouse.ts";
import type { Clicked, Menu, MenuItem, MenuPiece, Selection } from "./mouse.ts";
import {
	ALL_SHOWN,
	hiddenPanels,
	panelKeys,
	panelNumber,
	panelsOf,
	togglePanel,
	viewPreset,
} from "./panels.ts";
import type { Panel, Panels } from "./panels.ts";
import { partyWanted, sheetLine } from "./party.ts";
import {
	GUTTER,
	LABEL_ROWS,
	pictureRowsWanted,
	pictureWindow,
	SQUARE,
} from "./picture.ts";
import type { CellPixels } from "./picture.ts";
import {
	armedStands,
	placeNear,
	prepCount,
	prepHints,
	prepNext,
	prepWidth,
} from "./prep.ts";
import type { PrepArmed, PrepNext } from "./prep.ts";
import {
	campaignShown,
	codexFind,
	codexWanted,
	stagePlan,
	stageWanted,
} from "./stage.ts";
import type { CodexState, Peek, StagePlan } from "./stage.ts";
import type { PaneRequest, Scrolled } from "./TablePanes.ts";
import type { MousePointer, TerminalSize } from "./terminal.ts";
import { people } from "./theme.ts";
import type {
	KnockShown,
	MapView,
	PartyMember,
	PrepView,
	StageView,
	TableSnapshot,
	TableView,
} from "./view.ts";

const panelHint = (keys: string) => `${keys} show or hide panels`;

const keyHints = (keys: string) => [
	`Tab completes · ↑↓ history · PgUp/PgDn scroll · ${panelHint(keys)} · /help · Ctrl-C leaves`,
	"Tab completes · ↑↓ history · PgUp/PgDn scroll · /help · Ctrl-C leaves",
	"Tab completes · ↑↓ history · /help · Ctrl-C leaves",
	"Tab completes · /help · Ctrl-C leaves",
	"Tab completes · /help",
	"",
];

const mapHints = (keys: string) => [
	`Tab completes · /view · ${panelHint(keys)} · /help · Ctrl-C leaves`,
	"Tab completes · /view · /help · Ctrl-C leaves",
	"/view · /help",
	"",
];

const CLIPPED_HINTS = {
	mine: ["/view map to see all your reach", "/view map", ""],
	theirs: ["/view map to see all of it", "/view map", ""],
} as const;

const SETUP_HINTS = [
	`Alt+${panelNumber("prep")} or /prep sets up a game in the prep panel · /help lists the commands`,
	`Alt+${panelNumber("prep")} or /prep sets up a game · /help lists the commands`,
	"/prep sets up a game · /help",
	"",
];

const playHints = (free: ReadonlyArray<string>) => [
	`free to play: ${free.join(", ")} · /play <name> takes one · /help`,
	`free to play: ${free.join(", ")} · /play <name>`,
	"/play <name> takes a free hero · /help",
	"/play <name>",
	"",
];

const turnHints = (hints: ReadonlyArray<string>) => [
	...hints.flatMap((h) =>
		h === "" ? [] : [`your turn · /done ends it · ${h}`]
	),
	"your turn · /done ends it",
	"your turn",
	"",
];

const NAME_HINT = "type the name you want, then Enter · Ctrl-C leaves";

const PANE_HINTS = [
	`Esc closes · Alt+${panelNumber("reply")} hides it · PgUp/PgDn scroll it · keep typing as usual`,
	"Esc closes · PgUp/PgDn scroll it · keep typing as usual",
	"Esc closes · PgUp/PgDn scroll it",
	"Esc closes",
	"",
];

export const REPLY_HIDDEN = `your reply is hidden · Alt+${panelNumber("reply")} shows it · Esc drops it`;

export const REPLY_TITLE = " just for you ";

const CONFIRM_LEAVE =
	"Players are still here. Ctrl-C again closes the table for everyone.";

const MIN_SEAT = { width: 72, height: 20 } as const;

const NO_MAP = "no map is loaded; the layout applies once one is";

const NO_BOARD = "no map is loaded, so there is no board to look at";

const NO_STAGE = "this table has no campaign stage";

const NO_PICTURES =
	"This terminal can't show the map in pictures (it needs kitty graphics, as in Ghostty, kitty or WezTerm, and no tmux), so it stays text.";

const PEEKS: Readonly<Record<Slot, string>> = {
	stage: "you're looking at the stage · /view board goes back",
	board: "you're looking at the board · /view stage goes back",
};

const NO_REPLY = "no reply is open; /sheet or /help opens one";

const MOUSE_ON =
	"mouse on: click your token for what it can do, a panel's title to hide it · Shift+drag selects text";

const MOUSE_OFF =
	"mouse off: your terminal selects text as usual · /mouse on clicks again";

const BOTS_ON =
	"hero bots on: Brann and Ilsa take their own turns · /bots off pauses them";

const BOTS_OFF =
	"hero bots paused: you play both sides · /bots on resumes them";

export const problemAlert = (
	problems: ReadonlyArray<string>
): string | undefined => {
	if (problems.length === 0) {
		return undefined;
	}

	return problems.length === 1
		? "a campaign file has a problem · /prep shows it"
		: `campaign files have ${problems.length} problems · /prep shows them`;
};

const LINE_EDITS: Readonly<Record<LineEditKind, (s: LineState) => LineState>> =
	{
		historyUp,
		historyDown,
		backspace,
		delete: deleteForward,
		deleteWord: deleteWordBack,
		clearToStart,
		left: moveLeft,
		right: moveRight,
		home: moveHome,
		end: moveEnd,
	};

export type Pin = { readonly square: Focus } | { readonly token: string };

export interface Adding {
	readonly figure: string;
	readonly at: Focus;
	readonly before: ReadonlyArray<string>;
}

export interface Hinted {
	readonly line: string;
	readonly hint: string;
}

export type Then =
	| { readonly kind: "none" }
	| { readonly kind: "rest"; readonly lines: ReadonlyArray<string> }
	| {
			readonly kind: "adding";
			readonly figure: string;
			readonly at: Focus;
			readonly before: ReadonlyArray<string>;
	  }
	| { readonly kind: "started" }
	| { readonly kind: "placed"; readonly id: string };

const NO_THEN: Then = { kind: "none" };

export type TableOrder =
	| { readonly kind: "submit"; readonly line: string; readonly after: Then }
	| { readonly kind: "leave" }
	| { readonly kind: "reloadPrep" }
	| { readonly kind: "setBots"; readonly on: boolean }
	| { readonly kind: "setMouse"; readonly enabled: boolean }
	| { readonly kind: "pointer"; readonly pointer: MousePointer }
	| { readonly kind: "scrollReply"; readonly direction: 1 | -1 }
	| { readonly kind: "measureReply"; readonly x: number; readonly y: number }
	| { readonly kind: "logFailure"; readonly reason: string };

export interface AppState {
	readonly width: number;
	readonly height: number;
	readonly snapshot: TableSnapshot;
	readonly line: LineState;
	readonly notice: string | undefined;
	readonly showDebug: boolean;
	readonly panels: Panels;
	readonly guideTab: GuideTab;
	readonly guideMarks: GuideMarks;
	readonly pin: Pin | undefined;
	readonly look: Look;
	readonly picturesShown: boolean;
	readonly cellPixels: CellPixels | undefined;
	readonly mouse: boolean;
	readonly selection: Selection | undefined;
	readonly armed: PrepArmed | undefined;
	readonly peek: Peek | undefined;
	readonly codex: CodexState | undefined;
	readonly adding: Adding | undefined;
	readonly hinted: Hinted | undefined;
	readonly mapsOpen: boolean;
	readonly pointer: MousePointer;
	readonly panesFailed: boolean;
	readonly paneRevision: number;
}

export const DEFAULT_SIZE: TerminalSize = { width: 80, height: 24 };

export const initialState = (
	view: TableView,
	size: TerminalSize
): AppState => ({
	width: size.width,
	height: size.height,
	snapshot: view.initial,
	line: emptyLine,
	notice: undefined,
	showDebug: false,
	panels: { ...ALL_SHOWN, guide: view.hasGuide },
	guideTab: "tour",
	guideMarks: EMPTY_GUIDE_MARKS,
	pin: undefined,
	look: "pictures",
	picturesShown: false,
	cellPixels: undefined,
	mouse: true,
	selection: undefined,
	armed: undefined,
	peek: undefined,
	codex: undefined,
	adding: undefined,
	hinted: undefined,
	mapsOpen: false,
	pointer: "default",
	panesFailed: false,
	paneRevision: 0,
});

export const mode = (m: AppState, v: TableView) =>
	modeFor(v.me, m.snapshot.myName);

export const multiline = (m: AppState): boolean =>
	m.notice?.includes("\n") ?? false;

export const paneOpen = (m: AppState): boolean =>
	multiline(m) && m.panels.reply;

const noticeLine = (m: AppState): boolean =>
	m.notice !== undefined && !paneOpen(m);

export const small = (m: AppState): boolean =>
	m.width < MIN_SEAT.width || m.height < MIN_SEAT.height;

export const pictures = (m: AppState): boolean =>
	m.look === "pictures" && m.picturesShown;

export const keysOf = (v: TableView): string =>
	panelKeys(v.hasPrep, v.hasGuide);

export const prepView = (m: AppState, v: TableView): PrepView | undefined =>
	v.hasPrep && m.panels.prep && !small(m) ? m.snapshot.prep : undefined;

const prepOpen = (m: AppState, v: TableView): boolean =>
	prepView(m, v) !== undefined;

export const guideOpen = (m: AppState, v: TableView): boolean =>
	m.panels.guide && !small(m) && v.hasGuide && !prepOpen(m, v);

export const sideColumns = (m: AppState, v: TableView): number => {
	if (prepOpen(m, v)) {
		return prepWidth(m.width);
	}

	return guideOpen(m, v) ? guideWidth(m.width) : 0;
};

const campaign = (m: AppState, v: TableView): boolean =>
	campaignShown({
		stage: m.snapshot.stage,
		mapLoaded: m.snapshot.map !== undefined,
		peek: m.peek,
		prepping: prepOpen(m, v),
	});

export const shownMap = (m: AppState, v: TableView): MapView | undefined => {
	const { map } = m.snapshot;

	return map !== undefined &&
		!campaign(m, v) &&
		m.panels.map &&
		!paneOpen(m) &&
		!small(m)
		? map
		: undefined;
};

export const shownStage = (
	m: AppState,
	v: TableView
): StageView | undefined => {
	const { stage } = m.snapshot;

	return stage !== undefined &&
		campaign(m, v) &&
		m.panels.map &&
		!paneOpen(m) &&
		!small(m)
		? stage
		: undefined;
};

const stageWidth = (m: AppState, v: TableView): number =>
	m.width - sideColumns(m, v);

const planned = (m: AppState, v: TableView): StagePlan | undefined => {
	const stage = shownStage(m, v);

	return stage === undefined
		? undefined
		: stagePlan(stage, stageWidth(m, v), v.gmNotes);
};

export const partyShown = (
	m: AppState,
	v: TableView
): ReadonlyArray<PartyMember> | undefined => {
	const members = m.snapshot.party;

	return campaign(m, v) && members.length > 0 && m.panels.band && !small(m)
		? members
		: undefined;
};

const partyWant = (m: AppState, v: TableView): BandWant | undefined => {
	const members = partyShown(m, v);

	if (members === undefined) {
		return undefined;
	}

	const wanted = partyWanted(members);

	return { wanted, keep: wanted };
};

export const focus = (m: AppState): Focus | undefined => {
	const p = m.pin;

	if (p === undefined) {
		return undefined;
	}

	if ("square" in p) {
		return p.square;
	}

	const t = m.snapshot.map?.tokens.find((k) => k.id === p.token);

	return t === undefined ? undefined : { x: t.x, y: t.y };
};

const acting = (m: AppState): string | undefined =>
	m.snapshot.map?.tokens.find((t) => t.acting && !t.dead)?.id;

export const knocking = (m: AppState): ReadonlyArray<KnockShown> =>
	m.snapshot.knocks;

const isDead = (m: AppState, id: string): boolean =>
	m.snapshot.map?.tokens.some((t) => t.id === id && t.dead) === true ||
	m.snapshot.combat?.combatants.find((c) => c.id === id)?.health === "dead";

const inPlay = (m: AppState, id: string): boolean =>
	!isDead(m, id) &&
	(m.snapshot.map?.tokens.some((t) => t.id === id) === true ||
		m.snapshot.combat?.combatants.some((c) => c.id === id) === true);

const mayAct = (m: AppState, v: TableView, id: string): boolean =>
	v.actions(id) !== undefined && !isDead(m, id);

const nameOf = (m: AppState, id: string): string =>
	m.snapshot.map?.tokens.find((t) => t.id === id)?.name ??
	m.snapshot.combat?.combatants.find((c) => c.id === id)?.name ??
	m.snapshot.prep?.place.find((t) => t.id === id)?.name ??
	id;

const markOf = (m: AppState, id: string): string =>
	m.snapshot.map?.tokens.find((t) => t.id === id)?.mark ??
	m.snapshot.combat?.combatants.find((c) => c.id === id)?.mark ??
	id;

export const menu = (m: AppState, v: TableView): Menu | undefined => {
	const s = m.selection;

	const actions = s === undefined || !m.mouse ? undefined : v.actions(s.id);

	return s === undefined || actions === undefined
		? undefined
		: menuOf(
				s,
				actions,
				(id) => nameOf(m, id),
				(id) => markOf(m, id)
			);
};

export const menuLines = (
	m: AppState,
	v: TableView
): ReadonlyArray<ReadonlyArray<MenuPiece>> => {
	const shown = menu(m, v);

	return shown === undefined ? [] : menuRows(shown, m.width - 2);
};

const screen = (m: AppState, v: TableView): Screen => ({
	width: m.width,
	height: m.height,
	knocks: knocking(m).length > 0,
	menuRows: menuLines(m, v).length,
	fighting: m.snapshot.combat?.active === true,
});

const mapWanted = (m: AppState, map: MapView): number =>
	pictures(m) ? pictureRowsWanted(map) : mapRowsWanted(map);

const paneRows = (m: AppState, text: string): number => {
	const width = Math.max(10, m.width - 4);

	let rows = 0;

	for (const { lead, rest } of hanging(text)) {
		const room = Math.max(1, width - Bun.stringWidth(lead));
		rows += Math.max(1, Math.ceil(Bun.stringWidth(rest) / room));
	}

	return rows;
};

const slotWanted = (m: AppState, v: TableView): number | undefined => {
	const map = shownMap(m, v);

	if (map !== undefined) {
		return mapWanted(m, map);
	}

	const stage = shownStage(m, v);
	const plan = planned(m, v);

	if (stage === undefined || plan === undefined) {
		return undefined;
	}

	const open = m.codex;

	return open === undefined
		? stageWanted(plan)
		: codexWanted(stage, open, stageWidth(m, v), v.gmNotes);
};

export const heightsOf = (m: AppState, v: TableView): Heights =>
	layoutHeights({
		screen: screen(m, v),
		shown: m.panels,
		combat: m.snapshot.combat,
		noticeLine: noticeLine(m),
		paneOpen: paneOpen(m),
		paneRows: paneOpen(m) ? paneRows(m, m.notice ?? "") : 0,
		small: small(m),
		mapWanted: slotWanted(m, v),
		...ifDefined(partyWant(m, v), (party) => ({ party })),
	});

export const nothingShown = (
	m: AppState,
	v: TableView,
	mapHeight: number
): boolean =>
	!small(m) &&
	!m.panels.band &&
	mapHeight === 0 &&
	!m.panels.feed &&
	!paneOpen(m) &&
	!prepOpen(m, v) &&
	!guideOpen(m, v) &&
	!m.showDebug;

export const available = (m: AppState, v: TableView): ReadonlyArray<Panel> =>
	panelsOf(v.hasPrep, v.hasGuide).filter(
		(p) =>
			(p !== "map" || m.snapshot.map !== undefined || campaign(m, v)) &&
			(p !== "reply" || multiline(m))
	);

export const shows = (
	m: AppState,
	v: TableView,
	mapHeight: number
): ReadonlyArray<Panel> =>
	m.mouse && !small(m) && !nothingShown(m, v, mapHeight)
		? hiddenPanels(m.panels, available(m, v))
		: [];

export const rowFills = (
	m: AppState,
	v: TableView,
	mapHeight: number
): boolean => m.panels.feed || nothingShown(m, v, mapHeight) || m.showDebug;

export const reachLabel = (m: AppState, v: TableView): string | undefined =>
	mode(m, v) === "chat" ? shownMap(m, v)?.reachLabel : undefined;

const myTurn = (m: AppState): boolean =>
	m.snapshot.combat?.combatants.some((c) => c.acting && c.mine) ?? false;

const freeHeroes = (m: AppState, v: TableView): ReadonlyArray<string> => {
	const band = m.snapshot.combat?.combatants ?? [];

	if (v.me === GM || band.some((c) => c.mine)) {
		return [];
	}

	return band.flatMap((c) => (c.free === true ? [c.name] : []));
};

const unset = (m: AppState, v: TableView): boolean =>
	v.hasPrep && m.snapshot.combat === undefined && m.snapshot.map === undefined;

const reachClipped = (m: AppState, v: TableView): boolean => {
	const map = shownMap(m, v);

	if (map === undefined || map.reach.length === 0 || m.panels.mapFirst) {
		return false;
	}

	const rows = heightsOf(m, v).map;
	const mapFirst = viewPreset(m.panels, "map");
	const { room, cap } = roomFor(screen(m, v), mapFirst, false);
	const band = bandRows(m.snapshot.combat, m.width, cap);

	if (mapHeights(mapWanted(m, map), band, room, mapFirst).map <= rows) {
		return false;
	}

	if (rows === 0) {
		return true;
	}

	if (pictures(m)) {
		const w = pictureWindow(
			map,
			Math.floor((m.width - MAP_FRAME.width - GUTTER) / SQUARE.cols),
			Math.floor((rows - MAP_FRAME.height - LABEL_ROWS) / SQUARE.rows),
			focus(m)
		);

		return map.reach.some(
			(r) =>
				r.x < w.x0 || r.x >= w.x0 + w.cols || r.y < w.y0 || r.y >= w.y0 + w.rows
		);
	}

	return mapLayout(
		map,
		m.width - MAP_FRAME.width,
		rows - MAP_FRAME.height,
		focus(m)
	).reachClipped;
};

export const prepUp = (m: AppState, v: TableView): PrepNext | undefined => {
	const pv = prepView(m, v);

	return pv === undefined || m.snapshot.map === undefined
		? undefined
		: prepNext(pv, m.armed);
};

const idleHints = (m: AppState, v: TableView): ReadonlyArray<string> => {
	if (prepOpen(m, v)) {
		return prepHints(prepUp(m, v), panelNumber("prep"));
	}

	return unset(m, v) ? SETUP_HINTS : keyHints(keysOf(v));
};

const reachHints = (m: AppState, v: TableView): ReadonlyArray<string> => {
	if (!reachClipped(m, v)) {
		return mapHints(keysOf(v));
	}

	const mine = followed(shownMap(m, v)?.tokens ?? [])?.mine === true;

	return CLIPPED_HINTS[mine ? "mine" : "theirs"];
};

const saidHints = (
	m: AppState,
	v: TableView,
	free: ReadonlyArray<string>,
	lead: string | undefined
): ReadonlyArray<string> => {
	if (free.length > 0) {
		return playHints(free);
	}

	return lead === undefined ? idleHints(m, v) : reachHints(m, v);
};

const shortfall = (m: AppState): readonly [string, string, string] => {
	const { width: w, height: h } = m;
	const { width: W, height: H } = MIN_SEAT;

	if (w < W && h < H) {
		return [`make your terminal ${W}x${H}`, `${W}x${H}`, `${w}x${h}`];
	}

	return w < W
		? [`widen your terminal to ${W} columns`, `${W} columns`, `${w} wide`]
		: [`make your terminal ${H} rows tall`, `${H} rows`, `${h} tall`];
};

const tooSmall = (m: AppState): ReadonlyArray<string> => {
	const [ask, need, is] = shortfall(m);

	return [
		`${ask} for the band and the map · it is ${is}`,
		`${ask} · it is ${is}`,
		`${need} needed`,
		"",
	];
};

export const hintOf = (
	m: AppState,
	v: TableView,
	shown: ReadonlyArray<Panel>
): string => {
	const width = m.width - 2 - showsWidth(shown);

	const fits = (hints: ReadonlyArray<string>) =>
		hints.find((h) => Bun.stringWidth(h) <= width) ?? hints.at(-1) ?? "";

	if (paneOpen(m)) {
		return fits(PANE_HINTS);
	}

	if (mode(m, v) === "name") {
		return NAME_HINT;
	}

	if (small(m)) {
		return fits(tooSmall(m));
	}

	const lead = reachLabel(m, v);
	const told = saidHints(m, v, freeHeroes(m, v), lead);
	const hints = myTurn(m) ? turnHints(told) : told;

	if (lead === undefined) {
		return fits(hints);
	}

	const room = width - Bun.stringWidth(lead) - 3;

	return hints.find((h) => Bun.stringWidth(h) <= room) ?? "";
};

export type ScrollTarget = Scrolled | "reply";

export const scrollTarget = (
	m: AppState,
	v: TableView
): ScrollTarget | undefined => {
	if (paneOpen(m)) {
		return "reply";
	}

	if (m.showDebug) {
		return "debug";
	}

	if (m.panels.feed) {
		return "feed";
	}

	if (shownStage(m, v) !== undefined) {
		return "stage";
	}

	if (prepOpen(m, v)) {
		return "prep";
	}

	return guideOpen(m, v) ? "guide" : undefined;
};

const asked = (m: AppState): string | undefined =>
	m.hinted !== undefined && m.notice === m.hinted.hint
		? m.hinted.line
		: undefined;

const leaving = (m: AppState): boolean => m.notice === CONFIRM_LEAVE;

export class Turn {
	#model: AppState;
	readonly #orders: Array<TableOrder> = [];
	readonly view: TableView;

	constructor(model: AppState, view: TableView) {
		this.#model = model;
		this.view = view;
	}

	get model(): AppState {
		return this.#model;
	}

	get orders(): ReadonlyArray<TableOrder> {
		return this.#orders;
	}

	set(fields: Partial<AppState>): void {
		this.#model = { ...this.#model, ...fields };
	}

	order(order: TableOrder): void {
		this.#orders.push(order);
	}
}

const edit = (t: Turn, f: (s: LineState) => LineState): void => {
	t.set({ line: f(t.model.line) });
};

const notify = (t: Turn, notice: string | undefined): void => {
	t.set({ notice });
};

const setPanels = (t: Turn, fields: Partial<Panels>): void => {
	t.set({ panels: { ...t.model.panels, ...fields } });
};

export const disarm = (t: Turn): void => {
	if (leaving(t.model)) {
		notify(t, undefined);
	}
};

const markGuide = (t: Turn, f: (m: GuideMarks) => GuideMarks): void => {
	t.set({ guideMarks: f(t.model.guideMarks) });
};

const deliver = (t: Turn, text: string, then: Then = NO_THEN): void => {
	if (t.view.hasGuide) {
		markGuide(t, (m) => markGuideCommand(m, text));
	}

	t.order({ kind: "submit", line: text, after: then });
};

const sendClicked = (t: Turn, text: string, then: Then = NO_THEN): void => {
	t.set({ selection: undefined, notice: undefined });
	edit(t, (s) => remember(s, text));
	deliver(t, text, then);
};

const sendInTurn = (t: Turn, lines: ReadonlyArray<string>): void => {
	const [first, ...rest] = lines;

	if (first !== undefined) {
		sendClicked(t, first, { kind: "rest", lines: rest });
	}
};

export const submitted = (
	t: Turn,
	reply: string | undefined,
	failed: boolean,
	then: Then
): void => {
	const answer = failed ? reply : settled(t, reply);

	if (failed) {
		notify(t, reply);
	}

	switch (then.kind) {
		case "rest": {
			if (answer === undefined) {
				sendInTurn(t, then.lines);
			}

			break;
		}

		case "adding": {
			if (answer === undefined) {
				t.set({
					adding: { figure: then.figure, at: then.at, before: then.before },
				});
			}

			break;
		}

		case "started": {
			if (answer === undefined) {
				setPanels(t, { prep: false });
			}

			break;
		}

		case "placed": {
			const a = t.model.armed;

			if (answer !== undefined && a?.kind === "token" && a.id === then.id) {
				t.set({ armed: undefined });
			}

			break;
		}

		case "none": {
			break;
		}

		default: {
			break;
		}
	}
};

const settled = (t: Turn, answer: string | undefined): string | undefined => {
	if (answer?.includes("\n") === true && !t.model.panels.reply) {
		setPanels(t, { reply: true });
	}

	if (answer === undefined || answer === "") {
		return undefined;
	}

	notify(t, answer);

	return answer;
};

const changeLayout = (t: Turn, next: Layout | "toggle"): void => {
	t.set({ panels: viewPreset(t.model.panels, next) });

	if (next !== "toggle") {
		t.set({ pin: undefined });
	}

	if (t.model.snapshot.map === undefined) {
		notify(t, NO_MAP);
	}
};

const showPrep = (t: Turn, open = false): void => {
	if (!t.view.hasPrep) {
		return;
	}

	const { panels } = t.model;
	const shown = !panels.prep || open;
	setPanels(t, { prep: shown, guide: shown ? false : panels.guide });

	if (!shown) {
		return;
	}

	markGuide(t, (m) => (m.prepped ? m : { ...m, prepped: true }));
	t.order({ kind: "reloadPrep" });
};

export const reloaded = (
	t: Turn,
	problem: string | undefined,
	failed: boolean
): void => {
	if (problem === undefined) {
		return;
	}

	notify(t, problem);

	if (!failed && t.model.snapshot.prep === undefined) {
		setPanels(t, { prep: false });
	}
};

const showGuide = (t: Turn, open = false, tab?: GuideTab): void => {
	if (!t.view.hasGuide) {
		notify(t, NO_GUIDE);

		return;
	}

	if (tab !== undefined) {
		t.set({ guideTab: tab });
	}

	const { panels } = t.model;
	const shown = !panels.guide || open;
	setPanels(t, { guide: shown, prep: shown ? false : panels.prep });
};

export const toggle = (t: Turn, panel: Panel): void => {
	disarm(t);

	if (panel === "prep") {
		if (t.view.hasPrep) {
			showPrep(t);
		} else {
			notify(t, PREP_IS_GMS);
		}

		return;
	}

	if (panel === "guide") {
		if (t.view.hasGuide) {
			showGuide(t);
		} else {
			notify(t, NO_GUIDE);
		}

		return;
	}

	const m = t.model;

	if (panel === "reply" && !multiline(m)) {
		notify(t, NO_REPLY);

		return;
	}

	if (panel === "map" && m.snapshot.map === undefined && !campaign(m, t.view)) {
		if (!multiline(m)) {
			setPanels(t, { map: !m.panels.map });
			notify(t, NO_MAP);
		}

		return;
	}

	t.set({ panels: togglePanel(m.panels, panel, multiline(m)) });
};

const switchBots = (t: Turn, wanted: boolean | "toggle"): void => {
	if (!t.view.hasGuide) {
		notify(t, BOTS_ONLY_IN_TRY);

		return;
	}

	const next = wanted === "toggle" ? !t.model.snapshot.bots : wanted;
	t.order({ kind: "setBots", on: next });
	notify(t, next ? BOTS_ON : BOTS_OFF);
};

const chooseLook = (t: Turn, next: Look): void => {
	if (next === "pictures" && !t.model.picturesShown) {
		notify(t, NO_PICTURES);

		return;
	}

	t.set({ look: next });

	if (t.model.snapshot.map === undefined) {
		notify(t, NO_MAP);
	}
};

const showMapPanel = (t: Turn): void => {
	if (!t.model.panels.map) {
		setPanels(t, { map: true });
	}
};

const centre = (t: Turn, at: string): void => {
	const { map } = t.model.snapshot;

	if (map === undefined) {
		notify(t, NO_MAP);

		return;
	}

	const found = focusOf(map, at);

	if ("refusal" in found) {
		notify(t, found.refusal);

		return;
	}

	t.set({ pin: found });
	showMapPanel(t);
};

const markInspected = (t: Turn): void => {
	markGuide(t, (m) => (m.inspected ? m : { ...m, inspected: true }));
};

const closeCodex = (t: Turn): void => {
	t.set({ codex: undefined });
};

const openCodex = (t: Turn, key?: string): void => {
	t.set({ codex: key === undefined ? {} : { key } });

	if (!campaign(t.model, t.view)) {
		t.set({ peek: "stage" });
	}

	showMapPanel(t);
};

const runCodex = (t: Turn, ref: string | undefined, raw: string): void => {
	markInspected(t);
	const { stage } = t.model.snapshot;

	const found =
		ref === undefined || stage === undefined
			? undefined
			: codexFind(stage.codex, ref);

	if (stage !== undefined && (ref === undefined || found !== undefined)) {
		openCodex(t, found?.key);

		return;
	}

	deliver(t, raw);
};

const peekAt = (t: Turn, at: Slot): void => {
	if (at === "stage" && !t.view.hasStage) {
		notify(t, NO_STAGE);

		return;
	}

	if (at === "board" && t.model.snapshot.map === undefined) {
		notify(t, NO_BOARD);

		return;
	}

	closeCodex(t);
	t.set({ peek: at, notice: PEEKS[at] });
	showMapPanel(t);
};

const showHint = (
	t: Turn,
	text: string,
	hintText: string,
	again: boolean
): void => {
	notify(t, hintText);

	if (!again) {
		return;
	}

	t.set({ hinted: { line: text, hint: hintText } });
	edit(t, (s) => restoreDraft(s, text));
};

const dispatch = (t: Turn, text: string): void => {
	const intent = intentFor(
		text,
		mode(t.model, t.view),
		t.view.me,
		asked(t.model)
	);

	t.set({ hinted: undefined, notice: undefined });

	switch (intent.kind) {
		case "quit": {
			t.order({ kind: "leave" });
			break;
		}

		case "state": {
			t.set({ showDebug: !t.model.showDebug });
			break;
		}

		case "view": {
			changeLayout(t, intent.layout);
			break;
		}

		case "look": {
			chooseLook(t, intent.look);
			break;
		}

		case "focus": {
			centre(t, intent.at);
			break;
		}

		case "peek": {
			if (intent.at === "stage") {
				markInspected(t);
			}

			peekAt(t, intent.at);
			break;
		}

		case "codex": {
			runCodex(t, intent.ref, intent.line);
			break;
		}

		case "hint": {
			showHint(t, text, intent.text, intent.again);
			break;
		}

		case "mouse": {
			t.order({
				kind: "setMouse",
				enabled: intent.on === "toggle" ? !t.model.mouse : intent.on,
			});
			break;
		}

		case "prep": {
			showPrep(t, true);
			break;
		}

		case "guide": {
			showGuide(t, true, intent.tab);
			break;
		}

		case "bots": {
			switchBots(t, intent.on);
			break;
		}

		case "send": {
			deliver(t, intent.line);
			break;
		}

		default: {
			break;
		}
	}
};

export const mouseSet = (
	t: Turn,
	enabled: boolean,
	failure: string | undefined
): void => {
	if (failure !== undefined) {
		notify(t, failure);

		return;
	}

	t.set({ mouse: enabled });

	if (!enabled) {
		t.set({ selection: undefined });
	}

	notify(t, enabled ? MOUSE_ON : MOUSE_OFF);
};

const send = (t: Turn): void => {
	const { state, line: text } = submitLine(t.model.line);
	t.set({ line: state });

	if (text !== undefined) {
		dispatch(t, text);
	}
};

const completer = (v: TableView, text: string): ReadonlyArray<string> => {
	const host = v.complete(text);

	const own = tableCompletions(text, v.hasGuide).filter(
		(c) => !host.includes(c)
	);

	return own.length === 0 ? host : [...host, ...own].toSorted();
};

export const decideKnock = (
	t: Turn,
	knock: Pick<KnockShown, "actor">,
	verdict: "admit" | "deny"
): void => {
	deliver(t, `/${verdict} ${knock.actor}`);
};

const leave = (t: Turn): void => {
	const others = people(t.model.snapshot.present).some(
		(p) => p.actor !== t.view.me
	);

	if (t.view.me !== GM || !others || leaving(t.model)) {
		t.order({ kind: "leave" });

		return;
	}

	notify(t, CONFIRM_LEAVE);
};

const escape = (t: Turn): void => {
	const m = t.model;

	if (m.line.completion !== undefined) {
		edit(t, cancelCompletion);

		return;
	}

	if (m.selection !== undefined) {
		t.set({ selection: undefined });

		return;
	}

	if (m.armed !== undefined) {
		t.set({ armed: undefined });

		return;
	}

	if (m.codex !== undefined) {
		closeCodex(t);

		return;
	}

	if (m.notice !== undefined) {
		notify(t, undefined);

		return;
	}

	if (m.showDebug) {
		t.set({ showDebug: false });
	}
};

type LineEdit = Extract<KeyAction, { readonly kind: LineEditKind }>;

const actOn = (
	t: Turn,
	action: Exclude<KeyAction, { readonly kind: "none" } | LineEdit>
): void => {
	switch (action.kind) {
		case "insert": {
			edit(t, (s) => insert(s, action.text));
			break;
		}

		case "panel": {
			toggle(t, action.panel);
			break;
		}

		case "knock": {
			const [oldest] = knocking(t.model);

			if (oldest !== undefined) {
				decideKnock(t, oldest, action.verdict);
			}

			break;
		}

		case "submit": {
			send(t);
			break;
		}

		case "complete": {
			edit(t, (s) =>
				complete(s, (text) => completer(t.view, text), action.step)
			);
			break;
		}

		case "scroll": {
			if (paneOpen(t.model)) {
				t.order({ kind: "scrollReply", direction: action.direction });
			}

			break;
		}

		case "escape": {
			escape(t);
			break;
		}

		case "leave": {
			leave(t);
			break;
		}

		case "eof": {
			if (t.model.line.text === "") {
				leave(t);
			} else {
				edit(t, deleteForward);
			}

			break;
		}

		default: {
			break;
		}
	}
};

const isLineEdit = (action: KeyAction): action is LineEdit =>
	action.kind in LINE_EDITS;

const act = (
	t: Turn,
	action: Exclude<KeyAction, { readonly kind: "none" }>
): void => {
	if (isLineEdit(action)) {
		edit(t, LINE_EDITS[action.kind]);

		return;
	}

	actOn(t, action);
};

export const pressed = (t: Turn, key: KeyLike): void => {
	const action = keyAction(key);

	if (action.kind !== "leave") {
		disarm(t);
	}

	if (action.kind !== "none") {
		act(t, action);
	}
};

export const pasted = (t: Turn, text: string): void => {
	disarm(t);
	edit(t, (s) => insert(s, text));
};

const clicked = (t: Turn, click: Clicked): void => {
	const m = t.model;

	if (!m.mouse) {
		return;
	}

	const result = clickOutcome(m.selection, click, (id) =>
		mayAct(m, t.view, id)
	);

	switch (result.kind) {
		case "select": {
			t.set({ selection: { id: result.id, picked: [] } });
			break;
		}

		case "clear": {
			t.set({ selection: undefined });
			break;
		}

		case "picked": {
			const s = m.selection;

			if (s !== undefined) {
				t.set({ selection: { ...s, picked: result.picked } });
			}

			break;
		}

		case "send": {
			sendClicked(t, result.line);
			break;
		}

		case "insert": {
			edit(t, (s) => insertWord(s, result.text));
			break;
		}

		case "none": {
			break;
		}

		default: {
			break;
		}
	}
};

const placeFromPrep = (t: Turn, square: Focus): boolean => {
	const m = t.model;
	const next = prepUp(m, t.view);
	const pv = prepView(m, t.view);

	if (next === undefined || pv === undefined || !m.mouse) {
		return false;
	}

	t.set({ armed: undefined });

	if (next.kind === "place") {
		sendClicked(t, `/place ${next.id} ${formatSquare(square)}`);

		return true;
	}

	sendClicked(t, next.line, {
		kind: "adding",
		figure: next.figure.id,
		at: square,
		before: pv.place.map((p) => p.id),
	});

	return true;
};

const onSquare = (t: Turn, square: Focus): void => {
	const { map } = t.model.snapshot;
	const token = map === undefined ? undefined : tokenAt(map, square);

	if (
		token === undefined &&
		t.model.selection === undefined &&
		placeFromPrep(t, square)
	) {
		return;
	}

	clicked(t, {
		square: formatSquare(square),
		...ifDefined(token, (value) => ({
			token: { id: value.id, mark: value.mark },
		})),
	});
};

const onWho = (t: Turn, id: string): void => {
	const c = t.model.snapshot.combat?.combatants.find((k) => k.id === id);
	clicked(t, { token: { id, mark: c?.mark } });
};

export const pickItem = (t: Turn, item: MenuItem | undefined): void => {
	disarm(t);
	const s = t.model.selection;

	if (item === undefined || s === undefined || !t.model.mouse) {
		return;
	}

	if (item.kind === "cancel") {
		t.set({ selection: undefined });

		return;
	}

	if (item.kind === "roll") {
		sendClicked(t, item.line);

		return;
	}

	const next = choose(s, item.action);

	if (next.kind === "send") {
		sendClicked(t, next.line);
	} else {
		t.set({ selection: next.selection });
	}
};

const withMouse = (t: Turn, f: () => void): void => {
	if (t.model.mouse) {
		f();
	}
};

const fill = (t: Turn, text: string): void => {
	withMouse(t, () => {
		edit(t, (s) => fillLine(s, text));
	});
};

const sendFromPrep = (t: Turn, text: string, then: Then = NO_THEN): void => {
	withMouse(t, () => {
		sendClicked(t, text, then);
	});
};

const sendFromGuide = (t: Turn, text: string): void => {
	withMouse(t, () => {
		t.set({ selection: undefined });
		edit(t, (s) => remember(s, text));
		dispatch(t, text);
	});
};

type PrepKind =
	| "prepSend"
	| "prepFill"
	| "prepAll"
	| "prepArm"
	| "prepPlace"
	| "prepCount"
	| "prepStart"
	| "toggleMaps"
	| "mapItem";

type PrepRequest = Extract<PaneRequest, { readonly kind: PrepKind }>;

const PREP_KINDS: ReadonlySet<string> = new Set<PrepKind>([
	"prepSend",
	"prepFill",
	"prepAll",
	"prepArm",
	"prepPlace",
	"prepCount",
	"prepStart",
	"toggleMaps",
	"mapItem",
]);

const isPrepRequest = (request: PaneRequest): request is PrepRequest =>
	PREP_KINDS.has(request.kind);

const prepRequested = (t: Turn, request: PrepRequest): void => {
	switch (request.kind) {
		case "prepSend": {
			sendFromPrep(t, request.line);
			break;
		}

		case "prepFill": {
			fill(t, request.line);
			break;
		}

		case "prepAll": {
			withMouse(t, () => {
				sendInTurn(t, request.lines);
			});
			break;
		}

		case "prepArm": {
			withMouse(t, () => {
				t.set({ armed: request.armed });
			});
			break;
		}

		case "prepPlace": {
			withMouse(t, () => {
				t.set({ armed: { kind: "token", id: request.id } });
			});
			sendFromPrep(t, request.line, { kind: "placed", id: request.id });
			break;
		}

		case "prepCount": {
			withMouse(t, () => {
				t.set({ armed: prepCount(t.model.armed, request.item, request.by) });
			});
			break;
		}

		case "prepStart": {
			sendFromPrep(t, request.line, { kind: "started" });
			break;
		}

		case "toggleMaps": {
			t.set({ mapsOpen: !t.model.mapsOpen });
			break;
		}

		case "mapItem": {
			t.set({ mapsOpen: false });

			if (request.item.kind === "fill") {
				fill(t, request.item.line);
			} else {
				sendFromPrep(t, request.item.line);
			}

			break;
		}

		default: {
			break;
		}
	}
};

export const requested = (t: Turn, request: PaneRequest): void => {
	disarm(t);

	if (isPrepRequest(request)) {
		prepRequested(t, request);

		return;
	}

	switch (request.kind) {
		case "toggle": {
			toggle(t, request.panel);
			break;
		}

		case "show": {
			withMouse(t, () => {
				toggle(t, request.panel);
			});
			break;
		}

		case "who": {
			onWho(t, request.id);
			break;
		}

		case "sheet": {
			withMouse(t, () => {
				sendClicked(t, sheetLine(request.id));
			});
			break;
		}

		case "square": {
			onSquare(t, request.square);
			break;
		}

		case "codex": {
			if (request.codex === undefined) {
				closeCodex(t);
			} else {
				openCodex(t, request.codex.key);
			}

			break;
		}

		case "closeDebug": {
			t.set({ showDebug: false });
			break;
		}

		case "guideTab": {
			withMouse(t, () => {
				t.set({ guideTab: request.tab });
			});
			break;
		}

		case "toggleBots": {
			withMouse(t, () => {
				switchBots(t, "toggle");
			});
			break;
		}

		case "guideSend": {
			sendFromGuide(t, request.line);
			break;
		}

		case "guideFill": {
			fill(t, request.line);
			break;
		}

		default: {
			break;
		}
	}
};

export const snapshotChanged = (t: Turn, snapshot: TableSnapshot): void => {
	const was = t.model;

	if (snapshot === was.snapshot) {
		return;
	}

	t.set({ snapshot });

	if (was.panesFailed) {
		t.set({ panesFailed: false, paneRevision: was.paneRevision + 1 });
	}
};

const reconcileAdding = (t: Turn): void => {
	const a = t.model.adding;
	const { map, prep } = t.model.snapshot;

	if (a === undefined || map === undefined) {
		return;
	}

	const fresh = (prep?.place ?? []).filter(
		(p) => p.figure.id === a.figure && !a.before.includes(p.id)
	);

	if (fresh.length === 0) {
		return;
	}

	t.set({ adding: undefined });

	for (const placing of placeNear(
		map,
		fresh.map((p) => p.id),
		a.at
	)) {
		sendClicked(t, placing);
	}
};

const reconcileSelection = (t: Turn): void => {
	const m = t.model;
	const s = m.selection;

	if (s === undefined) {
		return;
	}

	if (
		small(m) ||
		!mayAct(m, t.view, s.id) ||
		!menuStands(s, t.view.actions(s.id))
	) {
		t.set({ selection: undefined });

		return;
	}

	const picked = s.picked.filter((id) => inPlay(m, id));

	if (picked.length < s.picked.length) {
		t.set({ selection: { ...s, picked } });
	}
};

export const reconcile = (t: Turn, was: AppState): void => {
	if (acting(was) !== acting(t.model)) {
		t.set({ pin: undefined });
	}

	const { combat } = t.model.snapshot;

	if (
		combat?.active === true &&
		combat.next !== undefined &&
		!t.model.guideMarks.firstPicked
	) {
		markGuide(t, (m) => ({ ...m, firstPicked: true }));
	}

	if (was.snapshot.stage?.mode !== t.model.snapshot.stage?.mode) {
		t.set({ peek: undefined });
	}

	const pv = prepView(t.model, t.view);

	if (pv === undefined && t.model.mapsOpen) {
		t.set({ mapsOpen: false });
	}

	const a = t.model.armed;

	if (a !== undefined && (pv === undefined || !armedStands(pv, a))) {
		t.set({ armed: undefined });
	}

	reconcileAdding(t);
	reconcileSelection(t);

	const pointer =
		prepUp(t.model, t.view) === undefined ? "default" : "crosshair";

	if (pointer !== t.model.pointer) {
		t.set({ pointer });
		t.order({ kind: "pointer", pointer });
	}
};
