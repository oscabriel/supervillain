import { Option, Schema } from "effect";

import {
	BEACON_PATH,
	externalReferrerHost,
	INSTALL_PATH,
	normalizeSitePath,
	SITE_SERVICE,
	SiteBeaconSchema,
} from "./Analytics.ts";
import type { SiteBeaconKind, SiteBeaconTarget } from "./Analytics.ts";

export const DEFAULT_AXIOM_ENDPOINT = "https://us-east-1.aws.edge.axiom.co";

export const DEFAULT_SITE_DATASET = "supervillain-prod-logs";

export const MAX_BEACON_BYTES = 1024;

export type InstallClient = "curl" | "wget" | "fetch" | "browser" | "other";

export interface AssetFetcher {
	readonly fetch: (request: Request) => Promise<Response>;
}

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface ExecutionContextLike {
	readonly waitUntil: (promise: Promise<unknown>) => void;
}

export interface WorkerEnv {
	readonly ASSETS: AssetFetcher;
	readonly AXIOM_SITE_INGEST_TOKEN?: string | undefined;
	readonly AXIOM_SITE_ENDPOINT?: string | undefined;
	readonly AXIOM_SITE_DATASET?: string | undefined;
	readonly AXIOM_STAGE?: string | undefined;
	readonly ALCHEMY_STAGE?: string | undefined;
}

export interface SiteEvent {
	service: string;
	stage: string;
	kind: SiteBeaconKind | "install";
	path: string;
	target?: SiteBeaconTarget | undefined;
	referrer_host?: string | undefined;
	country?: string | undefined;
	client?: InstallClient | undefined;
	status?: number | undefined;
}

interface OtlpAnyValue {
	readonly stringValue?: string;
	readonly intValue?: string;
}

interface OtlpKeyValue {
	readonly key: string;
	readonly value: OtlpAnyValue;
}

const COUNTRY_CODE = /^[A-Z]{2}$/u;

const BeaconJson = Schema.fromJsonString(SiteBeaconSchema);

const decodeBeacon = Schema.decodeUnknownOption(BeaconJson);

const CfSchema = Schema.Struct({ country: Schema.String });

const decodeCf = Schema.decodeUnknownOption(CfSchema);

const filled = (value: string | undefined): string | undefined => {
	const trimmed = value?.trim();

	return trimmed === undefined || trimmed === "" ? undefined : trimmed;
};

export const otlpLogsUrl = (endpoint: string): string =>
	`${endpoint.replace(/\/+$/u, "")}/v1/logs`;

export const clientFamilyOf = (userAgent: string | null): InstallClient => {
	const text = (userAgent ?? "").toLowerCase();

	if (text.includes("curl/")) {
		return "curl";
	}

	if (text.includes("wget")) {
		return "wget";
	}

	if (
		text.includes("fetch") ||
		text.includes("httpie") ||
		text.includes("powershell") ||
		text.includes("python") ||
		text.includes("go-http") ||
		text.includes("bun/") ||
		text.includes("node") ||
		text.includes("undici")
	) {
		return "fetch";
	}

	return text.includes("mozilla/") ? "browser" : "other";
};

const countryOf = (request: Request): string | undefined => {
	if (!("cf" in request)) {
		return undefined;
	}

	const parsed = decodeCf(request.cf);

	if (Option.isNone(parsed)) {
		return undefined;
	}

	const { country } = parsed.value;

	return COUNTRY_CODE.test(country) ? country : undefined;
};

const isAllowedOrigin = (request: Request, url: URL): boolean => {
	const origin = request.headers.get("origin");

	if (origin === null || origin === "") {
		return true;
	}

	return URL.parse(origin)?.origin === url.origin;
};

const stageOf = (env: WorkerEnv): string =>
	filled(env.AXIOM_STAGE) ?? filled(env.ALCHEMY_STAGE) ?? "prod";

export const otlpLogPayload = (
	event: SiteEvent,
	nowMs: number = Date.now()
) => {
	const timeUnixNano = `${Math.trunc(nowMs)}000000`;

	const attributes: Array<OtlpKeyValue> = [
		{ key: "site.kind", value: { stringValue: event.kind } },
		{ key: "site.path", value: { stringValue: event.path } },
	];

	if (event.target !== undefined) {
		attributes.push({
			key: "site.target",
			value: { stringValue: event.target },
		});
	}

	if (event.referrer_host !== undefined) {
		attributes.push({
			key: "site.referrer_host",
			value: { stringValue: event.referrer_host },
		});
	}

	if (event.country !== undefined) {
		attributes.push({
			key: "site.country",
			value: { stringValue: event.country },
		});
	}

	if (event.client !== undefined) {
		attributes.push({
			key: "site.client",
			value: { stringValue: event.client },
		});
	}

	if (event.status !== undefined) {
		attributes.push({
			key: "site.status",
			value: { intValue: String(event.status) },
		});
	}

	return {
		resourceLogs: [
			{
				resource: {
					attributes: [
						{ key: "service.name", value: { stringValue: event.service } },
						{
							key: "deployment.environment.name",
							value: { stringValue: event.stage },
						},
					],
				},
				scopeLogs: [
					{
						scope: { name: event.service },
						logRecords: [
							{
								timeUnixNano,
								observedTimeUnixNano: timeUnixNano,
								severityNumber: 9,
								severityText: "INFO",
								body: { stringValue: `site.${event.kind}` },
								attributes,
							},
						],
					},
				],
			},
		],
	};
};

export const shipSiteEvent = async (
	env: WorkerEnv,
	event: SiteEvent,
	fetcher: FetchFn = globalThis.fetch
): Promise<void> => {
	const token = filled(env.AXIOM_SITE_INGEST_TOKEN);

	if (token === undefined) {
		return;
	}

	const endpoint = filled(env.AXIOM_SITE_ENDPOINT) ?? DEFAULT_AXIOM_ENDPOINT;
	const dataset = filled(env.AXIOM_SITE_DATASET) ?? DEFAULT_SITE_DATASET;
	const target = otlpLogsUrl(endpoint);

	try {
		await fetcher(target, {
			method: "POST",
			headers: {
				authorization: `Bearer ${token}`,
				"x-axiom-dataset": dataset,
				"content-type": "application/json",
			},
			body: JSON.stringify(otlpLogPayload(event)),
			signal: AbortSignal.timeout(4000),
		});
	} catch {
		void 0;
	}
};

const handleBeacon = async (
	request: Request,
	url: URL,
	env: WorkerEnv,
	ctx: ExecutionContextLike,
	fetcher: FetchFn
): Promise<Response> => {
	if (request.method !== "POST") {
		return new Response(null, {
			status: 405,
			headers: { allow: "POST", "cache-control": "no-store" },
		});
	}

	if (!isAllowedOrigin(request, url)) {
		return new Response(null, {
			status: 403,
			headers: { "cache-control": "no-store" },
		});
	}

	const raw = await request.text();

	if (new TextEncoder().encode(raw).byteLength > MAX_BEACON_BYTES) {
		return new Response(null, {
			status: 413,
			headers: { "cache-control": "no-store" },
		});
	}

	const parsed = decodeBeacon(raw);

	if (Option.isNone(parsed)) {
		return new Response(null, {
			status: 400,
			headers: { "cache-control": "no-store" },
		});
	}

	const beacon = parsed.value;
	const referrerHost = externalReferrerHost(beacon.referrer, url.hostname);
	const country = countryOf(request);

	const event: SiteEvent = {
		service: SITE_SERVICE,
		stage: stageOf(env),
		kind: beacon.kind,
		path: normalizeSitePath(beacon.path),
	};

	if (beacon.target !== undefined) {
		event.target = beacon.target;
	}

	if (referrerHost !== undefined) {
		event.referrer_host = referrerHost;
	}

	if (country !== undefined) {
		event.country = country;
	}

	ctx.waitUntil(shipSiteEvent(env, event, fetcher));

	return new Response(null, {
		status: 204,
		headers: { "cache-control": "no-store" },
	});
};

export const handleRequest = async (
	request: Request,
	env: WorkerEnv,
	ctx: ExecutionContextLike,
	fetcher: FetchFn = globalThis.fetch
): Promise<Response> => {
	const url = new URL(request.url);

	if (url.pathname === BEACON_PATH) {
		return await handleBeacon(request, url, env, ctx, fetcher);
	}

	if (url.pathname === INSTALL_PATH) {
		const response = await env.ASSETS.fetch(request);

		if (request.method === "GET") {
			const country = countryOf(request);

			const event: SiteEvent = {
				service: SITE_SERVICE,
				stage: stageOf(env),
				kind: "install",
				path: INSTALL_PATH,
				client: clientFamilyOf(request.headers.get("user-agent")),
				status: response.status,
			};

			if (country !== undefined) {
				event.country = country;
			}

			ctx.waitUntil(shipSiteEvent(env, event, fetcher));
		}

		return response;
	}

	return await env.ASSETS.fetch(request);
};

export default {
	fetch: async (
		request: Request,
		env: WorkerEnv,
		ctx: ExecutionContextLike
	): Promise<Response> => await handleRequest(request, env, ctx),
};
