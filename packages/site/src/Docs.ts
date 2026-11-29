import type { View } from "@effect/ui";
import type { Html } from "@effect/ui/html";

import { DOCS, docHref } from "./Content.ts";
import type { Message, Model } from "./Model.ts";
import type { Page } from "./Pages.ts";
import { anchorsOf, proseView } from "./Prose.ts";
import {
	PROTOCOL_ANCHORS,
	PROTOCOL_SUMMARY,
	PROTOCOL_TITLE,
	protocolContentView,
} from "./Protocol.ts";
import { docsRouter, protocolRouter } from "./Route.ts";

interface DocNavItem {
	readonly slug: string;
	readonly title: string;
	readonly summary: string;
	readonly href: string;
}

const PROTOCOL_ITEM: DocNavItem = {
	slug: "protocol",
	title: PROTOCOL_TITLE,
	summary: PROTOCOL_SUMMARY,
	href: protocolRouter(),
};

const navItems = (): ReadonlyArray<DocNavItem> => [
	...DOCS.map((page) => ({
		slug: page.slug,
		title: page.title,
		summary: page.summary,
		href: docHref(page),
	})),
	PROTOCOL_ITEM,
];

const listView = (here: string, h: Html.H<Message>): View.Content<Message> =>
	h.ol.children(
		navItems().map((other) =>
			h.li.children(
				h.a
					.attrs({
						href: other.href,
						"aria-current": other.slug === here ? "page" : "false",
					})
					.children(other.title)
			)
		)
	);

const turnView = (
	h: Html.H<Message>,
	other: DocNavItem | undefined,
	label: string,
	side: string
): ReadonlyArray<View.Content<Message>> =>
	other === undefined
		? []
		: [
				h.a
					.class(`turn-card ${side}`)
					.attr("href", other.href)
					.children(
						h.span.class("turn-label").children(label),
						h.span.class("turn-title").children(other.title)
					),
			];

export const docsHubView = (
	h: Html.H<Message>
): ReadonlyArray<View.Content<Message>> => [
	h.div.class("container").children(
		h.div.class("column wide").children(
			h.h1("Guide"),
			h.p
				.class("lede")
				.children(
					"Sit down over ssh, host from plain files, or connect an agent."
				),
			h.ol.class("hub").children(
				navItems().map((page, index) =>
					h.li.children(
						h.a.attr("href", page.href).children(
							h.span
								.class("hub-index")
								.attr("aria-hidden", "true")
								.children(String(index + 1).padStart(2, "0")),
							h.span.class("hub-title").children(page.title),
							h.span.class("hub-summary").children(page.summary),
							h.span
								.class("hub-arrow")
								.attr("aria-hidden", "true")
								.children("→")
						)
					)
				)
			)
		)
	),
];

const shellDocView = (
	slug: string,
	title: string,
	summary: string,
	anchors: ReadonlyArray<{ readonly id: string; readonly text: string }>,
	body: ReadonlyArray<View.Content<Message>>,
	h: Html.H<Message>
): ReadonlyArray<View.Content<Message>> => {
	const items = navItems();
	const at = items.findIndex((other) => other.slug === slug);

	const columns: Array<View.Content<Message>> = [
		h.nav
			.class("docs-list wide")
			.attr("aria-label", "Guide")
			.children(
				h.a.class("rail-heading").attr("href", docsRouter()).children("Guide"),
				listView(slug, h)
			),
		h.details
			.class("docs-list narrow")
			.children(
				h.summary
					.class("rail-heading")
					.children(
						h.span
							.class("summary-chevron")
							.attr("aria-hidden", "true")
							.children("▸"),
						"All guides"
					),
				listView(slug, h)
			),
		h.article.class("doc-sheet").children(
			h.header
				.class("doc-head")
				.children(h.h1(title), h.p.class("lede").children(summary)),
			body,
			h.nav
				.class("turns")
				.attr("aria-label", "Next and previous")
				.children(
					turnView(h, items[at - 1], "← Previous", "back"),
					turnView(h, items[at + 1], "Next →", "on")
				)
		),
	];

	if (anchors.length >= 2) {
		columns.push(
			h.nav
				.class("docs-here")
				.attr("aria-label", "On this page")
				.children(
					h.p.class("rail-heading").children("On this page"),
					h.ol.children(
						anchors.map((anchor) =>
							h.li.children(
								h.a.attr("href", `#${anchor.id}`).children(anchor.text)
							)
						)
					)
				)
		);
	}

	return [
		h.div.class("container").children(h.div.class("docs").children(columns)),
	];
};

export const docView = (
	page: Page,
	h: Html.H<Message>,
	copiedBlock = ""
): ReadonlyArray<View.Content<Message>> =>
	shellDocView(
		page.slug,
		page.title,
		page.summary,
		anchorsOf(page.document),
		[proseView(page.document, h, copiedBlock)],
		h
	);

export const protocolDocView = (
	model: Model,
	h: Html.H<Message>
): ReadonlyArray<View.Content<Message>> =>
	shellDocView(
		"protocol",
		PROTOCOL_TITLE,
		PROTOCOL_SUMMARY,
		PROTOCOL_ANCHORS,
		[h.div.class("proto-root").children(protocolContentView(model, h))],
		h
	);
