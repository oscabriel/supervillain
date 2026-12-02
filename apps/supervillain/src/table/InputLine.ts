import type { OpenTui } from "@effect/ui-opentui";

import { inputWindow } from "./input.ts";
import type { LineState } from "./input.ts";
import { color, textStyle } from "./theme.ts";

const PLACEHOLDER = "say something, or /help";

export interface InputLineProps {
	readonly prompt: string;
	readonly line: LineState;
	readonly width: number;
	readonly placeholder: boolean;
}

export const InputLine = <Msg>(h: OpenTui.H<Msg>, props: InputLineProps) => {
	const slice = inputWindow(
		props.line.text,
		props.line.cursor,
		props.width - props.prompt.length - 2
	);

	const hint = props.placeholder && props.line.text === "" ? PLACEHOLDER : "";

	return h.box
		.style({ height: 1, flexShrink: 0, paddingLeft: 1, paddingRight: 1 })
		.children(
			h.text
				.style({ wrapMode: "none", truncate: true })
				.children(
					h.span.style(textStyle({ fg: color.gm })).children(props.prompt),
					h.span.style(textStyle({ fg: color.bright })).children(slice.before),
					h.span
						.style(textStyle({ fg: color.cursorFg, bg: color.cursorBg }))
						.children(slice.at),
					h.span.style(textStyle({ fg: color.bright })).children(slice.after),
					h.span.style(textStyle({ fg: color.dim })).children(hint)
				)
		);
};
