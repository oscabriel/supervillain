import type {
	BoxRenderable,
	MouseEvent,
	ScrollBoxRenderable,
} from "@opentui/core";
import { charsOf } from "@supervillain/domain";
import { For, Show } from "solid-js";
import type { Accessor } from "solid-js";

import {
	botStatus,
	GUIDE_TABS,
	guideSteps,
	KEY_GROUPS,
	TOUR_DONE_CHIPS,
	TRY_GROUPS,
} from "./guide.ts";
import type { GuideChip, GuideMarks, GuideStep, GuideTab } from "./guide.ts";
import { boxClick, isLeftButton, wheel } from "./mouse.ts";
import { fittedTitle } from "./panels.ts";
import { chipRows } from "./prep.ts";
import { color } from "./theme.ts";
import type { CombatView } from "./view.ts";

const TITLES = [" guide · Try a Table ", " guide "];

const left = (fn: (() => void) | undefined) => (event: MouseEvent) => {
	if (fn === undefined || !isLeftButton(event) || event.defaultPrevented) {
		return;
	}

	event.preventDefault();
	fn();
};

const fit = (s: string, n: number) =>
	Bun.stringWidth(s) <= n
		? s
		: `${charsOf(s)
				.slice(0, Math.max(0, n - 1))
				.join("")}…`;

const pad = (s: string, n: number) => {
	const w = Bun.stringWidth(s);

	return w >= n ? fit(s, n) : `${s}${" ".repeat(n - w)}`;
};

const stepMark = (done: boolean, now: boolean) => {
	if (done) {
		return { glyph: "◆", fg: color.healthy, label: color.dim };
	}

	return now
		? { glyph: "◈", fg: color.notice, label: color.bright }
		: { glyph: "◇", fg: color.border, label: color.text };
};

const Chip = (props: {
	label: string;
	onClick: () => void;
	fg?: string;
	bg?: string;
}) => (
	<box onMouseDown={left(props.onClick)} flexShrink={0} marginRight={1}>
		<text selectable={false} wrapMode="none">
			<span
				style={{
					fg: props.fg ?? color.bright,
					bg: props.bg ?? color.mineBg,
				}}
			>{` ${props.label} `}</span>
		</text>
	</box>
);

export const Guide = (props: {
	combat: CombatView | undefined;
	marks: GuideMarks;
	bots: boolean;
	tab: GuideTab;
	width: number;
	mark: string;
	onTab: (tab: GuideTab) => void;
	onToggleBots: () => void;
	onSend: (line: string) => void;
	onFill: (line: string) => void;
	onTitle: () => void;
	ref?: (el: ScrollBoxRenderable) => void;
}) => {
	let box: BoxRenderable | undefined;
	const title = () => fittedTitle(TITLES, props.mark, props.width);
	const inner = () => Math.max(12, props.width - 6);

	const steps = () => guideSteps(props.combat, props.marks, props.bots);
	const doneCount = () => steps().filter((s) => s.done).length;
	const nextIndex = () => steps().findIndex((s) => !s.done);

	const current = (): GuideStep | undefined => {
		const idx = nextIndex();

		return idx === -1 ? undefined : steps()[idx];
	};

	const heading = (label: string, first = false) => (
		<text
			fg={color.border}
			wrapMode="none"
			flexShrink={0}
			marginTop={first ? 0 : 1}
			selectable={false}
		>
			<span style={{ fg: color.dim }}>{label}</span>
			{` ${"─".repeat(Math.max(0, inner() - 1 - Bun.stringWidth(label)))}`}
		</text>
	);

	const runChip = (item: GuideChip) => {
		if (item.kind === "fill") {
			props.onFill(item.line);
		} else {
			props.onSend(item.line);
		}
	};

	const chipsBlock = (items: ReadonlyArray<GuideChip>) => {
		const labels = items.map((c) => fit(c.label, inner() - 2));

		return (
			<For each={chipRows(labels, inner())}>
				{(row) => (
					<box flexDirection="row" height={1} flexShrink={0} marginTop={0}>
						<For each={row}>
							{(i) => {
								const item = items[i];

								return item === undefined ? undefined : (
									<Chip
										label={labels[i] ?? item.label}
										onClick={() => {
											runChip(item);
										}}
										fg={item.kind === "send" ? color.healthy : color.bright}
									/>
								);
							}}
						</For>
					</box>
				)}
			</For>
		);
	};

	const keyColumn = () => Math.min(10, Math.max(7, Math.floor(inner() * 0.36)));

	return (
		<box
			ref={(el: BoxRenderable) => {
				box = el;
			}}
			onMouseDown={boxClick(() => box, title, props.onTitle)}
			border
			borderColor={color.dice}
			title={title()}
			width={props.width}
			flexShrink={0}
			flexDirection="column"
			paddingLeft={1}
			paddingRight={1}
		>
			<box flexDirection="row" height={1} flexShrink={0}>
				<For each={GUIDE_TABS}>
					{(tab) => {
						const active = () => props.tab === tab;

						return (
							<Chip
								label={tab}
								onClick={() => {
									props.onTab(tab);
								}}
								fg={active() ? color.cursorFg : color.dim}
								bg={active() ? color.dice : color.mineBg}
							/>
						);
					}}
				</For>
				<box flexGrow={1} />
				<text wrapMode="none" flexShrink={0} selectable={false}>
					<For each={steps()}>
						{(step, i) => {
							const mark = () => stepMark(step.done, i() === nextIndex());

							return <span style={{ fg: mark().fg }}>{mark().glyph}</span>;
						}}
					</For>
					<span style={{ fg: color.dim }}>
						{` ${doneCount()}/${steps().length}`}
					</span>
				</text>
			</box>

			<box flexDirection="row" height={1} flexShrink={0} marginTop={1}>
				<text wrapMode="none" flexGrow={1} minWidth={0} selectable={false}>
					<span style={{ fg: color.dim }}>{"bots "}</span>
					<span style={{ fg: props.bots ? color.healthy : color.dim }}>
						{props.bots ? "● on" : "○ off"}
					</span>
				</text>
				<Chip
					label={props.bots ? "pause" : "resume"}
					onClick={props.onToggleBots}
					fg={props.bots ? color.notice : color.healthy}
				/>
			</box>
			<text
				fg={color.dim}
				wrapMode="none"
				flexShrink={0}
				marginBottom={1}
				selectable={false}
			>
				{fit(botStatus(props.combat, props.bots), inner())}
			</text>

			<scrollbox
				ref={(el) => props.ref?.(el)}
				scrollAcceleration={wheel}
				flexGrow={1}
			>
				<box flexDirection="column" paddingRight={1}>
					<Show when={props.tab === "tour"}>
						{heading("next", true)}
						<Show
							when={current()}
							fallback={
								<box flexDirection="column" flexShrink={0}>
									<text fg={color.healthy} wrapMode="none" selectable={false}>
										{"◆ Tour complete"}
									</text>
									<text fg={color.text} wrapMode="word" flexShrink={0}>
										{
											"Explore freely: run more rounds, try /prep, or open /guide keys."
										}
									</text>
									<box flexDirection="column" marginTop={1} flexShrink={0}>
										{chipsBlock(TOUR_DONE_CHIPS)}
									</box>
								</box>
							}
						>
							{(step: Accessor<GuideStep>) => (
								<box flexDirection="column" flexShrink={0}>
									<text wrapMode="none" selectable={false}>
										<span style={{ fg: color.brand }}>{"▌ "}</span>
										<span style={{ fg: color.bright, bold: true }}>
											{fit(step().title, inner() - 2)}
										</span>
									</text>
									<text fg={color.text} wrapMode="word" flexShrink={0}>
										{step().body}
									</text>
									<box flexDirection="column" marginTop={1} flexShrink={0}>
										{chipsBlock(step().chips)}
									</box>
								</box>
							)}
						</Show>

						{heading("steps")}
						<For each={steps()}>
							{(step, i) => {
								const mark = () => stepMark(step.done, i() === nextIndex());

								return (
									<text wrapMode="none" flexShrink={0} selectable={false}>
										<span style={{ fg: mark().fg }}>{`${mark().glyph} `}</span>
										<span style={{ fg: mark().label }}>
											{fit(step.title, inner() - 2)}
										</span>
									</text>
								);
							}}
						</For>

						{heading("quick keys")}
						<text
							fg={color.dim}
							wrapMode="none"
							flexShrink={0}
							selectable={false}
						>
							{fit("click token · Tab · ↑↓", inner())}
						</text>
						<text
							fg={color.dim}
							wrapMode="none"
							flexShrink={0}
							selectable={false}
						>
							{fit("Alt+1-6 panels · /guide keys", inner())}
						</text>
					</Show>

					<Show when={props.tab === "keys"}>
						<For each={KEY_GROUPS}>
							{(group, i) => (
								<>
									{heading(group.title, i() === 0)}
									<For each={group.rows}>
										{(row) => (
											<text wrapMode="none" flexShrink={0} selectable={false}>
												<span style={{ fg: color.bright }}>
													{`${pad(row.key, keyColumn())} `}
												</span>
												<span style={{ fg: color.text }}>
													{fit(
														row.does,
														Math.max(4, inner() - keyColumn() - 1)
													)}
												</span>
											</text>
										)}
									</For>
								</>
							)}
						</For>
					</Show>

					<Show when={props.tab === "try"}>
						<For each={TRY_GROUPS}>
							{(group, i) => (
								<>
									{heading(group.title, i() === 0)}
									<text fg={color.dim} wrapMode="word" flexShrink={0}>
										{group.note}
									</text>
									<box flexDirection="column" marginTop={0} flexShrink={0}>
										{chipsBlock(group.chips)}
									</box>
								</>
							)}
						</For>
					</Show>
				</box>
			</scrollbox>
		</box>
	);
};
