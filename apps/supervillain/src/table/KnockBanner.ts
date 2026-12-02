import type { OpenTui } from "@effect/ui-opentui";

import { isLeftButton } from "./mouse.ts";
import { color, textStyle } from "./theme.ts";
import type { KnockShown } from "./view.ts";

export type KnockVerdict = "admit" | "deny";

export interface KnockBannerProps<Msg> {
	readonly knocks: ReadonlyArray<KnockShown>;
	readonly onDecide: (knock: KnockShown, verdict: KnockVerdict) => Msg;
	readonly onTouch?: (() => Msg) | undefined;
}

const knockLead = (knock: KnockShown): string =>
	`⚑ ${knock.name} (${knock.short}) knocks · `;

const decided =
	<Msg>(
		props: KnockBannerProps<Msg>,
		knock: KnockShown,
		verdict: KnockVerdict
	) =>
	(event: OpenTui.MousePayload): Msg | undefined =>
		isLeftButton(event) ? props.onDecide(knock, verdict) : props.onTouch?.();

export const KnockBanner = <Msg>(
	h: OpenTui.H<Msg>,
	props: KnockBannerProps<Msg>
) => {
	const [knock] = props.knocks;

	if (knock === undefined) {
		return false;
	}

	const more = props.knocks.length - 1;

	return h.box
		.style({
			height: 1,
			flexShrink: 0,
			paddingLeft: 1,
			paddingRight: 1,
			flexDirection: "row",
		})
		.children(
			h.text
				.style({ wrapMode: "none", flexShrink: 0, fg: color.gm })
				.children(knockLead(knock)),
			h.text
				.style({ wrapMode: "none", flexShrink: 0, selectable: false })
				.on("mousedown", decided(props, knock, "admit"))
				.children(
					h.span
						.style(textStyle({ fg: color.cursorFg, bg: color.healthy }))
						.children("[Admit]")
				),
			h.text.style({ wrapMode: "none", flexShrink: 0 }).children(" "),
			h.text
				.style({ wrapMode: "none", flexShrink: 0, selectable: false })
				.on("mousedown", decided(props, knock, "deny"))
				.children(
					h.span
						.style(textStyle({ fg: color.cursorFg, bg: color.dying }))
						.children("[Deny]")
				),
			h.text
				.style({ wrapMode: "none", truncate: true, fg: color.dim })
				.children(
					`  Alt+Y / Alt+N${more > 0 ? ` · ${more} more knocking` : ""}`
				)
		);
};
