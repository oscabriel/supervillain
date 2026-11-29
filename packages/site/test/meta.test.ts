import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";

import { Router } from "@effect/ui";
import { Html, HtmlServer } from "@effect/ui/html";
import { Effect, Schema } from "effect";

import { SiteApp } from "../src/Main.ts";
import {
	canonicalOf,
	headEntriesOf,
	SEARCH_ABOUT,
	SHARE_ABOUT,
} from "../src/Meta.ts";
import { AppRoute } from "../src/Route.ts";

const ORIGIN = "https://supervillain.example.com";

const written = (slug: string): boolean => slug === "playing";

const renderSiteHead = async (url: string): Promise<string> =>
	await HtmlServer.renderToHtml(SiteApp, Router.props(AppRoute)).pipe(
		Effect.map((rendered) => rendered.head),
		Effect.provide(Router.static({ routes: AppRoute, url })),
		Effect.runPromise
	);

const renderHeadEntries = async (
	title: string,
	origin: string,
	canonical: string | undefined
): Promise<string> => {
	const HeadProbe = Html.component({
		name: "HeadProbe",
		model: Schema.Null,
		message: Schema.Never,
	}).make({
		init: () => null,
		update: () => null,
		head: () => headEntriesOf(title, origin, canonical),
		view: (h) => h.div,
	});

	return await HtmlServer.renderToHtml(HeadProbe, {}).pipe(
		Effect.map((rendered) => rendered.head),
		Effect.runPromise
	);
};

describe("the page's share metadata", () => {
	test("names every page for a share card and stays short enough to show whole", async () => {
		const head = await renderSiteHead("/guide");

		expect(head).toContain("<title data-eui>Guide · supervillain</title>");
		expect(head).toContain(
			'<meta property="og:title" content="Guide · supervillain" data-eui>'
		);
		expect(head).toContain(
			'<meta name="twitter:title" content="Guide · supervillain" data-eui>'
		);
		expect(head).toContain(
			`<meta property="og:description" content="${SHARE_ABOUT}" data-eui>`
		);
		expect(head).toContain(
			`<meta name="description" content="${SEARCH_ABOUT}" data-eui>`
		);
		expect(SHARE_ABOUT.length).toBeLessThanOrEqual(125);
		expect(SEARCH_ABOUT.length).toBeLessThanOrEqual(155);
		expect(head).not.toContain("—");
	});

	test("renders real guide doc and 404 titles through SiteApp head", async () => {
		const playingHead = await renderSiteHead("/guide/playing");
		const missingHead = await renderSiteHead("/guide/no-such-page");

		expect(playingHead).toContain(
			"<title data-eui>Playing at a table · supervillain</title>"
		);
		expect(missingHead).toContain(
			"<title data-eui>Not found · supervillain</title>"
		);
		expect(missingHead).not.toContain('rel="canonical"');
	});

	test("offers the still image, ripple video, and canonical link from the site's origin", async () => {
		const head = await renderHeadEntries("supervillain", ORIGIN, `${ORIGIN}/`);

		expect(head).toContain(
			`<meta property="og:image" content="${ORIGIN}/og.png" data-eui>`
		);
		expect(head).toContain(
			`<meta property="og:video" content="${ORIGIN}/og.mp4" data-eui>`
		);
		expect(head).toContain(
			'<meta property="og:video:type" content="video/mp4" data-eui>'
		);
		expect(head).toContain(
			'<meta name="twitter:card" content="summary_large_image" data-eui>'
		);
		expect(head).toContain(`<link rel="canonical" href="${ORIGIN}/" data-eui>`);
		expect(existsSync(`${import.meta.dirname}/../public/og.png`)).toBe(true);
		expect(existsSync(`${import.meta.dirname}/../public/og.mp4`)).toBe(true);
	});

	test("escapes a title before it lands in head attributes", async () => {
		const head = await renderHeadEntries('a "b" & <c>', ORIGIN, undefined);

		expect(head).toContain('content="a &quot;b&quot; &amp; &lt;c&gt;"');
		expect(head).not.toContain('rel="canonical"');
	});

	test("gives each real page one canonical address and a missing page none", () => {
		expect(canonicalOf(AppRoute.Home(), ORIGIN, written)).toBe(`${ORIGIN}/`);
		expect(canonicalOf(AppRoute.Docs(), ORIGIN, written)).toBe(
			`${ORIGIN}/guide`
		);
		expect(canonicalOf(AppRoute.Protocol(), ORIGIN, written)).toBe(
			`${ORIGIN}/guide/protocol`
		);
		expect(
			canonicalOf(
				AppRoute.Doc({ params: { slug: "playing" } }),
				ORIGIN,
				written
			)
		).toBe(`${ORIGIN}/guide/playing`);
		expect(canonicalOf(AppRoute.Acknowledgments(), ORIGIN, written)).toBe(
			`${ORIGIN}/acknowledgments`
		);
		expect(
			canonicalOf(
				AppRoute.Doc({ params: { slug: "no-such-page" } }),
				ORIGIN,
				written
			)
		).toBeUndefined();
		expect(
			canonicalOf(
				AppRoute.NotFound({ params: { "*": "nowhere" } }),
				ORIGIN,
				written
			)
		).toBeUndefined();
		expect(canonicalOf(AppRoute.Home(), "", written)).toBeUndefined();
	});
});
