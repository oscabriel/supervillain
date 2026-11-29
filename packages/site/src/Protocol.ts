import type { View } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import type { RulesetName } from "@supervillain/domain";

import { Message } from "./Model.ts";
import type { Model } from "./Model.ts";
import { PROTOCOL_SNAPSHOT } from "./ProtocolSnapshot.ts";
import { ALL_RULESETS, RULESET_LABELS } from "./ProtocolTypes.ts";
import type {
	CommandDoc,
	MetaToolDoc,
	ParamEntry,
	ProtocolRole,
} from "./ProtocolTypes.ts";
import { docRouter } from "./Route.ts";

export const PROTOCOL_TITLE = "Protocol & MCP reference";

export const PROTOCOL_SUMMARY =
	"Interactive catalog of every MCP tool, typed table command, resource URI, and JSON Schema generated directly from the rules engine.";

export const PROTOCOL_ANCHORS: ReadonlyArray<{
	readonly id: string;
	readonly text: string;
}> = [
	{ id: "mcp-tools", text: "MCP tools" },
	{ id: "table-commands", text: "Table commands" },
	{ id: "mcp-resources", text: "MCP resources" },
	{ id: "campaign-schemas", text: "Campaign schemas" },
	{ id: "log-envelope", text: "Log envelope" },
];

const matchesQuery = (haystack: string, query: string): boolean => {
	const needle = query.trim().toLowerCase();

	return needle === "" || haystack.toLowerCase().includes(needle);
};

const copyButton = (
	h: Html.H<Message>,
	id: string,
	text: string,
	copiedBlock: string,
	label = "Copy schema"
): View.Content<Message> => {
	const isCopied = copiedBlock === id;

	return h.button
		.class("code-copy")
		.attrs({
			type: "button",
			"data-copied": isCopied ? "true" : "false",
			"aria-label": isCopied ? "Copied" : label,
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

const paramsView = (
	h: Html.H<Message>,
	params: ReadonlyArray<ParamEntry>
): View.Content<Message> => {
	if (params.length === 0) {
		return h.p
			.class("proto-empty-params")
			.children("Takes no input arguments.");
	}

	return h.div
		.class("table proto-params")
		.children(
			h.table.children(
				h.thead.children(
					h.tr.children(h.th("Field"), h.th("Type"), h.th("Required"))
				),
				h.tbody.children(
					params.map((param) =>
						h.tr.children(
							h.td.children(h.code(param.name)),
							h.td.children(h.code(param.type)),
							h.td.children(
								h.span
									.class(param.required ? "proto-req" : "proto-opt")
									.children(param.required ? "required" : "optional")
							)
						)
					)
				)
			)
		);
};

const schemaBlock = (
	h: Html.H<Message>,
	id: string,
	jsonText: string,
	copiedBlock: string,
	label = "JSON Schema"
): View.Content<Message> =>
	h.div
		.class("code-block")
		.children(
			h.div
				.class("code-block-bar")
				.children(
					h.span.class("code-block-lang").children(label),
					copyButton(h, id, jsonText, copiedBlock, "Copy")
				),
			h.pre.children(h.code(jsonText))
		);

const metaToolCard = (
	h: Html.H<Message>,
	tool: MetaToolDoc,
	copiedBlock: string
): View.Content<Message> => {
	const badges: Array<View.Content<Message>> = [
		h.span
			.class(tool.gmOnly ? "proto-badge is-gm" : "proto-badge is-player")
			.children(tool.gmOnly ? "GM only" : "Player + GM"),
	];

	if (tool.readOnly) {
		badges.push(h.span.class("proto-badge").children("read-only"));
	}

	return h.details
		.class("proto-card")
		.children(
			h.summary
				.class("proto-card-head")
				.children(
					h.div
						.class("proto-card-title")
						.children(
							h.span
								.class("summary-chevron")
								.attr("aria-hidden", "true")
								.children("▸"),
							h.code.class("proto-tool-name").children(tool.name),
							badges
						),
					h.span.class("proto-card-desc").children(tool.description)
				),
			h.div
				.class("proto-card-body")
				.children(
					paramsView(h, tool.params),
					schemaBlock(h, `meta-${tool.name}`, tool.jsonSchema, copiedBlock)
				)
		);
};

const commandCard = (
	h: Html.H<Message>,
	cmd: CommandDoc,
	ruleset: RulesetName,
	copiedBlock: string
): View.Content<Message> => {
	const bodyChildren: Array<View.Content<Message>> = [
		h.div
			.class("proto-usage-row")
			.children(
				h.span.class("proto-meta-k").children("Slash command"),
				h.code(cmd.usage)
			),
		paramsView(h, cmd.params),
	];

	if (cmd.hostFacts.length > 0) {
		bodyChildren.push(
			h.div
				.class("proto-host-facts")
				.children(
					h.span
						.class("proto-meta-k")
						.children("Host-filled (stripped from MCP)"),
					h.span
						.class("proto-fact-list")
						.children(cmd.hostFacts.map((key) => h.code(key)))
				)
		);
	}

	bodyChildren.push(
		schemaBlock(h, `cmd-${ruleset}-${cmd.type}`, cmd.jsonSchema, copiedBlock)
	);

	return h.details
		.class("proto-card")
		.children(
			h.summary
				.class("proto-card-head")
				.children(
					h.div
						.class("proto-card-title")
						.children(
							h.span
								.class("summary-chevron")
								.attr("aria-hidden", "true")
								.children("▸"),
							h.code.class("proto-tool-name").children(cmd.toolName),
							h.code.class("proto-slash-chip").children(`/${cmd.type}`),
							h.span
								.class(
									cmd.gmOnly ? "proto-badge is-gm" : "proto-badge is-player"
								)
								.children(cmd.gmOnly ? "GM only" : "Player + GM")
						),
					h.span.class("proto-card-desc").children(cmd.summary)
				),
			h.div.class("proto-card-body").children(bodyChildren)
		);
};

const controlsView = (
	h: Html.H<Message>,
	ruleset: RulesetName,
	role: ProtocolRole,
	query: string,
	shownCommands: number,
	totalCommands: number
): View.Content<Message> =>
	h.div.class("proto-controls").children(
		h.div.class("proto-control-row").children(
			h.div
				.class("proto-group")
				.attrs({ role: "group", "aria-label": "Ruleset" })
				.children(
					ALL_RULESETS.map((each) =>
						h.button
							.class(each === ruleset ? "proto-tab is-active" : "proto-tab")
							.attrs({
								type: "button",
								"aria-pressed": each === ruleset ? "true" : "false",
							})
							.on("click", Message.ClickedProtocolRuleset({ ruleset: each }))
							.children(RULESET_LABELS[each])
					)
				),
			h.div
				.class("proto-group")
				.attrs({ role: "group", "aria-label": "Seat role" })
				.children(
					h.button
						.class(role === "gm" ? "proto-tab is-active" : "proto-tab")
						.attrs({
							type: "button",
							"aria-pressed": role === "gm" ? "true" : "false",
						})
						.on("click", Message.ClickedProtocolRole({ role: "gm" }))
						.children("GM (full)"),
					h.button
						.class(role === "player" ? "proto-tab is-active" : "proto-tab")
						.attrs({
							type: "button",
							"aria-pressed": role === "player" ? "true" : "false",
						})
						.on("click", Message.ClickedProtocolRole({ role: "player" }))
						.children("Player (seat-safe)")
				)
		),
		h.div.class("proto-search-row").children(
			h.input
				.class("proto-search")
				.attrs({
					type: "search",
					placeholder:
						"Filter tools, commands, or /slash usage (for example move, roll, show)...",
					"aria-label": "Filter tools and commands",
				})
				.value(query)
				.on("input", ({ value }) =>
					Message.TypedProtocolQuery({ query: value })
				),
			h.span.class("proto-count").children(
				`${shownCommands} of ${totalCommands} commands · `,
				h.a
					.class("proto-download")
					.attrs({
						href: `/schemas/mcp/${ruleset}.json`,
						download: "",
					})
					.children(`${ruleset}.json`)
			)
		)
	);

const commandGroupView = (
	h: Html.H<Message>,
	title: string,
	commands: ReadonlyArray<CommandDoc>,
	ruleset: RulesetName,
	copiedBlock: string
): ReadonlyArray<View.Content<Message>> =>
	commands.length === 0
		? []
		: [
				h.h3.class("proto-subhead").children(`${title} (${commands.length})`),
				h.div
					.class("proto-list")
					.children(
						commands.map((cmd) => commandCard(h, cmd, ruleset, copiedBlock))
					),
			];

export const protocolContentView = (
	model: Model,
	h: Html.H<Message>
): ReadonlyArray<View.Content<Message>> => {
	const ruleset = model.protocolRuleset;
	const role = model.protocolRole;
	const query = model.protocolQuery;
	const isGm = role === "gm";

	const allMeta = PROTOCOL_SNAPSHOT.metaTools.filter(
		(tool) => tool.rulesets.includes(ruleset) && (isGm || !tool.gmOnly)
	);

	const visibleMeta = allMeta.filter((tool) =>
		matchesQuery(`${tool.name} ${tool.description}`, query)
	);

	const allCommands = PROTOCOL_SNAPSHOT.commands[ruleset].filter(
		(cmd) => isGm || !cmd.gmOnly
	);

	const visibleCommands = allCommands.filter((cmd) =>
		matchesQuery(
			`${cmd.toolName} /${cmd.type} ${cmd.usage} ${cmd.summary}`,
			query
		)
	);

	const rulesetCommands = visibleCommands.filter(
		(cmd) => cmd.scope === "ruleset"
	);

	const stageCommands = visibleCommands.filter((cmd) => cmd.scope === "stage");
	const coreCommands = visibleCommands.filter((cmd) => cmd.scope === "core");

	const visibleResources = PROTOCOL_SNAPSHOT.resources.filter(
		(res) =>
			(isGm || !res.gmOnly) &&
			matchesQuery(`${res.uri} ${res.name} ${res.description}`, query)
	);

	const commandBlocks: Array<View.Content<Message>> =
		visibleCommands.length === 0
			? [
					h.p
						.class("proto-empty")
						.children("No table commands match that filter."),
				]
			: [
					...commandGroupView(
						h,
						`${RULESET_LABELS[ruleset]} commands`,
						rulesetCommands,
						ruleset,
						model.copiedBlock
					),
					...commandGroupView(
						h,
						"Campaign stage",
						stageCommands,
						ruleset,
						model.copiedBlock
					),
					...commandGroupView(
						h,
						"Core table",
						coreCommands,
						ruleset,
						model.copiedBlock
					),
				];

	return [
		h.p
			.class("proto-intro")
			.children(
				"Supervillain has no cloud REST API. Every table runs locally on the GM's machine and exposes its typed domain commands over MCP (",
				h.code("supervillain mcp"),
				" locally or the ",
				h.code("mcp-1@supervillain.sh"),
				" SSH subsystem). See ",
				h.a
					.attr("href", docRouter({ slug: "agents" }))
					.children("Connect an agent"),
				" for setup."
			),
		controlsView(
			h,
			ruleset,
			role,
			query,
			visibleCommands.length,
			allCommands.length
		),
		h.section
			.class("proto-section")
			.children(
				h.h2.id("mcp-tools").children("MCP tools"),
				h.p
					.class("proto-note")
					.children(
						"Built-in control plane tools for reading seat state, waiting on live table changes, validating campaign files, and running batches."
					),
				visibleMeta.length === 0
					? h.p
							.class("proto-empty")
							.children("No built-in tools match that filter.")
					: h.div
							.class("proto-list")
							.children(
								visibleMeta.map((tool) =>
									metaToolCard(h, tool, model.copiedBlock)
								)
							)
			),
		h.section
			.class("proto-section")
			.children(
				h.h2.id("table-commands").children("Table commands"),
				h.p
					.class("proto-note")
					.children(
						"Every slash command is exposed as a typed cmd_* MCP tool with host-fact fields stripped and enforced by the same pure rules engine. Click any command to inspect its parameters and JSON Schema."
					),
				commandBlocks
			),
		h.section
			.class("proto-section")
			.children(
				h.h2.id("mcp-resources").children("MCP resources"),
				h.p
					.class("proto-note")
					.children(
						"Read-only URIs exposed by the table over MCP. Toggle Player vs. GM above to inspect the visibility boundary."
					),
				h.div
					.class("table")
					.children(
						h.table.children(
							h.thead.children(
								h.tr.children(
									h.th("URI"),
									h.th("Access"),
									h.th("MIME"),
									h.th("Description")
								)
							),
							h.tbody.children(
								visibleResources.map((res) =>
									h.tr.children(
										h.td.children(h.code(res.uri)),
										h.td.children(
											h.span
												.class(
													res.gmOnly
														? "proto-badge is-gm"
														: "proto-badge is-player"
												)
												.children(res.gmOnly ? "GM only" : "Player + GM")
										),
										h.td.children(h.code(res.mimeType)),
										h.td(res.description)
									)
								)
							)
						)
					)
			),
		h.section
			.class("proto-section")
			.children(
				h.h2.id("campaign-schemas").children("Campaign schemas"),
				h.p
					.class("proto-note")
					.children(
						"Run ",
						h.code("supervillain schema <campaign-dir>"),
						" to write Draft 2020-12 or Draft 07 JSON Schema files for your campaign's ruleset, or let a GM agent read ",
						h.code("supervillain://schema/{kind}"),
						" live."
					),
				h.div
					.class("table")
					.children(
						h.table.children(
							h.thead.children(
								h.tr.children(
									h.th("Kind"),
									h.th("Files"),
									h.th("Resource URI"),
									h.th("Purpose")
								)
							),
							h.tbody.children(
								PROTOCOL_SNAPSHOT.campaignSchemas.map((entry) =>
									h.tr.children(
										h.td.children(h.code(entry.kind)),
										h.td.children(h.code(entry.glob)),
										h.td.children(h.code(entry.uri)),
										h.td(entry.purpose)
									)
								)
							)
						)
					)
			),
		h.section.class("proto-section").children(
			h.h2.id("log-envelope").children("Log envelope"),
			h.p.class("proto-note").children(
				"Every accepted command appends deterministic JSON objects to ",
				h.code("events.jsonl"),
				", one line per event. Download ",
				h.a
					.class("proto-download")
					.attrs({
						href: "/schemas/envelope.schema.json",
						download: "",
					})
					.children("envelope.schema.json"),
				" or inspect the schema below."
			),
			schemaBlock(
				h,
				"envelope-schema",
				PROTOCOL_SNAPSHOT.envelopeSchemaJson,
				model.copiedBlock,
				"JSON Schema · events.jsonl"
			)
		),
	];
};
