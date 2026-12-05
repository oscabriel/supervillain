import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { Config, Effect, Option, Redacted } from "effect";

const optionalText = (name: string) =>
	Effect.orDie(Config.option(Config.String(name))).pipe(
		Effect.map((found) => Option.filter(found, (value) => value.trim() !== ""))
	);

const optionalSecret = (name: string) =>
	Effect.orDie(Config.option(Config.Redacted(name))).pipe(
		Effect.map((found) =>
			Option.filter(found, (value) => Redacted.value(value).trim() !== "")
		)
	);

const Website = Cloudflare.Website.StaticSite(
	"Website",
	Effect.gen(function* () {
		const domain = yield* optionalText("SUPERVILLAIN_SITE_DOMAIN");
		const ingestToken = yield* optionalSecret("AXIOM_SITE_INGEST_TOKEN");
		const ingestEndpoint = yield* optionalText("AXIOM_SITE_ENDPOINT");
		const ingestDataset = yield* optionalText("AXIOM_SITE_DATASET");

		const workerEnv: Record<string, string | Redacted.Redacted> = {};

		if (Option.isSome(ingestToken)) {
			workerEnv.AXIOM_SITE_INGEST_TOKEN = ingestToken.value;
		}

		if (Option.isSome(ingestEndpoint)) {
			workerEnv.AXIOM_SITE_ENDPOINT = ingestEndpoint.value;
		}

		if (Option.isSome(ingestDataset)) {
			workerEnv.AXIOM_SITE_DATASET = ingestDataset.value;
		}

		return {
			command: "bun run build",
			outdir: "dist/client",
			main: "./src/worker.ts",
			domain: Option.getOrNull(domain),
			assets: {
				htmlHandling: "drop-trailing-slash" as const,
				notFoundHandling: "404-page" as const,
				runWorkerFirst: ["/install", "/_e"],
			},
			env: workerEnv,
			memo: {
				include: [
					"**/*",
					"../../packages/domain/src/**",
					"../../scripts/install.sh",
				],
				lockfile: true,
			},
			dev: { command: "bun run dev" },
		};
	})
);

export default Alchemy.Stack(
	"SupervillainSite",
	{
		providers: Cloudflare.providers(),
		state: Cloudflare.state(),
	},
	Effect.gen(function* () {
		const website = yield* Website;

		return { url: website.url };
	})
);
