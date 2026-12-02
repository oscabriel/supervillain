import type { Renderer } from "@effect/ui";
import type { OpenTui } from "@effect/ui-opentui";
import type { BoxRenderable } from "@opentui/core";
import { listIfDefined } from "@supervillain/domain";

import { MAP_FRAME, mapLayout, squareAt } from "./map.ts";
import type { Focus, MapLayout, MapSegment, MapTone } from "./map.ts";
import { boxClickAt } from "./mouse.ts";
import { fittedTitle } from "./panels.ts";
import { color, textStyle } from "./theme.ts";
import type { MapView } from "./view.ts";

const TONES: Readonly<Record<MapTone, string>> = {
	label: color.dim,
	floor: color.floor,
	wall: color.wall,
	difficult: color.difficult,
	terrain: color.terrain,
	heroes: color.heroes,
	director: color.director,
	mine: color.you,
	dead: color.dim,
};

const TOKENS: ReadonlySet<MapTone> = new Set(["heroes", "director", "mine"]);

const BODIES: Readonly<Partial<Record<MapTone, string>>> = {
	heroes: color.heroesBody,
	director: color.directorBody,
	mine: color.youBody,
	dead: color.deadBody,
};

export interface MapPaneData {
	readonly map: MapView;
	readonly height: number;
	readonly width: number;
	readonly focus?: Focus | undefined;
	readonly hint?: string | undefined;
	readonly mark?: string | undefined;
}

export interface MapPaneProps<Msg> extends MapPaneData {
	readonly boxRef?: Renderer.Ref<BoxRenderable> | undefined;
	readonly onMouseDown?:
		| ((event: OpenTui.MousePayload) => Msg | undefined)
		| undefined;
}

export type MapClick =
	| { readonly kind: "title" }
	| { readonly kind: "square"; readonly square: Focus };

const groundOf = (s: MapSegment): string | undefined => {
	const body = s.body === true ? BODIES[s.tone] : undefined;

	if (body !== undefined) {
		return body;
	}

	return s.reach === true ? color.reach : undefined;
};

const styleOf = (s: MapSegment) =>
	textStyle({
		fg: TONES[s.tone],
		bg: groundOf(s),
		bold: TOKENS.has(s.tone),
		underline: s.acting ?? false,
	});

const layoutOf = (data: MapPaneData): MapLayout =>
	mapLayout(
		data.map,
		data.width - MAP_FRAME.width,
		data.height - MAP_FRAME.height,
		data.focus
	);

const titleOf = (data: MapPaneData, layout: MapLayout): string =>
	fittedTitle(
		[
			...listIfDefined(data.hint, (hint) => [
				`${layout.title.trimEnd()} · ${hint} `,
			]),
			layout.title,
			` map · ${data.map.name} `,
		],
		data.mark,
		data.width
	);

export const mapPaneTitle = (data: MapPaneData): string =>
	titleOf(data, layoutOf(data));

export const mapPaneClickAt = (
	data: MapPaneData,
	rect: OpenTui.Rect,
	x: number,
	y: number
): MapClick | undefined => {
	const layout = layoutOf(data);
	const click = boxClickAt(rect, titleOf(data, layout), x, y);

	if (click === undefined || click.kind === "title") {
		return click;
	}

	const square = squareAt(
		layout.squares,
		click.col - MAP_FRAME.width / 2,
		click.row - MAP_FRAME.height / 2
	);

	return square === undefined ? undefined : { kind: "square", square };
};

export const MapPane = <Msg>(h: OpenTui.H<Msg>, props: MapPaneProps<Msg>) => {
	const { boxRef, onMouseDown } = props;
	const layout = layoutOf(props);

	const frame = h.box
		.key("map")
		.style({
			border: true,
			borderColor: color.border,
			bottomTitle: layout.bottomTitle,
			bottomTitleAlignment: "right",
			height: props.height,
			flexShrink: 0,
			paddingLeft: 1,
			paddingRight: 1,
		})
		.title(titleOf(props, layout));

	const reffed = boxRef === undefined ? frame : frame.ref(boxRef);

	const clickable =
		onMouseDown === undefined ? reffed : reffed.on("mousedown", onMouseDown);

	return clickable.children(
		layout.lines.map((line, i) =>
			h.text
				.key(String(i))
				.style({ wrapMode: "none", selectable: false })
				.children(line.map((s) => h.span.style(styleOf(s)).children(s.text)))
		)
	);
};
