import type { Renderer } from "@effect/ui";
import type { OpenTui } from "@effect/ui-opentui";
import type { BoxRenderable } from "@opentui/core";

import { bandLayout, whoAt } from "./band.ts";
import type { BandLayout, Segment, Tone } from "./band.ts";
import { BAND_FRAME } from "./layout.ts";
import { boxClickAt } from "./mouse.ts";
import { marked } from "./panels.ts";
import { color, people, personColor, personLabel, textStyle } from "./theme.ts";
import type { CombatView, Present } from "./view.ts";

const TONES: Readonly<Record<Tone, string>> = {
	text: color.text,
	dim: color.dim,
	heroes: color.heroes,
	director: color.director,
	acting: color.bright,
	healthy: color.healthy,
	winded: color.winded,
	dying: color.dying,
	dead: color.dim,
	temp: color.dice,
};

const PRESENCE_TITLE = " at the table ";

export interface BandData {
	readonly me: string;
	readonly present: ReadonlyArray<Present>;
	readonly joinHint?: string | undefined;
	readonly joinNote?: string | undefined;
	readonly combat?: CombatView | undefined;
	readonly width: number;
	readonly maxHeight: number;
	readonly heroesWhole?: boolean | undefined;
	readonly mark?: string | undefined;
}

export interface BandProps<Msg> extends BandData {
	readonly boxRef?: Renderer.Ref<BoxRenderable> | undefined;
	readonly onMouseDown?:
		| ((event: OpenTui.MousePayload) => Msg | undefined)
		| undefined;
}

export type BandClick =
	| { readonly kind: "title" }
	| { readonly kind: "who"; readonly id: string };

const styleOf = (s: Segment) =>
	s.mine === true
		? textStyle({ fg: color.you, bg: color.mineBg, bold: true })
		: textStyle({ fg: TONES[s.tone], bold: s.tone === "acting" });

const combatLayout = (data: BandData, combat: CombatView): BandLayout =>
	bandLayout(
		combat,
		data.width - BAND_FRAME.width,
		data.maxHeight - BAND_FRAME.height,
		{ heroesWhole: data.heroesWhole ?? false }
	);

const layoutOf = (data: BandData): BandLayout | undefined =>
	data.combat === undefined ? undefined : combatLayout(data, data.combat);

const titleOf = (data: BandData, layout: BandLayout | undefined): string =>
	marked(layout?.title ?? PRESENCE_TITLE, data.mark);

export const bandTitle = (data: BandData): string =>
	titleOf(data, layoutOf(data));

export const bandClickAt = (
	data: BandData,
	rect: OpenTui.Rect,
	x: number,
	y: number
): BandClick | undefined => {
	const layout = layoutOf(data);
	const click = boxClickAt(rect, titleOf(data, layout), x, y);

	if (click === undefined || click.kind === "title") {
		return click;
	}

	if (layout === undefined) {
		return undefined;
	}

	const id = whoAt(
		layout.lines[click.row - BAND_FRAME.height / 2],
		click.col - BAND_FRAME.width / 2
	);

	return id === undefined ? undefined : { kind: "who", id };
};

const frameOf = <Msg>(
	h: OpenTui.H<Msg>,
	props: BandProps<Msg>,
	borderColor: string,
	title: string
) => {
	const { boxRef, onMouseDown } = props;

	const frame = h.box
		.key("band")
		.style({
			border: true,
			borderColor,
			flexShrink: 0,
			paddingLeft: 1,
			paddingRight: 1,
		})
		.title(title);

	const reffed = boxRef === undefined ? frame : frame.ref(boxRef);

	return onMouseDown === undefined
		? reffed
		: reffed.on("mousedown", onMouseDown);
};

const Combat = <Msg>(
	h: OpenTui.H<Msg>,
	props: BandProps<Msg>,
	combat: CombatView
) => {
	const layout = combatLayout(props, combat);

	return frameOf(
		h,
		props,
		combat.active ? color.brand : color.border,
		titleOf(props, layout)
	)
		.style({
			bottomTitle: layout.more > 0 ? ` +${layout.more} more ` : "",
			bottomTitleAlignment: "right",
		})
		.children(
			layout.lines.length === 0
				? h.text.style({ fg: color.dim }).children("no heroes yet")
				: layout.lines.map((line, i) =>
						h.text
							.key(String(i))
							.style({ wrapMode: "none", selectable: false })
							.children(
								line.map((s) => h.span.style(styleOf(s)).children(s.text))
							)
					)
		);
};

const noteOf = (props: BandData): string | undefined =>
	props.joinNote ??
	(props.joinHint === undefined
		? undefined
		: `players join with: ${props.joinHint}`);

const Presence = <Msg>(h: OpenTui.H<Msg>, props: BandProps<Msg>) => {
	const here = people(props.present);
	const alone = here.every((p) => p.actor === props.me);
	const note = alone ? noteOf(props) : undefined;

	return frameOf(h, props, color.border, titleOf(props, undefined)).children(
		h.text
			.style({ wrapMode: "word" })
			.children(
				here.length === 0
					? h.span.style(textStyle({ fg: color.dim })).children("nobody yet")
					: here.map((p, i) =>
							h.span
								.style(textStyle({ fg: personColor(p, props.me) }))
								.children(
									`${i > 0 ? "   " : ""}${p.gm ? "◆" : "●"} ${personLabel(p, props.me)}`
								)
						),
				note !== undefined &&
					note !== "" &&
					h.span.style(textStyle({ fg: color.dim })).children(`   ${note}`)
			)
	);
};

export const Band = <Msg>(h: OpenTui.H<Msg>, props: BandProps<Msg>) =>
	props.combat === undefined
		? Presence(h, props)
		: Combat(h, props, props.combat);
