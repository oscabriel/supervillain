import { layerHttp } from "@effect/ui/html/HtmlServerHttp";
import { document } from "virtual:@effect/ui/document";

import { DOCS, docHref } from "./Content.ts";
import { normalizeRoute, SiteApp } from "./Main.ts";
import {
	acknowledgmentsRouter,
	AppRoute,
	docsRouter,
	homeRouter,
	protocolRouter,
} from "./Route.ts";

export default layerHttp(SiteApp, {
	routes: AppRoute,
	base: import.meta.env.BASE_URL,
	document,
	status: (route) =>
		AppRoute.guards.NotFound(normalizeRoute(route)) ? 404 : 200,
});

if (DOCS.length === 0) {
	throw new Error(
		"No guide documents loaded from content/docs; refusing to build an empty /guide."
	);
}

export const prerender: ReadonlyArray<string> = [
	homeRouter(),
	docsRouter(),
	...DOCS.map(docHref),
	protocolRouter(),
	acknowledgmentsRouter(),
	"/404",
];
