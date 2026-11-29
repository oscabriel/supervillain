import type { View } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import { Function } from "effect";

import { HeroWaves } from "./HeroWaves.ts";
import { Message } from "./Model.ts";
import type { Model } from "./Model.ts";
import { RELAY_INFO } from "./RelayInfo.ts";
import type { RelayInfo } from "./RelayInfo.ts";
import { docRouter } from "./Route.ts";
import { terminalView } from "./Terminal.ts";

export const JOIN_COMMAND = "ssh supervillain.sh";

const ROWS: ReadonlyArray<readonly [string, string, string]> = [
	[
		"Zero friction at game night",
		"Players already have ssh. Share one address, let them in at the door, and play with nothing to install.",
		"ssh handle/table@supervillain.sh",
	],
	[
		"Stage and battlemap in one place",
		"Pin scenes, NPCs, handouts, and trackers on the campaign stage, then drop straight into pixel-art or text combat.",
		"/show · /move · /pr",
	],
	[
		"Plain files on the GM's disk",
		"Your campaign is typed Markdown, text maps, and an append-only JSONL log. Run supervillain to host or create tables.",
		"curl -fsSL https://supervillain.sh/install | sh",
	],
	[
		"Four rulesets built in",
		"Draw Steel, set.world, PF2e Remaster under the ORC License, and freeform, all sharing one log and stage.",
		"Draw Steel · set.world · PF2e · Freeform",
	],
	[
		"Bring an agent live",
		"Attach Claude Code, Codex, Cursor, or T3 Code over MCP to run rolls, moves, and scenes in real time with /undo.",
		"supervillain mcp · mcp-1@supervillain.sh",
	],
];

const copyFieldButton = (
	h: Html.H<Message>,
	id: string,
	text: string,
	copiedBlock: string,
	ariaLabel: string,
	label = "Copy"
): View.Content<Message> => {
	const isCopied = copiedBlock === id;

	return h.button
		.class("code-copy")
		.attrs({
			type: "button",
			"data-copied": isCopied ? "true" : "false",
			"aria-label": isCopied ? `Copied ${ariaLabel}` : `Copy ${ariaLabel}`,
		})
		.on("click", Message.ClickedCopyCode({ id, text }))
		.children(
			h.span
				.class("copy-label copy-idle")
				.attr("aria-hidden", isCopied ? "true" : "false")
				.children(label),
			h.span
				.class("copy-label copy-done")
				.attr("aria-hidden", isCopied ? "false" : "true")
				.children("Copied")
		);
};

const verifyBlockView = (
	relay: RelayInfo,
	copiedBlock: string,
	h: Html.H<Message>
): ReadonlyArray<View.Content<Message>> => {
	if (relay.fingerprint !== "" && relay.knownHostsLine !== "") {
		return [
			h.div
				.class("code-block what-verify-block")
				.children(
					h.div
						.class("code-block-bar")
						.children(
							h.span
								.class("code-block-lang")
								.children("ED25519 fingerprint · compare with SSH prompt"),
							copyFieldButton(
								h,
								"what-fingerprint",
								relay.fingerprint,
								copiedBlock,
								"fingerprint"
							)
						),
					h.pre.children(h.code(relay.fingerprint))
				),
			h.div
				.class("code-block what-verify-block")
				.children(
					h.div
						.class("code-block-bar")
						.children(
							h.span
								.class("code-block-lang")
								.children("Add this to ~/.ssh/known_hosts"),
							copyFieldButton(
								h,
								"what-known-hosts",
								relay.knownHostsLine,
								copiedBlock,
								"known_hosts line"
							)
						),
					h.pre.children(h.code(relay.knownHostsLine))
				),
		];
	}

	const scanCommand = `ssh-keyscan -t ed25519 ${relay.host} | ssh-keygen -lf -`;

	return [
		h.div
			.class("code-block what-verify-block")
			.children(
				h.div
					.class("code-block-bar")
					.children(
						h.span.class("code-block-lang").children("Check live fingerprint"),
						copyFieldButton(
							h,
							"what-keyscan",
							scanCommand,
							copiedBlock,
							"verification command"
						)
					),
				h.pre.children(h.code(scanCommand))
			),
	];
};

export const whatIsDialogView = (
	open: boolean,
	copiedBlock: string,
	h: Html.H<Message>,
	relay: RelayInfo = RELAY_INFO
): View.Content<Message> =>
	h.dialog
		.id("what-is-dialog")
		.class("what-dialog")
		.modal(open)
		.attr("aria-labelledby", "what-is-title")
		.on("cancel", Message.ClickedCloseWhatIs())
		.on("pointerdown", Message.ClickedCloseWhatIs())
		.children(
			h.div
				.class("what-dialog-panel")
				.on("pointerdown", Function.constUndefined)
				.children(
					h.div.class("what-head").children(
						h.div
							.class("what-head-copy")
							.children(
								h.span.class("what-kicker").children("About this command"),
								h.h2
									.id("what-is-title")
									.class("what-title")
									.children(JOIN_COMMAND)
							),
						h.button
							.class("what-close")
							.attrs({
								type: "button",
								"aria-label": "Close dialog",
							})
							.on("click", Message.ClickedCloseWhatIs())
							.children("×")
					),
					h.p
						.class("what-lead")
						.children(
							"Runs OpenSSH in your terminal and opens the supervillain lobby. Nothing is installed on your machine and no account is created."
						),
					h.div
						.class("what-verify")
						.children(
							h.h3.class("what-subhead").children("Verify the host key"),
							h.p
								.class("what-note")
								.children(
									"The first time you connect, ssh shows this server's fingerprint so you can confirm you reached the real host. Compare it with the fingerprint below, or add the line to ",
									h.code("~/.ssh/known_hosts"),
									" before you connect:"
								),
							verifyBlockView(relay, copiedBlock, h)
						),
					h.div.class("what-foot").children(
						h.a
							.class("what-link")
							.attr("href", docRouter({ slug: "playing" }))
							.children("Read the player guide →"),
						h.button
							.class("what-done")
							.attr("type", "button")
							.on("click", Message.ClickedCloseWhatIs())
							.children("Close")
					)
				)
		);

const heroView = (copied: boolean, h: Html.H<Message>): View.Content<Message> =>
	h.section.class("g-hero-wrap").children(
		h.canvas
			.class("g-hero-canvas")
			.attr("aria-hidden", "true")
			.onMount(HeroWaves()),
		h.div.class("g-hero-vignette").attr("aria-hidden", "true"),
		h.div.class("g-hero").children(
			h.button
				.class("g-h1")
				.attrs({
					type: "button",
					"data-copied": copied ? "true" : "false",
					"aria-label": copied
						? "Copied ssh supervillain.sh"
						: "Copy ssh supervillain.sh",
				})
				.on("click", Message.ClickedCopyCommand())
				.children(
					h.span.class("g-ssh").children("ssh"),
					h.span("supervillain.sh")
				),
			h.div.class("g-hero-actions").children(
				h.button
					.class("g-copy-hint")
					.attrs({
						type: "button",
						"data-copied": copied ? "true" : "false",
					})
					.on("click", Message.ClickedCopyCommand())
					.children(
						h.span.class("copy-state").children(
							h.span
								.class("s-idle")
								.attr("aria-hidden", copied ? "true" : "false")
								.children("Click to copy"),
							h.span
								.class("s-done")
								.attr("aria-hidden", copied ? "false" : "true")
								.children("Copied")
						)
					),
				h.span.class("g-hero-sep").attr("aria-hidden", "true").children("·"),
				h.button
					.class("g-copy-hint")
					.attrs({
						type: "button",
						"aria-haspopup": "dialog",
						"aria-controls": "what-is-dialog",
					})
					.on("click", Message.ClickedOpenWhatIs())
					.children("What is this?")
			)
		)
	);

const editorialView = (h: Html.H<Message>): View.Content<Message> =>
	h.section
		.class("g-editorial")
		.children(
			h.div
				.class("g-intro")
				.children(
					h.h2.class("g-statement").children("Your terminal is the table."),
					h.p
						.class("g-substatement")
						.children(
							"No browser tabs, no downloads, no accounts. One ssh command puts everyone at the same campaign stage and board."
						)
				),
			h.div
				.class("g-rows")
				.children(
					ROWS.map(([key, value, command]) =>
						h.div
							.class("g-row")
							.children(
								h.div.class("g-row-k").children(key),
								h.div.class("g-row-v").children(value),
								h.div.class("g-row-cmd").children(command)
							)
					)
				)
		);

export const homeView = (
	model: Model,
	h: Html.H<Message>
): ReadonlyArray<View.Content<Message>> => [
	heroView(model.copied, h),
	terminalView(model.demo, h, model.mapMode, {
		autoplay: model.autoplay,
		autoplayLine: model.autoplayLine,
	}),
	editorialView(h),
	whatIsDialogView(model.whatIsOpen, model.copiedBlock, h),
];
