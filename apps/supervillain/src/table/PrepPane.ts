import type { Renderer } from "@effect/ui";
import type { OpenTui } from "@effect/ui-opentui";
import type { BoxRenderable, ScrollBoxRenderable } from "@opentui/core";
import { charsOf } from "@supervillain/domain";

import { DINGS_ATLAS } from "./atlas/dings.ts";
import { MountFigurePicture } from "./imageMount.ts";
import { isLeftButton, wheel } from "./mouse.ts";
import { fittedTitle } from "./panels.ts";
import { figureOf, tileFor } from "./picture.ts";
import type { CellPixels } from "./picture.ts";
import { chipLabel, chipRows, figureText, stageEntries } from "./prep.ts";
import type { PrepArmed, PrepNext, StageEntry } from "./prep.ts";
import { color, textStyle } from "./theme.ts";
import type { PrepFigure, PrepItem, PrepSection, PrepView } from "./view.ts";

const TITLES = [" GM prep ", " prep "];

const NEXT = color.brand;

const READY = color.healthy;

const PLAY = ["█▄  ", "███▄", "███▀", "█▀  "];

const SLOT_ROWS = 4;

const PROBLEMS_SHOWN = 4;

const TIER_BADGE: Readonly<
	Record<
		NonNullable<StageEntry["tier"]>,
		{ readonly text: string; readonly fg: string }
	>
> = {
	"on-table": { text: "◆ table", fg: color.tierTable },
	"in-codex": { text: "◇ codex", fg: color.tierCodex },
};

const fit = (s: string, n: number) =>
	Bun.stringWidth(s) <= n
		? s
		: `${charsOf(s)
				.slice(0, Math.max(0, n - 1))
				.join("")}…`;

const SHORT_END = / (?<end>\S{1,3})$/u;

const NEW_PREFIX = /^New,? ?/u;

const nameColour = (marked: boolean, dim: boolean) => {
	if (marked) {
		return color.bright;
	}

	return dim ? color.dim : color.text;
};

const stepMark = (done: boolean, now: boolean) => {
	if (done) {
		return { glyph: "◆", fg: READY, label: color.dim };
	}

	return now
		? { glyph: "◈", fg: color.notice, label: color.bright }
		: { glyph: "◇", fg: color.border, label: color.border };
};

const fitName = (s: string, n: number) => {
	const end = SHORT_END.exec(s)?.groups?.end;

	if (Bun.stringWidth(s) <= n || end === undefined) {
		return fit(s, n);
	}

	return `${fit(s.slice(0, -end.length - 1), n - end.length - 1)} ${end}`;
};

const added = (next: PrepNext) => (next.kind === "add" ? `+${next.n}  ` : "");

const sideColour = (figure: PrepFigure) =>
	figure.side === "heroes" ? color.heroes : color.director;

const uniqueKeys = (keys: ReadonlyArray<string>): ReadonlyArray<string> => {
	const seen = new Map<string, number>();

	return keys.map((key) => {
		const n = seen.get(key) ?? 0;
		seen.set(key, n + 1);

		return n === 0 ? key : `${key}#${n}`;
	});
};

export const prepTitle = (mark: string, width: number): string =>
	fittedTitle(TITLES, mark, width);

export interface PrepProps<Msg> {
	readonly view: PrepView;
	readonly next: PrepNext | undefined;
	readonly armed: PrepArmed | undefined;
	readonly width: number;
	readonly mark: string;
	readonly picturesShown: boolean;
	readonly cellPixels: CellPixels | undefined;
	readonly mapsOpen: boolean;
	readonly stage?: ReadonlyArray<PrepSection> | undefined;
	readonly sync?: PrepItem | undefined;
	readonly problems?: ReadonlyArray<string> | undefined;
	readonly onSend: (line: string) => Msg;
	readonly onFill: (line: string) => Msg;
	readonly onAll: (lines: ReadonlyArray<string>) => Msg;
	readonly onArm: (armed: PrepArmed) => Msg;
	readonly onPlace: (line: string, id: string) => Msg;
	readonly onCount: (item: PrepItem, by: 1 | -1) => Msg;
	readonly onStart: (line: string) => Msg;
	readonly onToggleMaps: () => Msg;
	readonly onMapItem: (item: PrepItem) => Msg;
	readonly onTouch?: (() => Msg) | undefined;
	readonly onMouseDown?:
		| ((event: OpenTui.MousePayload) => Msg | undefined)
		| undefined;
	readonly boxRef?: Renderer.Ref<BoxRenderable> | undefined;
	readonly scrollRef?: Renderer.Ref<ScrollBoxRenderable> | undefined;
}

interface Laid<Msg> {
	readonly h: OpenTui.H<Msg>;
	readonly props: PrepProps<Msg>;
	readonly inner: number;
}

const leftClick =
	<Msg>(message: () => Msg | undefined, fallback?: () => Msg) =>
	(event: OpenTui.MousePayload): Msg | undefined => {
		const hit = isLeftButton(event) ? message() : undefined;

		return hit ?? fallback?.();
	};

const figurePicture = <Msg>(
	{ h, props }: Laid<Msg>,
	figure: PrepFigure,
	squares: number
) =>
	h.box
		.style({ width: squares * 4, height: squares * 2, flexShrink: 0 })
		.onMount(
			MountFigurePicture({
				figure: { id: figure.id, side: figure.side },
				squares,
				tile: tileFor(props.cellPixels),
			})
		);

const figureGlyph = <Msg>({ h }: Laid<Msg>, figure: PrepFigure) =>
	h.text
		.style({
			fg: sideColour(figure),
			wrapMode: "none",
			flexShrink: 0,
			selectable: false,
		})
		.children(figureText(DINGS_ATLAS[figureOf(figure)]).join("\n"));

const token = <Msg>(laid: Laid<Msg>, figure: PrepFigure) =>
	laid.props.picturesShown
		? figurePicture(laid, figure, 1)
		: figureGlyph(laid, figure);

const bar = <Msg>({ h }: Laid<Msg>, on: boolean, rows: number) =>
	h.text
		.style({ fg: NEXT, wrapMode: "none", flexShrink: 0, selectable: false })
		.children(Array.from({ length: rows }, () => (on ? "▌" : " ")).join("\n"));

interface EntryOptions<Msg> {
	readonly key: string;
	readonly figure: PrepFigure;
	readonly name: string;
	readonly note?: { readonly text: string; readonly fg: string } | undefined;
	readonly marked?: boolean | undefined;
	readonly dim?: boolean | undefined;
	readonly message: () => Msg;
	readonly extra?:
		| { readonly shown: boolean; readonly message: () => Msg }
		| undefined;
}

const chip = <Msg>(
	{ h, props }: Laid<Msg>,
	label: string,
	message: () => Msg,
	fg: string = color.bright
) =>
	h.box
		.style({ flexShrink: 0, marginLeft: 1 })
		.on("mousedown", leftClick(message, props.onTouch))
		.children(
			h.text
				.style({ selectable: false, wrapMode: "none" })
				.children(
					h.span
						.style(textStyle({ fg, bg: color.mineBg }))
						.children(` ${label} `)
				)
		);

const entry = <Msg>(laid: Laid<Msg>, o: EntryOptions<Msg>) => {
	const { h, inner } = laid;
	const { extra, note } = o;
	const marked = o.marked === true;

	return h.box
		.key(o.key)
		.style({ flexDirection: "row", height: 2, flexShrink: 0 })
		.on("mousedown", leftClick(o.message, laid.props.onTouch))
		.children(
			bar(laid, marked, 2),
			token(laid, o.figure),
			h.box
				.style({
					flexDirection: "column",
					marginLeft: 1,
					flexGrow: 1,
					minWidth: 0,
				})
				.children(
					h.text
						.style({
							wrapMode: "none",
							selectable: false,
							fg: nameColour(marked, o.dim === true),
						})
						.children(
							fitName(o.name, inner - 6 - (extra === undefined ? 0 : 3))
						),
					h.text
						.style({ wrapMode: "none", selectable: false })
						.children(
							note === undefined
								? " "
								: h.span
										.style(textStyle({ fg: note.fg }))
										.children(note.text === "" ? " " : note.text)
						)
				),
			extra?.shown === true
				? chip(laid, "−", extra.message, color.notice)
				: undefined
		);
};

const heading = <Msg>(
	{ h, inner }: Laid<Msg>,
	label: string,
	count?: number
) => {
	const counted = count === undefined ? "" : ` ${count}`;

	return h.text
		.style({
			fg: color.border,
			wrapMode: "none",
			flexShrink: 0,
			marginTop: 1,
			selectable: false,
		})
		.children(
			h.span.style(textStyle({ fg: color.dim })).children(label),
			h.span.style(textStyle({ fg: color.notice })).children(counted),
			` ${"─".repeat(Math.max(0, inner - 1 - Bun.stringWidth(label + counted)))}`
		);
};

const sendItem = <Msg>(props: PrepProps<Msg>, item: PrepItem): Msg => {
	if (item.lines !== undefined) {
		return props.onAll(item.lines);
	}

	return item.kind === "fill"
		? props.onFill(item.line)
		: props.onSend(item.line);
};

const itemChip = <Msg>(laid: Laid<Msg>, item: PrepItem, label: string) =>
	chip(
		laid,
		label,
		() => sendItem(laid.props, item),
		item.lines === undefined ? color.bright : READY
	);

const stageCard = <Msg>(laid: Laid<Msg>, card: StageEntry) => {
	const { h, inner } = laid;
	const labels = card.items.map(chipLabel);
	const badge = card.tier === undefined ? undefined : TIER_BADGE[card.tier];
	const badgeWidth = badge === undefined ? 0 : Bun.stringWidth(badge.text) + 1;

	return h.box.style({ flexDirection: "column", flexShrink: 0 }).children(
		h.box.style({ flexDirection: "row", height: 1, flexShrink: 0 }).children(
			h.text
				.style({
					wrapMode: "none",
					fg: color.text,
					flexGrow: 1,
					minWidth: 0,
					selectable: false,
				})
				.children(fitName(card.name, inner - badgeWidth)),
			badge === undefined
				? undefined
				: h.text
						.style({ wrapMode: "none", flexShrink: 0, fg: badge.fg })
						.children(` ${badge.text}`)
		),
		chipRows(labels, inner).map((row) =>
			h.box.style({ flexDirection: "row", height: 1, flexShrink: 0 }).children(
				row.map((i) => {
					const item = card.items[i];

					return item === undefined
						? undefined
						: itemChip(laid, item, labels[i] ?? item.label);
				})
			)
		)
	);
};

const startMessage = <Msg>(props: PrepProps<Msg>): Msg | undefined =>
	"line" in props.view.start ? props.onStart(props.view.start.line) : undefined;

const pip = <Msg>(
	{ h }: Laid<Msg>,
	label: string,
	done: boolean,
	now: boolean,
	shown: boolean
) => {
	const mark = stepMark(done, now);

	return h.text
		.style({
			wrapMode: "none",
			flexShrink: 0,
			marginRight: 1,
			selectable: false,
		})
		.children(
			h.span.style(textStyle({ fg: mark.fg })).children(mark.glyph),
			h.span
				.style(textStyle({ fg: mark.label }))
				.children(shown || now ? ` ${label}` : "")
		);
};

const stepsRow = <Msg>(laid: Laid<Msg>, ready: boolean) => {
	const { h, props, inner } = laid;
	const { steps } = props.view;

	const named =
		steps.reduce((w, s) => w + 3 + Bun.stringWidth(s.label), 3) <= inner + 1;

	return h.box
		.style({ flexDirection: "row", height: 1, flexShrink: 0 })
		.children(
			steps.map((step, i) =>
				pip(
					laid,
					step.label,
					step.done,
					!step.done && steps.slice(0, i).every((s) => s.done),
					named
				)
			),
			pip(laid, "▶", false, ready, true)
				.key("start")
				.on(
					"mousedown",
					leftClick(() => startMessage(props), props.onTouch)
				)
		);
};

const nextSlot = <Msg>(laid: Laid<Msg>, next: PrepNext) => {
	const { h, props, inner } = laid;
	const rows = props.picturesShown ? 4 : 2;

	return h.box
		.key("next")
		.style({ flexDirection: "row", flexShrink: 0, height: rows })
		.children(
			bar(laid, true, rows),
			props.picturesShown
				? figurePicture(laid, next.figure, 2)
				: figureGlyph(laid, next.figure),
			h.box
				.style({
					flexDirection: "column",
					marginLeft: 1,
					justifyContent: "center",
					flexGrow: 1,
					minWidth: 0,
				})
				.children(
					h.text
						.style({ fg: color.bright, wrapMode: "none", selectable: false })
						.children(
							fitName(next.name, inner - (props.picturesShown ? 10 : 6))
						),
					h.text
						.style({ wrapMode: "none", selectable: false })
						.children(
							h.span
								.style(textStyle({ fg: color.notice }))
								.children(added(next)),
							h.span.style(textStyle({ fg: NEXT })).children("⌖")
						)
				)
		);
};

const readySlot = <Msg>(laid: Laid<Msg>) => {
	const { h, props } = laid;

	return h.box
		.key("ready")
		.style({ flexDirection: "row", flexShrink: 0 })
		.on(
			"mousedown",
			leftClick(() => startMessage(props), props.onTouch)
		)
		.children(
			h.text
				.style({ fg: READY, wrapMode: "none", selectable: false })
				.children(PLAY.join("\n")),
			h.box
				.style({
					flexDirection: "column",
					justifyContent: "center",
					marginLeft: 1,
				})
				.children(
					h.text
						.style({ fg: READY, wrapMode: "none", selectable: false })
						.children("fight")
				)
		);
};

const slot = <Msg>(laid: Laid<Msg>, ready: boolean) => {
	const { h, props } = laid;
	const { next } = props;
	const { start } = props.view;

	return h.box
		.style({
			marginTop: 1,
			height: SLOT_ROWS,
			flexShrink: 0,
			flexDirection: "column",
		})
		.children(
			next === undefined ? undefined : nextSlot(laid, next),
			ready ? readySlot(laid) : undefined,
			"note" in start && next === undefined
				? h.text
						.key("note")
						.style({ fg: color.dim, wrapMode: "none", flexShrink: 0 })
						.children(start.note === "" ? " " : start.note)
				: undefined
		);
};

const problemsBlock = <Msg>(laid: Laid<Msg>) => {
	const { h, props, inner } = laid;
	const problems = props.problems ?? [];

	if (problems.length === 0) {
		return null;
	}

	const lead =
		problems.length === 1
			? "a file has a problem"
			: `${problems.length} file problems`;

	return h.box
		.key("problems")
		.style({ flexDirection: "column", flexShrink: 0 })
		.children(
			h.text
				.style({
					fg: color.dying,
					wrapMode: "none",
					flexShrink: 0,
					marginTop: 1,
					selectable: false,
				})
				.children(fit(`⚠ ${lead}; the table keeps the last good files`, inner)),
			problems
				.slice(0, PROBLEMS_SHOWN)
				.map((problem) =>
					h.text
						.style({ fg: color.notice, wrapMode: "word", flexShrink: 0 })
						.children(problem)
				),
			problems.length > PROBLEMS_SHOWN
				? h.text
						.style({ fg: color.dim, wrapMode: "none", flexShrink: 0 })
						.children(
							`+${problems.length - PROBLEMS_SHOWN} more · supervillain check lists them`
						)
				: undefined
		);
};

const syncBlock = <Msg>(laid: Laid<Msg>) => {
	const { h, props, inner } = laid;
	const { sync } = props;

	if (sync === undefined) {
		return null;
	}

	return h.box
		.key("sync")
		.style({ flexDirection: "column", flexShrink: 0 })
		.children(
			heading(laid, "sheets changed"),
			h.text
				.style({ fg: color.dim, wrapMode: "none", flexShrink: 0 })
				.children(fit(sync.label, inner)),
			h.box
				.style({ flexDirection: "row", height: 1, flexShrink: 0 })
				.children(
					chip(laid, "↻ sync", () => sendItem(props, sync), color.notice)
				)
		);
};

const mapRow = <Msg>(laid: Laid<Msg>, item: PrepItem, key: string) => {
	const { h, props, inner } = laid;
	const fresh = item.line.startsWith("/map new");

	return h.box
		.key(key)
		.style({ flexDirection: "row", height: 1, flexShrink: 0 })
		.on(
			"mousedown",
			leftClick(() => props.onMapItem(item), props.onTouch)
		)
		.children(
			h.text
				.style({ wrapMode: "none", selectable: false })
				.children(
					h.span
						.style(textStyle({ fg: fresh ? color.notice : color.text }))
						.children(
							fresh ? "+ " : "  ",
							fit(item.label.replace(NEW_PREFIX, ""), inner - 2)
						)
				)
		);
};

const mapsBlock = <Msg>(laid: Laid<Msg>) => {
	const { h, props, inner } = laid;
	const { maps } = props.view;
	const { loaded } = maps;

	if (loaded === undefined || props.mapsOpen) {
		const keys = uniqueKeys(maps.items.map((item) => `map:${item.line}`));

		return h.box
			.key("maps")
			.style({ flexDirection: "column", flexShrink: 0 })
			.children(
				heading(laid, "maps"),
				maps.items.map((item, i) => mapRow(laid, item, keys[i] ?? item.line))
			);
	}

	const { again } = loaded;

	return h.box
		.key("map")
		.style({ flexDirection: "column", flexShrink: 0 })
		.children(
			heading(laid, "map"),
			h.box.style({ flexDirection: "row", height: 1, flexShrink: 0 }).children(
				h.text
					.style({
						wrapMode: "none",
						fg: color.text,
						flexGrow: 1,
						minWidth: 0,
					})
					.children(fit(loaded.name, inner - 9)),
				again === undefined
					? undefined
					: chip(laid, "↻", () => props.onSend(again), color.notice).key(
							"again"
						),
				chip(laid, "⇄", props.onToggleMaps, color.dim).key("switch")
			)
		);
};

const placeBlock = <Msg>(laid: Laid<Msg>) => {
	const { h, props } = laid;
	const { next } = props;

	const queued = props.view.place.filter(
		(t) => next?.kind !== "place" || t.id !== next.id
	);

	if (queued.length === 0) {
		return null;
	}

	const keys = uniqueKeys(queued.map((t) => `place:${t.id}`));

	return h.box
		.key("place")
		.style({ flexDirection: "column", flexShrink: 0 })
		.children(
			heading(laid, "to place", queued.length),
			queued.map((t, i) =>
				entry(laid, {
					key: keys[i] ?? t.id,
					figure: t.figure,
					name: t.name,
					note: { text: "◌", fg: color.notice },
					message: () => props.onArm({ kind: "token", id: t.id }),
				})
			)
		);
};

const sectionItem = <Msg>(laid: Laid<Msg>, item: PrepItem, key: string) => {
	const { h, props } = laid;
	const { armed } = props;
	const { figure } = item;

	if (figure === undefined) {
		return h.box
			.key(key)
			.style({ flexDirection: "row", height: 1, flexShrink: 0 })
			.children(chip(laid, `+ ${item.label}`, () => sendItem(props, item)));
	}

	if (item.kind !== "count") {
		return entry(laid, {
			key,
			figure,
			name: item.label,
			dim: true,
			message: () =>
				item.kind === "fill"
					? props.onFill(item.line)
					: props.onPlace(item.line, figure.id),
		});
	}

	const counted =
		armed?.kind === "count" && armed.line === item.line ? armed.n : undefined;

	return entry(laid, {
		key,
		figure,
		name: item.label,
		marked: counted !== undefined,
		dim: item.note === undefined,
		note:
			counted === undefined
				? { text: item.note ?? "", fg: color.director }
				: { text: `+${counted}`, fg: color.notice },
		message: () => props.onCount(item, 1),
		extra: {
			shown: counted !== undefined,
			message: () => props.onCount(item, -1),
		},
	});
};

const sectionBlock = <Msg>(
	laid: Laid<Msg>,
	section: PrepSection,
	index: number
) => {
	const { h, props, inner } = laid;
	const { all, note } = section;

	if (section.items.length === 0 && note === undefined) {
		return null;
	}

	const keys = uniqueKeys(section.items.map((item) => `item:${item.line}`));

	return h.box
		.key(`section:${index}`)
		.style({ flexDirection: "column", flexShrink: 0 })
		.children(
			heading(laid, section.title),
			all === undefined
				? undefined
				: h.box
						.key("all")
						.style({ flexDirection: "row", height: 1, flexShrink: 0 })
						.children(
							chip(laid, "+ all", () => props.onAll(all), color.heroes)
						),
			note === undefined
				? undefined
				: h.text
						.key("note")
						.style({ fg: color.dim, wrapMode: "none" })
						.children(fit(note, inner)),
			section.items.map((item, i) =>
				sectionItem(laid, item, keys[i] ?? item.line)
			)
		);
};

const stageBlock = <Msg>(
	laid: Laid<Msg>,
	section: PrepSection,
	index: number
) => {
	const { h } = laid;

	if (section.items.length === 0) {
		return null;
	}

	const found = stageEntries(section.items);
	const keys = uniqueKeys(found.map((card) => `card:${card.key}`));

	return h.box
		.key(`stage:${index}`)
		.style({ flexDirection: "column", flexShrink: 0 })
		.children(
			heading(laid, section.title),
			found.map((card, i) => stageCard(laid, card).key(keys[i] ?? card.key))
		);
};

export const Prep = <Msg>(h: OpenTui.H<Msg>, props: PrepProps<Msg>) => {
	const title = prepTitle(props.mark, props.width);
	const inner = props.width - 5;
	const laid: Laid<Msg> = { h, props, inner };

	const ready =
		props.next === undefined &&
		"line" in props.view.start &&
		props.view.steps.every((s) => s.done);

	const outer = h.box
		.key("prep")
		.style({
			border: true,
			borderColor: props.next === undefined ? color.gm : NEXT,
			width: props.width,
			flexShrink: 0,
			flexDirection: "column",
			paddingLeft: 1,
			paddingRight: 1,
		})
		.title(title)
		.on("mousedown", (event) => props.onMouseDown?.(event));

	const scroll = h.scrollbox.style({
		scrollAcceleration: wheel,
		flexGrow: 1,
	});

	const framed = props.boxRef === undefined ? outer : outer.ref(props.boxRef);

	const scrolled =
		props.scrollRef === undefined ? scroll : scroll.ref(props.scrollRef);

	return framed.children(
		stepsRow(laid, ready),
		slot(laid, ready),
		scrolled.children(
			problemsBlock(laid),
			syncBlock(laid),
			mapsBlock(laid),
			placeBlock(laid),
			props.view.sections.map((section, i) => sectionBlock(laid, section, i)),
			(props.stage ?? []).map((section, i) => stageBlock(laid, section, i))
		)
	);
};
