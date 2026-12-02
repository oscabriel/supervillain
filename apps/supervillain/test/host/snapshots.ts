import { Effect, Option, Stream } from "effect";
import type { Scope } from "effect";

import type { TableSnapshot, TableView } from "../../src/table/view.ts";

export const current = (view: TableView): Effect.Effect<TableSnapshot> =>
	Effect.map(Stream.runHead(view.snapshots), (head) =>
		Option.getOrElse(head, () => view.initial)
	);

export const eventually = <A, R>(
	what: string,
	read: Effect.Effect<A, never, R>,
	ok: (value: A) => boolean,
	deadline = performance.now() + 5000
): Effect.Effect<A, never, R> =>
	Effect.gen(function* () {
		const value = yield* read;

		if (ok(value)) {
			return value;
		}

		if (performance.now() > deadline) {
			return yield* Effect.die(new Error(`timed out waiting for ${what}`));
		}

		yield* Effect.sleep("10 millis");

		return yield* eventually(what, read, ok, deadline);
	});

export const following = (
	view: TableView
): Effect.Effect<() => TableSnapshot, never, Scope.Scope> =>
	Effect.gen(function* () {
		const seen = { now: view.initial };
		yield* view.snapshots.pipe(
			Stream.runForEach((snapshot) =>
				Effect.sync(() => {
					seen.now = snapshot;
				})
			),
			Effect.forkScoped
		);

		return () => seen.now;
	});
