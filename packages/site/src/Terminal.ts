import type { View } from "@effect/ui";
import { Html } from "@effect/ui/html";

import {
	COLUMNS,
	FIGHTERS,
	HERO,
	MAP_NAME,
	nameOfSquare,
	ROWS,
	terrainAt,
} from "./Encounter.ts";
import type { Fighter, Square } from "./Encounter.ts";
import {
	dressingAt,
	figureOfFighter,
	MEK_REACH_BG,
	MEK_SIDES,
	mekSvg,
	swatchOf,
} from "./Mekmode.ts";
import { Message } from "./Model.ts";
import type { Key, MapMode } from "./Model.ts";
import { bodyOf, isDead, movesLeft, reachable, statusOf } from "./Rules.ts";
import type { FeedLine, TableState } from "./Rules.ts";
import { isStrikable, projectionOf, suggestionsOf } from "./Table.ts";
import type { Demo, Reply } from "./Table.ts";

export const DemoLineRef = Html.ref("DemoLine", "input");

const FEED_LINES = 12;

const METER = 6;

const REACH_FG = "#8ed1c8";

const LETTERS = "abcdefghijklmnopqrstuvwxyz";

const ALWAYS: ReadonlyArray<string> = ["/roll 2d10+2", "/help"];

const KEYS: ReadonlyArray<Key> = ["ArrowUp", "ArrowDown", "Escape"];

const keyOf = (key: string): Message | undefined => {
	const found = KEYS.find((known) => known === key);

	return found === undefined ? undefined : Message.PressedKey({ key: found });
};

const meterOf = (stamina: number, max: number): string => {
	const filled = Math.round((METER * Math.max(0, stamina)) / max);

	return `${"█".repeat(filled)}${"░".repeat(METER - filled)}`;
};

const healthOf = (state: TableState, id: string): string => {
	const status = statusOf(state, id);

	return status === "" ? "healthy" : status;
};

const turnText = (state: TableState): string => {
	if (state.winner !== "") {
		return "combat over";
	}

	return state.turn === ""
		? "between turns"
		: `${FIGHTERS.find((f) => f.id === state.turn)?.name ?? ""}'s turn`;
};

const titleView = (
	h: Html.H<Message>,
	key: string,
	text: string
): View.Content<Message> =>
	h.div.class("tui-box-title").children(h.span.class("k").children(key), text);

const headerView = (h: Html.H<Message>): View.Content<Message> =>
	h.div
		.class("tui-header")
		.children(
			h.span.class("tui-brand").children("supervillain"),
			h.span.class("tui-dim").children(" · "),
			h.span.class("tui-room").children("first-fight"),
			h.span.class("tui-dim").children("   here: "),
			h.span.class("tui-gm").children("GM"),
			h.span.class("tui-dim").children(", "),
			h.span.class("tui-you").children("Brann (you)")
		);

const bandRowView = (
	h: Html.H<Message>,
	state: TableState,
	fighter: Fighter
): View.Content<Message> => {
	const stamina = bodyOf(state, fighter.id)?.stamina ?? fighter.stamina;
	const status = healthOf(state, fighter.id);
	const hero = fighter.id === HERO;

	const meta = hero
		? `${status} · wrath ${state.wrath} · rec ${state.recoveries}`
		: `${status} · stab ${fighter.stability}`;

	return h.button
		.class("tui-band-row", status === "dead" && "dead")
		.attrs({
			type: "button",
			title: `Inspect ${fighter.name}`,
		})
		.on("click", Message.ClickedSuggestion({ line: `/sheet ${fighter.id}` }))
		.children(
			hero
				? h.span
						.class("tui-mine-pill")
						.children(`${fighter.mark} ${fighter.name} (you)`)
				: h.span
						.class("tui-foe-name")
						.children(`${fighter.mark} ${fighter.name}`),
			h.span
				.class(`tui-meter ${status}`)
				.attr("aria-hidden", "true")
				.children(meterOf(stamina, fighter.stamina)),
			h.span(`${stamina}/${fighter.stamina}`),
			h.span.class("tui-band-meta").children(meta)
		);
};

const bandView = (
	h: Html.H<Message>,
	state: TableState
): View.Content<Message> =>
	h.section
		.class("tui-box", state.winner === "" && "active-combat")
		.attr("aria-label", "The band")
		.children(
			titleView(h, "¹", `fight · round ${state.round} · ${turnText(state)}`),
			h.div
				.class("tui-band-grid")
				.children(
					h.div
						.class("tui-band-col")
						.children(
							FIGHTERS.filter((fighter) => fighter.id === HERO).map((fighter) =>
								bandRowView(h, state, fighter)
							)
						),
					h.div
						.class("tui-band-col")
						.children(
							FIGHTERS.filter((fighter) => fighter.id !== HERO).map((fighter) =>
								bandRowView(h, state, fighter)
							)
						)
				)
		);

const floorGlyphOf = (terrain: string, isReach: boolean): string => {
	if (terrain === "~") {
		return "~";
	}

	return isReach ? "•" : "·";
};

const sideColorOf = (id: string, dead: boolean): string => {
	if (dead) {
		return MEK_SIDES.dead;
	}

	return id === HERO ? MEK_SIDES.you : MEK_SIDES.foe;
};

interface SquareInput {
	readonly name: string;
	readonly terrain: string;
	readonly dressed: string;
	readonly fg: string;
	readonly bg: string;
	readonly picture: boolean;
}

const wallView = (
	h: Html.H<Message>,
	input: SquareInput
): View.Content<Message> =>
	h.span
		.class("tui-cell wall", !input.picture && "text-mode")
		.style({ "--cell-bg": input.bg, "--cell-fg": input.fg })
		.attr("aria-hidden", "true")
		.children(
			input.picture ? mekSvg(h, input.dressed, input.fg, "tui-tile-svg") : "█"
		);

const tokenView = (
	h: Html.H<Message>,
	state: TableState,
	input: SquareInput,
	id: string,
	dead: boolean
): View.Content<Message> => {
	const fighter = FIGHTERS.find((f) => f.id === id);
	const name = fighter?.name ?? "";
	const mark = dead ? "x" : (fighter?.mark ?? "?");
	const color = sideColorOf(id, dead);
	const label = `${input.name}, ${name}${dead ? ", dead" : ""}`;

	return h.button
		.class(
			"tui-cell",
			!input.picture && "text-mode",
			id === HERO && "you",
			isStrikable(state, id) && "attack",
			dead && "dead"
		)
		.attrs({
			type: "button",
			tabindex: "-1",
			"aria-label": label,
			title: label,
		})
		.style({ "--cell-bg": input.bg, "--cell-fg": color })
		.on("click", Message.ClickedToken({ id }))
		.children(
			input.picture
				? mekSvg(h, figureOfFighter(id), color, "tui-tile-svg")
				: mark
		);
};

const floorView = (
	h: Html.H<Message>,
	input: SquareInput,
	isReach: boolean
): View.Content<Message> => {
	const fg = isReach ? REACH_FG : input.fg;

	return h.button
		.class("tui-cell", !input.picture && "text-mode", isReach && "reach")
		.attrs({
			type: "button",
			tabindex: "-1",
			"aria-label": input.name,
			title: isReach ? `Move Brann to ${input.name}` : input.name,
		})
		.style({
			"--cell-bg": isReach ? MEK_REACH_BG : input.bg,
			"--cell-fg": fg,
		})
		.on("click", Message.ClickedSquare({ square: input.name }))
		.children(
			input.picture
				? mekSvg(h, input.dressed, fg, "tui-tile-svg")
				: floorGlyphOf(input.terrain, isReach)
		);
};

const squareView = (
	h: Html.H<Message>,
	state: TableState,
	open: ReadonlySet<string>,
	square: Square,
	mapMode: MapMode
): View.Content<Message> => {
	const name = nameOfSquare(square);
	const terrain = terrainAt(state.terrain, square);
	const dressed = dressingAt(square, terrain);
	const swatch = swatchOf(dressed);

	const input: SquareInput = {
		name,
		terrain,
		dressed,
		fg: swatch.fg,
		bg: swatch.bg,
		picture: mapMode === "pictures",
	};

	if (terrain === "#") {
		return wallView(h, input);
	}

	const here = state.bodies.filter(
		(body) => body.at.x === square.x && body.at.y === square.y
	);

	const living = here.find((body) => !isDead(state, body.id));
	const token = living ?? here[0];

	return token === undefined
		? floorView(h, input, open.has(name))
		: tokenView(h, state, input, token.id, living === undefined);
};

const mapHintOf = (state: TableState): string => {
	if (state.winner !== "") {
		return "click reset to play again";
	}

	const strike = FIGHTERS.some((fighter) => isStrikable(state, fighter.id));

	return `click a tinted square to move${strike ? " · click adjacent bandit to strike" : ""}`;
};

const mapView = (
	h: Html.H<Message>,
	state: TableState,
	mapMode: MapMode
): View.Content<Message> => {
	const open = new Set(reachable(state).map(nameOfSquare));
	const columns = Array.from({ length: COLUMNS }, (_unused, x) => x);
	const rows = Array.from({ length: ROWS }, (_unused, y) => y);

	const title =
		state.turn === HERO && state.winner === ""
			? `${MAP_NAME} · ${movesLeft(state)} move`
			: MAP_NAME;

	return h.section
		.class("tui-box tui-map-box")
		.attr("aria-label", "The map")
		.children(
			titleView(h, "²", title),
			h.div.class("tui-grid-center").children(
				h.div.class("tui-grid").children(
					h.div.class("tui-col-hdr"),
					columns.map((x) =>
						h.div.class("tui-col-hdr").children(LETTERS[x] ?? "")
					),
					rows.flatMap((y) => [
						h.div.class("tui-row-hdr").children(String(y + 1)),
						...columns.map((x) =>
							squareView(h, state, open, { x, y }, mapMode)
						),
					])
				)
			),
			h.div
				.class("tui-map-foot")
				.children(
					h.span("B Brann · b Bruiser · s Slinger"),
					h.span(mapHintOf(state))
				)
		);
};

const feedLineView = (
	h: Html.H<Message>,
	line: FeedLine
): View.Content<Message> => {
	const parts: Array<View.Content<Message> | string> = [];

	if (line.who !== "") {
		parts.push(
			h.span
				.class(line.who === "GM" ? "who gm" : "who")
				.children(`${line.who}${line.kind === "chat" ? ":" : ""} `)
		);
	}

	parts.push(line.text);

	return h.div
		.class("tui-fline", line.taken && "is-taken")
		.attr("data-kind", line.kind)
		.children(parts);
};

const feedView = (
	h: Html.H<Message>,
	feed: ReadonlyArray<FeedLine>
): View.Content<Message> =>
	h.section
		.class("tui-box tui-feed-box")
		.attrs({
			"aria-label": "The feed",
			"aria-live": "polite",
		})
		.children(
			titleView(h, "³", "feed"),
			h.div.class("tui-feed-scroll").children(
				feed
					.slice(-FEED_LINES)
					.toReversed()
					.map((line) => feedLineView(h, line))
			)
		);

const replyView = (h: Html.H<Message>, reply: Reply): View.Content<Message> =>
	h.section
		.class("tui-reply-box")
		.attr("aria-label", "Reply")
		.children(
			h.div.class("tui-reply-title").children(`just for you · ${reply.title}`),
			h.button
				.class("tui-reply-close")
				.attrs({
					type: "button",
					"aria-label": "Close",
				})
				.on("click", Message.ClickedCloseReply())
				.children("Esc"),
			h.div
				.class("tui-reply-lines")
				.children(reply.lines.map((line) => h.div(line)))
		);

const leadOf = (state: TableState): string => {
	if (state.winner !== "") {
		return "combat over";
	}

	const main = state.acted ? "main spent" : "main ready";

	return `${movesLeft(state)} move · ${main}`;
};

const leadView = (
	h: Html.H<Message>,
	demo: Demo,
	state: TableState
): View.Content<Message> => {
	if (demo.refusal !== "") {
		return h.span
			.class("tui-lead-badge is-refusal")
			.attr("aria-live", "polite")
			.children(demo.refusal);
	}

	return h.span
		.class("tui-lead-badge")
		.attr("aria-live", "polite")
		.children(leadOf(state));
};

const quickLinesOf = (demo: Demo, state: TableState): ReadonlyArray<string> => {
	if (state.winner !== "") {
		return ["/reset", "gg, all", "/roll 2d10+2", "/help"];
	}

	const base = suggestionsOf(demo);
	const hasRoll = base.some((line) => line.startsWith("/roll "));

	const extra = hasRoll
		? ALWAYS.filter((line) => !line.startsWith("/roll "))
		: ALWAYS;

	return [...new Set([...base, ...extra])];
};

const hintRowView = (
	h: Html.H<Message>,
	demo: Demo,
	state: TableState
): View.Content<Message> =>
	h.div.class("tui-hint-row").children(
		h.div.class("tui-hint-left").children(
			leadView(h, demo, state),
			h.span.class("tui-dim").children("·"),
			h.div.class("tui-quick-links").children(
				quickLinesOf(demo, state).map((line, index) =>
					h.button
						.class("tui-qcmd", index === 0 && "suggested")
						.attr("type", "button")
						.on("click", Message.ClickedSuggestion({ line }))
						.children(line)
				)
			)
		)
	);

export interface TerminalOptions {
	readonly autoplay?: boolean;
	readonly autoplayLine?: string;
}

const inputView = (
	h: Html.H<Message>,
	demo: Demo,
	autoplay: boolean,
	autoplayLine: string
): View.Content<Message> => {
	const previewing = autoplay && autoplayLine !== "";

	return h.form
		.class("tui-input-form", previewing && "is-preview")
		.on("submit", Message.SubmittedLine())
		.children(
			h.label.class("tui-prompt").attr("for", "demo-line").children(">"),
			h.input
				.id("demo-line")
				.ref(DemoLineRef)
				.class("tui-input")
				.attrs({
					type: "text",
					placeholder: "say something, or /help",
					autocomplete: "off",
					spellcheck: "false",
					"aria-label": "The input line",
				})
				.value(previewing ? autoplayLine : demo.line)
				.on("focus", Message.PausedAutoplay())
				.on("input", ({ value }) => Message.TypedLine({ line: value }))
				.on("keydown", ({ key }) => keyOf(key), { preventDefault: true }),
			h.span
				.class("tui-enter-hint")
				.attr("aria-hidden", "true")
				.children("Enter")
		);
};

export const terminalView = (
	demo: Demo,
	h: Html.H<Message>,
	mapMode: MapMode = "pictures",
	options: TerminalOptions = {}
): View.Content<Message> => {
	const autoplay = options.autoplay ?? false;
	const autoplayLine = options.autoplayLine ?? "";
	const { state, feed } = projectionOf(demo);

	const screen: Array<View.Content<Message>> = [
		headerView(h),
		bandView(h, state),
		h.div
			.class("tui-mid")
			.children(mapView(h, state, mapMode), feedView(h, feed)),
	];

	if (demo.reply !== null) {
		screen.push(replyView(h, demo.reply));
	}

	screen.push(
		hintRowView(h, demo, state),
		inputView(h, demo, autoplay, autoplayLine)
	);

	return h.section
		.id("table")
		.class("term-bleed")
		.attr("aria-label", "Interactive supervillain terminal")
		.children(h.div.class("tui").children(screen));
};
