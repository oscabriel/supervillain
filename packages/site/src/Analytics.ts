import { Predicate, Schema } from "effect";

export const SITE_SERVICE = "supervillain-site";

export const BEACON_PATH = "/_e";

export const INSTALL_PATH = "/install";

export const SITE_BEACON_KINDS = [
	"pageview",
	"copy",
	"demo",
	"what_is",
] as const;

export const SITE_BEACON_TARGETS = [
	"join_command",
	"install_command",
	"code_block",
	"command",
	"suggestion",
	"map",
] as const;

export type SiteBeaconKind = (typeof SITE_BEACON_KINDS)[number];

export type SiteBeaconTarget = (typeof SITE_BEACON_TARGETS)[number];

export const SiteBeaconSchema = Schema.Struct({
	kind: Schema.Literals(SITE_BEACON_KINDS),
	path: Schema.String,
	target: Schema.optional(Schema.Literals(SITE_BEACON_TARGETS)),
	referrer: Schema.optional(Schema.String),
});

export type SiteBeacon = typeof SiteBeaconSchema.Type;

const GUIDE_SLUG = /^[a-z0-9-]{1,64}$/u;

const IPV4_LITERAL = /^\d{1,3}(?:\.\d{1,3}){3}$/u;

const HOSTNAME_CHARS = /^[a-z0-9.-]{1,120}$/u;

const LOCAL_HOSTS = new Set(["", "localhost", "127.0.0.1", "::1"]);

const sentDemoTargets = new Set<string>();

export const resetBeaconState = (): void => {
	sentDemoTargets.clear();
};

export const normalizeSitePath = (raw: string): string => {
	const [beforeHash = ""] = raw.split("#");
	const [beforeQuery = ""] = beforeHash.split("?");
	const trimmed = beforeQuery.trim();

	const stripped =
		trimmed.length > 1 && trimmed.endsWith("/")
			? trimmed.slice(0, -1)
			: trimmed;

	if (stripped === "" || stripped === "/") {
		return "/";
	}

	if (stripped === "/guide" || stripped === "/acknowledgments") {
		return stripped;
	}

	if (stripped.startsWith("/guide/")) {
		const slug = stripped.slice("/guide/".length);

		return GUIDE_SLUG.test(slug) ? `/guide/${slug}` : "/404";
	}

	return "/404";
};

export const externalReferrerHost = (
	raw: string | undefined,
	ownHost: string
): string | undefined => {
	if (raw === undefined || raw.trim() === "") {
		return undefined;
	}

	const parsed = URL.parse(raw);

	if (
		parsed === null ||
		(parsed.protocol !== "https:" && parsed.protocol !== "http:")
	) {
		return undefined;
	}

	const host = parsed.hostname.toLowerCase();
	const self = ownHost.toLowerCase();

	if (
		host === self ||
		LOCAL_HOSTS.has(host) ||
		IPV4_LITERAL.test(host) ||
		host.includes(":") ||
		!HOSTNAME_CHARS.test(host)
	) {
		return undefined;
	}

	return host;
};

export const copyTargetOf = (text: string): SiteBeaconTarget =>
	text.includes("/install") ? "install_command" : "code_block";

export interface BeaconRuntime {
	readonly location: Pick<Location, "protocol" | "hostname">;
	readonly sendBeacon?: (url: string, data: Blob) => boolean;
	readonly fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

interface MutableBeaconRuntime {
	location: Pick<Location, "protocol" | "hostname">;
	sendBeacon?: (url: string, data: Blob) => boolean;
	fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

const defaultRuntime = (): BeaconRuntime | undefined => {
	if (!("window" in globalThis)) {
		return undefined;
	}

	const runtime: MutableBeaconRuntime = {
		location: window.location,
	};

	if ("navigator" in globalThis && "sendBeacon" in navigator) {
		runtime.sendBeacon = (url, data) => navigator.sendBeacon(url, data);
	}

	if (Predicate.isFunction(globalThis.fetch)) {
		runtime.fetch = async (url, init) => await globalThis.fetch(url, init);
	}

	return runtime;
};

const canSendFrom = (
	runtime: BeaconRuntime | undefined
): runtime is BeaconRuntime => {
	if (runtime === undefined) {
		return false;
	}

	const { protocol, hostname } = runtime.location;

	if (protocol !== "https:" && protocol !== "http:") {
		return false;
	}

	return !LOCAL_HOSTS.has(hostname.toLowerCase());
};

interface BeaconWire {
	kind: SiteBeaconKind;
	path: string;
	target?: SiteBeaconTarget;
	referrer?: string;
}

const buildBeaconPayload = (event: SiteBeacon): string => {
	const body: BeaconWire = {
		kind: event.kind,
		path: normalizeSitePath(event.path),
	};

	if (event.target !== undefined) {
		body.target = event.target;
	}

	if (event.referrer !== undefined && event.referrer !== "") {
		body.referrer = event.referrer;
	}

	return JSON.stringify(body);
};

export const sendSiteBeacon = (
	event: SiteBeacon,
	runtime: BeaconRuntime | undefined = defaultRuntime()
): void => {
	if (!canSendFrom(runtime)) {
		return;
	}

	if (event.kind === "demo") {
		const key = event.target ?? "demo";

		if (sentDemoTargets.has(key)) {
			return;
		}

		sentDemoTargets.add(key);
	}

	const payload = buildBeaconPayload(event);

	try {
		if (runtime.sendBeacon !== undefined) {
			const blob = new Blob([payload], { type: "application/json" });

			if (runtime.sendBeacon(BEACON_PATH, blob)) {
				return;
			}
		}

		if (runtime.fetch !== undefined) {
			void runtime
				.fetch(BEACON_PATH, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: payload,
					keepalive: true,
				})
				.catch(() => null);
		}
	} catch {
		void 0;
	}
};
