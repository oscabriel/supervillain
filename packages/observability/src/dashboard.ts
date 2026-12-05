import type {
	ApiTokenProps,
	DashboardProps,
	LayoutCell,
	MonitorProps,
	NoteChart,
	NotifierProps,
	ViewProps,
} from "@alchemy.run/axiom";
import { Redacted } from "effect";

export const RELAY_SERVICE = "supervillain-relay";

export const SITE_SERVICE = "supervillain-site";

export const RETENTION_DAYS = 30;

export const RELAY_METRICS = {
	gmLinksActive: "supervillain.relay.gm_links.active",
	playerSessionsActive: "supervillain.relay.player_sessions.active",
	sandboxesActive: "supervillain.relay.sandboxes.active",
	gmLinksTotal: "supervillain.relay.gm_links.total",
	gmSocketsRejectedTotal: "supervillain.relay.gm_sockets.rejected.total",
	playerSessionsTotal: "supervillain.relay.player_sessions.total",
	sandboxesTotal: "supervillain.relay.sandboxes.total",
	sessionDurationMs: "supervillain.relay.session.duration_ms",
	sandboxDurationMs: "supervillain.relay.sandbox.duration_ms",
} as const;

export interface DatasetNames {
	readonly traces: string;
	readonly logs: string;
	readonly metrics: string;
}

export type DashboardDocument = DashboardProps["dashboard"];

export type DatasetCapabilities = NonNullable<
	ApiTokenProps["datasetCapabilities"]
>;

export type DatasetCapability = NonNullable<DatasetCapabilities[string]>;

export type NotifierProperties = NotifierProps["properties"];

export type MonitorSpec = Omit<MonitorProps, "notifierIds">;

export interface AplQuery {
	readonly apl: string;
}

export interface MplQuery {
	readonly mpl: string;
}

export interface DataChart {
	readonly id: string;
	readonly name: string;
	readonly type: "TimeSeries" | "LogStream";
	readonly query: AplQuery | MplQuery;
}

export type RelayChart = NoteChart | DataChart;

export interface RelayDashboard {
	readonly charts: ReadonlyArray<RelayChart>;
	readonly layout: ReadonlyArray<LayoutCell>;
}

interface Placed {
	readonly chart: RelayChart;
	readonly w: 6 | 12;
	readonly h: number;
}

export const datasetNames = (stage: string): DatasetNames => ({
	traces: `supervillain-${stage}-traces`,
	logs: `supervillain-${stage}-logs`,
	metrics: `supervillain-${stage}-metrics`,
});

export const datasetList = (names: DatasetNames): Array<string> => [
	names.traces,
	names.logs,
	names.metrics,
];

export const datasetCapabilities = (
	names: ReadonlyArray<string>,
	capability: DatasetCapability
): DatasetCapabilities =>
	Object.fromEntries(names.map((name) => [name, capability]));

const apl = (dataset: string, body: ReadonlyArray<string>): AplQuery => ({
	apl: [`['${dataset}']`, ...body.map((line) => `| ${line}`)].join("\n"),
});

const mpl = (
	dataset: string,
	metric: string,
	body: ReadonlyArray<string>
): MplQuery => ({
	mpl: [
		`\`${dataset}\`:\`${metric}\``,
		...body.map((line) => `| ${line}`),
	].join("\n"),
});

const SEVERE = `tolower(severity_text) in ("warn", "warning", "error", "fatal")`;

const FAILING = `tolower(severity_text) in ("error", "fatal")`;

const RELAY_ONLY = `['service.name'] == "${RELAY_SERVICE}"`;

const SITE_ONLY = `['service.name'] == "${SITE_SERVICE}"`;

const RELAY_SPAN = `name startswith "Relay."`;

const gauge = (dataset: string, metric: string): MplQuery =>
	mpl(dataset, metric, ["align to 5m using max", "group using sum"]);

const counter = (dataset: string, metric: string, by: string): MplQuery =>
	mpl(dataset, metric, [
		"align to 5m using prom::rate",
		`group by ${by} using sum`,
	]);

const note = (stage: string, names: DatasetNames): NoteChart => ({
	id: "relay-summary",
	type: "Note",
	text: [
		`## Supervillain · ${stage}`,
		"",
		`Relay \`${RELAY_SERVICE}\` ships traces to \`${names.traces}\`, logs to \`${names.logs}\` and metrics to \`${names.metrics}\`. Site \`${SITE_SERVICE}\` ships pageviews, \`/install\` downloads and demo actions to \`${names.logs}\`.`,
		"",
		"Watch the warning line first: a refused or failed GM link means a table went dark. GM socket rejections climb when the GM port is flooded or its pending queue fills.",
	].join("\n"),
});

const placedCharts = (
	stage: string,
	names: DatasetNames
): ReadonlyArray<Placed> => [
	{ chart: note(stage, names), w: 12, h: 3 },
	{
		chart: {
			id: "relay-warnings",
			name: "Warnings and errors",
			type: "TimeSeries",
			query: apl(names.logs, [
				`where ${RELAY_ONLY} and ${SEVERE}`,
				"summarize count() by bin_auto(_time), severity_text",
			]),
		},
		w: 12,
		h: 5,
	},
	{
		chart: {
			id: "relay-gm-links-active",
			name: "Active GM links",
			type: "TimeSeries",
			query: gauge(names.metrics, RELAY_METRICS.gmLinksActive),
		},
		w: 6,
		h: 5,
	},
	{
		chart: {
			id: "relay-players-active",
			name: "Active players",
			type: "TimeSeries",
			query: gauge(names.metrics, RELAY_METRICS.playerSessionsActive),
		},
		w: 6,
		h: 5,
	},
	{
		chart: {
			id: "relay-sandboxes-active",
			name: "Active sandboxes",
			type: "TimeSeries",
			query: gauge(names.metrics, RELAY_METRICS.sandboxesActive),
		},
		w: 6,
		h: 5,
	},
	{
		chart: {
			id: "relay-gm-link-outcomes",
			name: "GM link outcomes per second",
			type: "TimeSeries",
			query: counter(names.metrics, RELAY_METRICS.gmLinksTotal, "outcome"),
		},
		w: 6,
		h: 5,
	},
	{
		chart: {
			id: "relay-session-p95",
			name: "Player session duration p95 (ms)",
			type: "TimeSeries",
			query: mpl(names.metrics, RELAY_METRICS.sessionDurationMs, [
				"bucket by kind to 5m using interpolate_cumulative_histogram(rate, 0.95)",
			]),
		},
		w: 6,
		h: 5,
	},
	{
		chart: {
			id: "relay-sandbox-p95",
			name: "Sandbox duration p95 (ms)",
			type: "TimeSeries",
			query: mpl(names.metrics, RELAY_METRICS.sandboxDurationMs, [
				"bucket to 5m using interpolate_cumulative_histogram(rate, 0.95)",
			]),
		},
		w: 6,
		h: 5,
	},
	{
		chart: {
			id: "relay-player-outcomes",
			name: "Player join outcomes per second",
			type: "TimeSeries",
			query: counter(
				names.metrics,
				RELAY_METRICS.playerSessionsTotal,
				"kind, outcome"
			),
		},
		w: 6,
		h: 5,
	},
	{
		chart: {
			id: "relay-sandbox-outcomes",
			name: "Sandbox outcomes per second",
			type: "TimeSeries",
			query: counter(names.metrics, RELAY_METRICS.sandboxesTotal, "outcome"),
		},
		w: 6,
		h: 5,
	},
	{
		chart: {
			id: "relay-socket-rejections",
			name: "GM socket rejections and rate limits per second",
			type: "TimeSeries",
			query: counter(
				names.metrics,
				RELAY_METRICS.gmSocketsRejectedTotal,
				"reason"
			),
		},
		w: 6,
		h: 5,
	},
	{
		chart: {
			id: "relay-span-durations",
			name: "Relay span duration p95 (ms)",
			type: "TimeSeries",
			query: apl(names.traces, [
				`where ${RELAY_SPAN}`,
				"extend duration_ms = duration / 1ms",
				"summarize percentile(duration_ms, 95) by bin_auto(_time), name",
			]),
		},
		w: 6,
		h: 5,
	},
	{
		chart: {
			id: "site-pageviews",
			name: "Site pageviews by path",
			type: "TimeSeries",
			query: apl(names.logs, [
				`where ${SITE_ONLY} and ['attributes.site.kind'] == "pageview"`,
				"summarize count() by bin_auto(_time), path = tostring(['attributes.site.path'])",
			]),
		},
		w: 6,
		h: 5,
	},
	{
		chart: {
			id: "site-installs",
			name: "Installer downloads (/install)",
			type: "TimeSeries",
			query: apl(names.logs, [
				`where ${SITE_ONLY} and ['attributes.site.kind'] == "install"`,
				"summarize count() by bin_auto(_time), client = tostring(['attributes.site.client'])",
			]),
		},
		w: 6,
		h: 5,
	},
	{
		chart: {
			id: "site-actions",
			name: "Site interactions (copy, demo, what-is)",
			type: "TimeSeries",
			query: apl(names.logs, [
				`where ${SITE_ONLY} and ['attributes.site.kind'] in ("copy", "demo", "what_is")`,
				"summarize count() by bin_auto(_time), kind = tostring(['attributes.site.kind']), target = tostring(['attributes.site.target'])",
			]),
		},
		w: 6,
		h: 5,
	},
	{
		chart: {
			id: "site-referrers",
			name: "External referrers",
			type: "TimeSeries",
			query: apl(names.logs, [
				`where ${SITE_ONLY} and ['attributes.site.kind'] == "pageview" and isnotnull(['attributes.site.referrer_host']) and tostring(['attributes.site.referrer_host']) != ""`,
				"summarize count() by bin_auto(_time), referrer_host = tostring(['attributes.site.referrer_host'])",
			]),
		},
		w: 6,
		h: 5,
	},
	{
		chart: {
			id: "relay-recent-logs",
			name: "Recent relay logs",
			type: "LogStream",
			query: apl(names.logs, [`where ${RELAY_ONLY}`, "sort by _time desc"]),
		},
		w: 12,
		h: 8,
	},
];

const layoutOf = (placed: ReadonlyArray<Placed>): Array<LayoutCell> => {
	const cells: Array<LayoutCell> = [];

	let x = 0;

	let y = 0;

	let rowHeight = 0;

	for (const { chart, w, h } of placed) {
		if (x + w > 12) {
			x = 0;
			y += rowHeight;
			rowHeight = 0;
		}

		cells.push({ i: chart.id, x, y, w, h });
		x += w;
		rowHeight = Math.max(rowHeight, h);
	}

	return cells;
};

export const relayDashboard = (
	stage: string,
	names: DatasetNames
): RelayDashboard => {
	const placed = placedCharts(stage, names);

	return {
		charts: placed.map(({ chart }) => chart),
		layout: layoutOf(placed),
	};
};

export const relayDashboardDocument = (stage: string): DashboardDocument => {
	const { charts, layout } = relayDashboard(stage, datasetNames(stage));

	return {
		name: `Supervillain relay (${stage})`,
		owner: "",
		description: `Relay and site health for the ${stage} stage: links, players, sandboxes, rejections, spans, logs, pageviews and installer downloads.`,
		charts: [...charts],
		layout: [...layout],
		refreshTime: 60,
		schemaVersion: 2,
		timeWindowStart: "qr-now-24h",
		timeWindowEnd: "qr-now",
	};
};

export const recentErrorsViewSpec = (stage: string): ViewProps => {
	const names = datasetNames(stage);

	return {
		name: `supervillain-${stage}-relay-recent-errors`,
		description: `Latest warnings and errors from the ${stage} relay.`,
		datasets: [names.logs],
		aplQuery: apl(names.logs, [
			`where ${RELAY_ONLY} and ${SEVERE}`,
			"sort by _time desc",
			"take 200",
		]).apl,
	};
};

export const relayMonitorsSpec = (
	stage: string
): ReadonlyArray<{ readonly id: string; readonly props: MonitorSpec }> => {
	const names = datasetNames(stage);

	return [
		{
			id: "RelayErrorSpike",
			props: {
				name: `Supervillain relay error spike (${stage})`,
				description:
					"More than 10 relay errors in 5 minutes. Open the recent errors view and check GM link outcomes.",
				type: "Threshold",
				aplQuery: apl(names.logs, [
					`where ${RELAY_ONLY} and ${FAILING}`,
					"summarize count()",
				]).apl,
				operator: "Above",
				threshold: 10,
				intervalMinutes: 5,
				rangeMinutes: 5,
				alertOnNoData: false,
				resolvable: true,
			},
		},
		{
			id: "RelaySocketRejections",
			props: {
				name: `Supervillain relay GM socket rejections (${stage})`,
				description:
					"GM-port sockets rejected faster than 0.2 per second over 5 minutes: a GM-port flood, a rate limit storm, or a full pending queue.",
				type: "Threshold",
				mplQuery: mpl(names.metrics, RELAY_METRICS.gmSocketsRejectedTotal, [
					"align to 1m using prom::rate",
					"group using sum",
				]).mpl,
				operator: "Above",
				threshold: 0.2,
				intervalMinutes: 5,
				rangeMinutes: 5,
				alertOnNoData: false,
				resolvable: true,
			},
		},
	];
};

const hostOf = (url: string): string => URL.parse(url)?.hostname ?? "";

export const alertNotifierProperties = (
	url: Redacted.Redacted
): NotifierProperties => {
	const host = hostOf(Redacted.value(url));

	if (host === "hooks.slack.com") {
		return { slack: { slackUrl: url } };
	}

	if (host === "discord.com" || host === "discordapp.com") {
		return { discordWebhook: { discordWebhookUrl: url } };
	}

	if (host.endsWith(".webhook.office.com")) {
		return { microsoftTeams: { microsoftTeamsUrl: url } };
	}

	return { webhook: { url: Redacted.value(url) } };
};
