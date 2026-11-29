import type { View } from "@effect/ui";
import { Html, HtmlServer } from "@effect/ui/html";
import { Effect } from "effect";

import { Message, Model } from "../src/Model.ts";
import { AppRoute } from "../src/Route.ts";
import { DEMO } from "../src/Table.ts";
import type { Demo } from "../src/Table.ts";

export const htmlOf = async (
	body: (model: Model, h: Html.H<Message>) => View.Content<Message>,
	demo: Demo = DEMO
): Promise<string> => {
	const Harness = Html.component({
		name: "TestHarness",
		model: Model,
		message: Message,
	}).make({
		init: () => ({
			route: AppRoute.Home(),
			demo,
			copied: false,
			copiedBlock: "",
			whatIsOpen: false,
			protocolRuleset: "draw-steel",
			protocolRole: "gm",
			protocolQuery: "",
			mapMode: "pictures",
			autoplay: false,
			autoplayStep: 0,
			autoplayLine: "",
		}),
		update: ($) => $.model,
		view: (h, model) => body(model, h),
	});

	const rendered = await Effect.runPromise(
		HtmlServer.renderToHtml(Harness, {})
	);

	return rendered.html;
};

export const countOf = (html: string, needle: string): number =>
	html.split(needle).length - 1;
