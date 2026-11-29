import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";

import { Option } from "effect";

import { acknowledgmentsView } from "../src/Acknowledgments.ts";
import { DOCS } from "../src/Content.ts";
import { pageView } from "../src/Layout.ts";
import { normalizeRoute } from "../src/Main.ts";
import {
	acknowledgmentsRouter,
	AppRoute,
	docRouter,
	protocolRouter,
} from "../src/Route.ts";
import { htmlOf } from "./render.ts";

const parsed = (url: string): AppRoute =>
	Option.getOrThrow(AppRoute.parse(url));

describe("the site's addresses", () => {
	test("are the front page, the guide, protocol reference, a guide page, and acknowledgments", () => {
		expect(parsed("/")).toStrictEqual(AppRoute.Home());
		expect(parsed("/guide")).toStrictEqual(AppRoute.Docs());
		expect(parsed("/guide/protocol")).toStrictEqual(AppRoute.Protocol());
		expect(parsed("/guide/protocol/")).toStrictEqual(AppRoute.Protocol());
		expect(parsed("/guide/hosting")).toStrictEqual(
			AppRoute.Doc({ params: { slug: "hosting" } })
		);
		expect(parsed("/acknowledgments")).toStrictEqual(
			AppRoute.Acknowledgments()
		);
		expect(protocolRouter()).toBe("/guide/protocol");
	});

	test("send unknown paths and unknown guide slugs to not found", () => {
		expect(parsed("/nowhere/at/all")).toStrictEqual(
			AppRoute.NotFound({ params: { "*": "nowhere/at/all" } })
		);
		expect(parsed("/blog")).toStrictEqual(
			AppRoute.NotFound({ params: { "*": "blog" } })
		);
		expect(DOCS.length).toBe(5);
		expect(normalizeRoute(parsed("/guide/playing"))).toStrictEqual(
			AppRoute.Doc({ params: { slug: "playing" } })
		);
		expect(normalizeRoute(parsed("/guide/no-such-page"))).toStrictEqual(
			AppRoute.NotFound({ params: { "*": "guide/no-such-page" } })
		);
	});

	test("are the same page with a slash at the end", () => {
		expect(parsed("/acknowledgments/")).toStrictEqual(
			AppRoute.Acknowledgments()
		);
		expect(parsed("/guide/playing/")).toStrictEqual(
			AppRoute.Doc({ params: { slug: "playing" } })
		);
	});

	test("are written the way they are read", () => {
		expect(docRouter({ slug: "rulesets" })).toBe("/guide/rulesets");
		expect(acknowledgmentsRouter()).toBe("/acknowledgments");
	});
});

describe("the layout and acknowledgments", () => {
	test("uses the favicon SVG in the header, omits the blog, and links acknowledgments from the footer", async () => {
		const html = await htmlOf((model, h) => pageView(model.route, h, []));

		expect(html).toContain('class="g-brand"');
		expect(html).toContain('src="/icon.svg"');
		expect(html).toContain('alt="supervillain"');
		expect(html).toContain(">Guide<");
		expect(html).toContain(">Source<");
		expect(html).not.toContain("Host a table");
		expect(html).not.toContain('class="g-pill"');
		expect(html).not.toContain("/blog");
		expect(html).not.toContain("MIT License");
		expect(html).not.toContain("DRAW STEEL Creator License");
		expect(html).toContain('href="/acknowledgments"');
		expect(html).toContain("Acknowledgments");
	});

	test("credits Michael Micasso for MEKMODE dings and includes license notices on the acknowledgments page", async () => {
		const html = await htmlOf((_model, h) =>
			pageView(AppRoute.Acknowledgments(), h, acknowledgmentsView(h))
		);

		expect(html).toContain("Michael Micasso");
		expect(html).toContain("https://mektxt.com/fonts/mekmode");
		expect(html).toContain("DRAW STEEL Creator License");
		expect(html).toContain("Open RPG Creative (ORC) License");
		expect(html).not.toContain("Pathfinder");
		expect(html).not.toContain("—");
	});

	test("ships the 1200x630 hero og.png asset", () => {
		expect(existsSync(`${import.meta.dirname}/../public/og.png`)).toBe(true);
	});
});
