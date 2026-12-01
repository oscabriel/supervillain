import { GM } from "@supervillain/domain";
import { Effect } from "effect";
import type { Scope } from "effect";

import { startAutoHeroes } from "./AutoHeroes.ts";
import type { AutoHeroesControl, AutoHeroesOptions } from "./AutoHeroes.ts";
import { runLine } from "./line.ts";
import type { TableServices } from "./services.ts";

export const SANDBOX_ROOM = "try";

export const SANDBOX_JOIN_HINT = "a sandbox table: nothing is saved";

export const SANDBOX_SETUP: ReadonlyArray<string> = [
	"/map ford-road",
	"/hero brann",
	"/hero ilsa",
	"/add bandit-chief",
	"/add bandit-bruiser",
	"/place brann b5",
	"/place ilsa b7",
	"/place bandit-chief p5",
	"/place bandit-bruiser h5",
];

export const prepareSandbox = (
	rateKeyPrefix: string,
	options: AutoHeroesOptions = {}
): Effect.Effect<AutoHeroesControl, never, Scope.Scope | TableServices> =>
	Effect.gen(function* () {
		yield* Effect.forEach(
			SANDBOX_SETUP.entries(),
			([at, line]) =>
				runLine(GM, line, "seat", `${rateKeyPrefix}:${at}`).pipe(
					Effect.tap((reply) =>
						reply.kind === "refusal"
							? Effect.logWarning(`sandbox: ${line}: ${reply.text}`)
							: Effect.void
					)
				),
			{ concurrency: 1, discard: true }
		);

		return yield* startAutoHeroes(options);
	});
