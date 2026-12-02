import { UiSchema } from "@effect/ui";
import { OpenTui, OpenTuiCommand } from "@effect/ui-opentui";
import { Option, Predicate, Schema } from "effect";

import { Band, bandClickAt } from "./BandPane.ts";
import type { BandData } from "./BandPane.ts";
import { Feed, feedClickAt } from "./Feed.ts";
import type { GuideTab } from "./guide.ts";
import { Guide, guideTitle } from "./GuidePane.ts";
import { keyAction } from "./input.ts";
import type { Focus } from "./map.ts";
import { MapPane, mapPaneClickAt } from "./MapPane.ts";
import type { MapPaneData } from "./MapPane.ts";
import { boxClickAt, isLeftButton, wheel } from "./mouse.ts";
import type { BoxClick } from "./mouse.ts";
import { allHiddenParts, panelMark } from "./panels.ts";
import type { Panel } from "./panels.ts";
import { Party, partyClickAt } from "./PartyPane.ts";
import type { PartyData } from "./PartyPane.ts";
import { PictureMap, pictureMapClickAt } from "./PictureMap.ts";
import type { PictureMapData } from "./PictureMap.ts";
import { prepNext } from "./prep.ts";
import type { PrepArmed, PrepNext } from "./prep.ts";
import { Prep, prepTitle } from "./PrepPane.ts";
import {
	BoxedTableSnapshotSchema,
	BoxedTableViewSchema,
	CellPixelsSchema,
	CodexStateSchema,
	FocusSchema,
	GuideMarksSchema,
	GuideTabSchema,
	opaque,
	PanelSchema,
	PanelsSchema,
	PrepArmedSchema,
	RectSchema,
} from "./schemas.ts";
import { stagePlan } from "./stage.ts";
import type { CodexState } from "./stage.ts";
import { Stage, stagePanelTitle } from "./StagePane.ts";
import { onKeyPress, scrollByViewport } from "./terminal.ts";
import { color } from "./theme.ts";
import type { PrepItem, StageView } from "./view.ts";

export const DEBUG_TITLE = " /state · Esc closes ";

const PAGE = 0.8;

export type PaneRequest =
	| { readonly kind: "toggle"; readonly panel: Panel }
	| { readonly kind: "show"; readonly panel: Panel }
	| { readonly kind: "who"; readonly id: string }
	| { readonly kind: "sheet"; readonly id: string }
	| { readonly kind: "square"; readonly square: Focus }
	| { readonly kind: "codex"; readonly codex: CodexState | undefined }
	| { readonly kind: "closeDebug" }
	| { readonly kind: "prepSend"; readonly line: string }
	| { readonly kind: "prepFill"; readonly line: string }
	| { readonly kind: "prepAll"; readonly lines: ReadonlyArray<string> }
	| { readonly kind: "prepArm"; readonly armed: PrepArmed }
	| { readonly kind: "prepPlace"; readonly line: string; readonly id: string }
	| { readonly kind: "prepCount"; readonly item: PrepItem; readonly by: 1 | -1 }
	| { readonly kind: "prepStart"; readonly line: string }
	| { readonly kind: "toggleMaps" }
	| { readonly kind: "mapItem"; readonly item: PrepItem }
	| { readonly kind: "guideTab"; readonly tab: GuideTab }
	| { readonly kind: "toggleBots" }
	| { readonly kind: "guideSend"; readonly line: string }
	| { readonly kind: "guideFill"; readonly line: string };

const isPaneRequest = (u: unknown): u is PaneRequest =>
	Predicate.isObject(u) && "kind" in u;

export const PaneRequestSchema = opaque("PaneRequest", isPaneRequest);

export const PANES = [
	"band",
	"party",
	"map",
	"picture",
	"stage",
	"feed",
	"debug",
	"prep",
	"guide",
] as const;

export type Pane = (typeof PANES)[number];

const PaneSchema = Schema.Literals(PANES);

export const SCROLLED = ["debug", "feed", "stage", "prep", "guide"] as const;

export type Scrolled = (typeof SCROLLED)[number];

const ScrolledSchema = Schema.Literals(SCROLLED);

export const TablePanesProps = Schema.Struct({
	view: BoxedTableViewSchema,
	snapshot: BoxedTableSnapshotSchema,
	panels: PanelsSchema,
	width: Schema.Finite,
	sideColumns: Schema.Finite,
	bandHeight: Schema.Finite,
	mapHeight: Schema.Finite,
	showBand: Schema.Boolean,
	showParty: Schema.Boolean,
	heroesWhole: Schema.Boolean,
	showMap: Schema.Boolean,
	pictures: Schema.Boolean,
	picturesShown: Schema.Boolean,
	cellPixels: Schema.UndefinedOr(CellPixelsSchema),
	focus: Schema.UndefinedOr(FocusSchema),
	showStage: Schema.Boolean,
	codex: Schema.UndefinedOr(CodexStateSchema),
	rowFills: Schema.Boolean,
	nothingShown: Schema.Boolean,
	available: Schema.Array(PanelSchema),
	keys: Schema.String,
	showDebug: Schema.Boolean,
	showPrep: Schema.Boolean,
	armed: Schema.UndefinedOr(PrepArmedSchema),
	mapsOpen: Schema.Boolean,
	showGuide: Schema.Boolean,
	guideTab: GuideTabSchema,
	guideMarks: GuideMarksSchema,
	scrolled: Schema.UndefinedOr(ScrolledSchema),
});

export type TablePanesProps = typeof TablePanesProps.Type;

export const TablePanesEvents = UiSchema.TaggedEnum({
	Requested: { request: PaneRequestSchema },
	Clicked: {},
});

export const TablePanesMessage = UiSchema.TaggedEnum({
	Requested: { request: PaneRequestSchema },
	Touched: {},
	ClickedPane: { pane: PaneSchema, x: Schema.Finite, y: Schema.Finite },
	CompletedMeasurePane: {
		pane: PaneSchema,
		rect: Schema.UndefinedOr(RectSchema),
		x: Schema.Finite,
		y: Schema.Finite,
		snapshot: BoxedTableSnapshotSchema,
	},
	PressedScrollKey: { direction: Schema.Literals([1, -1]) },
});

const BOX_REFS = {
	band: OpenTui.ref("band", "box"),
	party: OpenTui.ref("party", "box"),
	map: OpenTui.ref("map", "box"),
	picture: OpenTui.ref("picture", "box"),
	stage: OpenTui.ref("stage", "box"),
	feed: OpenTui.ref("feed", "box"),
	debug: OpenTui.ref("debug", "box"),
	prep: OpenTui.ref("prep", "box"),
	guide: OpenTui.ref("guide", "box"),
} as const;

const SCROLL_REFS = {
	debug: OpenTui.ref("debugScroll", "scrollbox"),
	feed: OpenTui.ref("feedScroll", "scrollbox"),
	stage: OpenTui.ref("stageScroll", "scrollbox"),
	prep: OpenTui.ref("prepScroll", "scrollbox"),
	guide: OpenTui.ref("guideScroll", "scrollbox"),
} as const;

const bandData = (props: TablePanesProps): BandData => ({
	me: props.view.value.me,
	present: props.snapshot.value.present,
	joinHint: props.view.value.joinHint,
	joinNote: props.snapshot.value.joinNote,
	combat: props.snapshot.value.combat,
	width: props.width,
	maxHeight: props.bandHeight,
	heroesWhole: props.heroesWhole,
	mark: panelMark("band"),
});

const partyData = (props: TablePanesProps): PartyData => ({
	members: props.snapshot.value.party,
	height: props.bandHeight,
	width: props.width,
	mark: panelMark("band"),
});

const mapWidth = (props: TablePanesProps): number =>
	props.width - props.sideColumns;

const mapData = (props: TablePanesProps): MapPaneData | undefined => {
	const { map } = props.snapshot.value;

	if (map === undefined || !props.showMap) {
		return undefined;
	}

	return {
		map,
		height: props.mapHeight,
		width: mapWidth(props),
		focus: props.focus,
		hint: props.picturesShown ? "/view pictures" : undefined,
		mark: panelMark("map"),
	};
};

const pictureData = (props: TablePanesProps): PictureMapData | undefined => {
	const { map } = props.snapshot.value;

	if (map === undefined || !props.showMap) {
		return undefined;
	}

	return {
		map,
		height: props.mapHeight,
		width: mapWidth(props),
		focus: props.focus,
		mark: panelMark("map"),
	};
};

const shownStage = (props: TablePanesProps): StageView | undefined =>
	props.showStage ? props.snapshot.value.stage : undefined;

const prepNextOf = (props: TablePanesProps): PrepNext | undefined => {
	const { prep, map } = props.snapshot.value;

	return prep === undefined || map === undefined
		? undefined
		: prepNext(prep, props.armed);
};

const toggled = (panel: Panel): PaneRequest => ({ kind: "toggle", panel });

const titled = (
	click: BoxClick | undefined,
	request: PaneRequest
): PaneRequest | undefined => (click?.kind === "title" ? request : undefined);

const bandClicked = (
	props: TablePanesProps,
	rect: OpenTui.Rect,
	x: number,
	y: number
): PaneRequest | undefined => {
	const click = bandClickAt(bandData(props), rect, x, y);

	if (click === undefined) {
		return undefined;
	}

	return click.kind === "title"
		? toggled("band")
		: { kind: "who", id: click.id };
};

const partyClicked = (
	props: TablePanesProps,
	rect: OpenTui.Rect,
	x: number,
	y: number
): PaneRequest | undefined => {
	const click = partyClickAt(partyData(props), rect, x, y);

	if (click === undefined) {
		return undefined;
	}

	return click.kind === "title"
		? toggled("band")
		: { kind: "sheet", id: click.id };
};

const squareClicked = (
	click:
		| { readonly kind: "title" }
		| { readonly kind: "square"; readonly square: Focus }
		| undefined
): PaneRequest | undefined => {
	if (click === undefined) {
		return undefined;
	}

	return click.kind === "title"
		? toggled("map")
		: { kind: "square", square: click.square };
};

const mapClicked = (
	props: TablePanesProps,
	rect: OpenTui.Rect,
	x: number,
	y: number
): PaneRequest | undefined => {
	const data = mapData(props);

	return data === undefined
		? undefined
		: squareClicked(mapPaneClickAt(data, rect, x, y));
};

const pictureClicked = (
	props: TablePanesProps,
	rect: OpenTui.Rect,
	x: number,
	y: number
): PaneRequest | undefined => {
	const data = pictureData(props);

	return data === undefined
		? undefined
		: squareClicked(pictureMapClickAt(data, rect, x, y));
};

const stageClicked = (
	props: TablePanesProps,
	rect: OpenTui.Rect,
	x: number,
	y: number
): PaneRequest | undefined => {
	const stage = shownStage(props);

	if (stage === undefined) {
		return undefined;
	}

	const title = stagePanelTitle(stage, panelMark("map"), mapWidth(props));

	return titled(boxClickAt(rect, title, x, y), toggled("map"));
};

const CLICKS: Readonly<
	Record<
		Pane,
		(
			props: TablePanesProps,
			rect: OpenTui.Rect,
			x: number,
			y: number
		) => PaneRequest | undefined
	>
> = {
	band: bandClicked,
	party: partyClicked,
	map: mapClicked,
	picture: pictureClicked,
	stage: stageClicked,
	feed: (props, rect, x, y) =>
		titled(
			feedClickAt(
				{ lines: props.snapshot.value.feed, mark: panelMark("feed") },
				rect,
				x,
				y
			),
			toggled("feed")
		),
	debug: (_props, rect, x, y) =>
		titled(boxClickAt(rect, DEBUG_TITLE, x, y), { kind: "closeDebug" }),
	prep: (props, rect, x, y) =>
		titled(
			boxClickAt(rect, prepTitle(panelMark("prep"), props.sideColumns), x, y),
			toggled("prep")
		),
	guide: (props, rect, x, y) =>
		titled(
			boxClickAt(rect, guideTitle(panelMark("guide"), props.sideColumns), x, y),
			toggled("guide")
		),
};

const TablePanesDef = OpenTui.component({
	name: "TablePanes",
	props: TablePanesProps,
	model: Schema.Struct({}),
	message: TablePanesMessage,
	events: TablePanesEvents,
});

type H = OpenTui.H<typeof TablePanesMessage.Type>;

const request = (asked: PaneRequest) => (): typeof TablePanesMessage.Type =>
	TablePanesMessage.Requested({ request: asked });

const ask = (asked: PaneRequest): typeof TablePanesMessage.Type =>
	TablePanesMessage.Requested({ request: asked });

const clicked =
	(pane: Pane) =>
	(event: OpenTui.MousePayload): typeof TablePanesMessage.Type =>
		isLeftButton(event)
			? TablePanesMessage.ClickedPane({ pane, x: event.x, y: event.y })
			: TablePanesMessage.Touched();

const touched = (): typeof TablePanesMessage.Type =>
	TablePanesMessage.Touched();

const BandRegion = (h: H, props: TablePanesProps) => {
	if (!props.showBand) {
		return false;
	}

	if (props.showParty) {
		return Party(h, {
			...partyData(props),
			boxRef: BOX_REFS.party,
			onMouseDown: clicked("party"),
		});
	}

	return Band(h, {
		...bandData(props),
		boxRef: BOX_REFS.band,
		onMouseDown: clicked("band"),
	});
};

const MapRegion = (h: H, props: TablePanesProps) => {
	if (props.mapHeight <= 0) {
		return false;
	}

	if (props.pictures) {
		const data = pictureData(props);

		return data === undefined
			? undefined
			: PictureMap(h, {
					...data,
					cellPixels: props.cellPixels,
					boxRef: BOX_REFS.picture,
					onMouseDown: clicked("picture"),
				});
	}

	const data = mapData(props);

	return data === undefined
		? undefined
		: MapPane(h, {
				...data,
				boxRef: BOX_REFS.map,
				onMouseDown: clicked("map"),
			});
};

const StageRegion = (h: H, props: TablePanesProps) => {
	const stage = props.mapHeight > 0 ? shownStage(props) : undefined;

	if (stage === undefined) {
		return false;
	}

	const width = mapWidth(props);

	return Stage(h, {
		stage,
		plan: stagePlan(stage, width, props.view.value.gmNotes),
		height: props.mapHeight,
		width,
		notes: props.view.value.gmNotes,
		codex: props.codex,
		mark: panelMark("map"),
		onCodex: (codex) =>
			TablePanesMessage.Requested({ request: { kind: "codex", codex } }),
		onTouch: touched,
		onMouseDown: clicked("stage"),
		boxRef: BOX_REFS.stage,
		scrollRef: SCROLL_REFS.stage,
	});
};

const NothingShown = (h: H, props: TablePanesProps) =>
	h.box
		.style({
			flexGrow: 1,
			paddingLeft: 1,
			paddingRight: 1,
			flexDirection: "row",
		})
		.children(
			allHiddenParts(props.available, props.width - 2, props.keys).map(
				(part, i) => {
					const { panel } = part;

					return h.text
						.key(String(i))
						.style({
							fg: color.notice,
							wrapMode: "none",
							flexShrink: 0,
							selectable: false,
						})
						.on("mousedown", (event) =>
							panel !== undefined && isLeftButton(event)
								? TablePanesMessage.Requested({
										request: { kind: "show", panel },
									})
								: TablePanesMessage.Touched()
						)
						.children(part.text);
				}
			)
		);

const Debug = (h: H, props: TablePanesProps) =>
	h.box
		.key("debug")
		.ref(BOX_REFS.debug)
		.on("mousedown", clicked("debug"))
		.style({
			border: true,
			borderColor: color.border,
			width: props.panels.feed ? "50%" : "100%",
			flexShrink: 0,
		})
		.title(DEBUG_TITLE)
		.children(
			h.scrollbox
				.ref(SCROLL_REFS.debug)
				.style({ scrollAcceleration: wheel, flexGrow: 1, paddingLeft: 1 })
				.children(
					h.text.style({ fg: color.debug }).children(props.view.value.debug())
				)
		);

const PrepRegion = (h: H, props: TablePanesProps) => {
	const view = props.showPrep ? props.snapshot.value.prep : undefined;

	if (view === undefined) {
		return false;
	}

	return Prep(h, {
		view,
		next: prepNextOf(props),
		armed: props.armed,
		width: props.sideColumns,
		mark: panelMark("prep"),
		picturesShown: props.picturesShown,
		cellPixels: props.cellPixels,
		mapsOpen: props.mapsOpen,
		stage: props.snapshot.value.prepStage,
		sync: props.snapshot.value.sync,
		problems: props.snapshot.value.contentProblems,
		onSend: (line) => ask({ kind: "prepSend", line }),
		onFill: (line) => ask({ kind: "prepFill", line }),
		onAll: (lines) => ask({ kind: "prepAll", lines }),
		onArm: (armed) => ask({ kind: "prepArm", armed }),
		onPlace: (line, id) => ask({ kind: "prepPlace", line, id }),
		onCount: (item, by) => ask({ kind: "prepCount", item, by }),
		onStart: (line) => ask({ kind: "prepStart", line }),
		onToggleMaps: request({ kind: "toggleMaps" }),
		onMapItem: (item) => ask({ kind: "mapItem", item }),
		onTouch: touched,
		onMouseDown: clicked("prep"),
		boxRef: BOX_REFS.prep,
		scrollRef: SCROLL_REFS.prep,
	});
};

const GuideRegion = (h: H, props: TablePanesProps) => {
	if (!props.showGuide) {
		return false;
	}

	return Guide(h, {
		combat: props.snapshot.value.combat,
		marks: props.guideMarks,
		bots: props.snapshot.value.bots,
		tab: props.guideTab,
		width: props.sideColumns,
		mark: panelMark("guide"),
		onTab: (tab) => ask({ kind: "guideTab", tab }),
		onToggleBots: request({ kind: "toggleBots" }),
		onSend: (line) => ask({ kind: "guideSend", line }),
		onFill: (line) => ask({ kind: "guideFill", line }),
		onTouch: touched,
		onMouseDown: clicked("guide"),
		boxRef: BOX_REFS.guide,
		scrollRef: SCROLL_REFS.guide,
	});
};

const FeedRow = (h: H, props: TablePanesProps) =>
	h.box
		.style({
			flexDirection: "row",
			flexGrow: props.rowFills ? 1 : 0,
			minHeight: 0,
		})
		.children(
			props.panels.feed &&
				Feed(h, {
					lines: props.snapshot.value.feed,
					mark: panelMark("feed"),
					boxRef: BOX_REFS.feed,
					scrollRef: SCROLL_REFS.feed,
					onMouseDown: clicked("feed"),
				}),
			props.nothingShown && NothingShown(h, props),
			props.showDebug && Debug(h, props)
		);

const grows = (props: TablePanesProps): number =>
	props.rowFills || props.sideColumns > 0 ? 1 : 0;

export const TablePanes = TablePanesDef.make({
	init: () => ({}),
	update: {
		Requested: ($, { request: asked }) =>
			$.emit(TablePanesEvents.Requested({ request: asked })),
		Touched: ($) => $.emit(TablePanesEvents.Clicked()),
		ClickedPane: ($, { pane, x, y }) => {
			const { snapshot } = $.props;

			return $.emit(TablePanesEvents.Clicked()).run(
				OpenTuiCommand.measure(BOX_REFS[pane], (rect) =>
					TablePanesMessage.CompletedMeasurePane({
						pane,
						rect: Option.getOrUndefined(rect),
						x,
						y,
						snapshot,
					})
				)
			);
		},
		CompletedMeasurePane: ($, { pane, rect, x, y, snapshot }) => {
			if ($.props.snapshot.value !== snapshot.value) {
				return $.model;
			}

			const asked =
				rect === undefined ? undefined : CLICKS[pane]($.props, rect, x, y);

			return asked === undefined
				? $.model
				: $.emit(TablePanesEvents.Requested({ request: asked }));
		},
		PressedScrollKey: ($, { direction }) => {
			const target = $.props.scrolled;

			return target === undefined
				? $.model
				: $.run(scrollByViewport(SCROLL_REFS[target], direction * PAGE));
		},
	},
	subscriptions: ({ props }) => [
		props.scrolled !== undefined &&
			onKeyPress(
				(key) => {
					const action = keyAction(key);

					return action.kind === "scroll"
						? TablePanesMessage.PressedScrollKey({
								direction: action.direction,
							})
						: undefined;
				},
				{ preventDefault: false }
			),
	],
	view: (h) => {
		const { props } = h;

		return h.box
			.style({
				flexDirection: "column",
				flexGrow: grows(props),
				minHeight: 0,
			})
			.children(
				BandRegion(h, props),
				h.box
					.style({ flexDirection: "row", flexGrow: grows(props), minHeight: 0 })
					.children(
						h.box
							.style({ flexDirection: "column", flexGrow: 1, minWidth: 0 })
							.children(
								MapRegion(h, props),
								StageRegion(h, props),
								FeedRow(h, props)
							),
						PrepRegion(h, props),
						GuideRegion(h, props)
					)
			);
	},
});
