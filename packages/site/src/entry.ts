import { Effect, Layer, Schema } from "effect";
import { Router } from "effect/ui";
import { BrowserRouter, HtmlHydrate } from "effect/ui/html";

import { normalizeSitePath, sendSiteBeacon } from "./Analytics.ts";
import { SiteApp } from "./Main.ts";
import { AppRoute } from "./Route.ts";

const StateJson = Schema.fromJsonString(
	Schema.Record(Schema.String, Schema.Unknown)
);

const root = document.querySelector("#root");

const stateElement = document.querySelector("#state");

if (
	root === null ||
	stateElement === null ||
	stateElement.textContent === null
) {
	throw new Error("Missing #root or #state mount elements for hydration.");
}

const state = Schema.decodeSync(StateJson)(stateElement.textContent);

const Main = HtmlHydrate.hydrate(
	SiteApp,
	Router.props(AppRoute),
	root,
	state
).pipe(Layer.provide(BrowserRouter.layer({ routes: AppRoute })));

Effect.runFork(Layer.launch(Main));

sendSiteBeacon({
	kind: "pageview",
	path: normalizeSitePath(window.location.pathname),
	referrer: document.referrer,
});
