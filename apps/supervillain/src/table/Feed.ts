import type { Renderer } from "@effect/ui";
import type { OpenTui } from "@effect/ui-opentui";
import type { BoxRenderable, ScrollBoxRenderable } from "@opentui/core";

import { boxClickAt, wheel } from "./mouse.ts";
import type { BoxClick } from "./mouse.ts";
import { marked } from "./panels.ts";
import { color, feedStyle, textStyle } from "./theme.ts";
import type { FeedLine } from "./view.ts";

export interface FeedData {
	readonly lines: ReadonlyArray<FeedLine>;
	readonly mark?: string | undefined;
}

export interface FeedProps<Msg> extends FeedData {
	readonly boxRef?: Renderer.Ref<BoxRenderable> | undefined;
	readonly scrollRef?: Renderer.Ref<ScrollBoxRenderable> | undefined;
	readonly onMouseDown?:
		| ((event: OpenTui.MousePayload) => Msg | undefined)
		| undefined;
}

export const feedTitle = (data: FeedData): string =>
	marked(" feed ", data.mark);

export const feedClickAt = (
	data: FeedData,
	rect: OpenTui.Rect,
	x: number,
	y: number
): BoxClick | undefined => boxClickAt(rect, feedTitle(data), x, y);

const lineKeys = (lines: ReadonlyArray<FeedLine>): ReadonlyArray<string> => {
	const seen = new Map<number, number>();

	return lines.map((l) => {
		const n = seen.get(l.seq) ?? 0;
		seen.set(l.seq, n + 1);

		return n === 0 ? String(l.seq) : `${l.seq}#${n}`;
	});
};

const feedRow = <Msg>(h: OpenTui.H<Msg>, l: FeedLine, key: string) => {
	const style = feedStyle(l.kind);

	return h.text
		.key(key)
		.style({ wrapMode: "word" })
		.children(
			style.speaker &&
				h.span
					.style(textStyle({ fg: l.gm ? color.gm : style.who }))
					.children(l.who),
			h.span
				.style(textStyle({ fg: style.text }))
				.children(style.speaker ? `${style.separator}${l.text}` : l.text)
		);
};

export const Feed = <Msg>(h: OpenTui.H<Msg>, props: FeedProps<Msg>) => {
	const { boxRef, scrollRef, onMouseDown } = props;
	const keys = lineKeys(props.lines);

	const frame = h.box
		.key("feed")
		.style({
			border: true,
			borderColor: color.border,
			flexGrow: 1,
			minWidth: 0,
		})
		.title(feedTitle(props));

	const reffed = boxRef === undefined ? frame : frame.ref(boxRef);

	const clickable =
		onMouseDown === undefined ? reffed : reffed.on("mousedown", onMouseDown);

	const scroll = h.scrollbox.style({
		scrollAcceleration: wheel,
		flexGrow: 1,
		stickyScroll: true,
		stickyStart: "bottom",
		paddingLeft: 1,
		paddingRight: 1,
	});

	const scrolled = scrollRef === undefined ? scroll : scroll.ref(scrollRef);

	return clickable.children(
		scrolled.children(
			props.lines.map((l, i) => feedRow(h, l, keys[i] ?? String(i)))
		)
	);
};
