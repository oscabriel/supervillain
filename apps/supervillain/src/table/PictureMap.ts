import type { Renderer } from "@effect/ui";
import type { OpenTui } from "@effect/ui-opentui";
import type { BoxRenderable } from "@opentui/core";
import { columnLabel } from "@supervillain/domain";

import { MountMapPicture } from "./imageMount.ts";
import { MAP_FRAME } from "./map.ts";
import type { Focus } from "./map.ts";
import { boxClickAt } from "./mouse.ts";
import { fittedTitle } from "./panels.ts";
import {
	GUTTER,
	LABEL_ROWS,
	outOfView,
	pictureSquareAt,
	pictureWindow,
	SQUARE,
	tileFor,
} from "./picture.ts";
import type { CellPixels, PictureWindow } from "./picture.ts";
import { color } from "./theme.ts";
import type { MapView } from "./view.ts";

export { showsPictures } from "./terminal.ts";

export interface PictureMapData {
	readonly map: MapView;
	readonly height: number;
	readonly width: number;
	readonly focus?: Focus | undefined;
	readonly mark?: string | undefined;
}

export interface PictureMapProps<Msg> extends PictureMapData {
	readonly cellPixels?: CellPixels | undefined;
	readonly boxRef?: Renderer.Ref<BoxRenderable> | undefined;
	readonly onMouseDown?:
		| ((event: OpenTui.MousePayload) => Msg | undefined)
		| undefined;
}

export type PictureClick =
	| { readonly kind: "title" }
	| { readonly kind: "square"; readonly square: Focus };

export const pictureWindowOf = (data: PictureMapData): PictureWindow =>
	pictureWindow(
		data.map,
		Math.floor((data.width - MAP_FRAME.width - GUTTER) / SQUARE.cols),
		Math.floor((data.height - MAP_FRAME.height - LABEL_ROWS) / SQUARE.rows),
		data.focus
	);

export const pictureMapTitle = (data: PictureMapData): string =>
	fittedTitle(
		[` ${data.map.name} · /view text `, ` ${data.map.name} `],
		data.mark,
		data.width
	);

export const pictureMapClickAt = (
	data: PictureMapData,
	rect: OpenTui.Rect,
	x: number,
	y: number
): PictureClick | undefined => {
	const click = boxClickAt(rect, pictureMapTitle(data), x, y);

	if (click === undefined || click.kind === "title") {
		return click;
	}

	const square = pictureSquareAt(
		pictureWindowOf(data),
		click.col - MAP_FRAME.width / 2,
		click.row - MAP_FRAME.height / 2
	);

	return square === undefined ? undefined : { kind: "square", square };
};

const columnsOf = (win: PictureWindow): string => {
	let line = " ".repeat(GUTTER);

	for (let sx = 0; sx < win.cols; sx += 1) {
		line += ` ${columnLabel(win.x0 + sx).padEnd(SQUARE.cols - 1)}`;
	}

	return line;
};

const hiddenOf = (map: MapView, win: PictureWindow): string => {
	const out = outOfView(map, win);

	return out.length === 0
		? ""
		: ` out of view: ${out.map((t) => t.mark).join(" ")} `;
};

const rowLabel = (win: PictureWindow, i: number): string =>
	i % SQUARE.rows === 0
		? String(win.y0 + i / SQUARE.rows + 1).padStart(2)
		: " ";

export const PictureMap = <Msg>(
	h: OpenTui.H<Msg>,
	props: PictureMapProps<Msg>
) => {
	const { boxRef, onMouseDown } = props;
	const win = pictureWindowOf(props);
	const tile = tileFor(props.cellPixels, win.cols * win.rows);

	const frame = h.box
		.key("picture")
		.style({
			border: true,
			borderColor: color.border,
			bottomTitle: hiddenOf(props.map, win),
			bottomTitleAlignment: "right",
			height: props.height,
			flexShrink: 0,
			paddingLeft: 1,
			paddingRight: 1,
		})
		.title(pictureMapTitle(props));

	const reffed = boxRef === undefined ? frame : frame.ref(boxRef);

	const clickable =
		onMouseDown === undefined ? reffed : reffed.on("mousedown", onMouseDown);

	return clickable.children(
		h.text.style({ fg: color.dim, wrapMode: "none" }).children(columnsOf(win)),
		h.box.style({ flexDirection: "row" }).children(
			h.box
				.style({ width: GUTTER, flexDirection: "column" })
				.children(
					Array.from({ length: win.rows * SQUARE.rows }, (_, i) =>
						h.text
							.key(String(i))
							.style({ fg: color.dim, wrapMode: "none", height: 1 })
							.children(rowLabel(win, i))
					)
				),
			h.box
				.style({
					width: win.cols * SQUARE.cols,
					height: win.rows * SQUARE.rows,
					flexShrink: 0,
				})
				.onMount(MountMapPicture({ map: props.map, window: win, tile }))
		)
	);
};
