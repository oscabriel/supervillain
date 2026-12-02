import { Subscription, UiSchema } from "@effect/ui";
import { OpenTui } from "@effect/ui-opentui";
import { Schema, Stream } from "effect";

import { App } from "./App.ts";
import { Knock } from "./Knock.ts";
import { KnockViewSchema, TableViewSchema } from "./schemas.ts";
import { onTerminalSize } from "./terminal.ts";

const SizeSchema = Schema.Struct({
	width: Schema.Finite,
	height: Schema.Finite,
});

export const DoorwayProps = Schema.Struct({
	knock: KnockViewSchema,
	initialSize: Schema.optionalKey(SizeSchema),
});

const DoorwayModel = Schema.Struct({
	table: Schema.UndefinedOr(TableViewSchema),
	size: SizeSchema,
});

export const DoorwayMessage = UiSchema.TaggedEnum({
	Admitted: { table: TableViewSchema },
	ResizedTerminal: { width: Schema.Finite, height: Schema.Finite },
});

export const Doorway = OpenTui.component({
	name: "Doorway",
	props: DoorwayProps,
	model: DoorwayModel,
	message: DoorwayMessage,
}).make({
	init: ($) => ({
		table: undefined,
		size: $.props.initialSize ?? { width: 80, height: 24 },
	}),
	update: {
		Admitted: ($, { table }) => $.evolve({ table }),
		ResizedTerminal: ($, { width, height }) =>
			$.evolve({ size: { width, height } }),
	},
	subscriptions: ({ model, props }) => [
		onTerminalSize(({ width, height }) =>
			DoorwayMessage.ResizedTerminal({ width, height })
		),
		model.table === undefined &&
			Subscription.make(
				"admitted",
				props.knock.admitted.pipe(
					Stream.take(1),
					Stream.map((table) => DoorwayMessage.Admitted({ table }))
				)
			),
	],
	view: (h, model) =>
		model.table === undefined
			? Knock(h, {
					props: { view: h.props.knock, initialSize: model.size },
				})
			: App(h, { props: { view: model.table, initialSize: model.size } }),
});
