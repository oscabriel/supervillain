import * as Axiom from "@alchemy.run/axiom";
import { Stack } from "alchemy";
import * as Output from "alchemy/Output";
import { Config, Effect, Option, Redacted } from "effect";

import {
	alertNotifierProperties,
	datasetCapabilities,
	datasetNames,
	recentErrorsViewSpec,
	relayDashboardDocument,
	relayMonitorsSpec,
	RELAY_SERVICE,
	RETENTION_DAYS,
	SITE_SERVICE,
} from "./dashboard.ts";

const stageOf = Stack.useSync(({ stage }) => stage);

export const Traces = Axiom.Dataset(
	"Traces",
	Stack.useSync(({ stage }) => ({
		name: datasetNames(stage).traces,
		kind: "otel:traces:v1",
		description: `Traces from ${RELAY_SERVICE} (${stage}).`,
		retentionDays: RETENTION_DAYS,
		useRetentionPeriod: true,
	}))
);

export const Logs = Axiom.Dataset(
	"Logs",
	Stack.useSync(({ stage }) => ({
		name: datasetNames(stage).logs,
		kind: "otel:logs:v1",
		description: `Logs from ${RELAY_SERVICE} (${stage}).`,
		retentionDays: RETENTION_DAYS,
		useRetentionPeriod: true,
	}))
);

export const Metrics = Axiom.Dataset(
	"Metrics",
	Stack.useSync(({ stage }) => ({
		name: datasetNames(stage).metrics,
		kind: "otel:metrics:v1",
		description: `Metrics from ${RELAY_SERVICE} (${stage}).`,
		retentionDays: RETENTION_DAYS,
		useRetentionPeriod: true,
	}))
);

const stageDatasets = Effect.gen(function* () {
	const traces = yield* Traces;
	const logs = yield* Logs;
	const metrics = yield* Metrics;

	return Output.all(traces.name, logs.name, metrics.name);
});

export const RelayIngest = Axiom.ApiToken(
	"RelayIngest",
	Effect.gen(function* () {
		const stage = yield* stageOf;
		const names = yield* stageDatasets;

		return {
			name: `supervillain-${stage}-relay-ingest`,
			description: `OTLP ingest for ${RELAY_SERVICE} (${stage}) into its three datasets only.`,
			datasetCapabilities: Output.map(names, (list) =>
				datasetCapabilities(list, { ingest: ["create"] })
			),
		};
	})
);

export const SiteIngest = Axiom.ApiToken(
	"SiteIngest",
	Effect.gen(function* () {
		const stage = yield* stageOf;
		const logs = yield* Logs;

		return {
			name: `supervillain-${stage}-site-ingest`,
			description: `OTLP log ingest for ${SITE_SERVICE} (${stage}) into the stage logs dataset only.`,
			datasetCapabilities: Output.map(logs.name, (name) =>
				datasetCapabilities([name], { ingest: ["create"] })
			),
		};
	})
);

export const LocalQuery = Axiom.ApiToken(
	"LocalQuery",
	Effect.gen(function* () {
		const stage = yield* stageOf;
		const names = yield* stageDatasets;

		return {
			name: `supervillain-${stage}-local-query`,
			description: `Read-only APL queries over the ${stage} relay datasets for local tools and agents.`,
			datasetCapabilities: Output.map(names, (list) =>
				datasetCapabilities(list, { query: ["read"] })
			),
		};
	})
);

export const DeployAnnotations = Axiom.ApiToken(
	"DeployAnnotations",
	Stack.useSync(({ stage }) => ({
		name: `supervillain-${stage}-deploy-annotations`,
		description: `Create deploy annotations for ${RELAY_SERVICE} (${stage}) from CI.`,
		orgCapabilities: {
			annotations: ["create"],
		},
	}))
);

export const RelayDashboard = Axiom.Dashboard(
	"RelayDashboard",
	Effect.gen(function* () {
		const stage = yield* stageOf;
		const names = yield* stageDatasets;

		return {
			dashboard: Output.map(names, () => relayDashboardDocument(stage)),
		};
	})
);

export const RecentErrorsView = Axiom.View(
	"RecentErrorsView",
	Effect.gen(function* () {
		const stage = yield* stageOf;
		const logs = yield* Logs;
		const spec = recentErrorsViewSpec(stage);

		return {
			...spec,
			aplQuery: Output.map(logs.name, () => spec.aplQuery),
		};
	})
);

const alertWebhook = Config.option(
	Config.Redacted("SUPERVILLAIN_ALERT_WEBHOOK_URL")
);

export const RelayAlerts = Effect.gen(function* () {
	const configured = yield* alertWebhook;

	const webhook = Option.filter(
		configured,
		(url) => Redacted.value(url).trim() !== ""
	);

	if (Option.isNone(webhook)) {
		return Option.none();
	}

	const stage = yield* stageOf;

	const notifier = yield* Axiom.Notifier("RelayAlertNotifier", {
		name: `supervillain-${stage}-relay-alerts`,
		properties: alertNotifierProperties(webhook.value),
	});

	const names = yield* stageDatasets;

	const monitors = yield* Effect.forEach(
		relayMonitorsSpec(stage),
		({ id, props }) =>
			Axiom.Monitor(id, {
				...props,
				notifierIds: Output.map(
					Output.all(notifier.id, names),
					([notifierId]) => [notifierId]
				),
			}),
		{ concurrency: 1 }
	);

	return Option.some({
		notifier: notifier.id,
		monitors: monitors.map((monitor) => monitor.id),
	});
});
