import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";

import { Redacted } from "effect";

import type { DataChart, RelayChart } from "../src/dashboard.ts";
import {
	alertNotifierProperties,
	datasetCapabilities,
	datasetList,
	datasetNames,
	recentErrorsViewSpec,
	RELAY_METRICS,
	RELAY_SERVICE,
	relayDashboard,
	relayDashboardDocument,
	relayMonitorsSpec,
	SITE_SERVICE,
} from "../src/dashboard.ts";

const STAGES = ["prod", "dev"] as const;

const EM_DASH = String.fromCodePoint(0x20_14);

const isData = (chart: RelayChart): chart is DataChart => chart.type !== "Note";

const queryText = (chart: DataChart): string =>
	"apl" in chart.query ? chart.query.apl : chart.query.mpl;

const overlaps = (
	a: { x: number; y: number; w: number; h: number },
	b: { x: number; y: number; w: number; h: number }
): boolean =>
	a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

describe("datasetNames", () => {
	test("names prod datasets per signal", () => {
		expect(datasetNames("prod")).toEqual({
			traces: "supervillain-prod-traces",
			logs: "supervillain-prod-logs",
			metrics: "supervillain-prod-metrics",
		});
	});

	test("names dev datasets per signal", () => {
		expect(datasetNames("dev")).toEqual({
			traces: "supervillain-dev-traces",
			logs: "supervillain-dev-logs",
			metrics: "supervillain-dev-metrics",
		});
	});

	test("grants a capability on exactly the stage datasets", () => {
		const names = datasetList(datasetNames("prod"));

		expect(datasetCapabilities(names, { ingest: ["create"] })).toEqual({
			"supervillain-prod-traces": { ingest: ["create"] },
			"supervillain-prod-logs": { ingest: ["create"] },
			"supervillain-prod-metrics": { ingest: ["create"] },
		});
		expect(
			Object.keys(datasetCapabilities(names, { query: ["read"] }))
		).not.toContain("*");
	});
});

describe.each(STAGES)("relay dashboard (%s)", (stage) => {
	const names = datasetNames(stage);
	const document = relayDashboardDocument(stage);
	const { charts, layout } = relayDashboard(stage, names);

	test("keeps the Axiom API invariants", () => {
		expect(document.schemaVersion).toBe(2);
		expect(document.owner).toBe("");
		expect([15, 60, 300]).toContain(document.refreshTime);
		expect(document.refreshTime).toBe(60);
		expect(document.timeWindowStart.startsWith("qr-now")).toBe(true);
		expect(document.timeWindowEnd.startsWith("qr-now")).toBe(true);
		expect(document.timeWindowStart).toBe("qr-now-24h");
		expect(document.timeWindowEnd).toBe("qr-now");
	});

	test("ships the typed charts and layout unchanged", () => {
		expect(document.charts).toEqual([...charts]);
		expect(document.layout).toEqual([...layout]);
	});

	test("gives every chart a unique id", () => {
		const ids = charts.map((chart) => chart.id);

		expect(new Set(ids).size).toBe(ids.length);
	});

	test("matches every chart to exactly one layout cell", () => {
		expect(layout).toHaveLength(charts.length);

		for (const chart of charts) {
			expect(layout.filter((cell) => cell.i === chart.id)).toHaveLength(1);
		}

		for (const cell of layout) {
			expect(charts.filter((chart) => chart.id === cell.i)).toHaveLength(1);
		}
	});

	test("places cells inside a 12 column grid without overlap", () => {
		const boxes = layout.map((cell) => ({
			x: cell.x,
			y: cell.y ?? 0,
			w: cell.w,
			h: cell.h,
		}));

		for (const box of boxes) {
			expect(box.x).toBeGreaterThanOrEqual(0);
			expect(box.y).toBeGreaterThanOrEqual(0);
			expect([6, 12]).toContain(box.w);
			expect(box.h).toBeGreaterThan(0);
			expect(box.x + box.w).toBeLessThanOrEqual(12);
		}

		for (const [index, box] of boxes.entries()) {
			for (const other of boxes.slice(index + 1)) {
				expect(overlaps(box, other)).toBe(false);
			}
		}
	});

	test("opens with an ops summary note", () => {
		const [first] = charts;

		expect(first?.type).toBe("Note");
		expect(layout[0]).toMatchObject({ x: 0, y: 0, w: 12 });
	});

	test("keeps data charts to the strict Axiom keys", () => {
		const data = charts.filter(isData);

		expect(data.length).toBeGreaterThan(0);

		for (const chart of data) {
			expect(Object.keys(chart).toSorted()).toEqual([
				"id",
				"name",
				"query",
				"type",
			]);
			expect(Object.keys(chart.query)).toHaveLength(1);
		}
	});

	test("points every query at this stage's datasets", () => {
		for (const chart of charts.filter(isData)) {
			const text = queryText(chart);

			if ("mpl" in chart.query) {
				expect(text.startsWith(`\`${names.metrics}\`:`)).toBe(true);
			} else {
				expect(
					[names.traces, names.logs].some((name) =>
						text.startsWith(`['${name}']`)
					)
				).toBe(true);
			}

			expect(text).not.toContain(stage === "prod" ? "-dev-" : "-prod-");
		}
	});

	test("queries metrics with MPL and events with APL", () => {
		for (const chart of charts.filter(isData)) {
			const text = queryText(chart);

			if (text.includes(names.metrics)) {
				expect("mpl" in chart.query).toBe(true);
			} else {
				expect("apl" in chart.query).toBe(true);
			}
		}
	});

	test("covers every relay signal", () => {
		const types = new Set(charts.map((chart) => chart.type));
		const text = charts.filter(isData).map(queryText).join("\n");

		expect(types).toEqual(new Set(["Note", "TimeSeries", "LogStream"]));

		for (const metric of Object.values(RELAY_METRICS)) {
			expect(text).toContain(`\`${metric}\``);
		}

		expect(text).toContain(`name startswith "Relay."`);
		expect(text).toContain("duration / 1ms");
		expect(text).toContain(`['service.name'] == "${SITE_SERVICE}"`);
		expect(text).toContain(`['attributes.site.kind'] == "pageview"`);
		expect(text).toContain(`['attributes.site.kind'] == "install"`);
		expect(text).toContain(`['attributes.site.referrer_host']`);
	});

	test("puts the log stream on the logs dataset", () => {
		const stream = charts.find((chart) => chart.type === "LogStream");

		expect(stream === undefined ? "" : JSON.stringify(stream)).toContain(
			`['${names.logs}']`
		);
	});

	test("recent errors view reads only the stage logs", () => {
		const view = recentErrorsViewSpec(stage);

		expect(view.name).toBe(`supervillain-${stage}-relay-recent-errors`);
		expect(view.datasets).toEqual([names.logs]);
		expect(view.aplQuery.startsWith(`['${names.logs}']`)).toBe(true);
		expect(view.aplQuery).toContain("severity_text");
	});

	test("monitors watch the stage logs and metrics", () => {
		const monitors = relayMonitorsSpec(stage);
		const ids = monitors.map((monitor) => monitor.id);

		expect(new Set(ids).size).toBe(ids.length);
		expect(monitors).toHaveLength(2);

		const [errors, rejections] = monitors;

		expect(errors?.props.type).toBe("Threshold");
		expect(errors?.props.aplQuery?.startsWith(`['${names.logs}']`)).toBe(true);
		expect(errors?.props.aplQuery).toContain("summarize count()");
		expect(errors?.props.aplQuery).not.toContain("by bin(");
		expect(errors?.props.mplQuery).toBeUndefined();
		expect(rejections?.props.type).toBe("Threshold");
		expect(rejections?.props.name).toContain("GM socket");
		expect(
			rejections?.props.mplQuery?.startsWith(
				`\`${names.metrics}\`:\`${RELAY_METRICS.gmSocketsRejectedTotal}\``
			)
		).toBe(true);
		expect(rejections?.props.mplQuery).toContain(
			"align to 1m using prom::rate"
		);
		expect(rejections?.props.aplQuery).toBeUndefined();

		for (const { props } of monitors) {
			expect(props.name).toContain(stage);
			expect(props.threshold).toBeGreaterThan(0);
			expect(props.intervalMinutes).toBeGreaterThanOrEqual(1);
		}
	});

	test("writes no em-dashes anywhere", () => {
		const copy = JSON.stringify([
			document,
			recentErrorsViewSpec(stage),
			relayMonitorsSpec(stage),
		]);

		expect(copy).not.toContain(EM_DASH);
	});
});

describe("alertNotifierProperties", () => {
	test("keeps a Slack URL redacted", () => {
		const url = Redacted.make("https://hooks.slack.com/services/T0/B0/x");
		const properties = alertNotifierProperties(url);

		expect(properties.slack?.slackUrl).toBe(url);
		expect(Object.keys(properties)).toEqual(["slack"]);
	});

	test("keeps a Discord webhook redacted", () => {
		const url = Redacted.make("https://discord.com/api/webhooks/1/abc");

		expect(Object.keys(alertNotifierProperties(url))).toEqual([
			"discordWebhook",
		]);
	});

	test("falls back to a plain webhook", () => {
		const url = Redacted.make("https://alerts.example.com/hook");

		expect(alertNotifierProperties(url)).toEqual({
			webhook: { url: "https://alerts.example.com/hook" },
		});
	});

	test("treats an unparseable URL as a plain webhook", () => {
		expect(alertNotifierProperties(Redacted.make("not a url"))).toEqual({
			webhook: { url: "not a url" },
		});
	});
});

describe("relay telemetry contract", () => {
	const root = path.join(import.meta.dirname, "../../..");

	test("keeps every metric and service name in sync with the relay", () => {
		const metricsSource = readFileSync(
			path.join(root, "apps/supervillain/src/relay/metrics.ts"),
			"utf-8"
		);

		const telemetrySource = readFileSync(
			path.join(root, "apps/supervillain/src/relay/telemetry.ts"),
			"utf-8"
		);

		expect(telemetrySource).toContain(`"${RELAY_SERVICE}"`);

		const siteAnalyticsSource = readFileSync(
			path.join(root, "packages/site/src/Analytics.ts"),
			"utf-8"
		);

		expect(siteAnalyticsSource).toContain(`"${SITE_SERVICE}"`);

		for (const metric of Object.values(RELAY_METRICS)) {
			expect(metricsSource).toContain(`"${metric}"`);
		}
	});
});
