import { Head } from "@effect/ui";
import { HtmlHead } from "@effect/ui/html";
import { Option, Schema } from "effect";

import {
	acknowledgmentsRouter,
	AppRoute,
	docRouter,
	docsRouter,
	homeRouter,
	protocolRouter,
} from "./Route.ts";

export const SEARCH_ABOUT =
	"A terminal-first virtual tabletop. Players join a live campaign stage and tactical board with one ssh command: nothing to install and no accounts.";

export const SHARE_ABOUT =
	"A terminal-first virtual tabletop. Join a live table with one ssh command: nothing to install, no accounts.";

const FONTS =
	"https://fonts.googleapis.com/css2?family=Geist+Mono:wght@400;500;600&family=Geist:wght@400;500;600&display=swap";

const SiteEnv = Schema.Struct({
	VITE_SITE_ORIGIN: Schema.optionalKey(Schema.String),
});

export const SITE_ORIGIN: string = Option.match(
	Schema.decodeUnknownOption(SiteEnv)(import.meta.env),
	{
		onNone: () => "",
		onSome: (env) => env.VITE_SITE_ORIGIN ?? "",
	}
);

const pathOf = (
	route: AppRoute,
	written: (slug: string) => boolean
): string | undefined => {
	if (AppRoute.guards.Home(route)) {
		return homeRouter();
	}

	if (AppRoute.guards.Docs(route)) {
		return docsRouter();
	}

	if (AppRoute.guards.Protocol(route)) {
		return protocolRouter();
	}

	if (AppRoute.guards.Acknowledgments(route)) {
		return acknowledgmentsRouter();
	}

	if (AppRoute.guards.Doc(route) && written(route.params.slug)) {
		return docRouter({ slug: route.params.slug });
	}

	return undefined;
};

export const canonicalOf = (
	route: AppRoute,
	origin: string,
	written: (slug: string) => boolean
): string | undefined => {
	const path = pathOf(route, written);

	return origin === "" || path === undefined ? undefined : `${origin}${path}`;
};

export const headEntriesOf = (
	title: string,
	origin: string,
	canonical: string | undefined
): ReadonlyArray<HtmlHead.Entry> => {
	const image = `${origin}/og.png`;
	const video = `${origin}/og.mp4`;

	const entries: Array<HtmlHead.Entry> = [
		HtmlHead.lang("en"),
		Head.title(title),
		HtmlHead.meta({ name: "description", content: SEARCH_ABOUT }),
		HtmlHead.meta({ property: "og:type", content: "website" }),
		HtmlHead.meta({ property: "og:site_name", content: "supervillain" }),
		HtmlHead.meta({ property: "og:title", content: title }),
		HtmlHead.meta({ property: "og:description", content: SHARE_ABOUT }),
		HtmlHead.meta({ property: "og:image", content: image }),
		HtmlHead.meta({ property: "og:image:type", content: "image/png" }),
		HtmlHead.meta({ property: "og:image:width", content: "1200" }),
		HtmlHead.meta({ property: "og:image:height", content: "630" }),
		HtmlHead.meta({ property: "og:image:alt", content: "ssh supervillain.sh" }),
		HtmlHead.meta({ property: "og:video", content: video }),
		HtmlHead.meta({ property: "og:video:secure_url", content: video }),
		HtmlHead.meta({ property: "og:video:type", content: "video/mp4" }),
		HtmlHead.meta({ property: "og:video:width", content: "1200" }),
		HtmlHead.meta({ property: "og:video:height", content: "630" }),
		HtmlHead.meta({ name: "twitter:card", content: "summary_large_image" }),
		HtmlHead.meta({ name: "twitter:title", content: title }),
		HtmlHead.meta({ name: "twitter:description", content: SHARE_ABOUT }),
		HtmlHead.meta({ name: "twitter:image", content: image }),
		HtmlHead.meta({
			name: "twitter:image:alt",
			content: "ssh supervillain.sh",
		}),
		HtmlHead.meta({ name: "color-scheme", content: "dark" }),
		HtmlHead.meta({ name: "theme-color", content: "#09090b" }),
		HtmlHead.link({ rel: "preconnect", href: "https://fonts.googleapis.com" }),
		HtmlHead.link({
			rel: "preconnect",
			href: "https://fonts.gstatic.com",
			crossorigin: "",
		}),
		HtmlHead.link({ rel: "stylesheet", href: FONTS }),
		HtmlHead.link({ rel: "icon", href: "/icon.svg", type: "image/svg+xml" }),
	];

	if (canonical !== undefined) {
		entries.push(HtmlHead.link({ rel: "canonical", href: canonical }));
	}

	return entries;
};
