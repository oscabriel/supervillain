import type { Renderer } from "@effect/ui";
import type { OpenTui } from "@effect/ui-opentui";
import type { BoxRenderable } from "@opentui/core";

import { boxClickAt } from "./mouse.ts";
import { marked } from "./panels.ts";
import { PARTY_FRAME, partyRows } from "./party.ts";
import type { PartyRow, PartySegment, PartyTone } from "./party.ts";
import { color, textStyle } from "./theme.ts";
import type { PartyMember } from "./view.ts";

const TONES: Readonly<Record<PartyTone, string>> = {
	name: color.bright,
	mine: color.you,
	player: color.text,
	healthy: color.healthy,
	winded: color.winded,
	dying: color.dying,
	dim: color.dim,
	tag: color.notice,
};

export interface PartyData {
	readonly members: ReadonlyArray<PartyMember>;
	readonly height: number;
	readonly width: number;
	readonly mark?: string | undefined;
}

export interface PartyProps<Msg> extends PartyData {
	readonly boxRef?: Renderer.Ref<BoxRenderable> | undefined;
	readonly onMouseDown?:
		| ((event: OpenTui.MousePayload) => Msg | undefined)
		| undefined;
}

export type PartyClick =
	| { readonly kind: "title" }
	| { readonly kind: "pick"; readonly id: string };

const styleOf = (s: PartySegment) =>
	textStyle({
		fg: TONES[s.tone],
		bold: s.tone === "name" || s.tone === "mine",
	});

const rowsOf = (data: PartyData): ReadonlyArray<PartyRow> =>
	partyRows(data.members, data.width - PARTY_FRAME.width).slice(
		0,
		Math.max(0, data.height - PARTY_FRAME.height)
	);

export const partyTitle = (data: PartyData): string =>
	marked(` party ${data.members.length} `, data.mark);

export const partyClickAt = (
	data: PartyData,
	rect: OpenTui.Rect,
	x: number,
	y: number
): PartyClick | undefined => {
	const click = boxClickAt(rect, partyTitle(data), x, y);

	if (click === undefined || click.kind === "title") {
		return click;
	}

	const picked = rowsOf(data)[click.row - PARTY_FRAME.height / 2];

	return picked === undefined ? undefined : { kind: "pick", id: picked.id };
};

export const Party = <Msg>(h: OpenTui.H<Msg>, props: PartyProps<Msg>) => {
	const { boxRef, onMouseDown } = props;
	const rows = rowsOf(props);
	const hidden = props.members.length - rows.length;

	const frame = h.box
		.key("party")
		.style({
			border: true,
			borderColor: color.heroes,
			bottomTitle: hidden > 0 ? ` +${hidden} more ` : "",
			bottomTitleAlignment: "right",
			height: props.height,
			flexShrink: 0,
			paddingLeft: 1,
			paddingRight: 1,
		})
		.title(partyTitle(props));

	const reffed = boxRef === undefined ? frame : frame.ref(boxRef);

	const clickable =
		onMouseDown === undefined ? reffed : reffed.on("mousedown", onMouseDown);

	return clickable.children(
		rows.map((row) =>
			h.text
				.key(row.id)
				.style({ wrapMode: "none", selectable: false })
				.children(
					row.segments.map((s) => h.span.style(styleOf(s)).children(s.text))
				)
		)
	);
};
