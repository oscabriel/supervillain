import type {
	CombatView,
	FeedLine,
	PartyMember,
	PrepItem,
	PrepSection,
	PrepView,
	Prose,
	StageView,
	TokenAction,
} from "@supervillain/domain";
import type { Stream } from "effect";

export interface Present {
	readonly actor: string;
	readonly label: string;
	readonly gm: boolean;
}

export type {
	ActionPick,
	CodexEntry,
	Combatant,
	CombatView,
	FeedLine,
	MapGrid,
	PartyHealth,
	PartyMember,
	PrepFigure,
	PrepItem,
	PrepKind,
	PrepSection,
	PrepStep,
	PrepToken,
	PrepView,
	Prose,
	ProseBlock,
	StageCardView,
	StageView,
	TokenAction,
	TrackerView,
} from "@supervillain/domain";

export interface MapToken {
	readonly id: string;
	readonly mark: string;
	readonly name: string;
	readonly x: number;
	readonly y: number;
	readonly side: "heroes" | "director";
	readonly figure?: string;
	readonly footprint?: 1 | 2 | 3 | 4;
	readonly tiny?: boolean;
	readonly mine: boolean;
	readonly acting: boolean;
	readonly dead: boolean;
}

export interface MapView {
	readonly name: string;
	readonly width: number;
	readonly height: number;
	readonly terrain: ReadonlyArray<string>;
	readonly dressing?: ReadonlyArray<string>;
	readonly tokens: ReadonlyArray<MapToken>;
	readonly reach: ReadonlyArray<{ readonly x: number; readonly y: number }>;
	readonly reachLabel?: string;
}

export interface KnockShown {
	readonly actor: string;
	readonly name: string;
	readonly short: string;
}

export type KnockStatus =
	| {
			readonly kind: "naming";
			readonly invited: boolean;
			readonly said?: string;
	  }
	| { readonly kind: "waiting"; readonly name: string }
	| { readonly kind: "turned"; readonly text: string };

export interface KnockView {
	readonly room: string;
	readonly me: string;
	readonly initial: KnockStatus;
	readonly statuses: Stream.Stream<KnockStatus>;
	readonly admitted: Stream.Stream<TableView>;
	readonly knock: (name: string) => Promise<string | undefined>;
	readonly leave: () => void;
}

export interface TableSnapshot {
	readonly feed: ReadonlyArray<FeedLine>;
	readonly present: ReadonlyArray<Present>;
	readonly myName: string | undefined;
	readonly joinNote: string | undefined;
	readonly alert: string | undefined;
	readonly combat: CombatView | undefined;
	readonly map: MapView | undefined;
	readonly stage: StageView | undefined;
	readonly party: ReadonlyArray<PartyMember>;
	readonly prep: PrepView | undefined;
	readonly prepStage: ReadonlyArray<PrepSection>;
	readonly sync: PrepItem | undefined;
	readonly knocks: ReadonlyArray<KnockShown>;
	readonly contentProblems: ReadonlyArray<string>;
	readonly bots: boolean;
}

export interface TableView {
	readonly me: string;
	readonly room: string;
	readonly joinHint?: string;
	readonly hasPrep: boolean;
	readonly hasGuide: boolean;
	readonly hasStage: boolean;
	readonly initial: TableSnapshot;
	readonly snapshots: Stream.Stream<TableSnapshot>;
	readonly submit: (line: string) => Promise<string | undefined>;
	readonly complete: (line: string) => ReadonlyArray<string>;
	readonly actions: (id: string) => ReadonlyArray<TokenAction> | undefined;
	readonly gmNotes: (key: string) => Prose | undefined;
	readonly debug: () => string;
	readonly reloadPrep: () => Promise<string | undefined>;
	readonly setBots: (on: boolean) => Promise<void>;
	readonly leave: () => void;
}
