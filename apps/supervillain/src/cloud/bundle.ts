import { createHash } from "node:crypto";

import { sha256Hex } from "@supervillain/cloud-protocol";
import type {
	CompiledCampaign,
	SyncedFile,
} from "@supervillain/cloud-protocol";
import type {
	FfSheet,
	HeroSheet,
	MapGrid,
	PfSheet,
	Prose,
	StageCard,
	StatBlock,
} from "@supervillain/domain";
import { Effect, FileSystem, Option, Path, Schema } from "effect";
import type { PlatformError } from "effect";

import {
	CampaignContent,
	gmNotesFor,
	isGmHeading,
	keyedDocs,
	problemLine,
	proseOf,
	validateCampaign,
} from "../content/index.ts";

export class CloudBundleError extends Schema.TaggedError<CloudBundleError>()(
	"CloudBundleError",
	{
		message: Schema.String,
		cause: Schema.optionalKey(Schema.Defect()),
	}
) {}

export const SYNC_TOP_FILES: ReadonlySet<string> = new Set([
	"campaign.yaml",
	"table.md",
]);

export const SYNC_FOLDERS: ReadonlyArray<string> = [
	"scenes",
	"npcs",
	"handouts",
	"items",
	"ancestries",
	"classes",
	"abilities",
	"party",
	"heroes",
	"monsters",
	"maps",
	"art",
];

const UNSAFE_SEGMENT_CHARS = /[\\\p{Cc}]/u;

const safeSegment = (segment: string): boolean =>
	segment !== "" &&
	!segment.startsWith(".") &&
	!UNSAFE_SEGMENT_CHARS.test(segment);

export const isSyncedPath = (rel: string): boolean => {
	if (SYNC_TOP_FILES.has(rel)) {
		return true;
	}

	const segments = rel.split("/");
	const [folder, ...rest] = segments;

	return (
		folder !== undefined &&
		SYNC_FOLDERS.includes(folder) &&
		rest.length > 0 &&
		segments.every(safeSegment)
	);
};

export const bundleFingerprint = (
	files: ReadonlyArray<Pick<SyncedFile, "path" | "sha256">>
): string => {
	const lines = files
		.map((file) => `${file.path}:${file.sha256}`)
		.toSorted((a, b) => Number(a > b) - Number(a < b));

	return createHash("sha256").update(lines.join("\n")).digest("hex");
};

const notesProse = (text: string): Prose => {
	const prose = proseOf(text);
	const [first, ...rest] = prose;

	return first?.kind === "heading" && isGmHeading(first.text) ? rest : prose;
};

const collectDirFiles = (
	fs: FileSystem.FileSystem,
	path: Path.Path,
	root: string,
	folder: string
): Effect.Effect<ReadonlyArray<string>, PlatformError.PlatformError> =>
	Effect.gen(function* () {
		const full = path.join(root, folder);

		const entries = yield* fs
			.readDirectoryEntries(full)
			.pipe(
				Effect.catchReason("PlatformError", "NotFound", () =>
					Effect.succeed([])
				)
			);

		const out: Array<string> = [];

		for (const entry of entries) {
			if (entry.name.startsWith(".")) {
				continue;
			}

			const rel = `${folder}/${entry.name}`;

			if (entry.type === "Directory") {
				const nested = yield* collectDirFiles(fs, path, root, rel);
				out.push(...nested);
			} else if (entry.type === "File") {
				out.push(rel);
			}
		}

		return out;
	});

const loadRecord = <A, E>(
	ids: ReadonlyArray<string>,
	loader: (id: string) => Effect.Effect<A, E>
): Effect.Effect<Record<string, A>> =>
	Effect.gen(function* () {
		const out: Record<string, A> = {};

		for (const id of ids) {
			const loaded = yield* loader(id).pipe(Effect.option);

			if (Option.isSome(loaded)) {
				out[id] = loaded.value;
			}
		}

		return out;
	});

interface RulesetSheets {
	heroes: Record<string, HeroSheet>;
	monsters: Record<string, StatBlock>;
	pfHeroes: Record<string, PfSheet>;
	pfMonsters: Record<string, PfSheet>;
	ffHeroes: Record<string, FfSheet>;
	ffMonsters: Record<string, FfSheet>;
}

const loadSheetsForRuleset = Effect.fn("cloudBundle.loadSheets")(function* (
	content: CampaignContent["Service"],
	heroIds: ReadonlyArray<string>,
	monsterIds: ReadonlyArray<string>
) {
	const empty: RulesetSheets = {
		heroes: {},
		monsters: {},
		pfHeroes: {},
		pfMonsters: {},
		ffHeroes: {},
		ffMonsters: {},
	};

	if (content.ruleset === "draw-steel") {
		empty.heroes = yield* loadRecord(heroIds, content.hero);
		empty.monsters = yield* loadRecord(monsterIds, content.monster);
	} else if (content.ruleset === "pf2e") {
		empty.pfHeroes = yield* loadRecord(heroIds, content.pfHero);
		empty.pfMonsters = yield* loadRecord(monsterIds, content.pfMonster);
	} else if (content.ruleset === "freeform") {
		empty.ffHeroes = yield* loadRecord(heroIds, content.ffHero);
		empty.ffMonsters = yield* loadRecord(monsterIds, content.ffMonster);
	}

	return empty;
});

export interface BundledCampaign {
	readonly compiled: CompiledCampaign;
	readonly files: ReadonlyArray<SyncedFile>;
	readonly logJsonl?: string;
}

export const collectCampaignFiles = Effect.fn("cloudBundle.collectFiles")(
	function* (dir: string) {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const relPaths: Array<string> = [];

		const topEntries = yield* fs.readDirectoryEntries(dir).pipe(
			Effect.mapError(
				(cause) =>
					new CloudBundleError({
						message: `cannot read campaign directory ${dir}: ${cause.message}`,
						cause,
					})
			)
		);

		for (const entry of topEntries) {
			if (entry.type === "File" && SYNC_TOP_FILES.has(entry.name)) {
				relPaths.push(entry.name);
			}
		}

		for (const folder of SYNC_FOLDERS) {
			const nested = yield* collectDirFiles(fs, path, dir, folder).pipe(
				Effect.mapError(
					(cause) =>
						new CloudBundleError({
							message: `cannot scan ${folder}/: ${cause.message}`,
							cause,
						})
				)
			);

			relPaths.push(...nested);
		}

		relPaths.sort();

		const synced: ReadonlyArray<SyncedFile> = yield* Effect.forEach(
			relPaths,
			(rel) =>
				Effect.gen(function* () {
					const content = yield* fs.readFileString(path.join(dir, rel)).pipe(
						Effect.mapError(
							(cause) =>
								new CloudBundleError({
									message: `cannot read ${rel}: ${cause.message}`,
									cause,
								})
						)
					);

					const sha256 = yield* sha256Hex(content).pipe(
						Effect.mapError(
							(cause) => new CloudBundleError({ message: cause.message, cause })
						)
					);

					return { path: rel, content, sha256 };
				}),
			{ concurrency: 4 }
		);

		return synced;
	}
);

export const bundleCampaign = Effect.fn("cloudBundle.bundleCampaign")(
	function* (dir: string, options: { readonly withLog?: boolean } = {}) {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;

		const validation = yield* validateCampaign(dir).pipe(
			Effect.mapError(
				(cause) =>
					new CloudBundleError({
						message: `campaign check failed: ${cause.message}`,
						cause,
					})
			)
		);

		const problems = validation.problems.map(problemLine);

		if (problems.length > 0) {
			return yield* new CloudBundleError({
				message: `campaign has ${problems.length} content problem(s):\n${problems.join("\n")}`,
			});
		}

		const content = yield* CampaignContent.make(dir).pipe(
			Effect.mapError(
				(cause) =>
					new CloudBundleError({
						message: `cannot load campaign content: ${cause.message}`,
						cause,
					})
			)
		);

		const catalog = yield* content.catalog.pipe(
			Effect.mapError(
				(cause) =>
					new CloudBundleError({
						message: `cannot build catalog: ${cause.message}`,
						cause,
					})
			)
		);

		const heroIds = yield* content.heroes.pipe(
			Effect.mapError(
				(cause) => new CloudBundleError({ message: cause.message, cause })
			)
		);

		const monsterIds = yield* content.monsters.pipe(
			Effect.mapError(
				(cause) => new CloudBundleError({ message: cause.message, cause })
			)
		);

		const mapIds = yield* content.maps.pipe(
			Effect.mapError(
				(cause) => new CloudBundleError({ message: cause.message, cause })
			)
		);

		const sheets = yield* loadSheetsForRuleset(content, heroIds, monsterIds);
		const maps: Record<string, MapGrid> = {};

		for (const id of mapIds) {
			const loaded = yield* content.map(id).pipe(Effect.option);

			if (Option.isSome(loaded)) {
				maps[loaded.value.id] = loaded.value.grid;
			}
		}

		const index = yield* content.index;
		const keyed = keyedDocs(index);
		const cards: Record<string, StageCard> = {};
		const gmNotes: Record<string, Prose> = {};
		const gmNotesText: Record<string, string> = {};

		for (const doc of keyed) {
			const built = yield* content.card(doc.key).pipe(Effect.option);

			if (Option.isSome(built)) {
				cards[doc.key] = built.value;
			}

			const rawNotes = gmNotesFor(index, doc.key);

			if (rawNotes !== undefined) {
				gmNotesText[doc.key] = rawNotes;
				gmNotes[doc.key] = notesProse(rawNotes);
			}
		}

		const compiled: CompiledCampaign = {
			ruleset: content.ruleset,
			...sheets,
			maps,
			cards,
			gmNotes,
			gmNotesText,
			catalog,
			problems,
		};

		const files = yield* collectCampaignFiles(dir);

		const logJsonl =
			options.withLog === true
				? yield* fs.readFileString(path.join(dir, "events.jsonl")).pipe(
						Effect.catchReason("PlatformError", "NotFound", () =>
							Effect.succeed("")
						),
						Effect.mapError(
							(cause) =>
								new CloudBundleError({
									message: `cannot read events.jsonl: ${cause.message}`,
									cause,
								})
						)
					)
				: undefined;

		const bundled: BundledCampaign =
			logJsonl === undefined || logJsonl === ""
				? { compiled, files }
				: { compiled, files, logJsonl };

		return bundled;
	}
);
