import type { View } from "@effect/ui";
import type { OpenTui } from "@effect/ui-opentui";

import type { Completion } from "./input.ts";
import { isLeftButton } from "./mouse.ts";
import { shownAgainText } from "./panels.ts";
import type { Panel } from "./panels.ts";
import { color, textStyle } from "./theme.ts";

const SHOWS_LEAD = " · show";

export const showsWidth = (shows: ReadonlyArray<Panel>): number =>
	shows.length === 0
		? 0
		: Bun.stringWidth(SHOWS_LEAD) +
			shows.reduce((n, p) => n + 1 + Bun.stringWidth(shownAgainText(p)), 0);

export interface HintRowProps<Msg> {
	readonly hint: string;
	readonly completion: Completion | undefined;
	readonly lead?: string | undefined;
	readonly shows?: ReadonlyArray<Panel> | undefined;
	readonly onShow?: ((panel: Panel) => Msg) | undefined;
	readonly onTouch?: (() => Msg) | undefined;
}

const candidateStyle = (chosen: boolean) =>
	chosen
		? textStyle({ fg: color.cursorFg, bg: color.cursorBg })
		: textStyle({ fg: color.dim });

const completionSpans = <Msg>(
	h: OpenTui.H<Msg>,
	c: Completion
): View.Children<Msg, never> => [
	h.span.style(textStyle({ fg: color.dim })).children("Tab:"),
	...c.candidates.flatMap((candidate, i) => [
		h.span.children("  "),
		h.span.style(candidateStyle(i === c.index)).children(candidate.trim()),
	]),
];

const hintSpans = <Msg>(
	h: OpenTui.H<Msg>,
	props: HintRowProps<Msg>
): View.Children<Msg, never> => {
	const lead = props.lead ?? "";

	return [
		lead !== "" &&
			h.span
				.style(textStyle({ fg: color.text, bg: color.reach }))
				.children(lead),
		lead !== "" &&
			props.hint !== "" &&
			h.span.style(textStyle({ fg: color.dim })).children(" · "),
		h.span.style(textStyle({ fg: color.dim })).children(props.hint),
	];
};

const shown =
	<Msg>(props: HintRowProps<Msg>, panel: Panel) =>
	(event: OpenTui.MousePayload): Msg | undefined => {
		const hit = isLeftButton(event) ? props.onShow?.(panel) : undefined;

		return hit ?? props.onTouch?.();
	};

export const HintRow = <Msg>(h: OpenTui.H<Msg>, props: HintRowProps<Msg>) => {
	const { completion } = props;
	const shows = completion === undefined ? (props.shows ?? []) : [];

	return h.box
		.style({
			height: 1,
			flexShrink: 1,
			paddingLeft: 1,
			paddingRight: 1,
			flexDirection: "row",
		})
		.children(
			h.text
				.style({ wrapMode: "none", truncate: true, flexShrink: 1, minWidth: 0 })
				.children(
					completion === undefined
						? hintSpans(h, props)
						: completionSpans(h, completion)
				),
			shows.length > 0 &&
				h.text
					.style({ wrapMode: "none", flexShrink: 0, fg: color.dim })
					.children(SHOWS_LEAD),
			shows.map((panel) =>
				h.text
					.key(panel)
					.style({ wrapMode: "none", flexShrink: 0, selectable: false })
					.on("mousedown", shown(props, panel))
					.children(
						h.span.children(" "),
						h.span
							.style(textStyle({ fg: color.text, bg: color.mineBg }))
							.children(shownAgainText(panel))
					)
			)
		);
};
