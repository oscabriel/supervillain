import type { Renderer } from "@effect/ui";
import type { OpenTui } from "@effect/ui-opentui";
import type { BoxRenderable, ScrollBoxRenderable } from "@opentui/core";

import { MapPane } from "./MapPane.ts";
import { isLeftButton, wheel } from "./mouse.ts";
import { fittedTitle } from "./panels.ts";
import type { ProseLine, ProseTone } from "./prose.ts";
import {
	cardPlan,
	codexLabel,
	pinnedColumns,
	STAGE_FRAME,
	stageTitle,
} from "./stage.ts";
import type { CardPlan, CodexState, StagePlan } from "./stage.ts";
import { color, textStyle } from "./theme.ts";
import type { CodexEntry, Prose, StageView } from "./view.ts";

const PROSE: Readonly<Record<ProseTone, string>> = {
	text: color.text,
	heading: color.bright,
	quote: color.dim,
	pre: color.terrain,
	list: color.text,
};

const KIND_TITLE: Readonly<Record<CodexEntry["kind"], string>> = {
	scene: "scene",
	npc: "npc",
	handout: "handout",
	item: "item",
	ancestry: "ancestry",
	class: "class",
	ability: "ability",
	party: "party",
	monster: "creature",
};

const entryColour = (entry: CodexEntry, chosen: boolean): string => {
	if (chosen) {
		return color.bright;
	}

	return entry.tier === "on-table" ? color.tierTable : color.text;
};

const proseRow = <Msg>(h: OpenTui.H<Msg>, line: ProseLine, tint?: string) =>
	h.text.style({ wrapMode: "none", flexShrink: 0, selectable: false }).children(
		h.span
			.style(
				textStyle({
					fg: tint ?? PROSE[line.tone],
					bold: line.tone === "heading",
				})
			)
			.children(line.text === "" ? " " : line.text)
	);

interface BoxedProps {
	readonly key: string;
	readonly title: string;
	readonly fg: string;
	readonly lines: ReadonlyArray<ProseLine>;
	readonly tint?: string | undefined;
}

const Boxed = <Msg>(h: OpenTui.H<Msg>, props: BoxedProps) =>
	h.box
		.key(props.key)
		.style({
			border: true,
			borderColor: props.fg,
			marginTop: 1,
			flexShrink: 0,
			flexDirection: "column",
			paddingLeft: 1,
			paddingRight: 1,
		})
		.title(props.title)
		.children(props.lines.map((line) => proseRow(h, line, props.tint)));

export interface StageCardProps {
	readonly plan: CardPlan;
	readonly width: number;
	readonly scene?: boolean | undefined;
}

export const StageCard = <Msg>(h: OpenTui.H<Msg>, props: StageCardProps) => {
	const { plan } = props;
	const inner = props.width - 4;

	const tier =
		plan.card.tier === "on-table" ? color.tierTable : color.tierCodex;

	const tags = plan.tags ?? "";

	return h.box
		.key("card")
		.style({
			border: true,
			borderColor: props.scene === true ? color.brand : tier,
			width: props.width,
			height: plan.height,
			flexShrink: 0,
			flexDirection: "column",
			paddingLeft: 1,
			paddingRight: 1,
		})
		.title(` ${KIND_TITLE[plan.card.kind]} `)
		.children(
			h.text
				.style({ wrapMode: "none", flexShrink: 0, selectable: false })
				.children(
					h.span
						.style(textStyle({ fg: color.bright, bold: true }))
						.children(plan.head)
				),
			tags === ""
				? undefined
				: h.text
						.style({ fg: color.dim, wrapMode: "none", flexShrink: 0 })
						.children(tags),
			plan.readAloud.length > 0
				? Boxed(h, {
						key: "readAloud",
						title: " read aloud ",
						fg: color.readAloud,
						tint: color.readAloud,
						lines: plan.readAloud,
					})
				: undefined,
			plan.body.length > 0
				? h.box
						.style({ marginTop: 1, flexDirection: "column", flexShrink: 0 })
						.children(plan.body.map((line) => proseRow(h, line)))
				: undefined,
			plan.art.length > 0
				? h.box
						.style({ marginTop: 1, flexDirection: "column", flexShrink: 0 })
						.children(
							h.text
								.style({
									fg: color.terrain,
									wrapMode: "none",
									selectable: false,
								})
								.children(plan.art.join("\n"))
						)
				: undefined,
			plan.map === undefined
				? undefined
				: h.box
						.style({ marginTop: 1, flexShrink: 0 })
						.children(
							MapPane(h, { map: plan.map, height: plan.mapRows, width: inner })
						),
			plan.notes.length > 0
				? Boxed(h, {
						key: "notes",
						title: " GM notes · only you see these ",
						fg: color.gm,
						lines: plan.notes,
					})
				: undefined
		);
};

const heading = <Msg>(h: OpenTui.H<Msg>, label: string, width: number) =>
	h.text
		.style({
			fg: color.border,
			wrapMode: "none",
			flexShrink: 0,
			selectable: false,
		})
		.children(
			h.span.style(textStyle({ fg: color.dim })).children(label),
			` ${"─".repeat(Math.max(0, width - 1 - Bun.stringWidth(label)))}`
		);

const chip = <Msg>(
	h: OpenTui.H<Msg>,
	label: string,
	fg: string,
	message: () => Msg | undefined,
	onTouch: (() => Msg) | undefined
) =>
	h.box
		.style({ flexShrink: 0, marginRight: 1 })
		.on("mousedown", (event) => {
			const hit = isLeftButton(event) ? message() : undefined;

			return hit ?? onTouch?.();
		})
		.children(
			h.text
				.style({ selectable: false, wrapMode: "none" })
				.children(
					h.span
						.style(textStyle({ fg, bg: color.mineBg }))
						.children(` ${label} `)
				)
		);

export const stagePanelTitle = (
	stage: StageView,
	mark: string | undefined,
	width: number
): string => fittedTitle([stageTitle(stage), " stage "], mark, width);

export interface StageProps<Msg> {
	readonly stage: StageView;
	readonly plan: StagePlan;
	readonly height: number;
	readonly width: number;
	readonly notes?: ((key: string) => Prose | undefined) | undefined;
	readonly codex?: CodexState | undefined;
	readonly mark?: string | undefined;
	readonly onCodex?: ((codex: CodexState | undefined) => Msg) | undefined;
	readonly onTouch?: (() => Msg) | undefined;
	readonly onMouseDown?:
		| ((event: OpenTui.MousePayload) => Msg | undefined)
		| undefined;
	readonly boxRef?: Renderer.Ref<BoxRenderable> | undefined;
	readonly scrollRef?: Renderer.Ref<ScrollBoxRenderable> | undefined;
}

const stageRows = <Msg>(
	h: OpenTui.H<Msg>,
	props: StageProps<Msg>,
	inner: number
) => {
	const { plan, stage } = props;

	const cardWidth =
		pinnedColumns(inner) === 1 ? inner : Math.floor((inner - 1) / 2);

	const empty =
		plan.scene === undefined &&
		plan.pinned.length === 0 &&
		plan.trackers.length === 0 &&
		plan.recap.length === 0;

	return [
		stage.codex.length > 0
			? h.box
					.style({ flexDirection: "row", height: 1, flexShrink: 0 })
					.children(
						chip(
							h,
							`codex ${stage.codex.length}`,
							color.tierCodex,
							() => props.onCodex?.({}),
							props.onTouch
						)
					)
			: undefined,
		empty
			? h.text
					.style({ fg: color.dim, wrapMode: "none", flexShrink: 0 })
					.children("nothing is on the stage yet")
			: undefined,
		plan.scene === undefined
			? undefined
			: StageCard(h, { plan: plan.scene, width: inner, scene: true }),
		...plan.pinned.map((row) =>
			h.box
				.style({ flexDirection: "row", flexShrink: 0 })
				.children(
					row.map((card, i) =>
						h.box
							.style({ marginLeft: i === 0 ? 0 : 1, flexShrink: 0 })
							.children(StageCard(h, { plan: card, width: cardWidth }))
					)
				)
		),
		plan.trackers.length > 0 ? heading(h, "trackers", inner) : undefined,
		...plan.trackers.map((line) =>
			h.text
				.style({ fg: color.tracker, wrapMode: "none", flexShrink: 0 })
				.children(line)
		),
		plan.recap.length > 0 ? heading(h, "recap", inner) : undefined,
		...plan.recap.map((line) =>
			h.text
				.style({ fg: color.dim, wrapMode: "none", flexShrink: 0 })
				.children(line)
		),
	];
};

const codexRows = <Msg>(
	h: OpenTui.H<Msg>,
	props: StageProps<Msg>,
	inner: number,
	key: string | undefined
) => {
	const { stage } = props;

	const picked =
		key === undefined ? undefined : stage.codex.find((e) => e.key === key);

	return [
		h.box.style({ flexDirection: "row", height: 1, flexShrink: 0 }).children(
			chip(
				h,
				"← stage",
				color.bright,
				() => props.onCodex?.(undefined),
				props.onTouch
			),
			h.text
				.style({ fg: color.dim, wrapMode: "none" })
				.children(
					stage.codex.length === 0
						? "the codex is empty"
						: "click a card to read it · Esc closes"
				)
		),
		...stage.codex.map((entry) => {
			const chosen = picked?.key === entry.key;

			return h.box
				.key(`codex:${entry.key}`)
				.style({ height: 1, flexShrink: 0 })
				.on("mousedown", (event) => {
					const hit = isLeftButton(event)
						? props.onCodex?.({ key: entry.key })
						: undefined;

					return hit ?? props.onTouch?.();
				})
				.children(
					h.text
						.style({
							wrapMode: "none",
							selectable: false,
							fg: entryColour(entry, chosen),
						})
						.children(`${chosen ? "▸" : " "}${codexLabel(entry, inner - 1)}`)
				);
		}),
		picked === undefined
			? undefined
			: h.box
					.key("codex-card")
					.style({ marginTop: 1, flexShrink: 0 })
					.children(
						StageCard(h, {
							plan: cardPlan(picked.card, inner, props.notes?.(picked.key)),
							width: inner,
						})
					),
	];
};

export const Stage = <Msg>(h: OpenTui.H<Msg>, props: StageProps<Msg>) => {
	const inner = props.width - STAGE_FRAME.width;
	const title = stagePanelTitle(props.stage, props.mark, props.width);
	const { codex } = props;

	const scroll = h.scrollbox.style({
		scrollAcceleration: wheel,
		flexGrow: 1,
	});

	const outer = h.box
		.key("stage")
		.style({
			border: true,
			borderColor: codex === undefined ? color.border : color.tierCodex,
			height: props.height,
			width: props.width,
			flexShrink: 0,
			flexDirection: "column",
			paddingLeft: 1,
			paddingRight: 1,
		})
		.title(title)
		.on("mousedown", (event) => props.onMouseDown?.(event));

	const scrolled =
		props.scrollRef === undefined ? scroll : scroll.ref(props.scrollRef);

	const framed = props.boxRef === undefined ? outer : outer.ref(props.boxRef);

	return framed.children(
		scrolled.children(
			codex === undefined
				? stageRows(h, props, inner)
				: codexRows(h, props, inner, codex.key)
		)
	);
};
