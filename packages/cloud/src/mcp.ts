import { SeatSnapshotSchema } from "@supervillain/cloud-protocol";
import type { SeatRole } from "@supervillain/cloud-protocol";
import {
	codexText,
	commandInputFields,
	commandsFor,
	GM,
	helpText,
	ifDefined,
	isMember,
	isRefused,
	KNOCK_FIRST,
	notInParty,
	parseInputLine,
	plainText,
	sheetOf,
	sheetTargetFor,
	stagedCardOf,
	unknownHelpTopic,
} from "@supervillain/domain";
import type { RulesetName, TableEvent } from "@supervillain/domain";
import { Effect, Option, Predicate, Result, Schema } from "effect";

import { TableEngine } from "./TableEngine.ts";

const MCP_PROTOCOL_VERSION = "2025-11-25";

const MCP_SERVER_NAME = "supervillain-cloud";

const DEFAULT_SERVER_VERSION = "0.8.1";

const CODEX_PREFIX = "supervillain://codex/";

const JsonRpcIdSchema = Schema.Union([
	Schema.String,
	Schema.Finite,
	Schema.Null,
]);

const JsonRpcRequestSchema = Schema.Struct({
	jsonrpc: Schema.Literal("2.0"),
	id: Schema.optionalKey(JsonRpcIdSchema),
	method: Schema.String,
	params: Schema.optionalKey(Schema.JsonObject),
});

const decodeJson = Schema.decodeUnknownResult(
	Schema.fromJsonString(Schema.Unknown)
);

const decodeRequest = Schema.decodeUnknownResult(JsonRpcRequestSchema);

const decodeUriComponent = Option.liftThrowable(decodeURIComponent);

const decodeJsonObject = Schema.decodeUnknownOption(Schema.JsonObject);

const encodeSnapshot = Schema.encodeEffect(
	Schema.fromJsonString(SeatSnapshotSchema)
);

const DonePayloadSchema = Schema.Struct({
	seqs: Schema.Array(Schema.Int),
	text: Schema.optionalKey(Schema.String),
	lines: Schema.optionalKey(Schema.Array(Schema.String)),
});

const encodeDonePayload = Schema.encodeEffect(
	Schema.fromJsonString(DonePayloadSchema)
);

export interface JsonRpcResponse {
	readonly jsonrpc: "2.0";
	readonly id: string | number | null;
	readonly result?: Schema.JsonObject;
	readonly error?: { readonly code: number; readonly message: string };
}

export type McpJsonRpcResponse = JsonRpcResponse;

export interface McpRequestOptions {
	readonly serverVersion?: string;
}

export interface McpRequestOutcome {
	readonly response: JsonRpcResponse | undefined;
	readonly mutated: boolean;
	readonly events: ReadonlyArray<TableEvent>;
	readonly turnedActor?: string;
}

interface Answered {
	readonly response: JsonRpcResponse;
	readonly mutated: boolean;
	readonly events: ReadonlyArray<TableEvent>;
	readonly turnedActor?: string;
}

const readOnly = (response: JsonRpcResponse): Answered => ({
	response,
	mutated: false,
	events: [],
});

const mutating = (
	response: JsonRpcResponse,
	events: ReadonlyArray<TableEvent>
): Answered => ({ response, mutated: true, events });

const NOTIFIED: McpRequestOutcome = {
	response: undefined,
	mutated: false,
	events: [],
};

const okResult = (
	id: string | number | null,
	result: Schema.JsonObject
): JsonRpcResponse => ({ jsonrpc: "2.0", id, result });

const errResult = (
	id: string | number | null,
	code: number,
	message: string
): JsonRpcResponse => ({ jsonrpc: "2.0", id, error: { code, message } });

const toolText = (text: string, isError = false): Schema.JsonObject => ({
	content: [{ type: "text", text }],
	isError,
});

const stringParam = (
	params: Schema.JsonObject | undefined,
	key: string
): string | undefined => {
	const value = params?.[key];

	return Predicate.isString(value) ? value : undefined;
};

const objectParam = (
	params: Schema.JsonObject | undefined,
	key: string
): Schema.JsonObject => {
	const value = params?.[key];
	const decoded = decodeJsonObject(value);

	return Option.isSome(decoded) ? decoded.value : {};
};

const NO_INPUT: Schema.JsonObject = {
	type: "object",
	properties: {},
	additionalProperties: false,
};

const decodeRequired = Schema.decodeUnknownOption(Schema.Array(Schema.String));

const commandInputSchema = (
	fields: Schema.Struct.Fields
): Schema.JsonObject => {
	if (Object.keys(fields).length === 0) {
		return NO_INPUT;
	}

	const { schema, definitions } = Schema.toJsonSchemaDocument(
		Schema.Struct(fields),
		{ onExcessProperty: "error", generateDescriptions: true }
	);

	const defs =
		Object.keys(definitions).length === 0 ? {} : { $defs: definitions };

	const built = decodeJsonObject({
		...schema,
		...defs,
		type: "object",
		properties: Option.getOrElse(
			decodeJsonObject(schema.properties),
			() => ({})
		),
		required: Option.getOrElse(decodeRequired(schema.required), () => []),
		additionalProperties: false,
	});

	return Option.getOrElse(built, () => NO_INPUT);
};

const listTools = (role: SeatRole, ruleset: RulesetName): Schema.JsonArray => {
	const base: Array<Schema.JsonObject> = [
		{
			name: "get_table_state",
			description:
				"Read the table's current state, projected for your seat (players never see GM notes or prep).",
			inputSchema: {
				type: "object",
				properties: {},
				additionalProperties: false,
			},
		},
		{
			name: "send_line",
			description:
				"Send a chat line or slash command exactly as typed at a seat.",
			inputSchema: {
				type: "object",
				properties: { line: { type: "string" } },
				required: ["line"],
				additionalProperties: false,
			},
		},
		{
			name: "help",
			description: "Read table help for a command topic or overall summary.",
			inputSchema: {
				type: "object",
				properties: { topic: { type: "string" } },
				additionalProperties: false,
			},
		},
	];

	const cmdTools: Array<Schema.JsonObject> = commandsFor(ruleset)
		.filter((spec) => role === "gm" || !spec.gmOnly)
		.flatMap((spec) => {
			const fields = commandInputFields(spec.type);

			return fields === undefined
				? []
				: [
						{
							name: `cmd_${spec.type}`,
							description: spec.summary,
							inputSchema: commandInputSchema(fields),
						},
					];
		});

	return [...base, ...cmdTools];
};

const listResources = (role: SeatRole): Schema.JsonArray => {
	const base: Array<Schema.JsonObject> = [
		{
			uri: "supervillain://table/state",
			name: "Table State",
			mimeType: "application/json",
		},
	];

	return role === "gm"
		? [
				...base,
				{
					uri: "supervillain://table/log",
					name: "Campaign Log (JSONL)",
					mimeType: "application/x-ndjson",
				},
			]
		: base;
};

const readResource = Effect.fn("cloudMcp.readResource")(function* (
	id: string | number | null,
	role: SeatRole,
	actor: string,
	uri: string | undefined
): Effect.fn.Return<JsonRpcResponse, never, TableEngine> {
	const engine = yield* TableEngine;

	if (uri === "supervillain://table/state") {
		const snapshot = yield* engine.projectSnapshot(role, actor);

		const text = yield* encodeSnapshot(snapshot).pipe(
			Effect.orElseSucceed(() => "{}")
		);

		return okResult(id, {
			contents: [{ uri, mimeType: "application/json", text }],
		});
	}

	if (uri === "supervillain://table/log") {
		if (role !== "gm") {
			return errResult(
				id,
				-32_003,
				"Only the GM can read the full campaign log."
			);
		}

		const logText = yield* engine.exportLog.pipe(
			Effect.orElseSucceed(() => "")
		);

		return okResult(id, {
			contents: [{ uri, mimeType: "application/x-ndjson", text: logText }],
		});
	}

	if (uri !== undefined && uri.startsWith(CODEX_PREFIX)) {
		const decodedKey = decodeUriComponent(uri.slice(CODEX_PREFIX.length));

		if (Option.isNone(decodedKey)) {
			return errResult(
				id,
				-32_602,
				`Malformed percent-encoding in resource URI: ${uri}`
			);
		}

		const key = decodedKey.value;
		const current = yield* engine.state;
		const staged = stagedCardOf(current, key);

		if (staged === undefined) {
			return errResult(id, -32_004, `No card "${key}" is on the stage.`);
		}

		const text = codexText(current, staged.key);

		return okResult(id, {
			contents: [
				{
					uri,
					mimeType: "text/plain",
					text: isRefused(text) ? text.refusal : text,
				},
			],
		});
	}

	return errResult(id, -32_004, `Unknown resource: ${uri ?? "(none)"}`);
});

const callSendLine = Effect.fn("cloudMcp.callSendLine")(function* (
	id: string | number | null,
	role: SeatRole,
	actor: string,
	ruleset: RulesetName,
	line: string | undefined
): Effect.fn.Return<Answered, never, TableEngine> {
	const engine = yield* TableEngine;

	if (line === undefined || line.length > 2048) {
		return readOnly(
			okResult(
				id,
				toolText("send_line requires a line of at most 2048 characters.", true)
			)
		);
	}

	const parsed = parseInputLine(line, "chat", ruleset);

	if (role !== "gm" && parsed.kind === "sheet") {
		const current = yield* engine.state;
		const target = sheetTargetFor(current, actor, parsed.who, ruleset);

		if (target === undefined) {
			return readOnly(okResult(id, toolText(notInParty(parsed.who), true)));
		}

		const text = sheetOf(current, target, ruleset);

		return readOnly(
			okResult(
				id,
				isRefused(text) ? toolText(text.refusal, true) : toolText(text)
			)
		);
	}

	const reply = yield* engine.handleLine(role, actor, line, "seat");

	if (reply.kind === "refusal") {
		return readOnly(okResult(id, toolText(reply.text, true)));
	}

	if (reply.kind === "message") {
		const answered = readOnly(okResult(id, toolText(reply.text)));

		return reply.turnedActor === undefined
			? answered
			: { ...answered, mutated: true, turnedActor: reply.turnedActor };
	}

	if (reply.kind === "done") {
		const text = reply.lines.map(plainText).join("\n");

		const json = yield* encodeDonePayload({
			seqs: [...reply.seqs],
			...ifDefined(text === "" ? undefined : text, (value) => ({
				text: value,
			})),
		}).pipe(Effect.orElseSucceed(() => "{}"));

		return mutating(okResult(id, toolText(json)), reply.events);
	}

	return readOnly(okResult(id, toolText("Nothing sent.", true)));
});

const callTool = Effect.fn("cloudMcp.callTool")(function* (
	id: string | number | null,
	role: SeatRole,
	actor: string,
	ruleset: RulesetName,
	params: Schema.JsonObject | undefined
): Effect.fn.Return<Answered, never, TableEngine> {
	const engine = yield* TableEngine;
	const name = stringParam(params, "name");
	const args = objectParam(params, "arguments");

	if (name === "get_table_state") {
		const snapshot = yield* engine.projectSnapshot(role, actor);

		const text = yield* encodeSnapshot(snapshot).pipe(
			Effect.orElseSucceed(() => "{}")
		);

		return readOnly(okResult(id, toolText(text)));
	}

	if (name === "help") {
		const topic = stringParam(args, "topic");
		const unknown = unknownHelpTopic(topic, ruleset);

		return readOnly(
			okResult(
				id,
				unknown === undefined
					? toolText(
							helpText(role === "gm" ? GM : actor, topic, "seat", ruleset)
						)
					: toolText(unknown, true)
			)
		);
	}

	if (name === "send_line") {
		return yield* callSendLine(
			id,
			role,
			actor,
			ruleset,
			stringParam(args, "line")
		);
	}

	if (name !== undefined && name.startsWith("cmd_")) {
		const cmdType = name.slice(4);
		const reply = yield* engine.handleCommandInput(role, actor, cmdType, args);

		if (reply.kind === "refusal") {
			return readOnly(okResult(id, toolText(reply.text, true)));
		}

		if (reply.kind === "done") {
			const json = yield* encodeDonePayload({
				seqs: [...reply.seqs],
				lines: reply.lines.map(plainText),
			}).pipe(Effect.orElseSucceed(() => "{}"));

			return mutating(okResult(id, toolText(json)), reply.events);
		}

		return readOnly(
			okResult(id, toolText("Command produced no result.", true))
		);
	}

	return readOnly(errResult(id, -32_602, `Unknown tool: ${name ?? "(none)"}`));
});

export const handleMcpRequest = Effect.fn("cloudMcp.handleRequest")(function* (
	role: SeatRole,
	actor: string,
	rawBody: string,
	options: McpRequestOptions = {}
): Effect.fn.Return<McpRequestOutcome, never, TableEngine> {
	const engine = yield* TableEngine;
	const json = decodeJson(rawBody);

	if (Result.isFailure(json)) {
		return readOnly(
			errResult(null, -32_700, `Parse error: ${json.failure.message}`)
		);
	}

	const decoded = decodeRequest(json.success);

	if (Result.isFailure(decoded)) {
		return readOnly(
			errResult(
				null,
				-32_600,
				`Invalid JSON-RPC request: ${decoded.failure.message}`
			)
		);
	}

	const request = decoded.success;

	if (request.id === undefined) {
		return NOTIFIED;
	}

	const { id } = request;

	if (role !== "gm") {
		if (actor.startsWith("guest:")) {
			return readOnly(
				errResult(id, -32_001, "An agent needs an SSH key to join a table.")
			);
		}

		const current = yield* engine.state;

		if (!isMember(current, actor)) {
			return readOnly(errResult(id, -32_001, KNOCK_FIRST));
		}
	}

	if (request.method === "ping") {
		return readOnly(okResult(id, {}));
	}

	const meta = yield* engine.meta;
	const { ruleset } = meta;

	if (request.method === "initialize") {
		return readOnly(
			okResult(id, {
				protocolVersion: MCP_PROTOCOL_VERSION,
				capabilities: { tools: {}, resources: {} },
				serverInfo: {
					name: MCP_SERVER_NAME,
					version: options.serverVersion ?? DEFAULT_SERVER_VERSION,
				},
				instructions: `You are seated at the hosted supervillain table "${meta.handle}/${meta.table}", playing ${ruleset}, as ${role === "gm" ? "its GM" : "a player"}.`,
			})
		);
	}

	if (request.method === "tools/list") {
		return readOnly(okResult(id, { tools: listTools(role, ruleset) }));
	}

	if (request.method === "resources/list") {
		return readOnly(okResult(id, { resources: listResources(role) }));
	}

	if (request.method === "resources/read") {
		return readOnly(
			yield* readResource(id, role, actor, stringParam(request.params, "uri"))
		);
	}

	if (request.method === "tools/call") {
		return yield* callTool(id, role, actor, ruleset, request.params);
	}

	return readOnly(
		errResult(id, -32_601, `Method not found: ${request.method}`)
	);
});

export const handleMcpJsonRpc = Effect.fn("cloudMcp.handleJsonRpc")(function* (
	role: SeatRole,
	actor: string,
	rawBody: string
): Effect.fn.Return<JsonRpcResponse, never, TableEngine> {
	const outcome = yield* handleMcpRequest(role, actor, rawBody);

	return outcome.response ?? okResult(null, {});
});
