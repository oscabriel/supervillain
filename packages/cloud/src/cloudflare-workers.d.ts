declare module "cloudflare:workers" {
	import type { DoStateLike } from "./env.ts";

	export class DurableObject<Env> {
		protected readonly ctx: DoStateLike;
		protected readonly env: Env;

		constructor(ctx: DoStateLike, env: Env);
	}
}
