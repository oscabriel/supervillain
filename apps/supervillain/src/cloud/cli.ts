import {
	HANDLE_RULE,
	isHandle,
	isReservedHandle,
	isTableName,
	TABLE_RULE,
} from "@supervillain/cloud-protocol";
import { ifDefined } from "@supervillain/domain";
import {
	Config,
	Console,
	Effect,
	FileSystem,
	Option,
	Path,
	Result,
	Schema,
} from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { GmKey } from "../host/GmKey.ts";
import { roomSlug } from "../host/RelayLink.ts";
import { bindProblem, portProblem } from "../relay/cli.ts";
import { bundleFingerprint, collectCampaignFiles } from "./bundle.ts";
import {
	bridgeCloudMcp,
	claimCloudHandle,
	getCloudTableStatus,
	pullCloudCampaign,
	pushCloudCampaign,
	resetCloudTable,
} from "./client.ts";
import type { CloudClientError } from "./client.ts";
import { signerFromPem } from "./signer.ts";

export class CloudCliError extends Schema.TaggedError<CloudCliError>()(
	"CloudCliError",
	{
		message: Schema.String,
		cause: Schema.optionalKey(Schema.Defect()),
	}
) {}

const nonEmpty = (value: Option.Option<string>) =>
	Option.filter(value, (text) => text.trim() !== "");

const requiredUrl = (flag: string, envName: string) =>
	Effect.fn("cloudCli.requiredUrl")(function* (given: Option.Option<string>) {
		const fromEnv = yield* Config.option(Config.String(envName)).pipe(
			Effect.map(nonEmpty),
			Effect.orElseSucceed(() => Option.none<string>())
		);

		const chosen = Option.orElse(nonEmpty(given), () => fromEnv);

		if (Option.isNone(chosen)) {
			return yield* new CloudCliError({
				message: `no Cloudflare edge URL: pass ${flag} https://<host> or set ${envName}`,
			});
		}

		const url = chosen.value.trim();

		if (!URL.canParse(url)) {
			return yield* new CloudCliError({
				message: `${flag} must be a full URL like https://<host>, not ${url}`,
			});
		}

		return url;
	});

export const resolveEndpoint = requiredUrl("--url", "SUPERVILLAIN_CLOUD_URL");

export const resolveEdgeUrl = requiredUrl(
	"--edge-url",
	"SUPERVILLAIN_EDGE_URL"
);

const loadSigner = Effect.fn("cloudCli.loadSigner")(
	function* () {
		const key = yield* GmKey.make();
		const signer = yield* signerFromPem(key.pem);

		return { key, signer };
	},
	Effect.mapError(
		(cause) => new CloudCliError({ message: cause.message, cause })
	)
);

const validateHandle = (handle: string): Effect.Effect<void, CloudCliError> => {
	if (!isHandle(handle)) {
		return Effect.fail(
			new CloudCliError({
				message: `handle must be ${HANDLE_RULE}, not ${handle}`,
			})
		);
	}

	if (isReservedHandle(handle)) {
		return Effect.fail(
			new CloudCliError({
				message: `the handle ${handle} is reserved`,
			})
		);
	}

	return Effect.void;
};

const validateTable = (table: string): Effect.Effect<void, CloudCliError> =>
	isTableName(table)
		? Effect.void
		: Effect.fail(
				new CloudCliError({
					message: `table name must be ${TABLE_RULE}, not ${table}`,
				})
			);

const parseTableAddress = Effect.fn("cloudCli.parseTableAddress")(function* (
	address: string
): Effect.fn.Return<
	{ readonly handle: string; readonly table: string },
	CloudCliError
> {
	const parts = address.trim().toLowerCase().split("/");
	const [handle, table] = parts;

	if (parts.length !== 2 || handle === undefined || table === undefined) {
		return yield* new CloudCliError({
			message: `address must be <handle>/<table>, not ${address}`,
		});
	}

	yield* validateHandle(handle);
	yield* validateTable(table);

	return { handle, table };
});

const configText = (name: string) =>
	Config.option(Config.String(name)).pipe(
		Effect.map(nonEmpty),
		Effect.orElseSucceed(() => Option.none<string>())
	);

export interface GatewaySecrets {
	readonly hostKeyPem: Option.Option<string>;
	readonly internalSecret: Option.Option<string>;
	readonly inContainer: boolean;
}

export const resolveGatewaySecrets = Effect.fn("cloudCli.gatewaySecrets")(
	function* (
		requireHostKey: boolean
	): Effect.fn.Return<GatewaySecrets, CloudCliError> {
		const hostKeyPem = yield* configText("SUPERVILLAIN_SEAT_HOST_KEY");
		const internalSecret = yield* configText("SUPERVILLAIN_INTERNAL_SECRET");
		const container = yield* configText("SUPERVILLAIN_CONTAINER");
		const inContainer = Option.contains(container, "1");

		if ((requireHostKey || inContainer) && Option.isNone(hostKeyPem)) {
			return yield* new CloudCliError({
				message:
					"set SUPERVILLAIN_SEAT_HOST_KEY to the seat's OpenSSH host key PEM so players' known_hosts survive container restarts",
			});
		}

		if (
			(Option.isSome(hostKeyPem) || inContainer) &&
			Option.isNone(internalSecret)
		) {
			return yield* new CloudCliError({
				message:
					"set SUPERVILLAIN_INTERNAL_SECRET: the edge refuses seat traffic without the shared internal secret",
			});
		}

		return { hostKeyPem, internalSecret, inContainer };
	}
);

const urlFlag = Flag.String("url").pipe(
	Flag.optional,
	Flag.withDescription(
		"Cloudflare edge URL (required unless SUPERVILLAIN_CLOUD_URL is set)"
	)
);

const claimCommand = Command.make(
	"claim",
	{
		handle: Argument.String("handle").pipe(
			Argument.withDescription(
				`The GM handle to claim with your SSH key (${HANDLE_RULE})`
			)
		),
		url: urlFlag,
	},
	Effect.fn(function* (o) {
		const handle = o.handle.toLowerCase();
		yield* validateHandle(handle);
		const endpoint = yield* resolveEndpoint(o.url);
		const { key, signer } = yield* loadSigner();

		const result = yield* claimCloudHandle(endpoint, signer, handle).pipe(
			Effect.mapError(
				(cause) => new CloudCliError({ message: cause.message, cause })
			)
		);

		yield* Console.log(
			result.claimed
				? `supervillain: claimed ${result.handle} on ${endpoint} with ${key.fingerprint}`
				: `supervillain: your key ${key.fingerprint} already holds ${result.handle} on ${endpoint}`
		);
	})
).pipe(
	Command.withDescription(
		"Claim a GM handle on the Cloudflare-hosted edge using your local Ed25519 GM key"
	)
);

const pushCommand = Command.make(
	"push",
	{
		campaignDir: Argument.String("campaign-dir").pipe(
			Argument.withDescription("The local campaign folder to publish"),
			Argument.withDefault(".")
		),
		handle: Flag.String("handle").pipe(
			Flag.withDescription("Your claimed GM handle")
		),
		table: Flag.String("table").pipe(
			Flag.optional,
			Flag.withDescription("Table name (default: campaign folder name slugged)")
		),
		withLog: Flag.Boolean("with-log").pipe(
			Flag.withDefault(false),
			Flag.withDescription(
				"Also import local events.jsonl into an empty hosted table"
			)
		),
		lobby: Flag.Boolean("lobby").pipe(
			Flag.withDefault(true),
			Flag.withDescription(
				"List this table in the lobby for returning players (--no-lobby hides it)"
			)
		),
		url: urlFlag,
	},
	Effect.fn(function* (o) {
		const path = yield* Path.Path;
		const dir = path.resolve(o.campaignDir);
		const handle = o.handle.toLowerCase();
		const table = Option.getOrElse(o.table, () => roomSlug(path.basename(dir)));
		yield* validateHandle(handle);
		yield* validateTable(table);
		const endpoint = yield* resolveEndpoint(o.url);
		const { signer } = yield* loadSigner();

		const { response } = yield* pushCloudCampaign(
			endpoint,
			signer,
			handle,
			table,
			dir,
			{ withLog: o.withLog, lobby: o.lobby }
		).pipe(
			Effect.mapError(
				(cause) => new CloudCliError({ message: cause.message, cause })
			)
		);

		const { host } = new URL(endpoint);

		yield* Console.log(
			`supervillain: pushed ${response.stored} file(s) to ${handle}/${table} (${response.ruleset}, seq ${response.seq}${response.importedEvents > 0 ? `, imported ${response.importedEvents} events` : ""})`
		);
		yield* Console.log(`players join with: ssh ${handle}/${table}@${host}`);
		yield* Console.log(
			`agents connect with: supervillain cloud mcp ${handle}/${table} --url ${endpoint}`
		);
	})
).pipe(
	Command.withDescription(
		"Validate and push a local campaign's Markdown, sheets, maps, and optional events.jsonl to Cloudflare"
	)
);

const pullCommand = Command.make(
	"pull",
	{
		targetDir: Argument.String("target-dir").pipe(
			Argument.withDescription(
				"Local folder to write pulled files and events.jsonl"
			)
		),
		handle: Flag.String("handle").pipe(Flag.withDescription("Your GM handle")),
		table: Flag.String("table").pipe(
			Flag.withDescription("The hosted table name")
		),
		logOnly: Flag.Boolean("log-only").pipe(
			Flag.withDefault(false),
			Flag.withDescription(
				"Download only events.jsonl, leaving Markdown files untouched"
			)
		),
		url: urlFlag,
	},
	Effect.fn(function* (o) {
		const path = yield* Path.Path;
		const targetDir = path.resolve(o.targetDir);
		const handle = o.handle.toLowerCase();
		const table = o.table.toLowerCase();
		yield* validateHandle(handle);
		yield* validateTable(table);
		const endpoint = yield* resolveEndpoint(o.url);
		const { signer } = yield* loadSigner();

		const pulled = yield* pullCloudCampaign(
			endpoint,
			signer,
			handle,
			table,
			targetDir,
			{ logOnly: o.logOnly }
		).pipe(
			Effect.mapError(
				(cause) => new CloudCliError({ message: cause.message, cause })
			)
		);

		yield* Console.log(
			`supervillain: pulled ${handle}/${table} (seq ${pulled.seq}, ${o.logOnly ? "log only" : `${pulled.files.length} file(s)`}) to ${targetDir}`
		);
	})
).pipe(
	Command.withDescription(
		"Pull verbatim events.jsonl and Markdown prep from a Cloudflare-hosted table to local disk"
	)
);

const hashesFingerprint = (hashes: ReadonlyMap<string, string>): string =>
	bundleFingerprint(
		Array.from(hashes, ([filePath, sha256]) => ({ path: filePath, sha256 }))
	);

const retryable = (failure: CloudClientError): boolean =>
	Object.is(failure.transient, true);

const watchCommand = Command.make(
	"watch",
	{
		campaignDir: Argument.String("campaign-dir").pipe(
			Argument.withDescription("The local campaign folder to watch"),
			Argument.withDefault(".")
		),
		handle: Flag.String("handle").pipe(Flag.withDescription("Your GM handle")),
		table: Flag.String("table").pipe(
			Flag.optional,
			Flag.withDescription("Table name (default: campaign folder name slugged)")
		),
		intervalSeconds: Flag.Int("interval").pipe(
			Flag.withDefault(2),
			Flag.withDescription("Seconds between change scans (default 2)")
		),
		url: urlFlag,
	},
	Effect.fn(function* (o) {
		const path = yield* Path.Path;
		const dir = path.resolve(o.campaignDir);
		const handle = o.handle.toLowerCase();
		const table = Option.getOrElse(o.table, () => roomSlug(path.basename(dir)));
		yield* validateHandle(handle);
		yield* validateTable(table);
		const endpoint = yield* resolveEndpoint(o.url);
		const { signer } = yield* loadSigner();
		const waitMs = Math.max(500, o.intervalSeconds * 1000);

		const first = yield* pushCloudCampaign(
			endpoint,
			signer,
			handle,
			table,
			dir
		).pipe(
			Effect.mapError(
				(cause) => new CloudCliError({ message: cause.message, cause })
			)
		);

		let { hashes } = first;
		let pushed = hashesFingerprint(hashes);
		let stuck: string | undefined;
		let lastError: string | undefined;

		yield* Console.log(
			`supervillain: watching ${dir} -> ${handle}/${table} on ${endpoint} (initial sync: ${first.response.stored} files, seq ${first.response.seq})`
		);

		for (;;) {
			yield* Effect.sleep(waitMs);

			const scanned = yield* Effect.result(collectCampaignFiles(dir));

			if (Result.isFailure(scanned)) {
				if (lastError !== scanned.failure.message) {
					lastError = scanned.failure.message;
					yield* Console.error(`watch: ${scanned.failure.message}`);
				}

				continue;
			}

			const current = bundleFingerprint(scanned.success);

			if (current === pushed || current === stuck) {
				continue;
			}

			const next = yield* Effect.result(
				pushCloudCampaign(endpoint, signer, handle, table, dir, {
					previousHashes: hashes,
				})
			);

			if (Result.isFailure(next)) {
				stuck = retryable(next.failure) ? undefined : current;

				if (lastError !== next.failure.message) {
					lastError = next.failure.message;
					yield* Console.error(`watch: ${next.failure.message}`);
				}

				continue;
			}

			({ hashes } = next.success);
			pushed = hashesFingerprint(hashes);
			stuck = undefined;
			lastError = undefined;

			yield* Console.log(
				`supervillain: synced ${next.success.response.stored} changed, ${next.success.response.deleted} deleted -> ${handle}/${table}`
			);
		}
	})
).pipe(
	Command.withDescription(
		"Watch a local campaign folder and hot-sync changed Markdown, sheets, and maps to TableDO"
	)
);

const statusCommand = Command.make(
	"status",
	{
		handle: Flag.String("handle").pipe(Flag.withDescription("Your GM handle")),
		table: Flag.String("table").pipe(
			Flag.withDescription("The hosted table name")
		),
		url: urlFlag,
	},
	Effect.fn(function* (o) {
		const handle = o.handle.toLowerCase();
		const table = o.table.toLowerCase();
		yield* validateHandle(handle);
		yield* validateTable(table);
		const endpoint = yield* resolveEndpoint(o.url);
		const { signer } = yield* loadSigner();

		const status = yield* getCloudTableStatus(
			endpoint,
			signer,
			handle,
			table
		).pipe(
			Effect.mapError(
				(cause) => new CloudCliError({ message: cause.message, cause })
			)
		);

		yield* Console.log(
			`${status.handle}/${status.table} · ${status.ruleset} · seq ${status.seq} · ${status.seated} seated · ${status.knocks} knocking · lobby ${status.lobby ? "on" : "off"}`
		);
	})
).pipe(Command.withDescription("Show status for a Cloudflare-hosted table"));

const addressArgument = Argument.String("address").pipe(
	Argument.withDescription("The hosted table as <handle>/<table>")
);

export const confirmed = (
	yes: boolean,
	address: string
): Effect.Effect<void, CloudCliError> =>
	yes
		? Effect.void
		: Effect.fail(
				new CloudCliError({
					message: `resetting ${address} permanently erases its event log, R2 snapshot, content, seats, knocks, and live state: run it again with --yes, then push the campaign again`,
				})
			);

const resetCommand = Command.make(
	"reset",
	{
		address: addressArgument,
		yes: Flag.Boolean("yes").pipe(
			Flag.withDefault(false),
			Flag.withDescription(
				"Confirm the reset: the hosted table's event log, R2 snapshot, content, seats, knocks, and live state are permanently erased, so push the campaign again afterwards"
			)
		),
		url: urlFlag,
	},
	Effect.fn(function* (o) {
		const { handle, table } = yield* parseTableAddress(o.address);
		yield* confirmed(o.yes, `${handle}/${table}`);
		const endpoint = yield* resolveEndpoint(o.url);
		const { signer } = yield* loadSigner();

		const reset = yield* resetCloudTable(endpoint, signer, handle, table).pipe(
			Effect.mapError(
				(cause) => new CloudCliError({ message: cause.message, cause })
			)
		);

		yield* Console.log(
			`supervillain: reset ${handle}/${table} on ${endpoint}${reset.seq === undefined ? "" : ` (seq ${reset.seq})`}`
		);
	})
).pipe(
	Command.withDescription(
		"Permanently erase a Cloudflare-hosted table you own: its event log, R2 snapshot, content, seats, knocks, and live state. Run push again to bring it back"
	)
);

const mcpCommand = Command.make(
	"mcp",
	{
		address: addressArgument,
		url: urlFlag,
	},
	Effect.fn(function* (o) {
		const { handle, table } = yield* parseTableAddress(o.address);
		const endpoint = yield* resolveEndpoint(o.url);
		const { signer } = yield* loadSigner();

		yield* bridgeCloudMcp(endpoint, signer, handle, table, {
			stdin: process.stdin,
			stdout: process.stdout,
			stderr: process.stderr,
		}).pipe(
			Effect.mapError(
				(cause) => new CloudCliError({ message: cause.message, cause })
			)
		);
	})
).pipe(
	Command.withDescription(
		"Bridge an MCP agent's stdio to a Cloudflare-hosted table, signing each request with your SSH key"
	)
);

const gatewayCommand = Command.make(
	"gateway",
	{
		port: Flag.Int("port").pipe(
			Flag.withDefault(2222),
			Flag.withDescription("TCP port for the stateless SSH seat container")
		),
		bind: Flag.String("bind").pipe(
			Flag.withDefault("0.0.0.0"),
			Flag.withDescription("Bind address")
		),
		edgeUrl: Flag.String("edge-url").pipe(
			Flag.optional,
			Flag.withDescription(
				"Cloudflare edge URL (required unless SUPERVILLAIN_EDGE_URL is set)"
			)
		),
		hostKey: Flag.String("host-key").pipe(
			Flag.withDefault("/tmp/supervillain-seat/host_key"),
			Flag.withDescription("Path for the seat container's SSH host key")
		),
		requireHostKey: Flag.Boolean("require-host-key").pipe(
			Flag.withDefault(false),
			Flag.withDescription(
				"Refuse to start unless SUPERVILLAIN_SEAT_HOST_KEY holds a durable host key"
			)
		),
		publicHost: Flag.String("public-host").pipe(
			Flag.optional,
			Flag.withDescription("Hostname shown in join commands")
		),
	},
	Effect.fn(function* (o) {
		const fs = yield* FileSystem.FileSystem;
		const path = yield* Path.Path;
		const problem = portProblem("--port", o.port) ?? bindProblem(o.bind);

		if (problem !== undefined) {
			return yield* new CloudCliError({ message: problem });
		}

		const edgeUrl = yield* resolveEdgeUrl(o.edgeUrl);

		const { hostKeyPem, internalSecret, inContainer } =
			yield* resolveGatewaySecrets(o.requireHostKey);

		yield* fs
			.makeDirectory(path.dirname(o.hostKey), { recursive: true, mode: 0o700 })
			.pipe(Effect.ignore);

		yield* Effect.promise(async () => await import("../../preload.ts"));

		const { SeatGateway } = yield* Effect.promise(
			async () => await import("./seatGateway.ts")
		);

		const gateway = yield* Effect.scoped(
			SeatGateway.make({
				edgeUrl,
				port: o.port,
				bind: o.bind,
				hostKeyPath: o.hostKey,
				...ifDefined(Option.getOrUndefined(hostKeyPem), (pem) => ({
					hostKeyPem: pem,
				})),
				...ifDefined(Option.getOrUndefined(internalSecret), (value) => ({
					internalSecret: value,
				})),
				...ifDefined(Option.getOrUndefined(o.publicHost), (value) => ({
					publicHost: value,
				})),
				proxyProtocol: inContainer,
			}).pipe(
				Effect.tap((gw) =>
					Console.log(
						`supervillain: seat gateway on ${o.bind}:${gw.port} -> ${edgeUrl} (host key ${gw.hostKeyFingerprint})`
					)
				),
				Effect.andThen(Effect.never)
			)
		);

		return gateway;
	})
).pipe(
	Command.withDescription(
		"Run the stateless SSH + OpenTUI seat container gateway bridging TCP/22 to Cloudflare TableDOs"
	)
);

export const cloudCommand = Command.make("cloud").pipe(
	Command.withDescription(
		"Publish, sync, inspect, and serve tables on the Cloudflare-hosted architecture (Durable Objects + R2 + SeatContainer)"
	),
	Command.withSubcommands([
		claimCommand,
		pushCommand,
		pullCommand,
		watchCommand,
		statusCommand,
		resetCommand,
		mcpCommand,
		gatewayCommand,
	])
);
