import { Metric } from "effect";
import type { Effect } from "effect";

export type GmLinkOutcome = "linked" | "relinked" | "refused" | "failed";

export type GmSocketRejection =
	| "shutting_down"
	| "pending_full"
	| "per_address"
	| "rate_limited";

export type PlayerSessionKind = "shell" | "mcp" | "lobby";

export type SeatKind = Exclude<PlayerSessionKind, "lobby">;

export type PlayerSessionOutcome =
	| "seated"
	| "refused"
	| "failed"
	| "cancelled"
	| "closed";

export type SandboxOutcome = "started" | "rejected_size" | "rejected_gate";

const SESSION_BOUNDARIES_MS: ReadonlyArray<number> = [
	100, 250, 500, 1000, 2500, 5000, 10_000, 30_000, 60_000, 300_000, 900_000,
	1_800_000, 3_600_000, 7_200_000, 14_400_000,
];

const SANDBOX_BOUNDARIES_MS: ReadonlyArray<number> = [
	100, 250, 500, 1000, 2500, 5000, 10_000, 30_000, 60_000, 120_000, 300_000,
	600_000, 900_000, 1_800_000,
];

export const relayGmLinksActive = Metric.gauge(
	"supervillain.relay.gm_links.active",
	{ description: "GM tables linked to the relay now" }
);

export const relayPlayerSessionsActive = Metric.gauge(
	"supervillain.relay.player_sessions.active",
	{ description: "Player sessions bridged to a GM's table now" }
);

export const relaySandboxesActive = Metric.gauge(
	"supervillain.relay.sandboxes.active",
	{ description: "Try a Table sandboxes running now" }
);

export const relayGmLinksTotal = Metric.counter(
	"supervillain.relay.gm_links.total",
	{ description: "GM links the relay judged, by outcome", incremental: true }
);

export const relayGmSocketsRejectedTotal = Metric.counter(
	"supervillain.relay.gm_sockets.rejected.total",
	{
		description: "GM sockets dropped before their hello, by reason",
		incremental: true,
	}
);

export const relayPlayerSessionsTotal = Metric.counter(
	"supervillain.relay.player_sessions.total",
	{
		description: "Player sessions, by kind and outcome",
		incremental: true,
	}
);

export const relaySandboxesTotal = Metric.counter(
	"supervillain.relay.sandboxes.total",
	{ description: "Try a Table requests, by outcome", incremental: true }
);

export const relaySessionDurationMs = Metric.histogram(
	"supervillain.relay.session.duration_ms",
	{
		description: "How long a player stayed seated at a GM's table",
		boundaries: SESSION_BOUNDARIES_MS,
	}
);

export const relaySandboxDurationMs = Metric.histogram(
	"supervillain.relay.sandbox.duration_ms",
	{
		description: "How long a Try a Table sandbox ran",
		boundaries: SANDBOX_BOUNDARIES_MS,
	}
);

export const countGmLink = (outcome: GmLinkOutcome): Effect.Effect<void> =>
	Metric.update(Metric.withAttributes(relayGmLinksTotal, { outcome }), 1);

export const countGmSocketRejected = (
	reason: GmSocketRejection
): Effect.Effect<void> =>
	Metric.update(
		Metric.withAttributes(relayGmSocketsRejectedTotal, { reason }),
		1
	);

export const countPlayerSession = (
	kind: PlayerSessionKind,
	outcome: PlayerSessionOutcome
): Effect.Effect<void> =>
	Metric.update(
		Metric.withAttributes(relayPlayerSessionsTotal, { kind, outcome }),
		1
	);

export const countSandbox = (outcome: SandboxOutcome): Effect.Effect<void> =>
	Metric.update(Metric.withAttributes(relaySandboxesTotal, { outcome }), 1);

export const timeSession = (
	kind: SeatKind,
	millis: number
): Effect.Effect<void> =>
	Metric.update(
		Metric.withAttributes(relaySessionDurationMs, { kind }),
		millis
	);

export const timeSandbox = (millis: number): Effect.Effect<void> =>
	Metric.update(relaySandboxDurationMs, millis);
