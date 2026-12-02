import { Command, Component, Subscription, UiSchema } from "@effect/ui";
import {
	OpenTui,
	OpenTuiCommand,
	OpenTuiSubscription,
} from "@effect/ui-opentui";
import {
	Cause,
	Effect,
	Match,
	Option,
	Predicate,
	Schema,
	Stream,
} from "effect";

import {
	available,
	decideKnock,
	DEFAULT_SIZE,
	disarm,
	focus,
	guideOpen,
	heightsOf,
	hintOf,
	initialState,
	keysOf,
	knocking,
	menu,
	menuLines,
	mode,
	mouseSet,
	multiline,
	nothingShown,
	paneOpen,
	partyShown,
	pasted,
	pickItem,
	pictures,
	prepView,
	pressed,
	problemAlert,
	reachLabel,
	reconcile,
	reloaded,
	REPLY_HIDDEN,
	REPLY_TITLE,
	requested,
	rowFills,
	scrollTarget,
	shownMap,
	shownStage,
	shows,
	sideColumns,
	small,
	snapshotChanged,
	submitted,
	toggle,
	Turn,
} from "./appState.ts";
import type { AppState, TableOrder, Then } from "./appState.ts";
import { hanging } from "./hanging.ts";
import { Header } from "./Header.ts";
import { HintRow } from "./HintRow.ts";
import { keyAction, NAME_PROMPT } from "./input.ts";
import type { KeyLike } from "./input.ts";
import { InputLine } from "./InputLine.ts";
import { KnockBanner } from "./KnockBanner.ts";
import { boxClickAt, isLeftButton, wheel } from "./mouse.ts";
import { marked, panelMark } from "./panels.ts";
import {
	Boxed,
	CellPixelsSchema,
	opaque,
	PanelSchema,
	RectSchema,
	said,
	TableSnapshotSchema,
	TableViewSchema,
} from "./schemas.ts";
import { PaneRequestSchema, TablePanes } from "./TablePanes.ts";
import type { Scrolled } from "./TablePanes.ts";
import {
	onCapabilities,
	onCellPixels,
	onKeyPress,
	onTerminalSize,
	scrollByViewport,
	SetMouse,
	SetMousePointer,
	TableTerminalCommands,
} from "./terminal.ts";
import { color, textStyle } from "./theme.ts";
import type { TableView } from "./view.ts";

const PAGE = 0.8;

const isAppState = (u: unknown): u is AppState =>
	Predicate.isObject(u) && "snapshot" in u && "line" in u && "panels" in u;

const isThen = (u: unknown): u is Then => Predicate.isObject(u) && "kind" in u;

const AppModel = opaque("AppState", isAppState);

const ThenSchema = opaque("Then", isThen);

const SizeSchema = Schema.Struct({
	width: Schema.Finite,
	height: Schema.Finite,
});

const KeyLikeSchema = Schema.Struct({
	name: Schema.String,
	ctrl: Schema.Boolean,
	meta: Schema.Boolean,
	shift: Schema.Boolean,
	sequence: Schema.String,
	baseCode: Schema.optional(Schema.Finite),
});

export const AppProps = Schema.Struct({
	view: TableViewSchema,
	initialSize: Schema.optionalKey(SizeSchema),
});

export type AppProps = typeof AppProps.Type;

export const AppMessage = UiSchema.TaggedEnum({
	ChangedSnapshot: { snapshot: TableSnapshotSchema },
	ResizedTerminal: { width: Schema.Finite, height: Schema.Finite },
	ChangedCapabilities: { picturesShown: Schema.Boolean },
	ChangedCellPixels: { cellPixels: CellPixelsSchema },
	PressedKey: { key: KeyLikeSchema },
	Pasted: { text: Schema.String },
	ClickedTable: {},
	ScrolledTable: {},
	ClickedReply: { x: Schema.Finite, y: Schema.Finite },
	CompletedMeasureReply: {
		rect: Schema.UndefinedOr(RectSchema),
		x: Schema.Finite,
		y: Schema.Finite,
	},
	PickedMenuItem: { index: Schema.Finite },
	DecidedKnock: {
		actor: Schema.String,
		verdict: Schema.Literals(["admit", "deny"]),
	},
	ShowedPanel: { panel: PanelSchema },
	RequestedPanes: { request: PaneRequestSchema },
	FailedPanes: { reason: Schema.String },
	CompletedSubmitLine: {
		answer: Schema.UndefinedOr(Schema.String),
		failed: Schema.Boolean,
		after: ThenSchema,
	},
	CompletedSetMouse: {
		enabled: Schema.Boolean,
		failure: Schema.UndefinedOr(Schema.String),
	},
	CompletedReloadPrep: {
		problem: Schema.UndefinedOr(Schema.String),
		failed: Schema.Boolean,
	},
	FailedSetBots: { reason: Schema.String },
});

export type AppMessage = typeof AppMessage.Type;

export const SubmitLine = Command.make(
	"table/SubmitLine",
	{
		args: { view: TableViewSchema, line: Schema.String, after: ThenSchema },
		mode: "queue",
	},
	({ view, line, after }) =>
		Effect.tryPromise({
			try: async () => await view.submit(line),
			catch: said,
		}).pipe(
			Effect.match({
				onSuccess: (answer) =>
					AppMessage.CompletedSubmitLine({ answer, failed: false, after }),
				onFailure: (reason) =>
					AppMessage.CompletedSubmitLine({
						answer: reason,
						failed: true,
						after,
					}),
			})
		)
);

export const LeaveTable = Command.make(
	"table/LeaveTable",
	{ args: { view: TableViewSchema } },
	({ view }) =>
		Effect.sync(() => {
			view.leave();

			return Component.noop;
		})
);

export const ReloadPrep = Command.make(
	"table/ReloadPrep",
	{ args: { view: TableViewSchema } },
	({ view }) =>
		Effect.tryPromise({
			try: async () => await view.reloadPrep(),
			catch: said,
		}).pipe(
			Effect.match({
				onSuccess: (problem) =>
					AppMessage.CompletedReloadPrep({ problem, failed: false }),
				onFailure: (problem) =>
					AppMessage.CompletedReloadPrep({ problem, failed: true }),
			})
		)
);

export const SetBots = Command.make(
	"table/SetBots",
	{ args: { view: TableViewSchema, on: Schema.Boolean } },
	({ view, on }) =>
		Effect.tryPromise({
			try: async () => {
				await view.setBots(on);
			},
			catch: said,
		}).pipe(
			Effect.match({
				onSuccess: () => Component.noop,
				onFailure: (reason) => AppMessage.FailedSetBots({ reason }),
			})
		)
);

export const LogDrawFailure = Command.make(
	"table/LogDrawFailure",
	{ args: { me: Schema.String, reason: Schema.String } },
	({ me, reason }) =>
		Effect.logError(`seat ${me}: couldn't draw the table (${reason})`).pipe(
			Effect.as(Component.noop)
		)
);

const REPLY_BOX = OpenTui.ref("reply", "box");

const REPLY_SCROLL = OpenTui.ref("replyScroll", "scrollbox");

const replyTitle = (): string => marked(REPLY_TITLE, panelMark("reply"));

const commandOf = (view: TableView, order: TableOrder) =>
	Match.value(order).pipe(
		Match.discriminatorsExhaustive("kind")({
			submit: ({ line, after }) => SubmitLine.make({ view, line, after }),
			leave: () => LeaveTable.make({ view }),
			reloadPrep: () => ReloadPrep.make({ view }),
			setBots: ({ on }) => SetBots.make({ view, on }),
			setMouse: ({ enabled }) =>
				SetMouse.make({ enabled }).pipe(
					Command.map((failure) =>
						AppMessage.CompletedSetMouse({ enabled, failure })
					)
				),
			pointer: ({ pointer }) => SetMousePointer.make({ pointer }),
			scrollReply: ({ direction }) =>
				scrollByViewport(REPLY_SCROLL, direction * PAGE),
			measureReply: ({ x, y }) =>
				OpenTuiCommand.measure(REPLY_BOX, (rect) =>
					AppMessage.CompletedMeasureReply({
						rect: Option.getOrUndefined(rect),
						x,
						y,
					})
				),
			logFailure: ({ reason }) => LogDrawFailure.make({ me: view.me, reason }),
		})
	);

const AppDef = OpenTui.component({
	name: "App",
	props: AppProps,
	model: AppModel,
	message: AppMessage,
});

type H = OpenTui.H<AppMessage>;

const turnOf =
	<P extends ReadonlyArray<unknown>>(f: (t: Turn, ...args: P) => void) =>
	(model: AppState, view: TableView, ...args: P): Turn => {
		const t = new Turn(model, view);
		f(t, ...args);
		reconcile(t, model);

		return t;
	};

const resized = turnOf((t, width: number, height: number) => {
	t.set({ width, height });
});

const picturesChanged = turnOf((t, picturesShown: boolean) => {
	t.set({ picturesShown });
});

const cellPixelsChanged = turnOf((t, cellPixels: AppState["cellPixels"]) => {
	t.set({ cellPixels });
});

const step = (model: AppState, view: TableView, message: AppMessage): Turn =>
	Match.value(message).pipe(
		Match.tagsExhaustive({
			ChangedSnapshot: ({ snapshot }) =>
				turnOf(snapshotChanged)(model, view, snapshot),
			ResizedTerminal: ({ width, height }) =>
				resized(model, view, width, height),
			ChangedCapabilities: ({ picturesShown }) =>
				picturesChanged(model, view, picturesShown),
			ChangedCellPixels: ({ cellPixels }) =>
				cellPixelsChanged(model, view, cellPixels),
			PressedKey: ({ key }) => turnOf(pressed)(model, view, key),
			Pasted: ({ text }) => turnOf(pasted)(model, view, text),
			ClickedTable: () => turnOf(disarm)(model, view),
			ScrolledTable: () => turnOf(disarm)(model, view),
			ClickedReply: ({ x, y }) =>
				turnOf((t) => {
					disarm(t);
					t.order({ kind: "measureReply", x, y });
				})(model, view),
			CompletedMeasureReply: ({ rect, x, y }) =>
				turnOf((t) => {
					if (
						rect !== undefined &&
						boxClickAt(rect, replyTitle(), x, y)?.kind === "title"
					) {
						toggle(t, "reply");
					}
				})(model, view),
			PickedMenuItem: ({ index }) =>
				turnOf((t) => {
					disarm(t);
					pickItem(t, menu(t.model, t.view)?.items[index]);
				})(model, view),
			DecidedKnock: ({ actor, verdict }) =>
				turnOf((t) => {
					disarm(t);
					decideKnock(t, { actor }, verdict);
				})(model, view),
			ShowedPanel: ({ panel }) =>
				turnOf((t) => {
					disarm(t);
					toggle(t, panel);
				})(model, view),
			RequestedPanes: ({ request }) =>
				turnOf((t) => {
					disarm(t);
					requested(t, request);
				})(model, view),
			FailedPanes: ({ reason }) =>
				turnOf((t) => {
					t.set({ panesFailed: true });
					t.order({ kind: "logFailure", reason });
				})(model, view),
			CompletedSubmitLine: ({ answer, failed, after }) =>
				turnOf(submitted)(model, view, answer, failed, after),
			CompletedSetMouse: ({ enabled, failure }) =>
				turnOf(mouseSet)(model, view, enabled, failure),
			CompletedReloadPrep: ({ problem, failed }) =>
				turnOf(reloaded)(model, view, problem, failed),
			FailedSetBots: ({ reason }) =>
				turnOf((t) => {
					t.set({ notice: reason });
				})(model, view),
		})
	);

const undrawnText = (reason: string): string =>
	`this seat couldn't draw the table (${reason}) · it tries again at the next change`;

const Undrawn = (h: H, reason: string) =>
	h.box
		.key("undrawn")
		.style({ flexGrow: 1, paddingLeft: 1, paddingRight: 1 })
		.children(
			h.text
				.style({ fg: color.notice, wrapMode: "none" })
				.children(undrawnText(reason))
		);

const failedReason = (failure: { readonly cause: Cause.Cause<unknown> }) =>
	said(Cause.squash(failure.cause));

const guardedStep = (
	model: AppState,
	view: TableView,
	message: AppMessage
): Turn => {
	try {
		return step(model, view, message);
	} catch (error) {
		const t = new Turn(model, view);

		if (Predicate.isTagged(message, "ChangedSnapshot")) {
			t.set({ snapshot: message.snapshot });
		}

		t.set({ panesFailed: true });
		t.order({ kind: "logFailure", reason: said(error) });

		return t;
	}
};

const probed = (t: Turn, view: TableView, message: AppMessage): Turn => {
	if (!Predicate.isTagged(message, "ChangedSnapshot") || t.model.panesFailed) {
		return t;
	}

	try {
		derive(t.model, view);

		return t;
	} catch (error) {
		t.set({ panesFailed: true });
		t.order({ kind: "logFailure", reason: said(error) });

		return t;
	}
};

const ReplyPane = (h: H, text: string, height: number) =>
	h.box
		.key("reply")
		.ref(REPLY_BOX)
		.on("mousedown", (event) =>
			isLeftButton(event)
				? AppMessage.ClickedReply({ x: event.x, y: event.y })
				: AppMessage.ClickedTable()
		)
		.style({
			border: true,
			borderColor: color.notice,
			height,
			flexShrink: 0,
		})
		.title(replyTitle())
		.children(
			h.scrollbox
				.ref(REPLY_SCROLL)
				.style({ scrollAcceleration: wheel, flexGrow: 1, paddingLeft: 1 })
				.children(
					hanging(text).map((row, i) =>
						h.box
							.key(String(i))
							.style({ flexDirection: "row", flexShrink: 0 })
							.children(
								row.lead !== "" &&
									h.text
										.style({ fg: color.text, flexShrink: 0, wrapMode: "none" })
										.children(row.lead),
								h.text
									.style({
										fg: color.text,
										flexGrow: 1,
										flexShrink: 1,
										minWidth: 0,
									})
									.children(row.rest === "" ? " " : row.rest)
							)
					)
				)
		);

const NoticeRegion = (h: H, m: AppState, paneHeight: number) => {
	const text = m.notice;

	if (text === undefined) {
		return false;
	}

	if (paneOpen(m)) {
		return ReplyPane(h, text, paneHeight);
	}

	return h.box
		.style({ flexShrink: 0, paddingLeft: 1, paddingRight: 1 })
		.children(
			h.text
				.style({ fg: color.notice })
				.children(`› ${multiline(m) ? REPLY_HIDDEN : text}`)
		);
};

const MenuRows = (h: H, rows: ReturnType<typeof menuLines>) =>
	rows.map((row, r) =>
		h.box
			.key(`menu:${r}`)
			.style({
				height: 1,
				flexShrink: 0,
				paddingLeft: 1,
				paddingRight: 1,
				flexDirection: "row",
			})
			.children(
				row.map((piece, i) => {
					const index = piece.item;

					if (index === undefined) {
						return h.text
							.key(String(i))
							.style({ fg: color.bright, wrapMode: "none", flexShrink: 0 })
							.children(piece.text);
					}

					return h.text
						.key(String(i))
						.style({ wrapMode: "none", flexShrink: 0, selectable: false })
						.on("mousedown", (event) =>
							isLeftButton(event)
								? AppMessage.PickedMenuItem({ index })
								: AppMessage.ClickedTable()
						)
						.children(
							h.span
								.style(textStyle({ fg: color.cursorFg, bg: color.cursorBg }))
								.children(piece.text)
						);
				})
			)
	);

const panesScrolled = (m: AppState, view: TableView): Scrolled | undefined => {
	const target = scrollTarget(m, view);

	return target === "reply" ? undefined : target;
};

const derive = (m: AppState, tableView: TableView) => {
	const heights = heightsOf(m, tableView);
	const columns = sideColumns(m, tableView);
	const fills = rowFills(m, tableView, heights.map);
	const shown = shows(m, tableView, heights.map);
	const { snapshot } = m;
	const lineMode = mode(m, tableView);

	return {
		heights,
		columns,
		fills,
		shown,
		alert: snapshot.alert ?? problemAlert(snapshot.contentProblems),
		knocks: knocking(m),
		menu: menuLines(m, tableView),
		hint: hintOf(m, tableView, shown),
		lead: reachLabel(m, tableView),
		prompt: lineMode === "name" ? `${NAME_PROMPT} ` : "> ",
		placeholder: lineMode === "chat",
		panes: {
			view: new Boxed(tableView),
			snapshot: new Boxed(snapshot),
			panels: m.panels,
			width: m.width,
			sideColumns: columns,
			bandHeight: heights.band,
			mapHeight: heights.map,
			showBand: !small(m) && m.panels.band,
			showParty: partyShown(m, tableView) !== undefined,
			heroesWhole: paneOpen(m),
			showMap: shownMap(m, tableView) !== undefined,
			pictures: pictures(m),
			picturesShown: m.picturesShown,
			cellPixels: m.cellPixels,
			focus: focus(m),
			showStage: shownStage(m, tableView) !== undefined,
			codex: m.codex,
			rowFills: fills,
			nothingShown: nothingShown(m, tableView, heights.map),
			available: available(m, tableView),
			keys: keysOf(tableView),
			showDebug: m.showDebug,
			showPrep: prepView(m, tableView) !== undefined,
			armed: m.armed,
			mapsOpen: m.mapsOpen,
			showGuide: guideOpen(m, tableView),
			guideTab: m.guideTab,
			guideMarks: m.guideMarks,
			scrolled: panesScrolled(m, tableView),
		},
	};
};

const view = (h: H, m: AppState, props: AppProps) => {
	const tableView = props.view;
	const d = derive(m, tableView);

	return h.box
		.style({ flexDirection: "column", width: "100%", height: "100%" })
		.on("mousedown", AppMessage.ClickedTable())
		.on("mousescroll", AppMessage.ScrolledTable())
		.children(
			h.box
				.style({
					flexDirection: "column",
					flexGrow: 1,
					flexBasis: 0,
					minHeight: 0,
					overflow: "hidden",
				})
				.children(
					Header(h, {
						room: tableView.room,
						me: tableView.me,
						present: m.snapshot.present,
						alert: d.alert,
						width: m.width,
					}).key("header"),
					KnockBanner(h, {
						knocks: d.knocks,
						onDecide: (knock, verdict) =>
							AppMessage.DecidedKnock({ actor: knock.actor, verdict }),
						onTouch: () => AppMessage.ClickedTable(),
					}),
					TablePanes(h, {
						key: `panes:${m.paneRevision}`,
						props: d.panes,
						onEmit: {
							Requested: ({ request }) =>
								AppMessage.RequestedPanes({ request }),
							Clicked: () => AppMessage.ClickedTable(),
						},
						onFailure: (failure) =>
							AppMessage.FailedPanes({ reason: failedReason(failure) }),
						fallback: (failure) => Undrawn(h, failedReason(failure)),
					}),
					NoticeRegion(h, m, d.heights.pane),
					!d.fills &&
						d.columns === 0 &&
						h.box.key("spacer").style({ flexGrow: 1, minHeight: 0 }),
					...MenuRows(h, d.menu)
				),
			HintRow(h, {
				hint: d.hint,
				completion: m.line.completion,
				lead: d.lead,
				shows: d.shown,
				onShow: (panel) => AppMessage.ShowedPanel({ panel }),
				onTouch: () => AppMessage.ClickedTable(),
			}),
			InputLine(h, {
				prompt: d.prompt,
				line: m.line,
				width: m.width,
				placeholder: d.placeholder,
			})
		);
};

const keyPrevented = (key: KeyLike): boolean => keyAction(key).kind !== "none";

const guardedView = (h: H, m: AppState, props: AppProps) => {
	try {
		return view(h, m, props);
	} catch (error) {
		return h.box
			.style({ flexDirection: "column", width: "100%", height: "100%" })
			.children(
				Undrawn(h, said(error)),
				InputLine(h, {
					prompt: "> ",
					line: m.line,
					width: m.width,
					placeholder: false,
				})
			);
	}
};

export const AppNoDeps = AppDef.make({
	init: ($) => initialState($.props.view, $.props.initialSize ?? DEFAULT_SIZE),
	update: ($, message) => {
		const t = probed(
			guardedStep($.model, $.props.view, message),
			$.props.view,
			message
		);

		return $.set(t.model).run(
			...t.orders.map((order) => commandOf($.props.view, order))
		);
	},
	subscriptions: ({ props }) => [
		OpenTuiSubscription.onPaste(({ text }) => AppMessage.Pasted({ text }), {
			preventDefault: true,
		}),
		onKeyPress((key) => AppMessage.PressedKey({ key }), {
			preventDefault: keyPrevented,
		}),
		onTerminalSize(({ width, height }) =>
			AppMessage.ResizedTerminal({ width, height })
		),
		onCapabilities((picturesShown) =>
			AppMessage.ChangedCapabilities({ picturesShown })
		),
		onCellPixels((cellPixels) => AppMessage.ChangedCellPixels({ cellPixels })),
		Subscription.make(
			"snapshots",
			props.view.snapshots.pipe(
				Stream.map((snapshot) => AppMessage.ChangedSnapshot({ snapshot }))
			)
		),
	],
	view: (h, model) => guardedView(h, model, h.props),
});

export const App = AppNoDeps.pipe(Component.provide(TableTerminalCommands));
