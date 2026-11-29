FROM oven/bun:1.4.5-slim AS builder
WORKDIR /src
COPY package.json bun.lock bunfig.toml tsconfig.json tsconfig.base.json ./
COPY patches ./patches
COPY scripts/build.ts scripts/targets.ts ./scripts/
COPY packages ./packages
COPY apps/supervillain ./apps/supervillain
COPY examples/campaign ./examples/campaign
RUN bun install --frozen-lockfile
RUN bun run release:build --outdir /out \
	&& mv /out/supervillain-linux-* /out/supervillain

FROM debian:bookworm-slim AS runtime
RUN apt-get update \
	&& apt-get install --yes --no-install-recommends ca-certificates \
	&& rm -rf /var/lib/apt/lists/* \
	&& groupadd --system --gid 10001 supervillain \
	&& useradd --system --uid 10001 --gid supervillain --create-home --home-dir /home/supervillain --shell /usr/sbin/nologin supervillain
COPY --from=builder --chown=root:root --chmod=0755 /out/supervillain /usr/local/bin/supervillain
USER supervillain
WORKDIR /home/supervillain
ENV SUPERVILLAIN_CONTAINER=1
EXPOSE 2222
ENTRYPOINT ["/usr/local/bin/supervillain", "cloud", "gateway", "--bind", "0.0.0.0", "--port", "2222"]
