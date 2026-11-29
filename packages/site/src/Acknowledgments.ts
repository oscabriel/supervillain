import type { View } from "@effect/ui";
import type { Html } from "@effect/ui/html";

import { SOURCE } from "./Layout.ts";
import type { Message } from "./Model.ts";

const MEKMODE = "https://mektxt.com/fonts/mekmode";

const ORC_LICENSE = "https://www.azoralaw.com/orclicense";

const ORC_NOTICE = `${SOURCE}/blob/main/docs/ORC-NOTICE.md`;

const NOTICE = `${SOURCE}/blob/main/NOTICE`;

export const acknowledgmentsView = (
	h: Html.H<Message>
): ReadonlyArray<View.Content<Message>> => [
	h.div
		.class("container")
		.children(
			h.article
				.class("column")
				.children(
					h.header
						.class("doc-head")
						.children(
							h.h1("Acknowledgments"),
							h.p
								.class("lede")
								.children(
									"Credits, licenses, and the work supervillain builds on."
								)
						),
					h.div
						.class("prose")
						.children(
							h.h2.id("picture-mode-glyphs").children("Picture mode glyphs"),
							h.p(
								"Picture mode's map tiles and character figures use the dings from ",
								h.a.attr("href", MEKMODE).children("MEKMODE"),
								" by Michael Micasso (MEK.txt), used with the author's permission."
							),
							h.h2
								.id("draw-steel-creator-license")
								.children("Draw Steel Creator License"),
							h.p(
								"supervillain is an independent product published under the DRAW STEEL Creator License and is not affiliated with MCDM Productions, LLC. DRAW STEEL © 2024 MCDM Productions, LLC."
							),
							h.h2
								.id("open-rpg-creative-license")
								.children("Open RPG Creative (ORC) License"),
							h.p(
								"The ",
								h.code("pf2e"),
								" ruleset implements open tactical game mechanics licensed under the ",
								h.a
									.attr("href", ORC_LICENSE)
									.children("Open RPG Creative (ORC) License"),
								" (Library of Congress TX 9-307-067). All warranties are disclaimed as set forth therein. supervillain is not affiliated with, endorsed by, or sponsored by Paizo Inc. See ",
								h.a.attr("href", ORC_NOTICE).children("docs/ORC-NOTICE.md"),
								" for full attribution and Reserved Material declarations."
							),
							h.h2.id("third-party-software").children("Third-party software"),
							h.p(
								"Full third-party software notices live in ",
								h.a.attr("href", NOTICE).children("NOTICE"),
								" in the repository."
							)
						)
				)
		),
];
