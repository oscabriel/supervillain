import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { Config, Effect, Option } from "effect";

const Website = Cloudflare.Website.StaticSite(
	"Website",
	Effect.gen(function* () {
		const set = yield* Effect.orDie(
			Config.option(Config.String("SUPERVILLAIN_SITE_DOMAIN"))
		);

		const domain = Option.filter(set, (name) => name !== "");

		return {
			command: "bun run build",
			outdir: "dist/client",
			domain: Option.getOrNull(domain),
			assets: {
				htmlHandling: "drop-trailing-slash" as const,
				notFoundHandling: "404-page" as const,
			},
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
