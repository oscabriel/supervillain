import {
	CardAmbiguous,
	CardNotFound,
	Catalog,
	FfSheetSchema,
	HeroSheetSchema,
	MapGridSchema,
	MapNotFound,
	PfCreatureBlockSchema,
	PfHeroSheetSchema,
	PrepCatalogSchema,
	ProseSchema,
	RULESET_NAMES,
	SheetAmbiguous,
	SheetNotFound,
	Sheets,
	StageCardSchema,
	StatBlockSchema,
} from "@supervillain/domain";
import type { RulesetName, SheetKind, StageCard } from "@supervillain/domain";
import { Effect, Schema } from "effect";

export const RulesetNameSchema = Schema.Literals(RULESET_NAMES);

export const CompiledCampaignSchema = Schema.Struct({
	ruleset: RulesetNameSchema,
	heroes: Schema.Record(Schema.String, HeroSheetSchema),
	monsters: Schema.Record(Schema.String, StatBlockSchema),
	pfHeroes: Schema.Record(Schema.String, PfHeroSheetSchema),
	pfMonsters: Schema.Record(Schema.String, PfCreatureBlockSchema),
	ffHeroes: Schema.Record(Schema.String, FfSheetSchema),
	ffMonsters: Schema.Record(Schema.String, FfSheetSchema),
	maps: Schema.Record(Schema.String, MapGridSchema),
	cards: Schema.Record(Schema.String, StageCardSchema),
	gmNotes: Schema.Record(Schema.String, ProseSchema),
	gmNotesText: Schema.Record(Schema.String, Schema.String),
	catalog: PrepCatalogSchema,
	problems: Schema.Array(Schema.String),
});

export type CompiledCampaign = typeof CompiledCampaignSchema.Type;

export const CompiledCampaignJson = Schema.fromJsonString(
	CompiledCampaignSchema
);

export const SyncedFileSchema = Schema.Struct({
	path: Schema.String,
	content: Schema.String,
	sha256: Schema.String,
});

export type SyncedFile = typeof SyncedFileSchema.Type;

export const ManifestEntrySchema = Schema.Struct({
	path: Schema.String,
	sha256: Schema.String,
	size: Schema.Int,
});

export type ManifestEntry = typeof ManifestEntrySchema.Type;

export const PushRequestSchema = Schema.Struct({
	compiled: CompiledCampaignSchema,
	files: Schema.Array(SyncedFileSchema),
	deletePaths: Schema.optionalKey(Schema.Array(Schema.String)),
	logJsonl: Schema.optionalKey(Schema.String),
	lobby: Schema.optionalKey(Schema.Boolean),
});

export type PushRequest = typeof PushRequestSchema.Type;

export const PushResponseSchema = Schema.Struct({
	handle: Schema.String,
	table: Schema.String,
	ruleset: RulesetNameSchema,
	stored: Schema.Int,
	deleted: Schema.Int,
	seq: Schema.Int,
	importedEvents: Schema.Int,
	problems: Schema.Array(Schema.String),
});

export type PushResponse = typeof PushResponseSchema.Type;

export const PullResponseSchema = Schema.Struct({
	handle: Schema.String,
	table: Schema.String,
	ruleset: RulesetNameSchema,
	seq: Schema.Int,
	logJsonl: Schema.String,
	files: Schema.Array(SyncedFileSchema),
});

export type PullResponse = typeof PullResponseSchema.Type;

export const TableStatusSchema = Schema.Struct({
	handle: Schema.String,
	table: Schema.String,
	ruleset: RulesetNameSchema,
	seq: Schema.Int,
	seated: Schema.Int,
	knocks: Schema.Int,
	lobby: Schema.Boolean,
	hasContent: Schema.Boolean,
});

export type TableStatus = typeof TableStatusSchema.Type;

export const ClaimHandleResponseSchema = Schema.Struct({
	handle: Schema.String,
	claimed: Schema.Boolean,
	fingerprint: Schema.String,
	keys: Schema.Array(Schema.String),
});

export type ClaimHandleResponse = typeof ClaimHandleResponseSchema.Type;

export const LobbyTableEntrySchema = Schema.Struct({
	handle: Schema.String,
	table: Schema.String,
	ruleset: RulesetNameSchema,
	seated: Schema.Int,
	owner: Schema.Boolean,
});

export type LobbyTableEntry = typeof LobbyTableEntrySchema.Type;

export const LobbyTablesResponseSchema = Schema.Struct({
	tables: Schema.Array(LobbyTableEntrySchema),
});

export type LobbyTablesResponse = typeof LobbyTablesResponseSchema.Type;

export const ResolveResponseSchema = Schema.Struct({
	matches: Schema.Array(LobbyTableEntrySchema),
});

export type ResolveResponse = typeof ResolveResponseSchema.Type;

export const emptyCompiledCampaign = (
	ruleset: RulesetName = "draw-steel"
): CompiledCampaign => ({
	ruleset,
	heroes: {},
	monsters: {},
	pfHeroes: {},
	pfMonsters: {},
	ffHeroes: {},
	ffMonsters: {},
	maps: {},
	cards: {},
	gmNotes: {},
	gmNotesText: {},
	catalog: { heroes: [], monsters: [], maps: [] },
	problems: [],
});

interface Entry<A> {
	readonly id: string;
	readonly value: A;
}

const lookupEntry = <A>(
	record: Readonly<Record<string, A>>,
	query: string
):
	| { readonly kind: "one"; readonly entry: Entry<A> }
	| { readonly kind: "many"; readonly matches: ReadonlyArray<string> }
	| { readonly kind: "none"; readonly available: ReadonlyArray<string> } => {
	const wanted = query.trim().toLowerCase();
	const keys = Object.keys(record).toSorted();

	for (const key of keys) {
		const value = record[key];

		if (value !== undefined && key.toLowerCase() === wanted) {
			return { kind: "one", entry: { id: key, value } };
		}
	}

	const matches =
		wanted === ""
			? []
			: keys.filter((key) => key.toLowerCase().startsWith(wanted));

	const [only] = matches;

	if (matches.length === 1 && only !== undefined) {
		const value = record[only];

		if (value !== undefined) {
			return { kind: "one", entry: { id: only, value } };
		}
	}

	if (matches.length > 1) {
		return { kind: "many", matches };
	}

	return { kind: "none", available: keys };
};

const sheetLookup = <A>(
	kind: SheetKind,
	record: Readonly<Record<string, A>>,
	query: string
): Effect.Effect<A, SheetNotFound | SheetAmbiguous> => {
	const found = lookupEntry(record, query);

	if (found.kind === "one") {
		return Effect.succeed(found.entry.value);
	}

	if (found.kind === "many") {
		return Effect.fail(
			new SheetAmbiguous({
				kind,
				query,
				matches: found.matches,
				message: `"${query}" could be any of these ${kind}s: ${found.matches.join(", ")}`,
			})
		);
	}

	const suffix =
		found.available.length === 0
			? "none synced yet"
			: `there are: ${found.available.join(", ")}`;

	return Effect.fail(
		new SheetNotFound({
			kind,
			query,
			message: `no ${kind} "${query}" (${suffix})`,
		})
	);
};

const cardLookup = (
	cards: Readonly<Record<string, StageCard>>,
	query: string
): Effect.Effect<StageCard, CardNotFound | CardAmbiguous> => {
	const wanted = query.trim().toLowerCase();
	const all = Object.values(cards);

	const exactKey = all.find((card) => card.key.toLowerCase() === wanted);

	if (exactKey !== undefined) {
		return Effect.succeed(exactKey);
	}

	const suffixMatches = all.filter((card) => {
		const colon = card.key.indexOf(":");
		const id = colon === -1 ? card.key : card.key.slice(colon + 1);

		return id.toLowerCase() === wanted || card.title.toLowerCase() === wanted;
	});

	if (suffixMatches.length === 1 && suffixMatches[0] !== undefined) {
		return Effect.succeed(suffixMatches[0]);
	}

	if (suffixMatches.length > 1) {
		return Effect.fail(
			new CardAmbiguous({
				query,
				matches: suffixMatches.map((card) => card.key),
				message: `"${query}" could be any of these cards: ${suffixMatches.map((card) => card.key).join(", ")}`,
			})
		);
	}

	const prefixMatches =
		wanted === ""
			? []
			: all.filter((card) => {
					const colon = card.key.indexOf(":");
					const id = colon === -1 ? card.key : card.key.slice(colon + 1);

					return (
						card.key.toLowerCase().startsWith(wanted) ||
						id.toLowerCase().startsWith(wanted) ||
						card.title.toLowerCase().startsWith(wanted)
					);
				});

	if (prefixMatches.length === 1 && prefixMatches[0] !== undefined) {
		return Effect.succeed(prefixMatches[0]);
	}

	if (prefixMatches.length > 1) {
		return Effect.fail(
			new CardAmbiguous({
				query,
				matches: prefixMatches.map((card) => card.key),
				message: `"${query}" could be any of these cards: ${prefixMatches.map((card) => card.key).join(", ")}`,
			})
		);
	}

	return Effect.fail(
		new CardNotFound({
			query,
			message: `no card "${query}" in the synced campaign content`,
		})
	);
};

export const compiledSheetsLayer = (
	getBundle: Effect.Effect<CompiledCampaign>
) =>
	Sheets.toLayer(
		Effect.succeed({
			hero: Effect.fn("CloudSheets.hero")(function* ({
				query,
			}: {
				readonly query: string;
			}) {
				const bundle = yield* getBundle;

				return yield* sheetLookup("hero", bundle.heroes, query);
			}),
			monster: Effect.fn("CloudSheets.monster")(function* ({
				query,
			}: {
				readonly query: string;
			}) {
				const bundle = yield* getBundle;

				return yield* sheetLookup("monster", bundle.monsters, query);
			}),
			pfHero: Effect.fn("CloudSheets.pfHero")(function* ({
				query,
			}: {
				readonly query: string;
			}) {
				const bundle = yield* getBundle;

				return yield* sheetLookup("hero", bundle.pfHeroes, query);
			}),
			pfMonster: Effect.fn("CloudSheets.pfMonster")(function* ({
				query,
			}: {
				readonly query: string;
			}) {
				const bundle = yield* getBundle;

				return yield* sheetLookup("monster", bundle.pfMonsters, query);
			}),
			ffHero: Effect.fn("CloudSheets.ffHero")(function* ({
				query,
			}: {
				readonly query: string;
			}) {
				const bundle = yield* getBundle;

				return yield* sheetLookup("hero", bundle.ffHeroes, query);
			}),
			ffMonster: Effect.fn("CloudSheets.ffMonster")(function* ({
				query,
			}: {
				readonly query: string;
			}) {
				const bundle = yield* getBundle;

				return yield* sheetLookup("monster", bundle.ffMonsters, query);
			}),
			map: Effect.fn("CloudSheets.map")(function* ({
				query,
			}: {
				readonly query: string;
			}) {
				const bundle = yield* getBundle;
				const found = lookupEntry(bundle.maps, query);

				if (found.kind === "one") {
					return { id: found.entry.id, grid: found.entry.value };
				}

				if (found.kind === "many") {
					return yield* new MapNotFound({
						query,
						message: `"${query}" could be any of these maps: ${found.matches.join(", ")}`,
					});
				}

				const suffix =
					found.available.length === 0
						? "no maps synced yet"
						: `there are: ${found.available.join(", ")}`;

				return yield* new MapNotFound({
					query,
					message: `no map "${query}" (${suffix})`,
				});
			}),
			card: Effect.fn("CloudSheets.card")(function* ({
				query,
			}: {
				readonly query: string;
			}) {
				const bundle = yield* getBundle;

				return yield* cardLookup(bundle.cards, query);
			}),
			cards: Effect.fn("CloudSheets.cards")(function* ({
				keys,
			}: {
				readonly keys: ReadonlyArray<string>;
			}) {
				const bundle = yield* getBundle;

				return keys.flatMap((key) => {
					const found = bundle.cards[key];

					return found === undefined ? [] : [found];
				});
			}),
		})
	);

export const compiledCatalogLayer = (
	getBundle: Effect.Effect<CompiledCampaign>
) =>
	Catalog.toLayer(
		Effect.succeed({
			list: Effect.fn("CloudCatalog.list")(function* () {
				return (yield* getBundle).catalog;
			}),
		})
	);
