import { describe, expect, test } from "bun:test";

import { Router } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { HtmlLocator, HtmlPlay } from "@effect/ui/html/testing";
import { Locator, TestHost } from "@effect/ui/testing";
import { Effect, Function, Layer } from "effect";
import { TestClock } from "effect/testing";

import { SiteApp } from "../src/Main.ts";
import { AppRoute } from "../src/Route.ts";

const htmlHostTest = Layer.succeed(Html.Host, {
	focus: Function.constVoid,
	blur: Function.constVoid,
	scrollIntoView: Function.constVoid,
	measure: () => ({
		x: 0,
		y: 0,
		width: 0,
		height: 0,
		top: 0,
		right: 0,
		bottom: 0,
		left: 0,
	}),
	select: Function.constVoid,
	requestSubmit: () => false,
	showPicker: () => false,
});

const siteLayer = (url: string) =>
	Layer.mergeAll(
		TestHost.layer(),
		htmlHostTest,
		Router.memory({ routes: AppRoute, url }),
		TestClock.layer()
	);

describe("SiteApp interactions on Effect UI", () => {
	test("moves Brann on square click, submits commands, recalls history, and escapes", async () => {
		await Effect.gen(function* () {
			const play = yield* HtmlPlay.make(SiteApp, Router.props(AppRoute));

			yield* play.click(HtmlLocator.role("button", { name: "g4" }));
			yield* play.expect(Locator.text("The Ford Road · 0 move")).toExist();

			yield* play.click(HtmlLocator.role("button", { name: "/help" }));
			yield* play.expect(Locator.text("just for you · help")).toExist();

			yield* play.click(HtmlLocator.role("button", { name: "Close" }));
			yield* play.expect(Locator.text("just for you · help")).toBeAbsent();

			const input = HtmlLocator.role("textbox", { name: "The input line" });

			yield* play.type(input, "/view text");
			yield* play.submit(input);
			expect(play.root.model()?.mapMode).toBe("text");
			expect(play.root.model()?.demo.line).toBe("");

			yield* play.keydown(input, "ArrowUp");
			expect(play.root.model()?.demo.line).toBe("/view text");

			yield* play.keydown(input, "ArrowDown");
			expect(play.root.model()?.demo.line).toBe("");

			yield* play.type(input, "draft line");
			yield* play.keydown(input, "Escape");
			expect(play.root.model()?.demo.line).toBe("");
		}).pipe(Effect.scoped, Effect.provide(siteLayer("/")), Effect.runPromise);
	});

	test("opens What is this? as a modal dialog, ignores inside clicks, and closes on backdrop or cancel", async () => {
		await Effect.gen(function* () {
			const play = yield* HtmlPlay.make(SiteApp, Router.props(AppRoute));

			yield* play.expect(HtmlLocator.role("dialog")).toBeAbsent();

			yield* play.click(HtmlLocator.role("button", { name: "What is this?" }));
			yield* play.expect(HtmlLocator.role("dialog")).toExist();
			expect(
				HtmlLocator.dialogState(play.root.get(HtmlLocator.role("dialog")))
			).toBe("modal");

			yield* play.click(Locator.text("Verify the host key"));
			yield* play.expectIgnored();
			yield* play.expect(HtmlLocator.role("dialog")).toExist();

			yield* play.click(HtmlLocator.role("dialog"));
			yield* play.expect(HtmlLocator.role("dialog")).toBeAbsent();

			yield* play.click(HtmlLocator.role("button", { name: "What is this?" }));
			yield* play.expect(HtmlLocator.role("dialog")).toExist();

			yield* play.fire(HtmlLocator.role("dialog"), "cancel");
			yield* play.expect(HtmlLocator.role("dialog")).toBeAbsent();
		}).pipe(Effect.scoped, Effect.provide(siteLayer("/")), Effect.runPromise);
	});

	test("restarts the copy reset timer on a second click and interrupts it on route change", async () => {
		await Effect.gen(function* () {
			const play = yield* HtmlPlay.make(SiteApp, Router.props(AppRoute));
			const router = yield* Router.Router;

			const copyButton = HtmlLocator.role("button", {
				name: "Copy ssh supervillain.sh",
			});

			const copiedButton = HtmlLocator.role("button", {
				name: "Copied ssh supervillain.sh",
			});

			yield* play.click(copyButton);
			yield* play.expect(copiedButton).toExist();

			yield* TestClock.adjust("1000 millis");
			yield* play.click(copiedButton);

			yield* TestClock.adjust("1799 millis");
			yield* play.expect(copiedButton).toExist();

			yield* TestClock.adjust("1 millis");
			yield* play.expect(copyButton).toExist();

			yield* play.click(copyButton);
			yield* play.expect(copiedButton).toExist();

			yield* router.navigate("/guide");
			yield* TestHost.settle;
			expect(play.root.model()?.copied).toBe(false);

			yield* TestClock.adjust("2000 millis");
			expect(play.root.model()?.copied).toBe(false);
		}).pipe(Effect.scoped, Effect.provide(siteLayer("/")), Effect.runPromise);
	});

	test("advances autoplay on TestClock, pauses on interaction, and pauses for reduced motion", async () => {
		await Effect.gen(function* () {
			const play = yield* HtmlPlay.make(SiteApp, Router.props(AppRoute));

			yield* TestClock.adjust("1100 millis");
			yield* play
				.expect(
					Locator.text(
						"Rain hammers the stone arch over the ford. Two bandits step out from the reeds."
					)
				)
				.toExist();

			yield* play.click(HtmlLocator.role("button", { name: "/help" }));
			expect(play.root.model()?.autoplay).toBe(false);
		}).pipe(Effect.scoped, Effect.provide(siteLayer("/")), Effect.runPromise);

		const originalMatchMedia = globalThis.matchMedia;

		Object.defineProperty(globalThis, "matchMedia", {
			configurable: true,
			writable: true,
			value: () => ({ matches: true }),
		});

		try {
			await Effect.gen(function* () {
				const play = yield* HtmlPlay.make(SiteApp, Router.props(AppRoute));

				yield* TestHost.settle;
				expect(play.root.model()?.autoplay).toBe(false);
			}).pipe(Effect.scoped, Effect.provide(siteLayer("/")), Effect.runPromise);
		} finally {
			Object.defineProperty(globalThis, "matchMedia", {
				configurable: true,
				writable: true,
				value: originalMatchMedia,
			});
		}
	});

	test("navigates across the guide hub, real Markdown docs, protocol filters, download links, and 404s", async () => {
		await Effect.gen(function* () {
			const play = yield* HtmlPlay.make(SiteApp, Router.props(AppRoute));
			const router = yield* Router.Router;

			yield* router.navigate("/guide");
			yield* TestHost.settle;
			yield* play.expect(Locator.text("Playing at a table")).toExist();
			yield* play.expect(Locator.text("Hosting a table")).toExist();
			yield* play.expect(Locator.text("Protocol & MCP reference")).toExist();

			yield* router.navigate("/guide/playing");
			yield* TestHost.settle;
			yield* play
				.expect(HtmlLocator.role("heading", { name: "Playing at a table" }))
				.toExist();

			yield* router.navigate("/guide/protocol");
			yield* TestHost.settle;
			yield* play.expect(Locator.text("batch_commands")).toExist();
			yield* play
				.expect(HtmlLocator.role("link", { name: "draw-steel.json" }))
				.toHaveAttribute("download", "");
			yield* play
				.expect(HtmlLocator.role("link", { name: "envelope.schema.json" }))
				.toHaveAttribute("download", "");

			yield* play.click(
				HtmlLocator.role("button", { name: "Player (seat-safe)" })
			);
			yield* play.expect(Locator.text("batch_commands")).toBeAbsent();

			yield* play.type(
				HtmlLocator.role("searchbox", { name: "Filter tools and commands" }),
				"roll"
			);
			yield* play.expect(Locator.text("cmd_roll")).toExist();

			yield* router.navigate("/guide/no-such-page");
			yield* TestHost.settle;
			yield* play
				.expect(
					HtmlLocator.role("heading", {
						name: "There's no table called that here",
					})
				)
				.toExist();
		}).pipe(Effect.scoped, Effect.provide(siteLayer("/")), Effect.runPromise);
	});
});
