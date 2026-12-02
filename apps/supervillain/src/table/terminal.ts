import { Command, Component, Renderer, Subscription } from "@effect/ui";
import { CliRenderEvents, ScrollBoxRenderable } from "@opentui/core";
import type { CliRenderer, KeyEvent } from "@opentui/core";
import {
	Cause,
	Context,
	Effect,
	Layer,
	Option,
	Predicate,
	Schema,
} from "effect";

import type { KeyLike } from "./input.ts";
import { cellPixels } from "./picture.ts";
import type { CellPixels } from "./picture.ts";

export interface TerminalSize {
	readonly width: number;
	readonly height: number;
}

export type MousePointer = "default" | "crosshair";

export type KeyPrevents = boolean | ((key: KeyLike) => boolean);

export interface KeyPressOptions {
	readonly preventDefault?: KeyPrevents | undefined;
}

export const showsPictures = (renderer: CliRenderer): boolean =>
	renderer.capabilities?.kitty_graphics === true &&
	renderer.capabilities.multiplexer === "none";

const readCellPixels = (renderer: CliRenderer): CellPixels | undefined =>
	cellPixels(
		renderer.resolution,
		renderer.terminalWidth,
		renderer.terminalHeight
	);

const isWindowPixels = (sequence: string): boolean =>
	sequence.startsWith("\u001B[4;") && sequence.endsWith("t");

const keyLike = (key: KeyEvent): KeyLike => ({
	name: key.name,
	ctrl: key.ctrl,
	meta: key.meta,
	shift: key.shift,
	sequence: key.sequence,
	baseCode: key.baseCode,
});

const said = (cause: unknown): string =>
	cause instanceof Error ? cause.message : String(cause);

const samePixels = (
	a: CellPixels | undefined,
	b: CellPixels | undefined
): boolean => a?.width === b?.width && a?.height === b?.height;

export class TableTerminal extends Context.Service<
	TableTerminal,
	{
		readonly initialSize: () => TerminalSize;
		readonly initialPicturesShown: () => boolean;
		readonly initialCellPixels: () => CellPixels | undefined;
		readonly listenKeys: (listener: (key: KeyEvent) => void) => () => void;
		readonly listenResize: (
			listener: (size: TerminalSize) => void
		) => () => void;
		readonly listenCapabilities: (listener: () => void) => () => void;
		readonly listenWindowPixels: (listener: () => void) => () => void;
		readonly setMouse: (enabled: boolean) => Effect.Effect<string | undefined>;
		readonly setMousePointer: (pointer: MousePointer) => Effect.Effect<void>;
		readonly enableKittyZlib: Effect.Effect<void>;
	}
>()("supervillain/table/TableTerminal") {
	static readonly make = Effect.fn("TableTerminal.make")(function* (
		renderer: CliRenderer
	) {
		yield* Effect.addFinalizer(() =>
			Effect.sync(() => {
				if (!renderer.isDestroyed) {
					renderer.setMousePointer("default");
				}
			})
		);

		return TableTerminal.of({
			initialSize: () => ({ width: renderer.width, height: renderer.height }),
			initialPicturesShown: () => showsPictures(renderer),
			initialCellPixels: () => readCellPixels(renderer),
			listenKeys: (listener) => {
				renderer.keyInput.on("keypress", listener);

				return () => {
					renderer.keyInput.off("keypress", listener);
				};
			},
			listenResize: (listener) => {
				const resized = (width: number, height: number) => {
					listener({ width, height });
				};

				renderer.on(CliRenderEvents.RESIZE, resized);

				return () => {
					renderer.off(CliRenderEvents.RESIZE, resized);
				};
			},
			listenCapabilities: (listener) => {
				renderer.on(CliRenderEvents.CAPABILITIES, listener);

				return () => {
					renderer.off(CliRenderEvents.CAPABILITIES, listener);
				};
			},
			listenWindowPixels: (listener) => {
				const watch = (sequence: string) => {
					if (isWindowPixels(sequence)) {
						queueMicrotask(listener);
					}

					return false;
				};

				renderer.prependInputHandler(watch);

				return () => {
					renderer.removeInputHandler(watch);
				};
			},
			setMouse: Effect.fn("TableTerminal.setMouse")(function* (
				enabled: boolean
			) {
				return yield* Effect.sync((): string | undefined => {
					try {
						renderer.useMouse = enabled;

						return undefined;
					} catch (error) {
						return said(error);
					}
				});
			}),
			setMousePointer: Effect.fn("TableTerminal.setMousePointer")(function* (
				pointer: MousePointer
			) {
				yield* Effect.sync(() => {
					renderer.setMousePointer(pointer);
				});
			}),
			enableKittyZlib: Effect.sync(() => {
				renderer.kittyImageTransport = "zlib";
			}).pipe(Effect.withSpan("TableTerminal.enableKittyZlib")),
		});
	});

	static readonly layer = (renderer: CliRenderer): Layer.Layer<TableTerminal> =>
		Layer.effect(TableTerminal, TableTerminal.make(renderer));
}

interface KeyListener<Msg> {
	readonly handler: (key: KeyLike) => Msg | undefined;
	readonly preventDefault: KeyPrevents;
}

const prevents = (rule: KeyPrevents, key: KeyLike): boolean =>
	Predicate.isBoolean(rule) ? rule : rule(key);

export const onKeyPress = <Msg>(
	handler: (key: KeyLike) => Msg | undefined,
	options?: KeyPressOptions
): Subscription.Subscription<Msg, TableTerminal> =>
	Subscription.direct<KeyListener<Msg>, Msg, TableTerminal>(
		"supervillain/table/keypress",
		undefined,
		{ handler, preventDefault: options?.preventDefault ?? true },
		(context, { emit, enter, fail }) =>
			Context.get(context, TableTerminal).listenKeys((key) => {
				enter((latest) => {
					try {
						const like = keyLike(key);
						const message = latest.handler(like);

						if (message === undefined) {
							return;
						}

						if (prevents(latest.preventDefault, like)) {
							emit(message, () => {
								key.preventDefault();
							});

							return;
						}

						emit(message);
					} catch (error) {
						fail(Cause.die(error));
					}
				});
			})
	);

export const onTerminalSize = <Msg>(
	handler: (size: TerminalSize) => Msg
): Subscription.Subscription<Msg, TableTerminal> =>
	Subscription.direct<(size: TerminalSize) => Msg, Msg, TableTerminal>(
		"supervillain/table/size",
		undefined,
		handler,
		(context, { emit, enter, fail }) => {
			const terminal = Context.get(context, TableTerminal);

			const report = (size: TerminalSize) => {
				enter((latest) => {
					try {
						emit(latest(size));
					} catch (error) {
						fail(Cause.die(error));
					}
				});
			};

			const close = terminal.listenResize(report);

			const start = () => {
				report(terminal.initialSize());
			};

			return { close, start };
		}
	);

export const onCapabilities = <Msg>(
	handler: (picturesShown: boolean) => Msg
): Subscription.Subscription<Msg, TableTerminal> =>
	Subscription.direct<(picturesShown: boolean) => Msg, Msg, TableTerminal>(
		"supervillain/table/capabilities",
		undefined,
		handler,
		(context, { emit, enter, fail }) => {
			const terminal = Context.get(context, TableTerminal);
			let shown = terminal.initialPicturesShown();

			const report = () => {
				enter((latest) => {
					try {
						emit(latest(shown));
					} catch (error) {
						fail(Cause.die(error));
					}
				});
			};

			const close = terminal.listenCapabilities(() => {
				const now = terminal.initialPicturesShown();

				if (now === shown) {
					return;
				}

				shown = now;
				report();
			});

			return { close, start: report };
		}
	);

export const onCellPixels = <Msg>(
	handler: (pixels: CellPixels) => Msg
): Subscription.Subscription<Msg, TableTerminal> =>
	Subscription.direct<(pixels: CellPixels) => Msg, Msg, TableTerminal>(
		"supervillain/table/cell-pixels",
		undefined,
		handler,
		(context, { emit, enter, fail }) => {
			const terminal = Context.get(context, TableTerminal);
			let kept = terminal.initialCellPixels();

			const report = (pixels: CellPixels) => {
				enter((latest) => {
					try {
						emit(latest(pixels));
					} catch (error) {
						fail(Cause.die(error));
					}
				});
			};

			const close = terminal.listenWindowPixels(() => {
				const now = terminal.initialCellPixels();

				if (now === undefined || samePixels(now, kept)) {
					return;
				}

				kept = now;
				report(now);
			});

			const start = () => {
				if (kept !== undefined) {
					report(kept);
				}
			};

			return { close, start };
		}
	);

export const ScrollByViewport = Command.make(
	"ScrollByViewport",
	{ args: { ref: Renderer.Ref, delta: Schema.Finite } },
	({ ref, delta }) =>
		Renderer.Refs.use((refs) =>
			Effect.map(refs.lookup(ref), (node: Option.Option<unknown>) => {
				const box = Option.getOrUndefined(node);

				if (box instanceof ScrollBoxRenderable && !box.isDestroyed) {
					box.scrollBy(delta, "viewport");
				}

				return Component.noop;
			})
		)
);

export const scrollByViewport = (
	ref: Renderer.Ref<ScrollBoxRenderable>,
	delta: number
): ReturnType<typeof ScrollByViewport.make> =>
	ScrollByViewport.make({ ref, delta });

export class SetMouse extends Command.Service<SetMouse>()("table/SetMouse", {
	args: { enabled: Schema.Boolean },
	success: Schema.UndefinedOr(Schema.String),
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const terminal = yield* TableTerminal;

			return ({ enabled }) => terminal.setMouse(enabled);
		})
	);
}

export const MousePointerSchema = Schema.Literals(["default", "crosshair"]);

export class SetMousePointer extends Command.Service<SetMousePointer>()(
	"table/SetMousePointer",
	{ args: { pointer: MousePointerSchema } }
) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const terminal = yield* TableTerminal;

			return ({ pointer }) => terminal.setMousePointer(pointer);
		})
	);
}

export const TableTerminalCommands: Layer.Layer<
	SetMouse | SetMousePointer,
	never,
	TableTerminal
> = Layer.mergeAll(SetMouse.layer, SetMousePointer.layer);
