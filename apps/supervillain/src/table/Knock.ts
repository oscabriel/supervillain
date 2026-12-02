import { Command, Component, Subscription, UiSchema } from "@effect/ui";
import { OpenTui, OpenTuiSubscription } from "@effect/ui-opentui";
import { Effect, Predicate, Schema, Stream } from "effect";

import {
	backspace,
	clearToStart,
	deleteForward,
	deleteWordBack,
	emptyLine,
	insert,
	keyAction,
	moveEnd,
	moveHome,
	moveLeft,
	moveRight,
	NAME_PROMPT,
	submitLine,
} from "./input.ts";
import type { KeyLike, LineState } from "./input.ts";
import { InputLine } from "./InputLine.ts";
import { KnockViewSchema, LineStateSchema, opaque } from "./schemas.ts";
import { onKeyPress, onTerminalSize } from "./terminal.ts";
import type { TerminalSize } from "./terminal.ts";
import { color, textStyle } from "./theme.ts";
import type { KnockStatus, KnockView } from "./view.ts";

const EDITS = new Map<string, (s: LineState) => LineState>([
	["backspace", backspace],
	["delete", deleteForward],
	["deleteWord", deleteWordBack],
	["clearToStart", clearToStart],
	["left", moveLeft],
	["right", moveRight],
	["home", moveHome],
	["end", moveEnd],
]);

const LEAVES: ReadonlySet<string> = new Set(["leave", "eof", "escape"]);

const NOT_THROUGH = "That didn't go through; try again.";

export const KNOCK_INTRO =
	"This table lets players in by knocking. Pick the name the table should call you, and the GM decides.";

export const INVITE_INTRO =
	"You have an invite to this table. Pick the name the table should call you, and you sit straight down.";

export const waitingText = (name: string, me: string): string =>
	`Knocking as ${name} (key ${me})… the GM sees you at the top of their screen. Ctrl+C leaves.`;

const isKnockStatus = (u: unknown): u is KnockStatus =>
	Predicate.isObject(u) && "kind" in u;

const KnockStatusSchema = opaque("KnockStatus", isKnockStatus);

const KeySchema = Schema.Struct({
	name: Schema.String,
	ctrl: Schema.Boolean,
	meta: Schema.Boolean,
	shift: Schema.Boolean,
	sequence: Schema.String,
	baseCode: Schema.optional(Schema.Finite),
});

const SizeSchema = Schema.Struct({
	width: Schema.Finite,
	height: Schema.Finite,
});

export const KnockProps = Schema.Struct({
	view: KnockViewSchema,
	initialSize: Schema.optionalKey(SizeSchema),
});

const KnockModel = Schema.Struct({
	status: KnockStatusSchema,
	line: LineStateSchema,
	said: Schema.UndefinedOr(Schema.String),
	sending: Schema.Boolean,
	width: Schema.Finite,
});

type KnockModel = typeof KnockModel.Type;

export const KnockMessage = UiSchema.TaggedEnum({
	ChangedStatus: { status: KnockStatusSchema },
	ResizedTerminal: { width: Schema.Finite, height: Schema.Finite },
	PressedKey: { key: KeySchema },
	Pasted: { text: Schema.String },
	CompletedKnock: {
		refusal: Schema.UndefinedOr(Schema.String),
		state: LineStateSchema,
	},
});

type KnockMessage = typeof KnockMessage.Type;

export const KnockAtDoor = Command.make(
	"table/KnockAtDoor",
	{
		args: {
			view: KnockViewSchema,
			name: Schema.String,
			state: LineStateSchema,
		},
	},
	({ view, name, state }) =>
		Effect.tryPromise({
			try: async () => await view.knock(name),
			catch: () => NOT_THROUGH,
		}).pipe(
			Effect.match({
				onSuccess: (refusal) => KnockMessage.CompletedKnock({ refusal, state }),
				onFailure: (refusal) => KnockMessage.CompletedKnock({ refusal, state }),
			})
		)
);

export const LeaveDoor = Command.make(
	"table/LeaveDoor",
	{ args: { view: KnockViewSchema } },
	({ view }) =>
		Effect.sync(() => {
			view.leave();

			return Component.noop;
		})
);

const naming = (status: KnockStatus) =>
	status.kind === "naming" ? status : undefined;

const keyPrevented = (key: KeyLike): boolean => keyAction(key).kind !== "none";

const KnockDef = OpenTui.component({
	name: "Knock",
	props: KnockProps,
	model: KnockModel,
	message: KnockMessage,
});

type H = OpenTui.H<KnockMessage>;

const Body = (h: H, model: KnockModel, view: KnockView) => {
	const { status } = model;

	if (status.kind === "naming") {
		const said = model.said ?? status.said ?? "";

		return h.box
			.style({
				flexDirection: "column",
				width: Math.max(20, model.width - 4),
			})
			.children(
				h.text
					.style({ fg: color.text })
					.children(status.invited ? INVITE_INTRO : KNOCK_INTRO),
				h.text.style({ fg: color.dim }).children(`Your key: ${view.me}`),
				h.text.style({ fg: color.notice }).children(said === "" ? " " : said)
			);
	}

	if (status.kind === "waiting") {
		return h.text
			.style({ fg: color.gm })
			.children(`⚑ ${waitingText(status.name, view.me)}`);
	}

	return h.text.style({ fg: color.notice }).children(status.text);
};

export const Knock = KnockDef.make({
	init: ($) => ({
		status: $.props.view.initial,
		line: emptyLine,
		said: undefined,
		sending: false,
		width: ($.props.initialSize ?? { width: 80 }).width,
	}),
	update: {
		ChangedStatus: ($, { status }) => $.evolve({ status }),
		ResizedTerminal: ($, { width }) => $.evolve({ width }),
		PressedKey: ($, { key }) => {
			const action = keyAction(key);

			if (action.kind === "none") {
				return $.model;
			}

			if (LEAVES.has(action.kind)) {
				return $.run(LeaveDoor.make({ view: $.props.view }));
			}

			if (naming($.model.status) === undefined) {
				return $.model;
			}

			if (action.kind === "insert") {
				return $.evolve({ line: (s) => insert(s, action.text) });
			}

			if (action.kind === "submit") {
				const { line: typed, state } = submitLine($.model.line);

				if (typed === undefined || $.model.sending) {
					return $.model;
				}

				return $.evolve({ sending: true }).run(
					KnockAtDoor.make({ view: $.props.view, name: typed, state })
				);
			}

			const edit = EDITS.get(action.kind);

			return edit === undefined ? $.model : $.evolve({ line: edit });
		},
		Pasted: ($, { text }) =>
			naming($.model.status) === undefined
				? $.model
				: $.evolve({ line: (s) => insert(s, text) }),
		CompletedKnock: ($, { refusal, state }) =>
			refusal === undefined
				? $.evolve({ sending: false, line: state, said: undefined })
				: $.evolve({ sending: false, said: refusal }),
	},
	subscriptions: ({ props }) => [
		OpenTuiSubscription.onPaste(({ text }) => KnockMessage.Pasted({ text }), {
			preventDefault: true,
		}),
		onKeyPress((key) => KnockMessage.PressedKey({ key }), {
			preventDefault: keyPrevented,
		}),
		onTerminalSize(({ width, height }: TerminalSize) =>
			KnockMessage.ResizedTerminal({ width, height })
		),
		Subscription.make(
			"statuses",
			props.view.statuses.pipe(
				Stream.map((status) => KnockMessage.ChangedStatus({ status }))
			)
		),
	],
	view: (h, model) => {
		const { view } = h.props;

		return h.box
			.style({ flexDirection: "column", width: "100%", height: "100%" })
			.children(
				h.box
					.style({ height: 1, flexShrink: 0, paddingLeft: 1, paddingRight: 1 })
					.children(
						h.text
							.style({ wrapMode: "none", truncate: true })
							.children(
								h.span
									.style(textStyle({ fg: color.brand, bold: true }))
									.children("supervillain"),
								h.span.style(textStyle({ fg: color.dim })).children(" · "),
								h.span
									.style(textStyle({ fg: color.bright, bold: true }))
									.children(view.room),
								h.span
									.style(textStyle({ fg: color.dim }))
									.children(" · at the door")
							)
					),
				h.box
					.style({
						flexDirection: "column",
						flexGrow: 1,
						paddingLeft: 2,
						paddingRight: 2,
						paddingTop: 1,
					})
					.children(Body(h, model, view)),
				InputLine(h, {
					prompt: naming(model.status) === undefined ? "  " : `${NAME_PROMPT} `,
					line: model.line,
					width: model.width,
					placeholder: false,
				})
			);
	},
});
