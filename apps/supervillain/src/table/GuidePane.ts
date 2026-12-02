import type { Renderer } from "@effect/ui";
import type { OpenTui } from "@effect/ui-opentui";
import type { BoxRenderable, ScrollBoxRenderable } from "@opentui/core";
import { charsOf } from "@supervillain/domain";

import {
	botStatus,
	GUIDE_TABS,
	guideSteps,
	KEY_GROUPS,
	TOUR_DONE_CHIPS,
	TRY_GROUPS,
} from "./guide.ts";
import type { GuideChip, GuideMarks, GuideStep, GuideTab } from "./guide.ts";
import { isLeftButton, wheel } from "./mouse.ts";
import { fittedTitle } from "./panels.ts";
import { chipRows } from "./prep.ts";
import { color, textStyle } from "./theme.ts";
import type { CombatView } from "./view.ts";

const TITLES = [" guide · Try a Table ", " guide "];

const fit = (s: string, n: number) =>
	Bun.stringWidth(s) <= n
		? s
		: `${charsOf(s)
				.slice(0, Math.max(0, n - 1))
				.join("")}…`;

const pad = (s: string, n: number) => {
	const w = Bun.stringWidth(s);

	return w >= n ? fit(s, n) : `${s}${" ".repeat(n - w)}`;
};

const stepMark = (done: boolean, now: boolean) => {
	if (done) {
		return { glyph: "◆", fg: color.healthy, label: color.dim };
	}

	return now
		? { glyph: "◈", fg: color.notice, label: color.bright }
		: { glyph: "◇", fg: color.border, label: color.text };
};

interface ChipProps<Msg> {
	readonly label: string;
	readonly message: () => Msg;
	readonly onTouch?: (() => Msg) | undefined;
	readonly fg?: string | undefined;
	readonly bg?: string | undefined;
}

const Chip = <Msg>(h: OpenTui.H<Msg>, props: ChipProps<Msg>) =>
	h.box
		.style({ flexShrink: 0, marginRight: 1 })
		.on("mousedown", (event) =>
			isLeftButton(event) ? props.message() : props.onTouch?.()
		)
		.children(
			h.text.style({ selectable: false, wrapMode: "none" }).children(
				h.span
					.style(
						textStyle({
							fg: props.fg ?? color.bright,
							bg: props.bg ?? color.mineBg,
						})
					)
					.children(` ${props.label} `)
			)
		);

export const guideTitle = (mark: string, width: number): string =>
	fittedTitle(TITLES, mark, width);

export interface GuideProps<Msg> {
	readonly combat: CombatView | undefined;
	readonly marks: GuideMarks;
	readonly bots: boolean;
	readonly tab: GuideTab;
	readonly width: number;
	readonly mark: string;
	readonly onTab: (tab: GuideTab) => Msg;
	readonly onToggleBots: () => Msg;
	readonly onSend: (line: string) => Msg;
	readonly onFill: (line: string) => Msg;
	readonly onTouch?: (() => Msg) | undefined;
	readonly onMouseDown?:
		| ((event: OpenTui.MousePayload) => Msg | undefined)
		| undefined;
	readonly boxRef?: Renderer.Ref<BoxRenderable> | undefined;
	readonly scrollRef?: Renderer.Ref<ScrollBoxRenderable> | undefined;
}

interface Laid<Msg> {
	readonly h: OpenTui.H<Msg>;
	readonly props: GuideProps<Msg>;
	readonly inner: number;
}

const heading = <Msg>({ h, inner }: Laid<Msg>, label: string, first = false) =>
	h.text
		.style({
			fg: color.border,
			wrapMode: "none",
			flexShrink: 0,
			marginTop: first ? 0 : 1,
			selectable: false,
		})
		.children(
			h.span.style(textStyle({ fg: color.dim })).children(label),
			` ${"─".repeat(Math.max(0, inner - 1 - Bun.stringWidth(label)))}`
		);

const chipsBlock = <Msg>(
	{ h, props, inner }: Laid<Msg>,
	items: ReadonlyArray<GuideChip>
) => {
	const labels = items.map((c) => fit(c.label, inner - 2));

	return chipRows(labels, inner).map((row) =>
		h.box
			.style({ flexDirection: "row", height: 1, flexShrink: 0, marginTop: 0 })
			.children(
				row.map((i) => {
					const item = items[i];

					return item === undefined
						? undefined
						: Chip(h, {
								label: labels[i] ?? item.label,
								message: () =>
									item.kind === "fill"
										? props.onFill(item.line)
										: props.onSend(item.line),
								onTouch: props.onTouch,
								fg: item.kind === "send" ? color.healthy : color.bright,
							});
				})
			)
	);
};

const currentBlock = <Msg>(laid: Laid<Msg>, step: GuideStep | undefined) => {
	const { h, inner } = laid;

	if (step === undefined) {
		return h.box
			.style({ flexDirection: "column", flexShrink: 0 })
			.children(
				h.text
					.style({ fg: color.healthy, wrapMode: "none", selectable: false })
					.children("◆ Tour complete"),
				h.text
					.style({ fg: color.text, wrapMode: "word", flexShrink: 0 })
					.children(
						"Explore freely: run more rounds, try /prep, or open /guide keys."
					),
				h.box
					.style({ flexDirection: "column", marginTop: 1, flexShrink: 0 })
					.children(chipsBlock(laid, TOUR_DONE_CHIPS))
			);
	}

	return h.box
		.style({ flexDirection: "column", flexShrink: 0 })
		.children(
			h.text
				.style({ wrapMode: "none", selectable: false })
				.children(
					h.span.style(textStyle({ fg: color.brand })).children("▌ "),
					h.span
						.style(textStyle({ fg: color.bright, bold: true }))
						.children(fit(step.title, inner - 2))
				),
			h.text
				.style({ fg: color.text, wrapMode: "word", flexShrink: 0 })
				.children(step.body),
			h.box
				.style({ flexDirection: "column", marginTop: 1, flexShrink: 0 })
				.children(chipsBlock(laid, step.chips))
		);
};

const tourRows = <Msg>(
	laid: Laid<Msg>,
	steps: ReadonlyArray<GuideStep>,
	nextIndex: number
) => {
	const { h, inner } = laid;

	return [
		heading(laid, "next", true),
		currentBlock(laid, nextIndex === -1 ? undefined : steps[nextIndex]),
		heading(laid, "steps"),
		...steps.map((step, i) => {
			const mark = stepMark(step.done, i === nextIndex);

			return h.text
				.style({ wrapMode: "none", flexShrink: 0, selectable: false })
				.children(
					h.span.style(textStyle({ fg: mark.fg })).children(`${mark.glyph} `),
					h.span
						.style(textStyle({ fg: mark.label }))
						.children(fit(step.title, inner - 2))
				);
		}),
		heading(laid, "quick keys"),
		h.text
			.style({
				fg: color.dim,
				wrapMode: "none",
				flexShrink: 0,
				selectable: false,
			})
			.children(fit("click token · Tab · ↑↓", inner)),
		h.text
			.style({
				fg: color.dim,
				wrapMode: "none",
				flexShrink: 0,
				selectable: false,
			})
			.children(fit("Alt+1-6 panels · /guide keys", inner)),
	];
};

const keyRows = <Msg>(laid: Laid<Msg>) => {
	const { h, inner } = laid;
	const keyColumn = Math.min(10, Math.max(7, Math.floor(inner * 0.36)));

	return KEY_GROUPS.flatMap((group, i) => [
		heading(laid, group.title, i === 0),
		...group.rows.map((row) =>
			h.text
				.style({ wrapMode: "none", flexShrink: 0, selectable: false })
				.children(
					h.span
						.style(textStyle({ fg: color.bright }))
						.children(`${pad(row.key, keyColumn)} `),
					h.span
						.style(textStyle({ fg: color.text }))
						.children(fit(row.does, Math.max(4, inner - keyColumn - 1)))
				)
		),
	]);
};

const tryRows = <Msg>(laid: Laid<Msg>) => {
	const { h } = laid;

	return TRY_GROUPS.flatMap((group, i) => [
		heading(laid, group.title, i === 0),
		h.text
			.style({ fg: color.dim, wrapMode: "word", flexShrink: 0 })
			.children(group.note),
		h.box
			.style({ flexDirection: "column", marginTop: 0, flexShrink: 0 })
			.children(chipsBlock(laid, group.chips)),
	]);
};

const tabRows = <Msg>(
	laid: Laid<Msg>,
	steps: ReadonlyArray<GuideStep>,
	nextIndex: number
) => {
	if (laid.props.tab === "keys") {
		return keyRows(laid);
	}

	return laid.props.tab === "try"
		? tryRows(laid)
		: tourRows(laid, steps, nextIndex);
};

export const Guide = <Msg>(h: OpenTui.H<Msg>, props: GuideProps<Msg>) => {
	const title = guideTitle(props.mark, props.width);
	const inner = Math.max(12, props.width - 6);
	const laid: Laid<Msg> = { h, props, inner };
	const steps = guideSteps(props.combat, props.marks, props.bots);
	const doneCount = steps.filter((s) => s.done).length;
	const nextIndex = steps.findIndex((s) => !s.done);

	const outer = h.box
		.key("guide")
		.style({
			border: true,
			borderColor: color.dice,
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
		h.box.style({ flexDirection: "row", height: 1, flexShrink: 0 }).children(
			GUIDE_TABS.map((tab) => {
				const active = props.tab === tab;

				return Chip(h, {
					label: tab,
					message: () => props.onTab(tab),
					onTouch: props.onTouch,
					fg: active ? color.cursorFg : color.dim,
					bg: active ? color.dice : color.mineBg,
				}).key(`tab:${tab}`);
			}),
			h.box.key("tabs-gap").style({ flexGrow: 1 }),
			h.text
				.key("tabs-steps")
				.style({ wrapMode: "none", flexShrink: 0, selectable: false })
				.children(
					steps.map((step, i) => {
						const mark = stepMark(step.done, i === nextIndex);

						return h.span
							.style(textStyle({ fg: mark.fg }))
							.children(mark.glyph);
					}),
					h.span
						.style(textStyle({ fg: color.dim }))
						.children(` ${doneCount}/${steps.length}`)
				)
		),
		h.box
			.style({ flexDirection: "row", height: 1, flexShrink: 0, marginTop: 1 })
			.children(
				h.text
					.style({
						wrapMode: "none",
						flexGrow: 1,
						minWidth: 0,
						selectable: false,
					})
					.children(
						h.span.style(textStyle({ fg: color.dim })).children("bots "),
						h.span
							.style(textStyle({ fg: props.bots ? color.healthy : color.dim }))
							.children(props.bots ? "● on" : "○ off")
					),
				Chip(h, {
					label: props.bots ? "pause" : "resume",
					message: props.onToggleBots,
					onTouch: props.onTouch,
					fg: props.bots ? color.notice : color.healthy,
				})
			),
		h.text
			.style({
				fg: color.dim,
				wrapMode: "none",
				flexShrink: 0,
				marginBottom: 1,
				selectable: false,
			})
			.children(fit(botStatus(props.combat, props.bots), inner)),
		scrolled.children(
			h.box
				.style({ flexDirection: "column", paddingRight: 1 })
				.children(tabRows(laid, steps, nextIndex))
		)
	);
};
