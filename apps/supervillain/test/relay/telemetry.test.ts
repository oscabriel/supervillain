import { describe, expect } from "bun:test";

import {
	ConfigProvider,
	Effect,
	Layer,
	Logger,
	Metric,
	Redacted,
	Schema,
} from "effect";
import type { HttpClient } from "effect/http";

import {
	countGmLink,
	relayGmLinksActive,
	relayPlayerSessionsTotal,
} from "../../src/relay/metrics.ts";
import { Relay } from "../../src/relay/server.ts";
import {
	AXIOM_ENDPOINT,
	makeRelayTelemetryLayer,
	relayTelemetryConfig,
	relayTelemetryLayer,
	scrubLogText,
	telemetryPlan,
} from "../../src/relay/telemetry.ts";
import { effect, waitFor } from "../host/effect.ts";
import { tempDir } from "../host/tempDir.ts";
import { gmTable, HANDLE, linkGm } from "./harness.ts";
import { clientKey, sshExec } from "./openssh.ts";

interface Received {
	readonly path: string;
	readonly headers: Headers;
	readonly body: string;
	readonly bytes: Uint8Array;
}

const KeyValue = Schema.Struct({
	key: Schema.String,
	value: Schema.Struct({ stringValue: Schema.optionalKey(Schema.String) }),
});

const Attributes = Schema.Array(KeyValue);

const Resource = Schema.Struct({ attributes: Attributes });

const Traces = Schema.fromJsonString(
	Schema.Struct({
		resourceSpans: Schema.Array(
			Schema.Struct({
				resource: Resource,
				scopeSpans: Schema.Array(
					Schema.Struct({
						spans: Schema.Array(
							Schema.Struct({ name: Schema.String, attributes: Attributes })
						),
					})
				),
			})
		),
	})
);

const Logs = Schema.fromJsonString(
	Schema.Struct({
		resourceLogs: Schema.Array(
			Schema.Struct({
				resource: Resource,
				scopeLogs: Schema.Array(
					Schema.Struct({
						logRecords: Schema.Array(
							Schema.Struct({
								body: Schema.Struct({
									stringValue: Schema.optionalKey(Schema.String),
								}),
							})
						),
					})
				),
			})
		),
	})
);

type Attribute = Schema.Schema.Type<typeof KeyValue>;

const attributesOf = (
	list: ReadonlyArray<Attribute>
): Readonly<Record<string, string>> =>
	Object.fromEntries(
		list.flatMap((a) =>
			a.value.stringValue === undefined ? [] : [[a.key, a.value.stringValue]]
		)
	);

const collector = (status = 200) =>
	Effect.acquireRelease(
		Effect.sync(() => {
			const received: Array<Received> = [];

			const server = Bun.serve({
				port: 0,
				hostname: "127.0.0.1",
				fetch: async (request) => {
					const bytes = new Uint8Array(await request.arrayBuffer());

					received.push({
						path: new URL(request.url).pathname,
						headers: request.headers,
						body: new TextDecoder().decode(bytes),
						bytes,
					});

					return new Response("{}", {
						status,
						headers: { "content-type": "application/json" },
					});
				},
			});

			return { url: `http://127.0.0.1:${server.port}`, received, server };
		}),
		({ server }) =>
			Effect.promise(async () => {
				await server.stop(true);
			})
	);

const at = (received: ReadonlyArray<Received>, path: string) =>
	received.filter((r) => r.path === path);

const pathsOf = (received: ReadonlyArray<Received>) =>
	[...new Set(received.map((r) => r.path))].toSorted();

const spansIn = (received: ReadonlyArray<Received>) =>
	at(received, "/v1/traces").flatMap((r) =>
		Schema.decodeSync(Traces)(r.body).resourceSpans.flatMap((rs) =>
			rs.scopeSpans.flatMap((ss) =>
				ss.spans.map((span) => ({
					name: span.name,
					attributes: attributesOf(span.attributes),
					resource: attributesOf(rs.resource.attributes),
				}))
			)
		)
	);

const logsIn = (received: ReadonlyArray<Received>) =>
	at(received, "/v1/logs").flatMap((r) =>
		Schema.decodeSync(Logs)(r.body).resourceLogs.flatMap((rl) =>
			rl.scopeLogs.flatMap((sl) =>
				sl.logRecords.map((record) => ({
					body: record.body.stringValue ?? "",
					resource: attributesOf(rl.resource.attributes),
				}))
			)
		)
	);

const metricPayloads = (received: ReadonlyArray<Received>): string =>
	at(received, "/v1/metrics")
		.map((r) => Buffer.from(r.bytes).toString("latin1"))
		.join("\n");

const withTelemetry = <A, E, R>(
	layer: Layer.Layer<never, never, HttpClient.HttpClient>,
	body: Effect.Effect<A, E, R>,
	loggers: ReadonlySet<Logger.Logger<unknown, unknown>> = new Set()
) =>
	Effect.flatMap(Layer.build(layer), (context) =>
		Effect.provideContext(body, context)
	).pipe(
		Effect.scoped,
		Effect.provideService(Metric.MetricRegistry, new Map()),
		Effect.provideService(Logger.CurrentLoggers, loggers)
	);

const fromEnv = (env: Record<string, string>) =>
	ConfigProvider.fromEnvRecord(env);

const configFrom = (env: Record<string, string>) =>
	relayTelemetryConfig("1.2.3").pipe(
		Effect.provideService(ConfigProvider.ConfigProvider, fromEnv(env))
	);

const sample = Effect.gen(function* () {
	yield* Effect.logInfo("relay telemetry hello").pipe(
		Effect.withSpan("telemetry.test")
	);
	yield* countGmLink("linked");
});

describe("relay telemetry: settings", () => {
	effect("with no endpoint and no token it is off: no layer at all", () =>
		Effect.gen(function* () {
			expect(telemetryPlan({ serviceVersion: "1.2.3" })).toBeUndefined();

			expect(
				makeRelayTelemetryLayer({
					serviceVersion: "1.2.3",
					endpoint: " ",
					token: Redacted.make(""),
				})
			).toBe(Layer.empty);

			expect(telemetryPlan(yield* configFrom({}))).toBeUndefined();

			expect(
				telemetryPlan(
					yield* configFrom({
						SUPERVILLAIN_OTLP_TRACES_DATASET: "sv-traces",
						SUPERVILLAIN_OTLP_STAGE: "prod",
					})
				)
			).toBeUndefined();
		})
	);

	effect("Axiom requires at least one dataset before sending anything", () =>
		Effect.gen(function* () {
			expect(
				telemetryPlan(
					yield* configFrom({ SUPERVILLAIN_OTLP_TOKEN: "  xaat-secret\n" })
				)
			).toBeUndefined();

			expect(
				telemetryPlan(
					yield* configFrom({
						SUPERVILLAIN_OTLP_ENDPOINT: "https://us-east-1.aws.edge.axiom.co",
						SUPERVILLAIN_OTLP_TOKEN: "xaat-secret",
					})
				)
			).toBeUndefined();

			const plan = telemetryPlan(
				yield* configFrom({
					SUPERVILLAIN_OTLP_TOKEN: "  xaat-secret\n",
					SUPERVILLAIN_OTLP_TRACES_DATASET: "sv-traces",
					SUPERVILLAIN_OTLP_LOGS_DATASET: "sv-logs",
					SUPERVILLAIN_OTLP_METRICS_DATASET: "sv-metrics",
				})
			);

			expect(plan?.traces?.url).toBe(`${AXIOM_ENDPOINT}/v1/traces`);
			expect(plan?.logs?.url).toBe(`${AXIOM_ENDPOINT}/v1/logs`);
			expect(plan?.metrics?.url).toBe(`${AXIOM_ENDPOINT}/v1/metrics`);
			expect(plan?.traces?.headers.authorization).toBe("Bearer xaat-secret");
			expect(plan?.resource).toEqual({
				serviceName: "supervillain-relay",
				serviceVersion: "1.2.3",
				attributes: {},
			});
		})
	);

	effect(
		"the standard OTLP endpoint is the fallback, without its trailing slash",
		() =>
			Effect.gen(function* () {
				const plan = telemetryPlan(
					yield* configFrom({
						OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318/",
					})
				);

				expect(plan?.traces?.url).toBe("http://collector:4318/v1/traces");
				expect(plan?.traces?.headers.authorization).toBeUndefined();

				const ours = telemetryPlan(
					yield* configFrom({
						OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318",
						SUPERVILLAIN_OTLP_ENDPOINT: "https://otlp.example//",
						SUPERVILLAIN_OTLP_SERVICE_NAME: "relay-eu",
						SUPERVILLAIN_OTLP_STAGE: "staging",
					})
				);

				expect(ours?.metrics?.url).toBe("https://otlp.example/v1/metrics");
				expect(ours?.resource).toEqual({
					serviceName: "relay-eu",
					serviceVersion: "1.2.3",
					attributes: {
						"deployment.environment.name": "staging",
						"alchemy.stage": "staging",
					},
				});
			})
	);

	effect("datasets pick the signals, each with its Axiom header", () =>
		Effect.gen(function* () {
			const plan = telemetryPlan(
				yield* configFrom({
					SUPERVILLAIN_OTLP_TOKEN: "t",
					SUPERVILLAIN_OTLP_TRACES_DATASET: "sv-traces",
					SUPERVILLAIN_OTLP_METRICS_DATASET: "sv-metrics",
				})
			);

			expect(plan?.logs).toBeUndefined();
			expect(plan?.traces?.headers["x-axiom-dataset"]).toBe("sv-traces");
			expect(plan?.traces?.headers["x-axiom-metrics-dataset"]).toBeUndefined();
			expect(plan?.metrics?.headers["x-axiom-metrics-dataset"]).toBe(
				"sv-metrics"
			);
			expect(plan?.metrics?.headers["x-axiom-dataset"]).toBeUndefined();
		})
	);

	effect(
		"scrubLogText redacts IPs, fingerprints, handles, tables and guests",
		() =>
			Effect.sync(() => {
				expect(
					scrubLogText(
						"table ana/den: GM linked from 203.0.113.9 with SHA256:abcDEF123+/="
					)
				).toBe("table [table]: GM linked from [ip] with [key]");

				expect(
					scrubLogText(
						"handle ana: refused a GM from 2001:db8::1/64; room ana/den: couldn't seat guest:abc-1"
					)
				).toBe(
					"handle [handle]: refused a GM from [ip]; room [table]: couldn't seat guest:[id]"
				);

				expect(scrubLogText("from ::1 and ::ffff:192.0.2.1 at 12:34:56")).toBe(
					"from [ip] and [ip] at 12:34:56"
				);
			})
	);
});

describe("relay telemetry: export", () => {
	effect("an unconfigured relay sends nothing", () =>
		Effect.gen(function* () {
			const otlp = yield* collector();

			yield* withTelemetry(relayTelemetryLayer("1.2.3"), sample).pipe(
				Effect.provideService(ConfigProvider.ConfigProvider, fromEnv({}))
			);

			expect(otlp.received).toEqual([]);
		})
	);

	effect("a token without datasets warns once and sends nothing to Axiom", () =>
		Effect.gen(function* () {
			const warnings: Array<string> = [];

			const capture = Logger.make(({ message }) => {
				warnings.push(String(message));
			});

			yield* withTelemetry(
				relayTelemetryLayer("1.2.3"),
				Effect.void,
				new Set([capture])
			).pipe(
				Effect.provideService(
					ConfigProvider.ConfigProvider,
					fromEnv({ SUPERVILLAIN_OTLP_TOKEN: "xaat-secret" })
				)
			);

			expect(
				warnings.some((line) => line.includes("SUPERVILLAIN_OTLP_*_DATASET"))
			).toBe(true);
		})
	);

	effect(
		"Axiom mode sends JSON traces/logs and protobuf metrics to their datasets on close",
		() =>
			Effect.gen(function* () {
				const otlp = yield* collector();
				const consoleLines: Array<string> = [];

				const kept = Logger.make(({ message }) => {
					consoleLines.push(String(message));
				});

				yield* withTelemetry(
					relayTelemetryLayer("9.9.9"),
					sample,
					new Set([kept])
				).pipe(
					Effect.provideService(
						ConfigProvider.ConfigProvider,
						fromEnv({
							SUPERVILLAIN_OTLP_ENDPOINT: `${otlp.url}/`,
							SUPERVILLAIN_OTLP_TOKEN: "xaat-secret",
							SUPERVILLAIN_OTLP_TRACES_DATASET: "sv-traces",
							SUPERVILLAIN_OTLP_LOGS_DATASET: "sv-logs",
							SUPERVILLAIN_OTLP_METRICS_DATASET: "sv-metrics",
							SUPERVILLAIN_OTLP_STAGE: "prod",
						})
					)
				);

				expect(pathsOf(otlp.received)).toEqual([
					"/v1/logs",
					"/v1/metrics",
					"/v1/traces",
				]);

				for (const r of otlp.received) {
					expect(r.headers.get("authorization")).toBe("Bearer xaat-secret");
				}

				const [traces] = at(otlp.received, "/v1/traces");
				const [logs] = at(otlp.received, "/v1/logs");
				const [metrics] = at(otlp.received, "/v1/metrics");

				expect(traces?.headers.get("content-type")).toContain(
					"application/json"
				);
				expect(logs?.headers.get("content-type")).toContain("application/json");
				expect(metrics?.headers.get("content-type")).toBe(
					"application/x-protobuf"
				);

				expect(traces?.headers.get("x-axiom-dataset")).toBe("sv-traces");
				expect(logs?.headers.get("x-axiom-dataset")).toBe("sv-logs");

				expect(metrics?.headers.get("x-axiom-metrics-dataset")).toBe(
					"sv-metrics"
				);

				expect(metrics?.headers.get("x-axiom-dataset")).toBeNull();

				const spans = spansIn(otlp.received);
				expect(spans.map((s) => s.name)).toContain("telemetry.test");

				expect(spans[0]?.resource).toMatchObject({
					"service.name": "supervillain-relay",
					"service.version": "9.9.9",
					"alchemy.stage": "prod",
					"deployment.environment.name": "prod",
				});

				expect(logsIn(otlp.received).map((l) => l.body)).toContain(
					"relay telemetry hello"
				);

				expect(consoleLines).toContain("relay telemetry hello");

				const rawMetrics = metricPayloads(otlp.received);
				expect(rawMetrics).toContain("supervillain.relay.gm_links.total");
				expect(rawMetrics).toContain("linked");
			})
	);

	effect("generic OTLP mode sends every signal with no Axiom headers", () =>
		Effect.gen(function* () {
			const otlp = yield* collector();

			yield* withTelemetry(
				makeRelayTelemetryLayer({
					endpoint: otlp.url,
					serviceVersion: "1.2.3",
				}),
				sample
			);

			expect(pathsOf(otlp.received)).toEqual([
				"/v1/logs",
				"/v1/metrics",
				"/v1/traces",
			]);

			for (const r of otlp.received) {
				expect(r.headers.get("authorization")).toBeNull();
				expect(r.headers.get("x-axiom-dataset")).toBeNull();
				expect(r.headers.get("x-axiom-metrics-dataset")).toBeNull();
			}
		})
	);

	effect("one dataset sends only its signal", () =>
		Effect.gen(function* () {
			const otlp = yield* collector();

			yield* withTelemetry(
				makeRelayTelemetryLayer({
					endpoint: otlp.url,
					token: Redacted.make("t"),
					metricsDataset: "sv-metrics",
					serviceVersion: "1.2.3",
				}),
				sample
			);

			expect(pathsOf(otlp.received)).toEqual(["/v1/metrics"]);
		})
	);

	effect("a failing collector never breaks the relay or its shutdown", () =>
		Effect.gen(function* () {
			const otlp = yield* collector(500);

			yield* withTelemetry(
				makeRelayTelemetryLayer({
					endpoint: otlp.url,
					serviceVersion: "1.2.3",
				}),
				sample
			);

			expect(otlp.received.length).toBeGreaterThan(0);
		})
	);
});

describe("relay telemetry: a real relay", () => {
	effect(
		"GM links, player sessions and the lobby export cleanly with PII scrubbed from outbound logs",
		() =>
			Effect.gen(function* () {
				const otlp = yield* collector();
				const dir = yield* tempDir;
				const keys = yield* tempDir;
				const localLogs: Array<string> = [];

				const localLogger = Logger.make(({ message }) => {
					localLogs.push(String(message));
				});

				const played = Effect.gen(function* () {
					const relay = yield* Relay.make({
						dir,
						playerPort: 0,
						gmPort: 0,
						bind: "127.0.0.1",
					});

					const gm = yield* gmTable();

					const link = yield* linkGm(
						gm,
						relay.gmPort,
						"den",
						relay.relayKeyFingerprint,
						HANDLE
					);

					expect(link.answer).toBe("OK");

					yield* waitFor("the table linked", () =>
						relay.linkedTables().includes(`${HANDLE}/den`)
					);

					const key = yield* clientKey(keys, "vex");

					const ran = yield* sshExec(relay.playerPort, ["hi"], { key });
					expect(ran.exitCode).toBe(0);

					const turned = yield* sshExec(relay.playerPort, ["hi"], {
						key,
						user: "nobody/nowhere",
					});

					expect(turned.exitCode).toBe(1);

					const gmLinksActive = yield* Metric.value(relayGmLinksActive);

					expect(gmLinksActive.value).toBe(1);

					const seated = yield* Metric.value(
						Metric.withAttributes(relayPlayerSessionsTotal, {
							kind: "shell",
							outcome: "seated",
						})
					);

					const closed = yield* Metric.value(
						Metric.withAttributes(relayPlayerSessionsTotal, {
							kind: "shell",
							outcome: "closed",
						})
					);

					expect(seated.count).toBe(1);
					expect(closed.count).toBe(0);
				});

				yield* withTelemetry(
					makeRelayTelemetryLayer({
						endpoint: otlp.url,
						serviceVersion: "1.2.3",
					}),
					played,
					new Set([localLogger])
				);

				const spans = spansIn(otlp.received);
				const names = spans.map((s) => s.name);

				expect(names).toContain("Relay.gmLink");
				expect(names).toContain("Relay.lobby");

				expect(
					spans.find((s) => s.name === "Relay.playerSession")?.attributes
				).toEqual({ "relay.kind": "shell" });

				for (const span of spans) {
					const said = Object.values(span.attributes).join(" ");

					expect(said).not.toContain(`${HANDLE}/den`);
					expect(said).not.toContain("127.0.0.1");
					expect(said).not.toContain("SHA256:");
				}

				const exportedLogs = logsIn(otlp.received).map((l) => l.body);

				expect(exportedLogs.some((body) => body.includes("GM linked"))).toBe(
					true
				);

				for (const body of exportedLogs) {
					expect(body).not.toContain(`${HANDLE}/den`);
					expect(body).not.toContain("127.0.0.1");
					expect(body).not.toContain("SHA256:");
				}

				expect(
					localLogs.some(
						(line) =>
							line.includes(`${HANDLE}/den`) && line.includes("127.0.0.1")
					)
				).toBe(true);

				const rawMetrics = metricPayloads(otlp.received);

				expect(rawMetrics).toContain("supervillain.relay.gm_links.total");
				expect(rawMetrics).toContain("supervillain.relay.gm_links.active");
				expect(rawMetrics).toContain(
					"supervillain.relay.player_sessions.total"
				);
				expect(rawMetrics).toContain(
					"supervillain.relay.player_sessions.active"
				);
				expect(rawMetrics).toContain("supervillain.relay.session.duration_ms");
			}),
		30_000
	);
});
