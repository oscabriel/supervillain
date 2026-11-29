import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { Config, Effect, Option, Schema } from "effect";

export class SeatContainer extends Cloudflare.Container<SeatContainer>()(
	"SeatContainer",
	{
		context: "../..",
		dockerfile: "packages/cloud/Dockerfile",
		schedulingPolicy: "durable_object",
	}
) {}

const optionalConfig = (name: string) =>
	Effect.orDie(Config.option(Config.String(name))).pipe(
		Effect.map((value) => Option.filter(value, (text) => text !== ""))
	);

export default Alchemy.Stack(
	"SupervillainCloud",
	{
		providers: Cloudflare.providers(),
		state: Cloudflare.state(),
	},
	Effect.gen(function* () {
		const domain = yield* optionalConfig("SUPERVILLAIN_CLOUD_DOMAIN");

		const internalSecret = yield* Config.schema(
			Schema.Redacted(Schema.NonEmptyString),
			"SUPERVILLAIN_CLOUD_INTERNAL_SECRET"
		);

		const seatHostKey = yield* Config.schema(
			Schema.Redacted(Schema.NonEmptyString),
			"SUPERVILLAIN_CLOUD_SEAT_HOST_KEY"
		);

		const explicitEdgeUrl = yield* optionalConfig(
			"SUPERVILLAIN_CLOUD_EDGE_URL"
		);

		const edgeUrl = Option.orElse(
			Option.map(domain, (host) => `https://${host}`),
			() => explicitEdgeUrl
		);

		if (Option.isNone(edgeUrl)) {
			return yield* Effect.die(
				new Error(
					"SupervillainCloud needs SUPERVILLAIN_CLOUD_DOMAIN or SUPERVILLAIN_CLOUD_EDGE_URL: seat containers and signed requests have no edge host without one"
				)
			);
		}

		const region = yield* optionalConfig("SUPERVILLAIN_CLOUD_REGION");

		const campaigns = yield* Cloudflare.R2.Bucket("Campaigns");

		const edge = yield* Cloudflare.Worker("Edge", {
			main: `${import.meta.dirname}/src/entrypoint.ts`,
			compatibility: { date: "2026-08-04" },
			domain: Option.getOrNull(domain),
			env: {
				CAMPAIGNS: campaigns,
				TABLE_DO: Cloudflare.DurableObject("TableDO", { storage: "sqlite" }),
				REGISTRY_DO: Cloudflare.DurableObject("RegistryDO", {
					storage: "sqlite",
				}),
				SEAT_CONTAINER_DO: Cloudflare.DurableObject("SeatContainerDO", {
					storage: "sqlite",
					containers: [SeatContainer],
				}),
				EDGE_PUBLIC_URL: edgeUrl.value,
				INTERNAL_SECRET: internalSecret,
				SEAT_HOST_KEY: seatHostKey,
				SEAT_REGION: Option.getOrElse(region, () => "default"),
			},
		});

		return {
			url: edge.url,
			workerName: edge.workerName,
			bucketName: campaigns.bucketName,
		};
	})
);
