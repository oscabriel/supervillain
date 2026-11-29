import {
	CARD_KINDS,
	MapGridSchema,
	ProseSchema,
	TRACKER_KINDS,
} from "@supervillain/domain";
import type {
	CombatView,
	FeedLine,
	MapView,
	PartyMember,
	PrepItem,
	PrepSection,
	PrepView,
	Prose,
	RulesetName,
	StageView,
	TokenAction,
} from "@supervillain/domain";
import { Effect, Schema } from "effect";

import { RulesetNameSchema } from "./content.ts";

export const SeatRoleSchema = Schema.Literals(["gm", "player"]);

export type SeatRole = typeof SeatRoleSchema.Type;

export const FeedLineSchema = Schema.Struct({
	seq: Schema.Int,
	who: Schema.String,
	kind: Schema.String,
	text: Schema.String,
	gm: Schema.Boolean,
});

export const SeatPresentSchema = Schema.Struct({
	actor: Schema.String,
	label: Schema.String,
	gm: Schema.Boolean,
});

export type SeatPresent = typeof SeatPresentSchema.Type;

export const SeatKnockSchema = Schema.Struct({
	actor: Schema.String,
	name: Schema.String,
	short: Schema.String,
});

export type SeatKnock = typeof SeatKnockSchema.Type;

const PartyHealthSchema = Schema.Struct({
	label: Schema.String,
	value: Schema.Finite,
	max: Schema.Finite,
});

export const PartyMemberSchema = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	player: Schema.optionalKey(Schema.String),
	mine: Schema.Boolean,
	free: Schema.Boolean,
	down: Schema.Boolean,
	health: Schema.optionalKey(PartyHealthSchema),
	summary: Schema.String,
	tags: Schema.Array(Schema.String),
});

const CombatantActionsSchema = Schema.Struct({
	left: Schema.Finite,
	max: Schema.Finite,
	reaction: Schema.Boolean,
});

const CombatantSchema = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	side: Schema.Literals(["heroes", "director"]),
	stamina: Schema.Finite,
	max: Schema.Finite,
	temp: Schema.Finite,
	count: Schema.optional(Schema.Finite),
	health: Schema.optional(Schema.Literals(["winded", "dying", "dead"])),
	deadAt: Schema.optionalKey(Schema.Finite),
	conditions: Schema.Array(Schema.String),
	resource: Schema.optionalKey(Schema.String),
	recoveries: Schema.optionalKey(
		Schema.Struct({ left: Schema.Finite, max: Schema.Finite })
	),
	surges: Schema.optionalKey(Schema.Finite),
	acted: Schema.Boolean,
	acting: Schema.Boolean,
	mine: Schema.Boolean,
	free: Schema.optionalKey(Schema.Boolean),
	mark: Schema.optionalKey(Schema.String),
	turnActions: Schema.optionalKey(Schema.String),
	actions: Schema.optionalKey(CombatantActionsSchema),
	penalty: Schema.optionalKey(Schema.String),
});

export const CombatViewSchema = Schema.Struct({
	round: Schema.Finite,
	active: Schema.Boolean,
	next: Schema.optional(Schema.Literals(["heroes", "director"])),
	malice: Schema.Finite,
	heroTokens: Schema.Finite,
	victories: Schema.optionalKey(Schema.Finite),
	title: Schema.optionalKey(Schema.String),
	meterLabel: Schema.optionalKey(Schema.String),
	combatants: Schema.Array(CombatantSchema),
});

const FootprintSchema = Schema.Literals([1, 2, 3, 4]);

const MapTokenSchema = Schema.Struct({
	id: Schema.String,
	mark: Schema.String,
	name: Schema.String,
	x: Schema.Finite,
	y: Schema.Finite,
	side: Schema.Literals(["heroes", "director"]),
	figure: Schema.optionalKey(Schema.String),
	footprint: Schema.optionalKey(FootprintSchema),
	tiny: Schema.optionalKey(Schema.Boolean),
	mine: Schema.Boolean,
	acting: Schema.Boolean,
	dead: Schema.Boolean,
});

export const MapViewSchema = Schema.Struct({
	name: Schema.String,
	width: Schema.Finite,
	height: Schema.Finite,
	terrain: Schema.Array(Schema.String),
	dressing: Schema.optionalKey(Schema.Array(Schema.String)),
	tokens: Schema.Array(MapTokenSchema),
	reach: Schema.Array(Schema.Struct({ x: Schema.Finite, y: Schema.Finite })),
	reachLabel: Schema.optionalKey(Schema.String),
});

const TierSchema = Schema.Literals(["revealed", "on-table"]);

const StageCardViewSchema = Schema.Struct({
	key: Schema.String,
	kind: Schema.Literals(CARD_KINDS),
	title: Schema.String,
	subtitle: Schema.optionalKey(Schema.String),
	readAloud: Schema.optionalKey(ProseSchema),
	body: ProseSchema,
	art: Schema.optionalKey(Schema.Array(Schema.String)),
	map: Schema.optional(MapGridSchema),
	tags: Schema.Array(Schema.String),
	tier: TierSchema,
	since: Schema.Finite,
});

const CodexEntrySchema = Schema.Struct({
	key: Schema.String,
	kind: Schema.Literals(CARD_KINDS),
	title: Schema.String,
	subtitle: Schema.optionalKey(Schema.String),
	tier: TierSchema,
	card: StageCardViewSchema,
});

const TrackerViewSchema = Schema.Struct({
	id: Schema.String,
	label: Schema.String,
	kind: Schema.Literals(TRACKER_KINDS),
	value: Schema.Finite,
	max: Schema.optionalKey(Schema.Finite),
	hidden: Schema.Boolean,
});

const RecapSchema = Schema.Struct({
	seq: Schema.Finite,
	text: Schema.String,
});

export const StageViewSchema = Schema.Struct({
	mode: Schema.Literals(["campaign", "encounter"]),
	override: Schema.Boolean,
	combat: Schema.Boolean,
	scene: Schema.optionalKey(StageCardViewSchema),
	pinned: Schema.Array(StageCardViewSchema),
	codex: Schema.Array(CodexEntrySchema),
	trackers: Schema.Array(TrackerViewSchema),
	recap: Schema.Array(RecapSchema),
	party: Schema.Array(PartyMemberSchema),
});

const PrepFigureSchema = Schema.Struct({
	id: Schema.String,
	side: Schema.Literals(["heroes", "director"]),
});

export const PrepItemSchema = Schema.Struct({
	kind: Schema.Literals(["send", "fill", "count"]),
	label: Schema.String,
	line: Schema.String,
	note: Schema.optionalKey(Schema.String),
	max: Schema.optionalKey(Schema.Finite),
	figure: Schema.optionalKey(PrepFigureSchema),
	lines: Schema.optionalKey(Schema.Array(Schema.String)),
});

export const PrepSectionSchema = Schema.Struct({
	title: Schema.String,
	items: Schema.Array(PrepItemSchema),
	note: Schema.optionalKey(Schema.String),
	all: Schema.optionalKey(Schema.Array(Schema.String)),
});

const PrepTokenSchema = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	figure: PrepFigureSchema,
});

const PrepStepSchema = Schema.Struct({
	label: Schema.String,
	done: Schema.Boolean,
});

const PrepMapsSchema = Schema.Struct({
	loaded: Schema.optionalKey(
		Schema.Struct({
			name: Schema.String,
			again: Schema.optionalKey(Schema.String),
		})
	),
	items: Schema.Array(PrepItemSchema),
});

export const PrepViewSchema = Schema.Struct({
	steps: Schema.Array(PrepStepSchema),
	maps: PrepMapsSchema,
	place: Schema.Array(PrepTokenSchema),
	sections: Schema.Array(PrepSectionSchema),
	start: Schema.Union([
		Schema.Struct({ line: Schema.String }),
		Schema.Struct({ note: Schema.String }),
	]),
});

export const TokenActionSchema = Schema.Struct({
	label: Schema.String,
	pick: Schema.Literals(["none", "square", "target", "targets"]),
	line: Schema.String,
});

export const SeatSnapshotSchema = Schema.Struct({
	seq: Schema.Int,
	ruleset: RulesetNameSchema,
	myName: Schema.optionalKey(Schema.String),
	present: Schema.Array(SeatPresentSchema),
	feed: Schema.Array(FeedLineSchema),
	party: Schema.Array(PartyMemberSchema),
	stage: Schema.optionalKey(StageViewSchema),
	combat: Schema.optionalKey(CombatViewSchema),
	map: Schema.optionalKey(MapViewSchema),
	prep: Schema.optionalKey(PrepViewSchema),
	prepStage: Schema.optionalKey(Schema.Array(PrepSectionSchema)),
	sync: Schema.optionalKey(PrepItemSchema),
	knocks: Schema.optionalKey(Schema.Array(SeatKnockSchema)),
	gmNotes: Schema.optionalKey(Schema.Record(Schema.String, ProseSchema)),
	contentProblems: Schema.optionalKey(Schema.Array(Schema.String)),
});

export interface SeatSnapshot {
	readonly seq: number;
	readonly ruleset: RulesetName;
	readonly myName?: string;
	readonly present: ReadonlyArray<SeatPresent>;
	readonly feed: ReadonlyArray<FeedLine>;
	readonly party: ReadonlyArray<PartyMember>;
	readonly stage?: StageView;
	readonly combat?: CombatView;
	readonly map?: MapView;
	readonly prep?: PrepView;
	readonly prepStage?: ReadonlyArray<PrepSection>;
	readonly sync?: PrepItem;
	readonly knocks?: ReadonlyArray<SeatKnock>;
	readonly gmNotes?: Readonly<Record<string, Prose>>;
	readonly contentProblems?: ReadonlyArray<string>;
}

export const NamingKnockStatus = Schema.TaggedStruct("Naming", {
	invited: Schema.Boolean,
	said: Schema.optionalKey(Schema.String),
});

export const WaitingKnockStatus = Schema.TaggedStruct("Waiting", {
	name: Schema.String,
});

export const TurnedKnockStatus = Schema.TaggedStruct("Turned", {
	text: Schema.String,
});

export const KnockStatusFrameSchema = Schema.Union([
	NamingKnockStatus,
	WaitingKnockStatus,
	TurnedKnockStatus,
]);

export type KnockStatusFrame = typeof KnockStatusFrameSchema.Type;

export const HelloFrame = Schema.TaggedStruct("Hello", {
	actor: Schema.optionalKey(Schema.String),
	fingerprint: Schema.optionalKey(Schema.String),
	bucket: Schema.optionalKey(Schema.String),
	invite: Schema.optionalKey(Schema.String),
	cols: Schema.Int,
	rows: Schema.Int,
});

export const SubmitFrame = Schema.TaggedStruct("Submit", {
	id: Schema.String,
	line: Schema.String,
	surface: Schema.Literals(["seat", "exec"]),
});

export const KnockFrame = Schema.TaggedStruct("Knock", {
	id: Schema.String,
	name: Schema.String,
});

export const CompleteFrame = Schema.TaggedStruct("Complete", {
	id: Schema.String,
	line: Schema.String,
});

export const ActionsFrame = Schema.TaggedStruct("Actions", {
	id: Schema.String,
	tokenId: Schema.String,
});

export const ReloadFrame = Schema.TaggedStruct("Reload", {
	id: Schema.String,
});

export const DebugFrame = Schema.TaggedStruct("Debug", {
	id: Schema.String,
});

export const PingFrame = Schema.TaggedStruct("Ping", {
	at: Schema.Finite,
});

export const ClientFrameSchema = Schema.Union([
	HelloFrame,
	SubmitFrame,
	KnockFrame,
	CompleteFrame,
	ActionsFrame,
	ReloadFrame,
	DebugFrame,
	PingFrame,
]);

export type ClientFrame = typeof ClientFrameSchema.Type;

export const WelcomeFrame = Schema.TaggedStruct("Welcome", {
	room: Schema.String,
	ruleset: RulesetNameSchema,
	role: SeatRoleSchema,
	admitted: Schema.Boolean,
	invited: Schema.Boolean,
	snapshot: Schema.optionalKey(SeatSnapshotSchema),
});

export type WelcomeFrame = typeof WelcomeFrame.Type;

export const SnapshotFrame = Schema.TaggedStruct("Snapshot", {
	snapshot: SeatSnapshotSchema,
});

export const ReplyFrame = Schema.TaggedStruct("Reply", {
	id: Schema.String,
	text: Schema.optionalKey(Schema.String),
	error: Schema.optionalKey(Schema.String),
	lines: Schema.optionalKey(Schema.Array(FeedLineSchema)),
});

export type ReplyFrame = typeof ReplyFrame.Type;

export const CompletionsFrame = Schema.TaggedStruct("Completions", {
	id: Schema.String,
	items: Schema.Array(Schema.String),
});

export const TokenActionsFrame = Schema.TaggedStruct("TokenActions", {
	id: Schema.String,
	items: Schema.optionalKey(Schema.Array(TokenActionSchema)),
});

export const KnockStatusMessage = Schema.TaggedStruct("KnockStatus", {
	status: KnockStatusFrameSchema,
});

export const KickedFrame = Schema.TaggedStruct("Kicked", {
	reason: Schema.String,
});

export const PongFrame = Schema.TaggedStruct("Pong", {
	at: Schema.Finite,
});

export const ServerFrameSchema = Schema.Union([
	WelcomeFrame,
	SnapshotFrame,
	ReplyFrame,
	CompletionsFrame,
	TokenActionsFrame,
	KnockStatusMessage,
	KickedFrame,
	PongFrame,
]);

export type ServerFrame = typeof ServerFrameSchema.Type;

export class FrameError extends Schema.TaggedError<FrameError>()("FrameError", {
	message: Schema.String,
	cause: Schema.optionalKey(Schema.Defect()),
}) {}

const ClientFrameJson = Schema.fromJsonString(ClientFrameSchema);

const ServerFrameJson = Schema.fromJsonString(ServerFrameSchema);

const encodeClientRaw = Schema.encodeEffect(ClientFrameJson);

const decodeClientRaw = Schema.decodeUnknownEffect(ClientFrameJson);

const encodeServerRaw = Schema.encodeEffect(ServerFrameJson);

const decodeServerRaw = Schema.decodeUnknownEffect(ServerFrameJson);

export const encodeClientFrame = (
	frame: ClientFrame
): Effect.Effect<string, FrameError> =>
	encodeClientRaw(frame).pipe(
		Effect.mapError(
			(cause) =>
				new FrameError({
					message: `cannot encode client frame: ${cause.message}`,
					cause,
				})
		)
	);

export const decodeClientFrame = (
	text: string
): Effect.Effect<ClientFrame, FrameError> =>
	decodeClientRaw(text).pipe(
		Effect.mapError(
			(cause) =>
				new FrameError({
					message: `invalid client frame: ${cause.message}`,
					cause,
				})
		)
	);

export const encodeServerFrame = (
	frame: ServerFrame
): Effect.Effect<string, FrameError> =>
	encodeServerRaw(frame).pipe(
		Effect.mapError(
			(cause) =>
				new FrameError({
					message: `cannot encode server frame: ${cause.message}`,
					cause,
				})
		)
	);

export const decodeServerFrame = (
	text: string
): Effect.Effect<ServerFrame, FrameError> =>
	decodeServerRaw(text).pipe(
		Effect.mapError(
			(cause) =>
				new FrameError({
					message: `invalid server frame: ${cause.message}`,
					cause,
				})
		)
	);

export type TokenActionList = ReadonlyArray<TokenAction>;
