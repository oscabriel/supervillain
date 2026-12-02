import type { OpenTui } from "@effect/ui-opentui";

import {
	color,
	fitLabels,
	people,
	personColor,
	personLabel,
	textStyle,
} from "./theme.ts";
import type { Present } from "./view.ts";

const PADDING = 2;

export interface HeaderProps {
	readonly room: string;
	readonly me: string;
	readonly present: ReadonlyArray<Present>;
	readonly alert?: string | undefined;
	readonly width: number;
}

interface Fitted {
	readonly shown: ReadonlyArray<Present>;
	readonly more: number;
}

const leadOf = (props: HeaderProps): string =>
	`supervillain · ${props.room}${props.alert === undefined ? "" : ` · ${props.alert}`}   here: `;

const fittedOf = (props: HeaderProps): Fitted => {
	const here = people(props.present);
	const labels = here.map((p) => personLabel(p, props.me));

	const { shown, more } = fitLabels(
		labels,
		props.width - PADDING - Bun.stringWidth(leadOf(props)),
		here.findIndex((p) => p.actor === props.me)
	);

	return {
		shown: shown.flatMap((i) => {
			const person = here[i];

			return person === undefined ? [] : [person];
		}),
		more,
	};
};

export const Header = <Msg>(h: OpenTui.H<Msg>, props: HeaderProps) => {
	const fitted = fittedOf(props);
	const alert = props.alert ?? "";

	return h.box
		.style({ height: 1, flexShrink: 0, paddingLeft: 1, paddingRight: 1 })
		.children(
			h.text.style({ wrapMode: "none", truncate: true }).children(
				h.span
					.style(textStyle({ fg: color.brand, bold: true }))
					.children("supervillain"),
				h.span.style(textStyle({ fg: color.dim })).children(" · "),
				h.span
					.style(textStyle({ fg: color.bright, bold: true }))
					.children(props.room),
				alert !== "" &&
					h.span.style(textStyle({ fg: color.dim })).children(" · "),
				alert !== "" &&
					h.span
						.style(textStyle({ fg: color.notice, bold: true }))
						.children(alert),
				h.span.style(textStyle({ fg: color.dim })).children("   here: "),
				fitted.shown.map((p, i) =>
					h.span
						.style(textStyle({ fg: personColor(p, props.me) }))
						.children(`${i > 0 ? ", " : ""}${personLabel(p, props.me)}`)
				),
				fitted.more > 0 &&
					h.span
						.style(textStyle({ fg: color.dim }))
						.children(`${fitted.shown.length > 0 ? ", " : ""}+${fitted.more}`)
			)
		);
};
