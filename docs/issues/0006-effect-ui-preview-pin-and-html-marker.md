# Issue 0006: `@effect/ui` Preview Pin and HTML Marker Injection

## Status

Active workarounds for `packages/site` while `@effect/ui` is pre-release.

## 1. `@effect/ui` is pinned to a `pkg.pr.new` commit URL

`package.json` pins `@effect/ui` to `https://pkg.pr.new/Effect-TS/ui/@effect/ui@dec1ca9` (package version `0.0.0`, experimental APIs throughout).

- **Why:** `@effect/ui` is not yet published to npm with a stable semver release. Pinning a single commit tarball keeps builds deterministic and lockfile-verified (`bun.lock` integrity hash).
- **Risk:** `bun install --frozen-lockfile` in `.github/workflows/ci.yml`, `release.yml`, and `site-deploy.yml` depends on `pkg.pr.new` continuing to serve that tarball URL.
- **Lint scope:** `oxlint.config.ts` disables `effecttsgo/experimental-api-usage` for `packages/site/src/**`, `packages/site/test/**`, and `packages/site/vite.config.ts` because every `@effect/ui` export carries `@stability experimental`.
- **Exit plan:** Once `@effect/ui` publishes a tagged npm release, replace the `pkg.pr.new` URL in `package.json` with a pinned npm version and remove the `effecttsgo/experimental-api-usage` override once APIs leave experimental status.

## 2. `<!--app-html-->` marker injected by `htmlMarkerPlugin`

`@effect/ui/html/HtmlServerVite` replaces the `<!--app-html-->` HTML comment in `index.html` with server-rendered markup. Keeping a literal HTML comment in `packages/site/index.html` violates the workspace zero-comments rule (`tools/oxlint/supervillain/comments.ts`).

- **Workaround:** `packages/site/index.html` ships a plain `<div id="root"></div>`, and `htmlMarkerPlugin` in `packages/site/vite.config.ts` injects the marker during `transformIndexHtml` using `\u003C!--app-html--\u003E` so neither `index.html` nor `vite.config.ts` contains a raw comment sequence.
- **Exit plan:** Remove `htmlMarkerPlugin` if `@effect/ui/html/HtmlServerVite` adds a non-comment placeholder option or element-selector mount target.
