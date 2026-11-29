import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

import {
	ClaimHandleResponseSchema,
	PullResponseSchema,
	PushRequestSchema,
	PushResponseSchema,
	TableStatusSchema,
} from "@supervillain/cloud-protocol";
import type {
	ClaimHandleResponse,
	PullResponse,
	PushRequest,
	PushResponse,
	TableStatus,
} from "@supervillain/cloud-protocol";
import { ifDefined } from "@supervillain/domain";
import {
	Effect,
	FileSystem,
	Match,
	Option,
	Path,
	Predicate,
	Result,
	Schema,
	Stream,
} from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";

import { bundleCampaign, isSyncedPath } from "./bundle.ts";
import type { CloudSigner } from "./signer.ts";

export class CloudClientError extends Schema.TaggedError<CloudClientError>()(
	"CloudClientError",
	{
		message: Schema.String,
		status: Schema.optionalKey(Schema.Int),
		transient: Schema.optionalKey(Schema.Boolean),
		cause: Schema.optionalKey(Schema.Defect()),
	}
) {}

const ErrorBodySchema = Schema.fromJsonString(
	Schema.Struct({ error: Schema.String })
);

const decodeErrorBody = Schema.decodeOption(ErrorBodySchema);

const encodePushRequest = Schema.encodeEffect(
	Schema.fromJsonString(PushRequestSchema)
);

const decodeClaimResponse = Schema.decodeEffect(
	Schema.fromJsonString(ClaimHandleResponseSchema)
);

const decodePushResponse = Schema.decodeEffect(
	Schema.fromJsonString(PushResponseSchema)
);

const decodePullResponse = Schema.decodeEffect(
	Schema.fromJsonString(PullResponseSchema)
);

const decodeStatusResponse = Schema.decodeEffect(
	Schema.fromJsonString(TableStatusSchema)
);

const ResetResponseSchema = Schema.Struct({
	seq: Schema.optionalKey(Schema.Int),
});

export type ResetResponse = typeof ResetResponseSchema.Type;

const decodeResetResponse = Schema.decodeEffect(
	Schema.fromJsonString(ResetResponseSchema)
);

const JsonRpcIdSchema = Schema.Union([
	Schema.String,
	Schema.Finite,
	Schema.Null,
]);

const decodeJsonRpcId = Schema.decodeOption(
	Schema.fromJsonString(Schema.Struct({ id: JsonRpcIdSchema }))
);

const encodeJsonRpcError = Schema.encodeOption(
	Schema.fromJsonString(
		Schema.Struct({
			jsonrpc: Schema.Literal("2.0"),
			id: JsonRpcIdSchema,
			error: Schema.Struct({ code: Schema.Int, message: Schema.String }),
		})
	)
);

const encodeQuoted = Schema.encodeOption(Schema.fromJsonString(Schema.String));

const quoted = (text: string): string =>
	Option.getOrElse(encodeQuoted(text), () => text);

const UTF8 = new TextEncoder();

const JSON_RPC_INTERNAL_ERROR = -32_603;

const trimSlash = (url: string): string =>
	url.endsWith("/") ? url.slice(0, -1) : url;

export type CloudMethod = "GET" | "POST" | "PUT";

const requestFor = (method: CloudMethod, url: string) =>
	Match.value(method).pipe(
		Match.when("GET", () => HttpClientRequest.get(url)),
		Match.when("POST", () => HttpClientRequest.post(url)),
		Match.when("PUT", () => HttpClientRequest.put(url)),
		Match.exhaustive
	);

export interface SignedResponse {
	readonly url: string;
	readonly status: number;
	readonly text: string;
}

const parseUrl = (text: string): Effect.Effect<URL, CloudClientError> =>
	URL.canParse(text)
		? Effect.succeed(new URL(text))
		: Effect.fail(new CloudClientError({ message: `invalid URL ${text}` }));

export const signedFetch = Effect.fn("cloudClient.signedFetch")(function* (
	endpoint: string,
	signer: CloudSigner,
	method: CloudMethod,
	pathAndQuery: string,
	body: string | undefined
): Effect.fn.Return<SignedResponse, CloudClientError, HttpClient.HttpClient> {
	const client = yield* HttpClient.HttpClient;
	const url = yield* parseUrl(`${trimSlash(endpoint)}${pathAndQuery}`);
	const bytes = body === undefined ? new Uint8Array(0) : UTF8.encode(body);

	const headers = yield* signer
		.sign({
			method,
			pathAndQuery: `${url.pathname}${url.search}`,
			host: url.host,
			body: bytes,
		})
		.pipe(
			Effect.mapError(
				(cause) => new CloudClientError({ message: cause.message, cause })
			)
		);

	const withHeaders = HttpClientRequest.setHeaders(
		requestFor(method, url.href),
		{ ...headers }
	);

	const req =
		bytes.length === 0
			? withHeaders
			: HttpClientRequest.bodyUint8Array(
					withHeaders,
					bytes,
					"application/json"
				);

	const res = yield* client.execute(req).pipe(
		Effect.mapError(
			(cause) =>
				new CloudClientError({
					message: `request to ${url.href} failed: ${cause.message}`,
					transient: true,
					cause,
				})
		)
	);

	const text = yield* res.text.pipe(
		Effect.mapError(
			(cause) =>
				new CloudClientError({
					message: `cannot read response from ${url.href}: ${cause.message}`,
					transient: true,
					cause,
				})
		)
	);

	return { url: url.href, status: res.status, text };
});

const isOk = (status: number): boolean => status >= 200 && status < 300;

const statusFailure = (res: SignedResponse): CloudClientError => {
	const parsed = decodeErrorBody(res.text);

	const reason = Option.isSome(parsed)
		? parsed.value.error
		: res.text.trim() || `HTTP ${res.status}`;

	return new CloudClientError({
		message: reason,
		status: res.status,
		...ifDefined(res.status >= 500 ? true : undefined, (transient) => ({
			transient,
		})),
	});
};

const sendSigned = <A>(
	endpoint: string,
	signer: CloudSigner,
	method: CloudMethod,
	pathAndQuery: string,
	body: string | undefined,
	decode: (text: string) => Effect.Effect<A, Schema.SchemaError>
) =>
	Effect.gen(function* () {
		const res = yield* signedFetch(
			endpoint,
			signer,
			method,
			pathAndQuery,
			body
		);

		if (!isOk(res.status)) {
			return yield* statusFailure(res);
		}

		return yield* decode(res.text).pipe(
			Effect.mapError(
				(cause) =>
					new CloudClientError({
						message: `unexpected response from ${res.url}: ${cause.message}`,
						cause,
					})
			)
		);
	});

const tablePath = (handle: string, table: string, action: string): string =>
	`/api/tables/${encodeURIComponent(handle)}/${encodeURIComponent(table)}/${action}`;

export const claimCloudHandle = Effect.fn("cloudClient.claimHandle")(function* (
	endpoint: string,
	signer: CloudSigner,
	handle: string
): Effect.fn.Return<
	ClaimHandleResponse,
	CloudClientError,
	HttpClient.HttpClient
> {
	return yield* sendSigned(
		endpoint,
		signer,
		"POST",
		`/api/handles/${encodeURIComponent(handle)}/claim`,
		"",
		decodeClaimResponse
	);
});

export const pushCloudCampaign = Effect.fn("cloudClient.pushCampaign")(
	function* (
		endpoint: string,
		signer: CloudSigner,
		handle: string,
		table: string,
		dir: string,
		options: {
			readonly withLog?: boolean;
			readonly lobby?: boolean;
			readonly previousHashes?: ReadonlyMap<string, string>;
		} = {}
	): Effect.fn.Return<
		{
			readonly response: PushResponse;
			readonly hashes: ReadonlyMap<string, string>;
		},
		CloudClientError,
		HttpClient.HttpClient | FileSystem.FileSystem | Path.Path
	> {
		const bundled = yield* bundleCampaign(dir, {
			...ifDefined(options.withLog, (withLog) => ({ withLog })),
		}).pipe(
			Effect.mapError(
				(cause) => new CloudClientError({ message: cause.message, cause })
			)
		);

		const prev = options.previousHashes;
		const nextHashes = new Map<string, string>();

		for (const file of bundled.files) {
			nextHashes.set(file.path, file.sha256);
		}

		const changedFiles =
			prev === undefined
				? bundled.files
				: bundled.files.filter((file) => prev.get(file.path) !== file.sha256);

		const deletePaths =
			prev === undefined
				? undefined
				: [...prev.keys()].filter((rel) => !nextHashes.has(rel));

		const payload: PushRequest = {
			compiled: bundled.compiled,
			files: [...changedFiles],
			...ifDefined(deletePaths, (paths) => ({ deletePaths: paths })),
			...ifDefined(bundled.logJsonl, (logJsonl) => ({ logJsonl })),
			...ifDefined(options.lobby, (lobby) => ({ lobby })),
		};

		const body = yield* encodePushRequest(payload).pipe(
			Effect.mapError(
				(cause) => new CloudClientError({ message: cause.message, cause })
			)
		);

		const response = yield* sendSigned(
			endpoint,
			signer,
			"PUT",
			tablePath(handle, table, "push"),
			body,
			decodePushResponse
		);

		return { response, hashes: nextHashes };
	}
);

const refuseLocked = (
	fs: FileSystem.FileSystem,
	lockPath: string
): Effect.Effect<void, CloudClientError> =>
	fs.exists(lockPath).pipe(
		Effect.mapError(
			(cause) =>
				new CloudClientError({
					message: `cannot check ${lockPath}: ${cause.message}`,
					cause,
				})
		),
		Effect.flatMap((locked) =>
			locked
				? Effect.fail(
						new CloudClientError({
							message:
								"cannot pull while a local host holds events.lock; stop supervillain host first",
						})
					)
				: Effect.void
		)
	);

const writeAtomic = (
	fs: FileSystem.FileSystem,
	path: Path.Path,
	target: string,
	label: string,
	content: string
): Effect.Effect<void, CloudClientError> => {
	const staged = `${target}.tmp.${randomBytes(8).toString("hex")}`;

	return fs.makeDirectory(path.dirname(target), { recursive: true }).pipe(
		Effect.andThen(fs.writeFileString(staged, content)),
		Effect.andThen(fs.rename(staged, target)),
		Effect.onError(() => fs.remove(staged).pipe(Effect.ignore)),
		Effect.mapError(
			(cause) =>
				new CloudClientError({
					message: `cannot write ${label}: ${cause.message}`,
					cause,
				})
		)
	);
};

export const pullCloudCampaign = Effect.fn("cloudClient.pullCampaign")(
	function* (
		endpoint: string,
		signer: CloudSigner,
		handle: string,
		table: string,
		targetDir: string,
		options: { readonly logOnly?: boolean } = {}
	): Effect.fn.Return<
		PullResponse,
		CloudClientError,
		HttpClient.HttpClient | FileSystem.FileSystem | Path.Path
	> {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const lockPath = path.join(targetDir, "events.lock");

		yield* refuseLocked(fs, lockPath);

		const pulled = yield* sendSigned(
			endpoint,
			signer,
			"GET",
			tablePath(handle, table, "pull"),
			undefined,
			decodePullResponse
		);

		const files = options.logOnly === true ? [] : pulled.files;
		const unsafe = files.find((file) => !isSyncedPath(file.path));

		if (unsafe !== undefined) {
			return yield* new CloudClientError({
				message: `refusing to pull unsafe path ${quoted(unsafe.path)}`,
			});
		}

		yield* fs.makeDirectory(targetDir, { recursive: true }).pipe(
			Effect.mapError(
				(cause) =>
					new CloudClientError({
						message: `cannot create ${targetDir}: ${cause.message}`,
						cause,
					})
			)
		);

		yield* refuseLocked(fs, lockPath);

		if (pulled.logJsonl !== "") {
			yield* writeAtomic(
				fs,
				path,
				path.join(targetDir, "events.jsonl"),
				"events.jsonl",
				pulled.logJsonl
			);
		}

		for (const file of files) {
			yield* writeAtomic(
				fs,
				path,
				path.join(targetDir, ...file.path.split("/")),
				file.path,
				file.content
			);
		}

		return pulled;
	}
);

export const getCloudTableStatus = Effect.fn("cloudClient.status")(function* (
	endpoint: string,
	signer: CloudSigner,
	handle: string,
	table: string
): Effect.fn.Return<TableStatus, CloudClientError, HttpClient.HttpClient> {
	return yield* sendSigned(
		endpoint,
		signer,
		"GET",
		tablePath(handle, table, "status"),
		undefined,
		decodeStatusResponse
	);
});

export const resetCloudTable = Effect.fn("cloudClient.reset")(function* (
	endpoint: string,
	signer: CloudSigner,
	handle: string,
	table: string
): Effect.fn.Return<ResetResponse, CloudClientError, HttpClient.HttpClient> {
	return yield* sendSigned(
		endpoint,
		signer,
		"POST",
		tablePath(handle, table, "reset"),
		"",
		decodeResetResponse
	);
});

const mcpPath = (handle: string, table: string): string =>
	`/mcp/${encodeURIComponent(handle)}/${encodeURIComponent(table)}`;

export const postCloudMcp = Effect.fn("cloudClient.postMcp")(function* (
	endpoint: string,
	signer: CloudSigner,
	handle: string,
	table: string,
	message: string
): Effect.fn.Return<
	Option.Option<string>,
	CloudClientError,
	HttpClient.HttpClient
> {
	const res = yield* signedFetch(
		endpoint,
		signer,
		"POST",
		mcpPath(handle, table),
		message
	);

	if (!isOk(res.status)) {
		return yield* statusFailure(res);
	}

	const reply = res.text.replaceAll(/\r?\n/gu, "").trim();

	return res.status === 202 || reply === ""
		? Option.none()
		: Option.some(reply);
});

const writeLine = (
	out: Writable,
	line: string
): Effect.Effect<void, CloudClientError> =>
	Effect.callback<undefined, CloudClientError>((resume) => {
		out.write(`${line}\n`, (cause) => {
			resume(
				Predicate.isNullish(cause)
					? Effect.undefined
					: Effect.fail(
							new CloudClientError({
								message: `cannot write output: ${cause.message}`,
								cause,
							})
						)
			);
		});
	});

const mcpErrorLine = (message: string, failure: CloudClientError) =>
	decodeJsonRpcId(message).pipe(
		Option.flatMap(({ id }) =>
			encodeJsonRpcError({
				jsonrpc: "2.0",
				id,
				error: { code: JSON_RPC_INTERNAL_ERROR, message: failure.message },
			})
		)
	);

export interface CloudMcpIo {
	readonly stdin: Readable;
	readonly stdout: Writable;
	readonly stderr: Writable;
}

export const bridgeCloudMcp = Effect.fn("cloudClient.bridgeMcp")(function* (
	endpoint: string,
	signer: CloudSigner,
	handle: string,
	table: string,
	io: CloudMcpIo
): Effect.fn.Return<void, CloudClientError, HttpClient.HttpClient> {
	const lines = createInterface({ input: io.stdin, crlfDelay: Infinity });

	const relay = Effect.fn("cloudClient.bridgeMcp.line")(function* (
		raw: string
	) {
		const message = raw.trim();

		if (message === "") {
			return;
		}

		const outcome = yield* Effect.result(
			postCloudMcp(endpoint, signer, handle, table, message)
		);

		if (Result.isSuccess(outcome)) {
			if (Option.isSome(outcome.success)) {
				yield* writeLine(io.stdout, outcome.success.value);
			}

			return;
		}

		const reply = mcpErrorLine(message, outcome.failure);

		yield* Option.isSome(reply)
			? writeLine(io.stdout, reply.value)
			: writeLine(io.stderr, `cloud mcp: ${outcome.failure.message}`);
	});

	yield* Stream.fromAsyncIterable(
		lines,
		(cause) =>
			new CloudClientError({
				message: `cannot read stdin: ${Predicate.isError(cause) ? cause.message : String(cause)}`,
				cause,
			})
	).pipe(
		Stream.runForEach(relay),
		Effect.ensuring(
			Effect.sync(() => {
				lines.close();
			})
		)
	);
});
