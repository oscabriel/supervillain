import type { View } from "@effect/ui";
import type { Html } from "@effect/ui/html";

import type { Message } from "./Model.ts";
import {
	acknowledgmentsRouter,
	AppRoute,
	docsRouter,
	homeRouter,
} from "./Route.ts";

export const SOURCE = "https://github.com/oscabriel/supervillain";

const isDocs = (route: AppRoute): boolean =>
	AppRoute.guards.Docs(route) ||
	AppRoute.guards.Doc(route) ||
	AppRoute.guards.Protocol(route);

const linkView = (
	h: Html.H<Message>,
	href: string,
	text: string,
	isHere: boolean
): View.Content<Message> =>
	h.a
		.attrs({
			href,
			"aria-current": isHere ? "page" : "false",
		})
		.children(text);

const headView = (route: AppRoute, h: Html.H<Message>): View.Content<Message> =>
	h.div.class("g-nav-bar").children(
		h.header.class("g-nav").children(
			h.a
				.class("g-brand")
				.attr("href", homeRouter())
				.children(
					h.img.attrs({
						src: "/icon.svg",
						alt: "supervillain",
						width: "36",
						height: "36",
					})
				),
			h.nav
				.class("g-links")
				.attr("aria-label", "Site")
				.children(
					linkView(h, docsRouter(), "Guide", isDocs(route)),
					h.a.attr("href", SOURCE).children("Source")
				)
		)
	);

const footView = (route: AppRoute, h: Html.H<Message>): View.Content<Message> =>
	h.footer
		.class("g-foot-bar")
		.children(
			h.div
				.class("g-foot")
				.children(
					h.span("supervillain"),
					linkView(
						h,
						acknowledgmentsRouter(),
						"Acknowledgments",
						AppRoute.guards.Acknowledgments(route)
					)
				)
		);

export const pageView = (
	route: AppRoute,
	h: Html.H<Message>,
	content: ReadonlyArray<View.Content<Message>>
): View.Content<Message> =>
	h.div
		.class("shell-page")
		.children(
			headView(route, h),
			h.main.class("page-main").children(content),
			footView(route, h)
		);
