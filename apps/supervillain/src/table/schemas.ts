import { Equal, Hash, Predicate, Schema } from "effect";

import { GUIDE_TABS } from "./guide.ts";
import type { GuideMarks } from "./guide.ts";
import type { LineState } from "./input.ts";
import { PANELS } from "./panels.ts";
import type { Panels } from "./panels.ts";
import type { CellPixels } from "./picture.ts";
import type { PrepArmed } from "./prep.ts";
import type { KnockView, PrepItem, TableSnapshot, TableView } from "./view.ts";

const sameReference = <A>(a: A, b: A): boolean => a === b;

export class Boxed<A extends object> implements Equal.Equal {
	readonly value: A;

	constructor(value: A) {
		this.value = value;
	}

	[Equal.symbol](that: Equal.Equal): boolean {
		return that instanceof Boxed && this.value === that.value;
	}

	[Hash.symbol](): number {
		return Hash.random(this.value);
	}
}

export const opaque = <A>(expected: string, is: (u: unknown) => u is A) =>
	Schema.declare(is, { expected, toEquivalence: () => sameReference });

const isBoxed =
	<A extends object>(is: (u: unknown) => u is A) =>
	(u: unknown): u is Boxed<A> =>
		u instanceof Boxed && is(u.value);

export const opaqueBoxed = <A extends object>(
	expected: string,
	is: (u: unknown) => u is A
) => opaque(`Boxed<${expected}>`, isBoxed(is));

const hasKeys = (u: unknown, keys: ReadonlyArray<string>): u is object =>
	Predicate.isObject(u) && keys.every((key) => key in u);

const isTableView = (u: unknown): u is TableView =>
	hasKeys(u, ["me", "room", "initial", "snapshots", "submit"]);

const isTableSnapshot = (u: unknown): u is TableSnapshot =>
	hasKeys(u, ["feed", "present", "party", "knocks", "contentProblems"]);

const isKnockView = (u: unknown): u is KnockView =>
	hasKeys(u, ["room", "me", "initial", "statuses", "admitted", "knock"]);

const isPanels = (u: unknown): u is Panels => hasKeys(u, PANELS);

const isGuideMarks = (u: unknown): u is GuideMarks =>
	hasKeys(u, ["started", "firstPicked", "inspected", "prepped"]);

const isPrepArmed = (u: unknown): u is PrepArmed => hasKeys(u, ["kind"]);

const isPrepItem = (u: unknown): u is PrepItem => hasKeys(u, ["kind", "label"]);

const isLineState = (u: unknown): u is LineState =>
	hasKeys(u, ["text", "cursor"]);

export const TableViewSchema = opaque("TableView", isTableView);

export const BoxedTableViewSchema = opaqueBoxed("TableView", isTableView);

export const TableSnapshotSchema = opaque("TableSnapshot", isTableSnapshot);

export const BoxedTableSnapshotSchema = opaqueBoxed(
	"TableSnapshot",
	isTableSnapshot
);

export const KnockViewSchema = opaque("KnockView", isKnockView);

export const PanelsSchema = opaque("Panels", isPanels);

export const GuideMarksSchema = opaque("GuideMarks", isGuideMarks);

export const PrepArmedSchema = opaque("PrepArmed", isPrepArmed);

export const PrepItemSchema = opaque("PrepItem", isPrepItem);

export const LineStateSchema = opaque("LineState", isLineState);

export const PanelSchema = Schema.Literals(PANELS);

export const GuideTabSchema = Schema.Literals(GUIDE_TABS);

export const FocusSchema = Schema.Struct({
	x: Schema.Finite,
	y: Schema.Finite,
});

export const CodexStateSchema = Schema.Struct({
	key: Schema.optionalKey(Schema.String),
});

export const RectSchema = Schema.Struct({
	x: Schema.Finite,
	y: Schema.Finite,
	width: Schema.Finite,
	height: Schema.Finite,
});

export const CellPixelsSchema: Schema.Codec<CellPixels> = Schema.Struct({
	width: Schema.Finite,
	height: Schema.Finite,
});

export const said = (cause: unknown): string =>
	cause instanceof Error ? cause.message : String(cause);
