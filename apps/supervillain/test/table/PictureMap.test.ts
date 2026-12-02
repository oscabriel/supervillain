import { afterEach, expect, test } from "bun:test";

import { Renderer, UiSchema } from "@effect/ui";
import { OpenTui } from "@effect/ui-opentui";
import type { CliRenderer } from "@opentui/core";
import { Schema } from "effect";

import type { CellPixels } from "../../src/table/picture.ts";
import { PictureMap } from "../../src/table/PictureMap.ts";
import { CellPixelsSchema } from "../../src/table/schemas.ts";
import { onCellPixels } from "../../src/table/terminal.ts";
import { mount } from "./harness.ts";
import type { Harness } from "./harness.ts";
import { ford } from "./maps.ts";

let setup: Harness | undefined;

afterEach(async () => {
	await setup?.close();
	setup = undefined;
});

const answer = async (
	t: Harness,
	renderer: CliRenderer,
	width: number,
	height: number
) => {
	Object.assign(renderer, {
		waitingForPixelResolution: true,
		pixelResolutionRequeryPending: false,
		unansweredPixelQueries: 1,
	});
	renderer.stdin.emit("data", Buffer.from(`\u001B[4;${height};${width}t`));
	await Bun.sleep(0);

	return await t.frame();
};

const said = (cells: CellPixels | undefined): string =>
	cells === undefined ? "cells: none" : `cells: ${cells.width}x${cells.height}`;

const CellsMessage = UiSchema.TaggedEnum({
	ChangedCellPixels: { cellPixels: CellPixelsSchema },
});

const Cells = OpenTui.component({
	name: "Cells",
	props: Schema.Struct({ width: Schema.Finite }),
	model: Schema.Struct({ cellPixels: Schema.UndefinedOr(CellPixelsSchema) }),
	message: CellsMessage,
}).make({
	init: () => ({ cellPixels: undefined }),
	update: {
		ChangedCellPixels: ($, { cellPixels }) => $.evolve({ cellPixels }),
	},
	subscriptions: () => [
		onCellPixels((cellPixels) =>
			CellsMessage.ChangedCellPixels({ cellPixels })
		),
	],
	view: (h, model) =>
		h.box.style({ flexDirection: "column" }).children(
			h.text.style({ height: 1 }).children(said(model.cellPixels)),
			PictureMap(h, {
				map: ford,
				height: 12,
				width: h.props.width,
				cellPixels: model.cellPixels,
			})
		),
});

const cellsOf = (frame: string): string | undefined =>
	frame
		.split("\n")
		.find((row) => row.startsWith("cells: "))
		?.trimEnd();

test("a seat's cell size comes from its terminal's answer and is kept through a resize", async () => {
	setup = await mount(
		(size) => (root) => Renderer.mount(Cells, { width: size.width }, root),
		{ width: 128, height: 40 }
	);
	const { renderer } = setup.setup;
	expect(cellsOf(await setup.frame())).toBe("cells: none");
	expect(await setup.frame()).toContain("Ford crossing · /view text");

	expect(cellsOf(await answer(setup, renderer, 2560, 1600))).toBe(
		"cells: 20x40"
	);

	await setup.resize(100, 40);
	expect(renderer.resolution).toBeNull();
	expect(cellsOf(await setup.frame())).toBe("cells: 20x40");

	expect(cellsOf(await answer(setup, renderer, 1000, 800))).toBe(
		"cells: 10x20"
	);
});
