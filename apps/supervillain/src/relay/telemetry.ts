import {
	Config,
	Effect,
	Layer,
	Logger,
	Option,
	Predicate,
	Redacted,
} from "effect";
import type { Duration } from "effect";
import { Headers } from "effect/http";
import type { HttpClient } from "effect/http";
import {
	OtlpExporter,
	OtlpLogger,
	OtlpMetrics,
	OtlpSerialization,
	OtlpTracer,
} from "effect/observability";

export const AXIOM_ENDPOINT = "https://api.axiom.co";

export const DEFAULT_SERVICE_NAME = "supervillain-relay";

export interface RelayTelemetryConfig {
	readonly endpoint?: string | undefined;
	readonly token?: Redacted.Redacted | undefined;
	readonly tracesDataset?: string | undefined;
	readonly logsDataset?: string | undefined;
	readonly metricsDataset?: string | undefined;
	readonly serviceName?: string | undefined;
	readonly serviceVersion: string;
	readonly stage?: string | undefined;
	readonly exportInterval?: Duration.Input | undefined;
}

export interface SignalPlan {
	readonly url: string;
	readonly headers: Headers.Headers;
}

export interface TelemetryResource {
	readonly serviceName: string;
	readonly serviceVersion: string;
	readonly attributes: Readonly<Record<string, string>>;
}

export interface TelemetryPlan {
	readonly resource: TelemetryResource;
	readonly traces: SignalPlan | undefined;
	readonly logs: SignalPlan | undefined;
	readonly metrics: SignalPlan | undefined;
}

const KEY_FINGERPRINT = /SHA256:[A-Za-z0-9+/=_-]+/gu;

const IPV4 = /\b\d{1,3}(?:\.\d{1,3}){3}(?:\/\d{1,2})?(?::\d+)?\b/gu;

const IPV6 =
	/(?:^|[\s([])(?:[0-9a-fA-F]{0,4}::[0-9a-fA-F:.]*|(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F:.]*)(?:\/\d{1,3})?(?=$|[\s)\],;])/gu;

const TABLE_REF = /\b(?<kind>table|room) [a-z0-9-]+\/[a-z0-9-]+\b/gu;

const HANDLE_REF = /\bhandle [a-z0-9-]+\b/gu;

const GUEST_REF = /\bguest:[A-Za-z0-9._-]+\b/gu;

export const scrubLogText = (text: string): string =>
	text
		.replaceAll(KEY_FINGERPRINT, "[key]")
		.replaceAll(IPV6, (match) =>
			/[\s([]/u.test(match[0] ?? "") ? `${match[0]}[ip]` : "[ip]"
		)
		.replaceAll(IPV4, "[ip]")
		.replaceAll(TABLE_REF, "$<kind> [table]")
		.replaceAll(HANDLE_REF, "handle [handle]")
		.replaceAll(GUEST_REF, "guest:[id]");

const filled = (text: string | undefined): string | undefined => {
	const trimmed = text?.trim();

	return trimmed === undefined || trimmed === "" ? undefined : trimmed;
};

const filledToken = (
	token: Redacted.Redacted | undefined
): Redacted.Redacted | undefined => {
	const trimmed =
		token === undefined ? undefined : Redacted.value(token).trim();

	return trimmed === undefined || trimmed === ""
		? undefined
		: Redacted.make(trimmed);
};

const baseOf = (endpoint: string) => endpoint.replace(/\/+$/u, "");

const isAxiomHost = (endpoint: string): boolean => {
	const host = URL.parse(endpoint)?.hostname.toLowerCase();

	return host === "axiom.co" || host?.endsWith(".axiom.co") === true;
};

const signal = (
	base: string,
	path: string,
	token: Redacted.Redacted | undefined,
	datasetHeader: string,
	dataset: string | undefined
): SignalPlan => ({
	url: `${base}${path}`,
	headers: Headers.fromInput({
		authorization:
			token === undefined ? undefined : `Bearer ${Redacted.value(token)}`,
		[datasetHeader]: dataset,
	}),
});

export const telemetryPlan = (
	config: RelayTelemetryConfig
): TelemetryPlan | undefined => {
	const token = filledToken(config.token);
	const given = filled(config.endpoint);
	const endpoint = given ?? (token === undefined ? undefined : AXIOM_ENDPOINT);

	if (endpoint === undefined) {
		return undefined;
	}

	const base = baseOf(endpoint);
	const tracesDataset = filled(config.tracesDataset);
	const logsDataset = filled(config.logsDataset);
	const metricsDataset = filled(config.metricsDataset);

	const noDatasets =
		tracesDataset === undefined &&
		logsDataset === undefined &&
		metricsDataset === undefined;

	if (noDatasets && isAxiomHost(base)) {
		return undefined;
	}

	const wanted = (dataset: string | undefined) =>
		noDatasets || dataset !== undefined;

	const stage = filled(config.stage);

	const attributes: Readonly<Record<string, string>> =
		stage === undefined
			? {}
			: { "deployment.environment.name": stage, "alchemy.stage": stage };

	return {
		resource: {
			serviceName: filled(config.serviceName) ?? DEFAULT_SERVICE_NAME,
			serviceVersion: config.serviceVersion,
			attributes,
		},
		traces: wanted(tracesDataset)
			? signal(base, "/v1/traces", token, "x-axiom-dataset", tracesDataset)
			: undefined,
		logs: wanted(logsDataset)
			? signal(base, "/v1/logs", token, "x-axiom-dataset", logsDataset)
			: undefined,
		metrics: wanted(metricsDataset)
			? signal(
					base,
					"/v1/metrics",
					token,
					"x-axiom-metrics-dataset",
					metricsDataset
				)
			: undefined,
	};
};

const scrubbedOtlpLoggerLayer = (options: {
	readonly url: string;
	readonly headers: Headers.Headers;
	readonly resource: TelemetryResource;
	readonly exportInterval?: Duration.Input | undefined;
}) =>
	Logger.layer(
		[
			Effect.map(OtlpLogger.make(options), (raw) =>
				Logger.make((entry) => {
					const { message } = entry;

					if (Predicate.isString(message)) {
						raw.log({ ...entry, message: scrubLogText(message) });

						return;
					}

					if (Array.isArray(message) && message.every(Predicate.isString)) {
						raw.log({ ...entry, message: message.map(scrubLogText) });

						return;
					}

					raw.log(entry);
				})
			),
		],
		{ mergeWithExisting: true }
	).pipe(Layer.provideMerge(OtlpExporter.layerFlusher));

export const makeRelayTelemetryLayer = (
	config: RelayTelemetryConfig
): Layer.Layer<never, never, HttpClient.HttpClient> => {
	const plan = telemetryPlan(config);

	if (plan === undefined) {
		return Layer.empty;
	}

	const { resource, traces, logs, metrics } = plan;
	const { exportInterval } = config;

	const tracer =
		traces === undefined
			? Layer.empty
			: OtlpTracer.layer({ ...traces, resource, exportInterval });

	const logger =
		logs === undefined
			? Layer.empty
			: scrubbedOtlpLoggerLayer({ ...logs, resource, exportInterval });

	const meter =
		metrics === undefined
			? Layer.empty
			: OtlpMetrics.layer({ ...metrics, resource, exportInterval }).pipe(
					Layer.provide(OtlpSerialization.layerProtobuf)
				);

	return Layer.mergeAll(tracer, logger, meter).pipe(
		Layer.provide(OtlpSerialization.layerJson)
	);
};

const optionalText = (name: string) =>
	Config.option(Config.String(name)).pipe(
		Config.map((found) => Option.getOrUndefined(found))
	);

const relayTelemetryEnv = Config.all({
	endpoint: optionalText("SUPERVILLAIN_OTLP_ENDPOINT"),
	otelEndpoint: optionalText("OTEL_EXPORTER_OTLP_ENDPOINT"),
	token: Config.option(Config.Redacted("SUPERVILLAIN_OTLP_TOKEN")).pipe(
		Config.map((found) => Option.getOrUndefined(found))
	),
	tracesDataset: optionalText("SUPERVILLAIN_OTLP_TRACES_DATASET"),
	logsDataset: optionalText("SUPERVILLAIN_OTLP_LOGS_DATASET"),
	metricsDataset: optionalText("SUPERVILLAIN_OTLP_METRICS_DATASET"),
	serviceName: optionalText("SUPERVILLAIN_OTLP_SERVICE_NAME"),
	stage: optionalText("SUPERVILLAIN_OTLP_STAGE"),
});

export const relayTelemetryConfig = Effect.fn("relay.telemetryConfig")(
	function* (serviceVersion: string) {
		const read = yield* relayTelemetryEnv;

		const config: RelayTelemetryConfig = {
			endpoint: filled(read.endpoint) ?? read.otelEndpoint,
			token: read.token,
			tracesDataset: read.tracesDataset,
			logsDataset: read.logsDataset,
			metricsDataset: read.metricsDataset,
			serviceName: read.serviceName,
			serviceVersion,
			stage: read.stage,
		};

		return config;
	}
);

const missingDatasetsForAxiom = (config: RelayTelemetryConfig): boolean => {
	const token = filledToken(config.token);

	const endpoint =
		filled(config.endpoint) ??
		(token === undefined ? undefined : AXIOM_ENDPOINT);

	if (endpoint === undefined || !isAxiomHost(baseOf(endpoint))) {
		return false;
	}

	return (
		filled(config.tracesDataset) === undefined &&
		filled(config.logsDataset) === undefined &&
		filled(config.metricsDataset) === undefined
	);
};

export const relayTelemetryLayer = (
	serviceVersion: string
): Layer.Layer<never, never, HttpClient.HttpClient> =>
	Layer.unwrap(
		relayTelemetryConfig(serviceVersion).pipe(
			Effect.tap((config) =>
				missingDatasetsForAxiom(config)
					? Effect.logWarning(
							"relay: telemetry is off: set at least one SUPERVILLAIN_OTLP_*_DATASET for Axiom"
						)
					: Effect.void
			),
			Effect.map(makeRelayTelemetryLayer),
			Effect.catchCause((cause) =>
				Effect.as(
					Effect.logWarning("relay: telemetry is off: invalid settings", cause),
					Layer.empty
				)
			)
		)
	);
