import { Data, Effect, Function, Match, Schema, Stream } from "effect";
import { Command, Router, Subscription } from "effect/ui";
import type { View } from "effect/ui";
import { Html, HtmlCommand } from "effect/ui/html";

import { acknowledgmentsView } from "./Acknowledgments.ts";
import {
	copyTargetOf,
	normalizeSitePath,
	sendSiteBeacon,
	SiteBeaconSchema,
} from "./Analytics.ts";
import type { SiteBeacon } from "./Analytics.ts";
import { advanceAutoplay, delayOfStep } from "./Autoplay.ts";
import { docOf } from "./Content.ts";
import { docsHubView, docView, protocolDocView } from "./Docs.ts";
import { homeView, JOIN_COMMAND } from "./Home.ts";
import { pageView } from "./Layout.ts";
import { canonicalOf, headEntriesOf, SITE_ORIGIN } from "./Meta.ts";
import { Message, Model, ranLine } from "./Model.ts";
import type { Key } from "./Model.ts";
import { PROTOCOL_TITLE } from "./Protocol.ts";
import { AppRoute, homeRouter } from "./Route.ts";
import type { Demo } from "./Table.ts";
import {
	actedSquare,
	actedToken,
	closedReply,
	DEMO,
	escaped,
	recalled,
	typed,
} from "./Table.ts";
import { DemoLineRef } from "./Terminal.ts";

export const normalizeRoute = (route: AppRoute): AppRoute => {
	const isMissing =
		AppRoute.guards.Doc(route) && docOf(route.params.slug) === undefined;

	return isMissing
		? AppRoute.NotFound({ params: { "*": `guide/${route.params.slug}` } })
		: route;
};

export const initialModel = (route: AppRoute): Model => ({
	route,
	demo: DEMO,
	copied: false,
	copiedBlock: "",
	whatIsOpen: false,
	protocolRuleset: "draw-steel",
	protocolRole: "gm",
	protocolQuery: "",
	mapMode: "pictures",
	autoplay: AppRoute.guards.Home(route),
	autoplayStep: 0,
	autoplayLine: "",
});

class ClipboardUnavailable extends Data.TaggedError("ClipboardUnavailable")<{
	readonly cause: unknown;
}> {}

const writeClipboard = (text: string) =>
	Effect.tryPromise({
		try: async () => {
			await navigator.clipboard.writeText(text);
		},
		catch: (cause) => new ClipboardUnavailable({ cause }),
	}).pipe(Effect.ignore);

const CopyCommand = Command.make(
	"CopyCommand",
	{ args: { text: Schema.String }, mode: "switch" },
	({ text }) =>
		writeClipboard(text).pipe(
			Effect.andThen(Effect.sleep("1800 millis")),
			Effect.as(Message.ResetCopyCommand())
		)
);

const CopyCode = Command.make(
	"CopyCode",
	{ args: { id: Schema.String, text: Schema.String }, mode: "switch" },
	({ id, text }) =>
		writeClipboard(text).pipe(
			Effect.andThen(Effect.sleep("1800 millis")),
			Effect.as(Message.ResetCopyCode({ id }))
		)
);

const TrackSiteEvent = Command.make(
	"TrackSiteEvent",
	{ args: { event: SiteBeaconSchema } },
	({ event }) =>
		Effect.sync(() => {
			sendSiteBeacon(event);
		})
);

const trackSiteEvent = (event: SiteBeacon) =>
	TrackSiteEvent.make({ event }).pipe(Command.asNoop);

const routePathOf = (route: AppRoute): string => {
	const normalized = normalizeRoute(route);

	if (AppRoute.guards.NotFound(normalized)) {
		return "/404";
	}

	return normalizeSitePath(AppRoute.print(normalized));
};

const prefersReducedMotion = (): boolean =>
	globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

const pressed = (demo: Demo, key: Key): Demo =>
	Match.value(key).pipe(
		Match.when("ArrowUp", () => recalled(demo, 1)),
		Match.when("ArrowDown", () => recalled(demo, -1)),
		Match.when("Escape", () => escaped(demo)),
		Match.exhaustive
	);

const notFoundView = (
	h: Html.H<Message>
): ReadonlyArray<View.Content<Message>> => [
	h.div
		.class("container")
		.children(
			h.div
				.class("column")
				.children(
					h.h1("There's no table called that here"),
					h.p
						.class("lede")
						.children(
							"This page doesn't exist. ",
							h.a
								.class("call-link")
								.attr("href", homeRouter())
								.children("Back to the front page →")
						)
				)
		),
];

const titleOf = (route: AppRoute): string => {
	if (AppRoute.guards.Protocol(route)) {
		return `${PROTOCOL_TITLE} · supervillain`;
	}

	const doc = docOf(AppRoute.guards.Doc(route) ? route.params.slug : "");

	if (doc !== undefined) {
		return `${doc.title} · supervillain`;
	}

	if (AppRoute.guards.Docs(route)) {
		return "Guide · supervillain";
	}

	if (AppRoute.guards.Acknowledgments(route)) {
		return "Acknowledgments · supervillain";
	}

	return AppRoute.guards.Home(route)
		? "supervillain: a virtual tabletop you join with ssh"
		: "Not found · supervillain";
};

const bodyOf = (
	model: Model,
	h: Html.H<Message>
): ReadonlyArray<View.Content<Message>> => {
	const { route } = model;

	if (AppRoute.guards.Protocol(route)) {
		return protocolDocView(model, h);
	}

	const doc = docOf(AppRoute.guards.Doc(route) ? route.params.slug : "");

	if (doc !== undefined) {
		return docView(doc, h, model.copiedBlock);
	}

	if (AppRoute.guards.Docs(route)) {
		return docsHubView(h);
	}

	if (AppRoute.guards.Acknowledgments(route)) {
		return acknowledgmentsView(h);
	}

	return AppRoute.guards.Home(route) ? homeView(model, h) : notFoundView(h);
};

const focusLineCommands = (length: number) => [
	HtmlCommand.focus(DemoLineRef, Function.constUndefined, {
		preventScroll: true,
	}).pipe(Command.asNoop),
	HtmlCommand.select(DemoLineRef, Function.constUndefined, {
		start: length,
	}).pipe(Command.asNoop),
];

export const SiteApp = Html.component({
	name: "SiteApp",
	props: Schema.Struct({ route: AppRoute }),
	model: Model,
	message: Message,
	restore: false,
}).make({
	init: ({ props }) => initialModel(props.route),
	update: {
		ChangedRoute: ($, { route }) => {
			const previousPath = routePathOf($.model.route);
			const nextPath = routePathOf(route);

			const base = $.evolve({
				route,
				copied: false,
				copiedBlock: "",
				whatIsOpen: false,
			}).run(Command.interrupt(CopyCommand), Command.interrupt(CopyCode));

			return previousPath === nextPath
				? base
				: base.run(trackSiteEvent({ kind: "pageview", path: nextPath }));
		},
		TypedLine: ($, { line }) =>
			$.evolve({
				autoplay: false,
				autoplayLine: "",
				demo: typed($.model.demo, line),
			}),
		SubmittedLine: ($) => {
			const { line } = $.model.demo;

			const next = ranLine(
				{ ...$.model, autoplay: false, autoplayLine: "" },
				line
			);

			return line.trim() === ""
				? $.set(next)
				: $.set(next).run(
						trackSiteEvent({
							kind: "demo",
							path: routePathOf($.model.route),
							target: "command",
						})
					);
		},
		ClickedSuggestion: ($, { line }) =>
			$.set(
				ranLine({ ...$.model, autoplay: false, autoplayLine: "" }, line)
			).run(
				trackSiteEvent({
					kind: "demo",
					path: routePathOf($.model.route),
					target: "suggestion",
				})
			),
		ClickedSquare: ($, { square }) => {
			const demo = actedSquare($.model.demo, square);
			const step = $.evolve({ autoplay: false, autoplayLine: "", demo });

			const tracked = step.run(
				trackSiteEvent({
					kind: "demo",
					path: routePathOf($.model.route),
					target: "map",
				})
			);

			return demo.line === ""
				? tracked
				: tracked.run(...focusLineCommands(demo.line.length));
		},
		ClickedToken: ($, { id }) => {
			const demo = actedToken($.model.demo, id);
			const step = $.evolve({ autoplay: false, autoplayLine: "", demo });

			const tracked = step.run(
				trackSiteEvent({
					kind: "demo",
					path: routePathOf($.model.route),
					target: "map",
				})
			);

			return demo.line === ""
				? tracked
				: tracked.run(...focusLineCommands(demo.line.length));
		},
		PressedKey: ($, { key }) =>
			$.evolve({
				autoplay: false,
				autoplayLine: "",
				demo: pressed($.model.demo, key),
			}),
		ClickedCloseReply: ($) =>
			$.evolve({
				autoplay: false,
				autoplayLine: "",
				demo: closedReply($.model.demo),
			}),
		AutoplayStepped: ($, { step }) => {
			if (!$.model.autoplay || $.model.autoplayStep !== step) {
				return $.model;
			}

			const next = advanceAutoplay($.model.demo, step);

			return $.evolve({
				demo: next.demo,
				autoplayLine: next.autoplayLine,
				autoplayStep: next.nextStep,
			});
		},
		PausedAutoplay: ($) => $.evolve({ autoplay: false, autoplayLine: "" }),
		ClickedCopyCommand: ($) =>
			$.evolve({ copied: true }).run(
				CopyCommand.make({ text: JOIN_COMMAND }),
				trackSiteEvent({
					kind: "copy",
					path: routePathOf($.model.route),
					target: "join_command",
				})
			),
		ResetCopyCommand: ($) => $.evolve({ copied: false }),
		ClickedCopyCode: ($, { id, text }) =>
			$.evolve({ copiedBlock: id }).run(
				CopyCode.make({ id, text }),
				trackSiteEvent({
					kind: "copy",
					path: routePathOf($.model.route),
					target: copyTargetOf(text),
				})
			),
		ResetCopyCode: ($, { id }) =>
			$.model.copiedBlock === id ? $.evolve({ copiedBlock: "" }) : $.model,
		ClickedOpenWhatIs: ($) =>
			$.evolve({ whatIsOpen: true }).run(
				trackSiteEvent({
					kind: "what_is",
					path: routePathOf($.model.route),
				})
			),
		ClickedCloseWhatIs: ($) => $.evolve({ whatIsOpen: false }),
		ClickedProtocolRuleset: ($, { ruleset }) =>
			$.evolve({ protocolRuleset: ruleset }),
		ClickedProtocolRole: ($, { role }) => $.evolve({ protocolRole: role }),
		TypedProtocolQuery: ($, { query }) => $.evolve({ protocolQuery: query }),
	},
	subscriptions: ({ model }) => [
		Router.subscription(AppRoute, model.route, (route) =>
			Message.ChangedRoute({ route })
		),
		AppRoute.guards.Home(model.route) &&
			model.autoplay &&
			Subscription.make(
				"autoplay",
				model.autoplayStep,
				(step): Stream.Stream<Message> =>
					prefersReducedMotion()
						? Stream.make(Message.PausedAutoplay())
						: Stream.fromEffect(
								Effect.sleep(`${delayOfStep(step)} millis`).pipe(
									Effect.as(Message.AutoplayStepped({ step }))
								)
							)
			),
	],
	head: ({ model }) => {
		const canonical = canonicalOf(
			model.route,
			SITE_ORIGIN,
			(slug) => docOf(slug) !== undefined
		);

		return headEntriesOf(titleOf(model.route), SITE_ORIGIN, canonical);
	},
	view: (h, model) =>
		pageView(normalizeRoute(model.route), h, bodyOf(model, h)),
});
