import { ifDefined, when } from "@supervillain/domain";
import { createSignal } from "solid-js";

import type {
	CombatView,
	FeedLine,
	KnockShown,
	MapView,
	PartyMember,
	PrepItem,
	PrepSection,
	PrepView,
	Present,
	Prose,
	StageView,
	TableView,
	TokenAction,
} from "../../src/table/view.ts";

export interface FakeViewOptions {
	readonly me?: string;
	readonly room?: string;
	readonly feed?: ReadonlyArray<FeedLine>;
	readonly present?: ReadonlyArray<Present>;
	readonly myName?: string | undefined;
	readonly reply?: (
		line: string
	) => string | undefined | Promise<string | undefined>;
	readonly complete?: (line: string) => ReadonlyArray<string>;
	readonly debug?: string;
	readonly joinHint?: string;
	readonly alert?: string | null;
	readonly combat?: CombatView | null;
	readonly map?: MapView | null;
	readonly actions?: (id: string) => ReadonlyArray<TokenAction> | undefined;
	readonly prep?: PrepView | null;
	readonly prepProblem?: string;
	readonly guide?: boolean;
	readonly knocks?: ReadonlyArray<KnockShown>;
	readonly stage?: StageView | null;
	readonly party?: ReadonlyArray<PartyMember>;
	readonly gmNotes?: Readonly<Record<string, Prose>>;
	readonly contentProblems?: ReadonlyArray<string>;
	readonly prepStage?: ReadonlyArray<PrepSection>;
	readonly sync?: PrepItem;
}

export const fakeView = (options: FakeViewOptions = {}) => {
	const [feed, setFeed] = createSignal<ReadonlyArray<FeedLine>>(
		options.feed ?? []
	);

	const [present, setPresent] = createSignal<ReadonlyArray<Present>>(
		options.present ?? []
	);

	const [myName, setMyName] = createSignal<string | undefined>(options.myName);

	const [combat, setCombat] = createSignal<CombatView | undefined>(
		options.combat ?? undefined
	);

	const [map, setMap] = createSignal<MapView | undefined>(
		options.map ?? undefined
	);

	const [alert, setAlert] = createSignal<string | undefined>(
		options.alert ?? undefined
	);

	const [prep, setPrep] = createSignal<PrepView | undefined>(
		options.prep ?? undefined
	);

	const [knocks, setKnocks] = createSignal<ReadonlyArray<KnockShown>>(
		options.knocks ?? []
	);

	const [stage, setStage] = createSignal<StageView | undefined>(
		options.stage ?? undefined
	);

	const [party, setParty] = createSignal<ReadonlyArray<PartyMember>>(
		options.party ?? []
	);

	const [problems, setProblems] = createSignal<ReadonlyArray<string>>(
		options.contentProblems ?? []
	);

	const [prepStage, setPrepStage] = createSignal<ReadonlyArray<PrepSection>>(
		options.prepStage ?? []
	);

	const [sync, setSync] = createSignal<PrepItem | undefined>(options.sync);

	const [bots, setBots] = createSignal<boolean>(options.guide ?? false);

	let reloads = 0;
	const submitted: Array<string> = [];
	const completed: Array<string> = [];
	let left = 0;

	const view: TableView = {
		me: options.me ?? "key:SHA256:alice",
		room: options.room ?? "den",
		feed,
		present,
		myName,
		submit: async (line) => {
			submitted.push(line);

			return await options.reply?.(line);
		},
		complete: (line) => {
			completed.push(line);

			return options.complete?.(line) ?? [];
		},
		debug: () => options.debug ?? "{}",
		leave: () => {
			left += 1;
		},
		...ifDefined(options.joinHint, (value) => ({ joinHint: value })),
		...when(options.combat !== undefined, () => ({ combat })),
		...when(options.map !== undefined, () => ({ map })),
		...when(options.alert !== undefined, () => ({ alert })),
		...ifDefined(options.actions, (value) => ({ actions: value })),
		...when(options.knocks !== undefined, () => ({ knocks })),
		...when(options.stage !== undefined, () => ({ stage })),
		...when(options.party !== undefined, () => ({ party })),
		...ifDefined(options.gmNotes, (notes) => ({
			gmNotes: (key: string) => notes[key],
		})),
		...when(options.contentProblems !== undefined, () => ({
			contentProblems: problems,
		})),
		...when(options.prep !== undefined, () => ({
			prep: {
				view: prep,
				stage: prepStage,
				sync,
				reload: async () => {
					reloads += 1;

					return await Promise.resolve(options.prepProblem);
				},
			},
		})),
		...when(options.guide !== undefined, () => ({
			guide: {
				bots,
				setBots: async (on: boolean) => {
					setBots(on);
					await Promise.resolve();
				},
			},
		})),
	};

	return {
		view,
		submitted,
		completed,
		left: () => left,
		setFeed,
		setPresent,
		setMyName,
		setCombat,
		setMap,
		setAlert,
		setPrep,
		setKnocks,
		setStage,
		setParty,
		setProblems,
		setPrepStage,
		setSync,
		bots,
		setBots,
		reloads: () => reloads,
	};
};

export const line = (
	seq: number,
	who: string,
	text: string,
	kind = "chat"
): FeedLine => ({
	seq,
	who,
	kind,
	text,
	gm: false,
});

export const gm: Present = { actor: "gm", label: "Oscar", gm: true };

export const alice: Present = {
	actor: "key:SHA256:alice",
	label: "Alice",
	gm: false,
};

export const bob: Present = {
	actor: "key:SHA256:bob",
	label: "Bob",
	gm: false,
};
