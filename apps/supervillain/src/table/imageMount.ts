import { Component, Mount } from "@effect/ui";
import { ImageRenderable, NativeImage } from "@opentui/core";
import type { BoxRenderable } from "@opentui/core";
import { Effect, Predicate, Schema, Stream } from "effect";

import { DINGS_ATLAS } from "./atlas/dings.ts";
import { Canvas, figureOf, paintPicture, SIDES, SQUARE } from "./picture.ts";
import type { PictureWindow, Tile } from "./picture.ts";
import { TableTerminal } from "./terminal.ts";
import type { MapView, PrepFigure } from "./view.ts";

const isMapView = (value: unknown): value is MapView =>
	Predicate.isObject(value) &&
	"name" in value &&
	"width" in value &&
	"height" in value &&
	"terrain" in value &&
	"tokens" in value &&
	"reach" in value;

const sameReference = <A>(a: A, b: A): boolean => a === b;

export const MapViewSchema = Schema.declare(isMapView, {
	expected: "MapView",
	toEquivalence: () => sameReference,
});

export const PrepFigureSchema = Schema.Struct({
	id: Schema.String,
	side: Schema.Literals(["heroes", "director"]),
});

export const PictureWindowSchema = Schema.Struct({
	x0: Schema.Finite,
	y0: Schema.Finite,
	cols: Schema.Finite,
	rows: Schema.Finite,
});

export const TileSchema = Schema.Struct({
	width: Schema.Finite,
	height: Schema.Finite,
	scale: Schema.Finite,
});

interface Shown {
	readonly png: Uint8Array;
	readonly width: number;
	readonly height: number;
}

class Picture {
	readonly #image: ImageRenderable;
	#decoded: NativeImage | undefined;

	constructor(image: ImageRenderable) {
		this.#image = image;
		this.#decoded = undefined;
	}

	show(shown: Shown): void {
		const previous = this.#decoded;
		const next = NativeImage.decode(shown.png);
		this.#decoded = next;
		this.#image.width = shown.width;
		this.#image.height = shown.height;
		this.#image.source = next;
		previous?.dispose();
	}

	close(): void {
		if (!this.#image.isDestroyed) {
			this.#image.destroy();
		}

		this.#decoded?.dispose();
		this.#decoded = undefined;
	}
}

const acquirePicture = (box: BoxRenderable) =>
	Effect.acquireRelease(
		Effect.sync(() => {
			const image = new ImageRenderable(box.ctx, {
				fit: "fill",
				protocol: "kitty",
				flexShrink: 0,
			});

			box.add(image);

			return new Picture(image);
		}),
		(picture) =>
			Effect.sync(() => {
				picture.close();
			})
	);

const showEach = <A>(
	box: BoxRenderable,
	changes: Stream.Stream<A>,
	draw: (args: A) => Shown
) =>
	Effect.scoped(
		Effect.gen(function* () {
			const terminal = yield* TableTerminal;
			yield* terminal.enableKittyZlib;
			const picture = yield* acquirePicture(box);
			yield* Stream.runForEach(changes, (args) =>
				Effect.sync(() => {
					picture.show(draw(args));
				})
			);

			return Component.noop;
		})
	);

export const paintFigure = (
	figure: PrepFigure,
	squares: number,
	tile: Tile
): Canvas => {
	const w = tile.width * squares;
	const h = tile.height * squares;
	const scale = Math.max(1, Math.floor(Math.min(w / 8, h / 12)));
	const tone = SIDES[figure.side];
	const c = new Canvas(w, h);
	c.rect(0, 0, w, h, [
		Math.round(14 + (tone[0] - 14) * 0.18),
		Math.round(15 + (tone[1] - 15) * 0.18),
		Math.round(18 + (tone[2] - 18) * 0.18),
	]);
	const glyph = DINGS_ATLAS[figureOf(figure)];
	c.glyph(
		glyph,
		Math.floor((w - 8 * scale) / 2),
		Math.floor((h - 12 * scale) / 2),
		scale,
		tone
	);

	return c;
};

const mapShown = (map: MapView, window: PictureWindow, tile: Tile): Shown => ({
	png: paintPicture(map, window, tile).png(),
	width: window.cols * SQUARE.cols,
	height: window.rows * SQUARE.rows,
});

const figureShown = (
	figure: PrepFigure,
	squares: number,
	tile: Tile
): Shown => ({
	png: paintFigure(figure, squares, tile).png(),
	width: SQUARE.cols * squares,
	height: SQUARE.rows * squares,
});

export const MountMapPicture = Mount.make(
	"MountMapPicture",
	{
		args: {
			map: MapViewSchema,
			window: PictureWindowSchema,
			tile: TileSchema,
		},
	},
	(box: BoxRenderable, _args, changes) =>
		showEach(box, changes, ({ map, window, tile }) =>
			mapShown(map, window, tile)
		)
);

export const MountFigurePicture = Mount.make(
	"MountFigurePicture",
	{
		args: {
			figure: PrepFigureSchema,
			squares: Schema.Finite,
			tile: TileSchema,
		},
	},
	(box: BoxRenderable, _args, changes) =>
		showEach(box, changes, ({ figure, squares, tile }) =>
			figureShown(figure, squares, tile)
		)
);
