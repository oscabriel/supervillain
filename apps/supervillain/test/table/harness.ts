import { Renderer } from "@effect/ui";
import type { OpenTui } from "@effect/ui-opentui";
import { OpenTuiHost } from "@effect/ui-opentui";
import type { RootRenderable } from "@opentui/core";
import { createTestRenderer } from "@opentui/core/testing";
import type {
	TestRendererOptions,
	TestRendererSetup,
} from "@opentui/core/testing";
import { Effect, Exit, Layer, Scope } from "effect";

import { App } from "../../src/table/App.ts";
import { Doorway } from "../../src/table/Doorway.ts";
import { Knock } from "../../src/table/Knock.ts";
import {
	TableTerminal,
	TableTerminalCommands,
} from "../../src/table/terminal.ts";
import type { SetMouse, SetMousePointer } from "../../src/table/terminal.ts";
import type { KnockView, TableView } from "../../src/table/view.ts";

export type SeatServices =
	| Renderer.Renderer
	| OpenTui.Host
	| TableTerminal
	| SetMouse
	| SetMousePointer;

export type Draw = (
	root: RootRenderable
) => Effect.Effect<unknown, never, SeatServices | Scope.Scope>;

export interface Size {
	readonly width: number;
	readonly height: number;
}

export type HarnessOptions = Partial<TestRendererOptions>;

export interface Mounted {
	readonly setup: TestRendererSetup;
	readonly renderOnce: () => Promise<void>;
	readonly captureCharFrame: () => string;
	readonly mockInput: TestRendererSetup["mockInput"];
	readonly mockMouse: TestRendererSetup["mockMouse"];
	readonly resize: (width: number, height: number) => Promise<void>;
	readonly settle: () => Promise<void>;
	readonly frame: () => Promise<string>;
}

export interface Harness extends Mounted {
	readonly close: () => Promise<void>;
}

const nextTask = async (): Promise<void> => {
	await Bun.sleep(0);
};

const seatServices = (setup: TestRendererSetup) => {
	const terminal = TableTerminal.layer(setup.renderer);

	return Layer.mergeAll(
		OpenTuiHost.layerFromRenderer(setup.renderer),
		terminal,
		Layer.provide(TableTerminalCommands, terminal)
	);
};

const settleWith = (setup: TestRendererSetup) => {
	const pass = async (): Promise<void> => {
		await nextTask();
		await nextTask();

		if (!setup.renderer.isDestroyed) {
			await setup.renderOnce();
		}
	};

	return async (): Promise<void> => {
		await pass();
		await pass();
	};
};

const sizeOf = (options: HarnessOptions): Size => ({
	width: options.width ?? 80,
	height: options.height ?? 24,
});

export const harness = (
	draw: (size: Size) => Draw,
	options: HarnessOptions = {}
): Effect.Effect<Mounted, never, Scope.Scope> =>
	Effect.gen(function* () {
		const size = sizeOf(options);

		const setup = yield* Effect.acquireRelease(
			Effect.promise(
				async () =>
					await createTestRenderer({
						width: size.width,
						height: size.height,
						exitOnCtrlC: false,
						...options,
					})
			),
			(made) =>
				Effect.promise(async () => {
					await made.dispose();
				})
		);

		const context = yield* Layer.build(seatServices(setup));
		yield* draw(size)(setup.renderer.root).pipe(Effect.provideContext(context));
		const settle = settleWith(setup);
		yield* Effect.promise(settle);

		return {
			setup,
			renderOnce: setup.renderOnce,
			captureCharFrame: setup.captureCharFrame,
			mockInput: setup.mockInput,
			mockMouse: setup.mockMouse,
			resize: async (width, height) => {
				setup.resize(width, height);
				await settle();
			},
			settle,
			frame: async () => {
				await settle();

				return setup.captureCharFrame();
			},
		};
	});

export const drawApp =
	(view: TableView) =>
	(size: Size): Draw =>
	(root) =>
		Renderer.mount(App, { view, initialSize: size }, root);

export const drawKnock =
	(view: KnockView) =>
	(size: Size): Draw =>
	(root) =>
		Renderer.mount(Knock, { view, initialSize: size }, root);

export const drawDoorway =
	(knock: KnockView) =>
	(size: Size): Draw =>
	(root) =>
		Renderer.mount(Doorway, { knock, initialSize: size }, root);

export const mount = async (
	draw: (size: Size) => Draw,
	options: HarnessOptions = {}
): Promise<Harness> => {
	const scope = Scope.makeUnsafe();

	const mounted = await Effect.runPromise(
		harness(draw, options).pipe(Scope.provide(scope))
	);

	return {
		...mounted,
		close: async () => {
			await Effect.runPromise(Scope.close(scope, Exit.void));
		},
	};
};

export const mountApp = async (
	view: TableView,
	options: HarnessOptions = {}
): Promise<Harness> => await mount(drawApp(view), options);

export const mountKnock = async (
	view: KnockView,
	options: HarnessOptions = {}
): Promise<Harness> => await mount(drawKnock(view), options);

export const mountDoorway = async (
	knock: KnockView,
	options: HarnessOptions = {}
): Promise<Harness> => await mount(drawDoorway(knock), options);
