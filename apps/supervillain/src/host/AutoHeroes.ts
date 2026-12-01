import { decideAutoHeroStep, GM } from "@supervillain/domain";
import type { TableState } from "@supervillain/domain";
import {
	Effect,
	Ref,
	Result,
	Scope,
	Semaphore,
	Stream,
	SubscriptionRef,
} from "effect";
import type { Duration } from "effect";

import { TableRoom } from "./TableRoom.ts";
import type { View } from "./View.ts";

const AUTO_STEPS = 32;

const AUTO_PAUSE: Duration.Input = "650 millis";

const BOT_RATE_KEY = "sandbox:bot";

export interface AutoHeroesOptions {
	readonly initial?: boolean;
	readonly pause?: Duration.Input;
	readonly steps?: number;
}

export interface AutoHeroesControl {
	readonly on: View<boolean>;
	readonly set: (on: boolean) => Effect.Effect<void>;
}

export const startAutoHeroes = (
	options: AutoHeroesOptions = {}
): Effect.Effect<AutoHeroesControl, never, Scope.Scope | TableRoom> =>
	Effect.gen(function* () {
		const room = yield* TableRoom;
		const scope = yield* Scope.Scope;
		const on = yield* SubscriptionRef.make(options.initial ?? true);
		const driven = yield* Ref.make(-1);
		const ownedTurn = yield* Ref.make<string | undefined>(undefined);
		const one = yield* Semaphore.make(1);
		const pause = options.pause ?? AUTO_PAUSE;
		const steps = options.steps ?? AUTO_STEPS;

		const currentOwned = (state: TableState) =>
			Effect.gen(function* () {
				const owned = yield* Ref.get(ownedTurn);
				const stale = owned !== undefined && state.ds.combat.acting !== owned;

				if (stale) {
					yield* Ref.set(ownedTurn, undefined);
				}

				return stale ? undefined : owned;
			});

		const step = Effect.gen(function* () {
			if (!(yield* SubscriptionRef.get(on))) {
				return false;
			}

			const before = yield* room.state;
			const ownedBefore = yield* currentOwned(before);

			const planned = decideAutoHeroStep(before.ds, {
				actingHero: ownedBefore,
			});

			if (planned === undefined) {
				yield* Ref.set(driven, before.seq);

				return false;
			}

			yield* Effect.sleep(pause);

			if (!(yield* SubscriptionRef.get(on))) {
				return false;
			}

			const state = yield* room.state;
			yield* Ref.set(driven, state.seq);

			if (state.redo.length > before.redo.length) {
				yield* Ref.set(ownedTurn, undefined);

				return false;
			}

			const owned = yield* currentOwned(state);
			const command = decideAutoHeroStep(state.ds, { actingHero: owned });

			if (command === undefined) {
				return false;
			}

			const sent = yield* Effect.result(room.submit(GM, command, BOT_RATE_KEY));

			if (Result.isFailure(sent)) {
				yield* Effect.logWarning(`hero bots stopped: ${sent.failure.message}`);
				yield* Ref.set(ownedTurn, undefined);

				return false;
			}

			if (command.type === "turn" && command.who !== undefined) {
				yield* Ref.set(ownedTurn, command.who);
			} else if (command.type === "done") {
				yield* Ref.set(ownedTurn, undefined);
			}

			return true;
		});

		const drive = one.withPermits(1)(
			Effect.gen(function* () {
				for (let taken = 0; taken < steps; taken += 1) {
					if (!(yield* step)) {
						return;
					}
				}

				const state = yield* room.state;
				yield* Ref.set(driven, state.seq);
			})
		);

		const redoDepth = yield* Ref.make(0);

		const changed = (state: TableState) =>
			Effect.gen(function* () {
				const previousRedo = yield* Ref.getAndSet(redoDepth, state.redo.length);

				if (state.redo.length > previousRedo) {
					yield* Ref.set(driven, state.seq);
					yield* Ref.set(ownedTurn, undefined);

					return;
				}

				const seq = yield* Ref.get(driven);

				if (state.seq > seq && (yield* SubscriptionRef.get(on))) {
					yield* drive;
				}
			});

		yield* room.changes.pipe(Stream.runForEach(changed), Effect.forkScoped);

		const set = Effect.fn("AutoHeroes.set")(function* (value: boolean) {
			yield* SubscriptionRef.set(on, value);

			if (!value) {
				yield* Ref.set(ownedTurn, undefined);

				return;
			}

			yield* Effect.forkIn(drive, scope);
		});

		return {
			on: {
				get: SubscriptionRef.get(on),
				changes: SubscriptionRef.changes(on),
			},
			set,
		};
	});
