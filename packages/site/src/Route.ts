import { Route } from "@effect/ui";
import { Schema } from "effect";

export const AppRoute = Route.union({
	Home: Route.make("/"),
	Docs: Route.make("/guide"),
	Protocol: Route.make("/guide/protocol"),
	Doc: Route.make("/guide/:slug", { params: { slug: Schema.String } }),
	Acknowledgments: Route.make("/acknowledgments"),
	NotFound: Route.make("/*"),
});

export type AppRoute = typeof AppRoute.Type;

export const homeRouter = (): string => AppRoute.print(AppRoute.Home());

export const docsRouter = (): string => AppRoute.print(AppRoute.Docs());

export const protocolRouter = (): string => AppRoute.print(AppRoute.Protocol());

export const docRouter = ({ slug }: { readonly slug: string }): string =>
	AppRoute.print(AppRoute.Doc({ params: { slug } }));

export const acknowledgmentsRouter = (): string =>
	AppRoute.print(AppRoute.Acknowledgments());
