import * as Axiom from "@alchemy.run/axiom";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { Effect, Option } from "effect";

import { RELAY_SERVICE } from "./src/dashboard.ts";
import {
	DeployAnnotations,
	LocalQuery,
	Logs,
	Metrics,
	RecentErrorsView,
	RelayAlerts,
	RelayDashboard,
	RelayIngest,
	Traces,
} from "./src/resources.ts";

export default Alchemy.Stack(
	"SupervillainObservability",
	{
		providers: Axiom.providers(),
		state: Cloudflare.state(),
	},
	Effect.gen(function* () {
		const traces = yield* Traces;
		const logs = yield* Logs;
		const metrics = yield* Metrics;
		const ingest = yield* RelayIngest;
		const query = yield* LocalQuery;
		const annotations = yield* DeployAnnotations;
		const dashboard = yield* RelayDashboard;
		const view = yield* RecentErrorsView;
		const alerts = yield* RelayAlerts;

		return {
			serviceName: RELAY_SERVICE,
			datasets: {
				traces: traces.name,
				logs: logs.name,
				metrics: metrics.name,
			},
			otlp: {
				endpoint: traces.otelEndpoint,
				traces: traces.otelTracesEndpoint,
				logs: logs.otelLogsEndpoint,
				metrics: metrics.otelMetricsEndpoint,
			},
			dashboardUid: dashboard.uid,
			recentErrorsView: view.name,
			alerting: Option.isSome(alerts),
			ingestToken: ingest.token,
			queryToken: query.token,
			annotationsToken: annotations.token,
		};
	})
);
