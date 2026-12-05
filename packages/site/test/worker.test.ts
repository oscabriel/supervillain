import { afterEach, describe, expect, test } from "bun:test";

import { Predicate, Schema } from "effect";

import {
	BEACON_PATH,
	copyTargetOf,
	externalReferrerHost,
	INSTALL_PATH,
	normalizeSitePath,
	resetBeaconState,
	sendSiteBeacon,
	SITE_SERVICE,
	SiteBeaconSchema,
} from "../src/Analytics.ts";
import type { SiteBeacon } from "../src/Analytics.ts";
import {
	clientFamilyOf,
	DEFAULT_AXIOM_ENDPOINT,
	DEFAULT_SITE_DATASET,
	handleRequest,
	MAX_BEACON_BYTES,
	otlpLogsUrl,
} from "../src/worker.ts";
import type {
	AssetFetcher,
	ExecutionContextLike,
	FetchFn,
	WorkerEnv,
} from "../src/worker.ts";

interface CapturedCall {
	readonly url: string;
	readonly init: RequestInit | undefined;
}

const OtlpKvSchema = Schema.Struct({
	key: Schema.String,
	value: Schema.Struct({
		stringValue: Schema.optional(Schema.String),
		intValue: Schema.optional(Schema.String),
	}),
});

const OtlpLogsSchema = Schema.Struct({
	resourceLogs: Schema.Array(
		Schema.Struct({
			resource: Schema.Struct({
				attributes: Schema.Array(OtlpKvSchema),
			}),
			scopeLogs: Schema.Array(
				Schema.Struct({
					scope: Schema.Struct({ name: Schema.String }),
					logRecords: Schema.Array(
						Schema.Struct({
							severityNumber: Schema.Finite,
							severityText: Schema.String,
							body: Schema.Struct({ stringValue: Schema.String }),
							attributes: Schema.Array(OtlpKvSchema),
						})
					),
				})
			),
		})
	),
});

type DecodedOtlpLogs = typeof OtlpLogsSchema.Type;

const BeaconJson = Schema.fromJsonString(SiteBeaconSchema);

const OtlpJson = Schema.fromJsonString(OtlpLogsSchema);

const parseBeacon = (text: string): SiteBeacon =>
	Schema.decodeSync(BeaconJson)(text);

const otlpOf = (
	call: CapturedCall | undefined
): DecodedOtlpLogs | undefined => {
	const raw = call?.init?.body;

	return Predicate.isString(raw) ? Schema.decodeSync(OtlpJson)(raw) : undefined;
};

const attrsToRecord = (
	attrs: ReadonlyArray<typeof OtlpKvSchema.Type>
): Record<string, string | undefined> =>
	Object.fromEntries(
		attrs.map((attr) => [
			attr.key,
			attr.value.stringValue ?? attr.value.intValue,
		])
	);

const failingFetcher: FetchFn = async () =>
	await Promise.reject(new Error("network down"));

const makeHarness = (overrides: Partial<WorkerEnv> = {}) => {
	const pending: Array<Promise<unknown>> = [];
	const assetRequests: Array<string> = [];
	const ingestCalls: Array<CapturedCall> = [];

	const ASSETS: AssetFetcher = {
		fetch: async (request) => {
			assetRequests.push(`${request.method} ${new URL(request.url).pathname}`);

			return await Promise.resolve(
				new Response("#!/bin/sh\n", {
					status: 200,
					headers: { "content-type": "text/plain; charset=utf-8" },
				})
			);
		},
	};

	const ctx: ExecutionContextLike = {
		waitUntil: (promise) => {
			pending.push(promise);
		},
	};

	const fetcher: FetchFn = async (url, init) => {
		ingestCalls.push({ url, init });

		return await Promise.resolve(new Response(null, { status: 200 }));
	};

	const env: WorkerEnv = {
		ASSETS,
		AXIOM_SITE_INGEST_TOKEN: "xaat-site-test",
		AXIOM_SITE_ENDPOINT: DEFAULT_AXIOM_ENDPOINT,
		AXIOM_SITE_DATASET: DEFAULT_SITE_DATASET,
		AXIOM_STAGE: "prod",
		...overrides,
	};

	const flush = async () => {
		await Promise.all(pending);
	};

	return { env, ctx, fetcher, assetRequests, ingestCalls, flush };
};

const requestWithCountry = (
	url: string,
	init: RequestInit,
	country: string
): Request => {
	const req = new Request(url, init);

	Object.defineProperty(req, "cf", {
		value: { country },
		configurable: true,
	});

	return req;
};

describe("site analytics normalization", () => {
	test("normalizes known site routes and collapses unknown paths to /404", () => {
		expect(normalizeSitePath("/")).toBe("/");
		expect(normalizeSitePath("")).toBe("/");
		expect(normalizeSitePath("/guide/")).toBe("/guide");
		expect(normalizeSitePath("/guide/playing?utm_source=hn#top")).toBe(
			"/guide/playing"
		);
		expect(normalizeSitePath("/guide/protocol")).toBe("/guide/protocol");
		expect(normalizeSitePath("/acknowledgments/")).toBe("/acknowledgments");
		expect(normalizeSitePath("/wp-admin/install.php")).toBe("/404");
		expect(normalizeSitePath("/guide/not_valid/nested")).toBe("/404");
	});

	test("keeps only clean external referrer hostnames", () => {
		expect(
			externalReferrerHost(
				"https://news.ycombinator.com/item?id=12345",
				"supervillain.sh"
			)
		).toBe("news.ycombinator.com");
		expect(
			externalReferrerHost("https://supervillain.sh/guide", "supervillain.sh")
		).toBeUndefined();
		expect(
			externalReferrerHost("http://localhost:3026/", "supervillain.sh")
		).toBeUndefined();
		expect(
			externalReferrerHost("https://192.168.1.5/page", "supervillain.sh")
		).toBeUndefined();
		expect(
			externalReferrerHost("data:text/html,hi", "supervillain.sh")
		).toBeUndefined();
	});

	test("classifies copied code blocks and install clients without keeping raw strings", () => {
		expect(
			copyTargetOf("curl -fsSL https://supervillain.sh/install | sh")
		).toBe("install_command");
		expect(copyTargetOf("supervillain host ~/campaign")).toBe("code_block");

		expect(clientFamilyOf("curl/8.7.1")).toBe("curl");
		expect(clientFamilyOf("Wget/1.21.4")).toBe("wget");
		expect(clientFamilyOf("HTTPie/3.2.2")).toBe("fetch");
		expect(clientFamilyOf("Mozilla/5.0 (Macintosh; Intel Mac OS X)")).toBe(
			"browser"
		);
		expect(clientFamilyOf(null)).toBe("other");
	});

	test("builds the OTLP /v1/logs URL without a double slash", () => {
		expect(otlpLogsUrl("https://us-east-1.aws.edge.axiom.co/")).toBe(
			"https://us-east-1.aws.edge.axiom.co/v1/logs"
		);
		expect(otlpLogsUrl("https://api.axiom.co")).toBe(
			"https://api.axiom.co/v1/logs"
		);
	});
});

describe("site worker handler", () => {
	test("accepts a valid beacon, sanitizes fields, and ships OTLP JSON logs to Axiom", async () => {
		const { env, ctx, fetcher, ingestCalls, flush } = makeHarness();

		const request = requestWithCountry(
			`https://supervillain.sh${BEACON_PATH}`,
			{
				method: "POST",
				headers: {
					origin: "https://supervillain.sh",
					"content-type": "application/json",
				},
				body: JSON.stringify({
					kind: "pageview",
					path: "/guide/playing/?foo=secret",
					referrer: "https://lobste.rs/s/abc123/supervillain",
				}),
			},
			"US"
		);

		const response = await handleRequest(request, env, ctx, fetcher);

		await flush();

		expect(response.status).toBe(204);
		expect(ingestCalls).toHaveLength(1);
		expect(ingestCalls[0]?.url).toBe(
			"https://us-east-1.aws.edge.axiom.co/v1/logs"
		);
		expect(ingestCalls[0]?.init?.headers).toEqual({
			authorization: "Bearer xaat-site-test",
			"x-axiom-dataset": "supervillain-prod-logs",
			"content-type": "application/json",
		});

		const decoded = otlpOf(ingestCalls[0]);
		const rl = decoded?.resourceLogs[0];
		const record = rl?.scopeLogs[0]?.logRecords[0];

		expect(attrsToRecord(rl?.resource.attributes ?? [])).toEqual({
			"service.name": SITE_SERVICE,
			"deployment.environment.name": "prod",
		});
		expect(record?.severityText).toBe("INFO");
		expect(record?.body.stringValue).toBe("site.pageview");
		expect(attrsToRecord(record?.attributes ?? [])).toEqual({
			"site.kind": "pageview",
			"site.path": "/guide/playing",
			"site.referrer_host": "lobste.rs",
			"site.country": "US",
		});
	});

	test("rejects wrong methods, cross-origin beacons, bad schemas, and oversized payloads", async () => {
		const { env, ctx, fetcher, ingestCalls, flush } = makeHarness();

		const getResp = await handleRequest(
			new Request(`https://supervillain.sh${BEACON_PATH}`, { method: "GET" }),
			env,
			ctx,
			fetcher
		);

		expect(getResp.status).toBe(405);

		const xOrigin = await handleRequest(
			new Request(`https://supervillain.sh${BEACON_PATH}`, {
				method: "POST",
				headers: { origin: "https://evil.example" },
				body: JSON.stringify({ kind: "pageview", path: "/" }),
			}),
			env,
			ctx,
			fetcher
		);

		expect(xOrigin.status).toBe(403);

		const badKind = await handleRequest(
			new Request(`https://supervillain.sh${BEACON_PATH}`, {
				method: "POST",
				body: JSON.stringify({ kind: "install", path: "/install" }),
			}),
			env,
			ctx,
			fetcher
		);

		expect(badKind.status).toBe(400);

		const huge = await handleRequest(
			new Request(`https://supervillain.sh${BEACON_PATH}`, {
				method: "POST",
				body: "x".repeat(MAX_BEACON_BYTES + 1),
			}),
			env,
			ctx,
			fetcher
		);

		expect(huge.status).toBe(413);

		await flush();
		expect(ingestCalls).toHaveLength(0);
	});

	test("serves /install from ASSETS and ships a coarse install event on GET only", async () => {
		const { env, ctx, fetcher, assetRequests, ingestCalls, flush } =
			makeHarness();

		const getResp = await handleRequest(
			requestWithCountry(
				`https://supervillain.sh${INSTALL_PATH}`,
				{
					method: "GET",
					headers: { "user-agent": "curl/8.7.1" },
				},
				"DE"
			),
			env,
			ctx,
			fetcher
		);

		expect(getResp.status).toBe(200);
		expect(await getResp.text()).toBe("#!/bin/sh\n");

		const headResp = await handleRequest(
			new Request(`https://supervillain.sh${INSTALL_PATH}`, {
				method: "HEAD",
				headers: { "user-agent": "curl/8.7.1" },
			}),
			env,
			ctx,
			fetcher
		);

		expect(headResp.status).toBe(200);
		await flush();

		expect(assetRequests).toEqual(["GET /install", "HEAD /install"]);
		expect(ingestCalls).toHaveLength(1);

		const record = otlpOf(ingestCalls[0])?.resourceLogs[0]?.scopeLogs[0]
			?.logRecords[0];

		expect(record?.body.stringValue).toBe("site.install");
		expect(attrsToRecord(record?.attributes ?? [])).toEqual({
			"site.kind": "install",
			"site.path": "/install",
			"site.client": "curl",
			"site.status": "200",
			"site.country": "DE",
		});
	});

	test("fails open when the token is unset or Axiom rejects the ingest", async () => {
		const noToken = makeHarness({ AXIOM_SITE_INGEST_TOKEN: "" });

		const resp1 = await handleRequest(
			new Request(`https://supervillain.sh${INSTALL_PATH}`, { method: "GET" }),
			noToken.env,
			noToken.ctx,
			noToken.fetcher
		);

		await noToken.flush();
		expect(resp1.status).toBe(200);
		expect(noToken.ingestCalls).toHaveLength(0);

		const failing = makeHarness();

		const resp2 = await handleRequest(
			new Request(`https://supervillain.sh${BEACON_PATH}`, {
				method: "POST",
				body: JSON.stringify({
					kind: "copy",
					path: "/",
					target: "join_command",
				}),
			}),
			failing.env,
			failing.ctx,
			failingFetcher
		);

		await failing.flush();
		expect(resp2.status).toBe(204);
	});

	test("passes non-analytics routes straight through to ASSETS without shipping events", async () => {
		const { env, ctx, fetcher, assetRequests, ingestCalls, flush } =
			makeHarness();

		const resp = await handleRequest(
			new Request("https://supervillain.sh/guide/playing", { method: "GET" }),
			env,
			ctx,
			fetcher
		);

		await flush();
		expect(resp.status).toBe(200);
		expect(assetRequests).toEqual(["GET /guide/playing"]);
		expect(ingestCalls).toHaveLength(0);
	});
});

describe("client sendSiteBeacon", () => {
	afterEach(() => {
		resetBeaconState();
	});

	test("skips on localhost and deduplicates demo events per target on live hosts", async () => {
		const sent: Array<{ readonly url: string; readonly body: string }> = [];
		const pendingReads: Array<Promise<void>> = [];

		const readBlob = async (url: string, blob: Blob): Promise<void> => {
			sent.push({ url, body: await blob.text() });
		};

		const sendBeacon = (url: string, data: Blob): boolean => {
			pendingReads.push(readBlob(url, data));

			return true;
		};

		sendSiteBeacon(
			{ kind: "pageview", path: "/" },
			{
				location: { protocol: "http:", hostname: "localhost" },
				sendBeacon,
			}
		);
		await Promise.all(pendingReads);
		expect(sent).toHaveLength(0);

		const live = {
			location: { protocol: "https:", hostname: "supervillain.sh" },
			sendBeacon,
		};

		sendSiteBeacon({ kind: "demo", path: "/", target: "map" }, live);
		sendSiteBeacon({ kind: "demo", path: "/", target: "map" }, live);
		sendSiteBeacon({ kind: "demo", path: "/", target: "command" }, live);

		await Promise.all(pendingReads);
		expect(sent).toHaveLength(2);
		expect(sent.map((item) => parseBeacon(item.body))).toEqual([
			{ kind: "demo", path: "/", target: "map" },
			{ kind: "demo", path: "/", target: "command" },
		]);
	});
});
