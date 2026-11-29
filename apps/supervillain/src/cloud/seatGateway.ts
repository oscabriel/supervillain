import {
	ClientFrameSchema,
	HEADER_INTERNAL_SECRET,
	HelloFrame,
	LobbyTablesResponseSchema,
	parseCloudAddress,
	ResolveResponseSchema,
	ServerFrameSchema,
	SubmitFrame,
} from "@supervillain/cloud-protocol";
import type {
	ClientFrame,
	LobbyTableEntry,
} from "@supervillain/cloud-protocol";
import { ifDefined, plainText } from "@supervillain/domain";
import {
	addressBucket,
	messageOf,
	serve,
	SshError,
	TERMINAL_RESET,
} from "@supervillain/ssh";
import type { RawSession } from "@supervillain/ssh";
import {
	Context,
	Deferred,
	Effect,
	FiberSet,
	FileSystem,
	Layer,
	Option,
	Path,
	Predicate,
	Schema,
	Scope,
} from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";

import { execLine } from "../host/line.ts";
import { MCP_SUBSYSTEM } from "../relay/protocol.ts";
import {
	connectReconnectingWebSocket,
	connectWebSocket,
	mountRemoteSeat,
} from "./remoteSeat.ts";

export interface SeatGatewayOptions {
	readonly edgeUrl: string;
	readonly internalSecret?: string;
	readonly hostKeyPath: string;
	readonly hostKeyPem?: string;
	readonly execTimeoutMs?: number;
	readonly port: number;
	readonly bind: string;
	readonly publicHost?: string;
	readonly proxyProtocol?: boolean;
}

const DEFAULT_EXEC_TIMEOUT_MS = 30_000;

const encodeClientOption = Schema.encodeOption(
	Schema.fromJsonString(ClientFrameSchema)
);

const decodeServerOption = Schema.decodeOption(
	Schema.fromJsonString(ServerFrameSchema)
);

const decodeLobbyTables = Schema.decodeEffect(
	Schema.fromJsonString(LobbyTablesResponseSchema)
);

const decodeResolve = Schema.decodeEffect(
	Schema.fromJsonString(ResolveResponseSchema)
);

const trimSlash = (url: string): string =>
	url.endsWith("/") ? url.slice(0, -1) : url;

const toWsUrl = (httpUrl: string): string => {
	const trimmed = trimSlash(httpUrl);

	if (trimmed.startsWith("https://")) {
		return `wss://${trimmed.slice("https://".length)}`;
	}

	if (trimmed.startsWith("http://")) {
		return `ws://${trimmed.slice("http://".length)}`;
	}

	return trimmed;
};

const internalHeaders = (
	secret: string | undefined
): Readonly<Record<string, string>> =>
	secret === undefined || secret === ""
		? {}
		: { [HEADER_INTERNAL_SECRET]: secret };

const fetchJson = <A>(
	url: string,
	secret: string | undefined,
	decode: (text: string) => Effect.Effect<A, Schema.SchemaError>
) =>
	Effect.gen(function* () {
		const client = yield* HttpClient.HttpClient;

		const req = HttpClientRequest.get(url).pipe(
			HttpClientRequest.setHeaders(internalHeaders(secret))
		);

		const res = yield* client.execute(req);

		if (res.status < 200 || res.status >= 300) {
			return Option.none<A>();
		}

		const text = yield* res.text;

		return yield* decode(text).pipe(Effect.option);
	}).pipe(Effect.orElseSucceed(() => Option.none<A>()));

const renderLobbyNotice = (
	tables: ReadonlyArray<LobbyTableEntry>,
	host: string
): string => {
	if (tables.length === 0) {
		return [
			"Supervillain Cloud",
			"",
			"No hosted tables know your SSH key yet.",
			`Join a table with: ssh <handle>/<table>@${host}`,
			"Or publish your own with: supervillain cloud push <dir> --handle <handle>",
			"",
		].join("\r\n");
	}

	return [
		"Supervillain Cloud · your tables",
		"",
		...tables.map(
			(entry) =>
				`  ssh ${entry.handle}/${entry.table}@${host}  (${entry.ruleset}, ${entry.seated} seated${entry.owner ? ", GM" : ""})`
		),
		"",
	].join("\r\n");
};

export const installHostKey = (
	hostKeyPath: string,
	pem: string
): Effect.Effect<void, SshError, FileSystem.FileSystem | Path.Path> =>
	Effect.gen(function* () {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const staged = `${hostKeyPath}.${process.pid}.tmp`;
		const text = pem.endsWith("\n") ? pem : `${pem}\n`;

		yield* fs.makeDirectory(path.dirname(hostKeyPath), {
			recursive: true,
			mode: 0o700,
		});
		yield* fs.writeFileString(staged, text, { mode: 0o600 });
		yield* fs.chmod(staged, 0o600);
		yield* fs.rename(staged, hostKeyPath);
	}).pipe(
		Effect.mapError(
			(e) =>
				new SshError({
					message: `host key: cannot install ${hostKeyPath}: ${messageOf(e)}`,
					cause: e,
				})
		),
		Effect.withSpan("seatGateway.installHostKey")
	);

const runExecOverWs = (
	wsUrl: string,
	secret: string | undefined,
	timeoutMs: number,
	actor: string,
	fingerprint: string,
	bucket: string,
	command: string,
	session: RawSession
) =>
	Effect.gen(function* () {
		const fork = yield* FiberSet.makeRuntime();
		const transport = yield* connectWebSocket(wsUrl, internalHeaders(secret));
		const done = yield* Deferred.make<number>();

		const send = (frame: ClientFrame) => {
			const encoded = encodeClientOption(frame);

			if (Option.isSome(encoded)) {
				transport.send(encoded.value);
			}
		};

		const unsub = transport.onMessage((raw) => {
			const decoded = decodeServerOption(raw);

			if (Option.isNone(decoded)) {
				return;
			}

			const frame = decoded.value;

			if (Predicate.isTagged(frame, "Welcome")) {
				if (!frame.admitted) {
					session.stderr.write(
						"This table lets players in by knocking: connect interactively.\n"
					);
					fork(Deferred.succeed(done, 1));

					return;
				}

				send(
					SubmitFrame.make({
						id: "exec",
						line: execLine(command),
						surface: "exec",
					})
				);

				return;
			}

			if (Predicate.isTagged(frame, "Reply")) {
				if (frame.id !== "exec") {
					return;
				}

				if (frame.error !== undefined) {
					session.stderr.write(`${frame.error}\n`);
					fork(Deferred.succeed(done, 1));

					return;
				}

				if (frame.lines !== undefined) {
					for (const line of frame.lines) {
						session.stream.write(`${plainText(line)}\n`);
					}
				} else if (frame.text !== undefined) {
					session.stream.write(`${frame.text}\n`);
				}

				fork(Deferred.succeed(done, 0));
			}
		});

		const unsubClose = transport.onClose(() => {
			fork(Deferred.succeed(done, 1));
		});

		yield* Effect.addFinalizer(() =>
			Effect.sync(() => {
				unsub();
				unsubClose();
			})
		);

		send(
			HelloFrame.make({
				actor,
				fingerprint,
				bucket,
				cols: 80,
				rows: 24,
			})
		);

		const exitCode = yield* Deferred.await(done).pipe(
			Effect.timeoutOption(timeoutMs)
		);

		if (Option.isNone(exitCode)) {
			session.stderr.write("The hosted table did not answer in time.\n");
			session.exit(1);

			return;
		}

		session.exit(exitCode.value);
	}).pipe(
		Effect.catchTag("RemoteSeatError", (failure) =>
			Effect.sync(() => {
				session.stderr.write(`${failure.message}\n`);
				session.exit(1);
			})
		)
	);

export class SeatGateway extends Context.Service<
	SeatGateway,
	{
		readonly port: number;
		readonly hostKeyFingerprint: string;
	}
>()("supervillain/cloud/SeatGateway") {
	static readonly make = (options: SeatGatewayOptions) =>
		Effect.gen(function* () {
			const services = Context.omit(Scope.Scope)(
				yield* Effect.context<
					HttpClient.HttpClient | Path.Path | FileSystem.FileSystem
				>()
			);

			const edgeBase = trimSlash(options.edgeUrl);
			const wsBase = toWsUrl(edgeBase);
			const displayHost = options.publicHost ?? new URL(edgeBase).host;

			const resolveTarget = (session: RawSession) =>
				Effect.gen(function* () {
					const address = parseCloudAddress(session.info.user);

					if (address.kind === "table") {
						return Option.some({
							handle: address.handle,
							table: address.table,
							...ifDefined(address.invite, (invite) => ({ invite })),
						});
					}

					if (address.kind === "short") {
						const { actor } = session.info.identity;

						const resolved = yield* fetchJson(
							`${edgeBase}/api/resolve/${encodeURIComponent(address.table)}?actor=${encodeURIComponent(actor)}`,
							options.internalSecret,
							decodeResolve
						);

						const matches = Option.isSome(resolved)
							? resolved.value.matches
							: [];

						const [only] = matches;

						if (matches.length === 1 && only !== undefined) {
							return Option.some({
								handle: only.handle,
								table: only.table,
								...ifDefined(address.invite, (invite) => ({ invite })),
							});
						}

						const note =
							matches.length > 1
								? `More than one table called ${address.table} knows your key: ${matches.map((m) => `${m.handle}/${m.table}`).join(", ")}\n`
								: `No hosted table called ${address.table} knows your key. Join with ssh <handle>/${address.table}@${displayHost}\n`;

						session.stderr.write(note);
						session.exit(1);

						return Option.none();
					}

					session.stderr.write(
						`Name a hosted table: ssh <handle>/<table>@${displayHost}\n`
					);
					session.exit(1);

					return Option.none();
				});

			const handleRaw = (session: RawSession) =>
				Effect.gen(function* () {
					const { actor } = session.info.identity;

					const fingerprint =
						session.info.identity.kind === "key"
							? session.info.identity.fingerprint
							: actor;

					const bucket = addressBucket(session.info.remoteAddress);
					const address = parseCloudAddress(session.info.user);

					if (address.kind === "none" && session.request.kind === "shell") {
						const lobby = yield* fetchJson(
							`${edgeBase}/api/lobby/tables?actor=${encodeURIComponent(actor)}`,
							options.internalSecret,
							decodeLobbyTables
						);

						const tables = Option.isSome(lobby) ? lobby.value.tables : [];
						session.stream.write(renderLobbyNotice(tables, displayHost));
						session.exit(0);

						return;
					}

					const target = yield* resolveTarget(session);

					if (Option.isNone(target)) {
						return;
					}

					const { handle, table, invite } = target.value;

					const params = new URLSearchParams({
						actor,
						fingerprint,
						bucket,
					});

					if (invite !== undefined) {
						params.set("invite", invite);
					}

					const wsUrl = `${wsBase}/ws/tables/${encodeURIComponent(handle)}/${encodeURIComponent(table)}?${params.toString()}`;

					if (session.request.kind === "exec") {
						yield* runExecOverWs(
							wsUrl,
							options.internalSecret,
							options.execTimeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS,
							actor,
							fingerprint,
							bucket,
							session.request.command,
							session
						);

						return;
					}

					if (
						session.request.kind === "subsystem" &&
						session.request.name === MCP_SUBSYSTEM
					) {
						session.stderr.write(
							`Connect MCP agents directly over HTTPS: ${edgeBase}/mcp/${handle}/${table}\n`
						);
						session.exit(1);

						return;
					}

					if (
						session.request.kind !== "shell" ||
						session.asShell === undefined
					) {
						session.stderr.write(
							"supervillain needs a terminal: run ssh -t, or pass a command.\n"
						);
						session.exit(1);

						return;
					}

					yield* session.asShell((shell) =>
						Effect.gen(function* () {
							const transport = yield* connectReconnectingWebSocket(
								wsUrl,
								internalHeaders(options.internalSecret)
							);

							yield* mountRemoteSeat(shell.renderer, transport, {
								actor,
								fingerprint,
								bucket,
								cols: shell.info.cols,
								rows: shell.info.rows,
								leave: shell.close,
								joinHint: `ssh ${handle}/${table}@${displayHost}`,
								...ifDefined(invite, (value) => ({ invite: value })),
							});
						}).pipe(
							Effect.catchTag("RemoteSeatError", (failure) =>
								Effect.sync(() => {
									session.stream.write(
										`${TERMINAL_RESET}${failure.message}\r\n`
									);
									shell.close();
								})
							)
						)
					);
				}).pipe(Effect.provideContext(services));

			if (options.hostKeyPem !== undefined && options.hostKeyPem !== "") {
				yield* installHostKey(options.hostKeyPath, options.hostKeyPem);
			}

			const server = yield* serve({
				hostKeyPath: options.hostKeyPath,
				port: options.port,
				host: options.bind,
				allowGuests: true,
				proxyProtocol: options.proxyProtocol ?? false,
				shutdownNotice: "The seat container is recycling; reconnect with ssh.",
				onRaw: handleRaw,
			});

			return SeatGateway.of({
				port: server.port,
				hostKeyFingerprint: server.hostKeyFingerprint,
			});
		});

	static readonly layer = (
		options: SeatGatewayOptions
	): Layer.Layer<
		SeatGateway,
		SshError,
		HttpClient.HttpClient | Path.Path | FileSystem.FileSystem
	> => Layer.effect(SeatGateway, SeatGateway.make(options));
}
