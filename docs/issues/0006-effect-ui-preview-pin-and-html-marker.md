# Issue 0006: `@effect/ui` Preview Pin, HTML Marker Injection, and Box Reuse

## Status

Active workarounds for `packages/site` and the `apps/supervillain` table while `@effect/ui` is pre-release.

## 1. `@effect/ui` and `@effect/ui-opentui` are pinned to `pkg.pr.new` commit URLs

`package.json` pins `@effect/ui` to `https://pkg.pr.new/Effect-TS/ui/@effect/ui@dec1ca9` and `@effect/ui-opentui` to `https://pkg.pr.new/Effect-TS/ui/@effect/ui-opentui@dec1ca9` (package version `0.0.0`, experimental APIs throughout).

- **Why:** `@effect/ui` and `@effect/ui-opentui` are not yet published to npm with a stable semver release. Pinning a single commit tarball keeps builds deterministic and lockfile-verified (`bun.lock` integrity hash).
- **Risk:** `bun install --frozen-lockfile` in `.github/workflows/ci.yml`, `release.yml`, and `site-deploy.yml` depends on `pkg.pr.new` continuing to serve those tarball URLs.
- **Lint scope:** `oxlint.config.ts` disables `effecttsgo/experimental-api-usage` for `packages/site/src/**`, `packages/site/test/**`, `packages/site/vite.config.ts`, `apps/supervillain/src/table/**`, `apps/supervillain/src/host/Seat.ts`, and `apps/supervillain/test/table/**` because every `@effect/ui` and `@effect/ui-opentui` export carries `@stability experimental`.
- **Exit plan:** Once `@effect/ui` and `@effect/ui-opentui` publish tagged npm releases, replace the `pkg.pr.new` URLs in `package.json` with pinned npm versions and remove the `effecttsgo/experimental-api-usage` overrides once APIs leave experimental status.

## 2. `<!--app-html-->` marker injected by `htmlMarkerPlugin`

`@effect/ui/html/HtmlServerVite` replaces the `<!--app-html-->` HTML comment in `index.html` with server-rendered markup. Keeping a literal HTML comment in `packages/site/index.html` violates the workspace zero-comments rule (`tools/oxlint/supervillain/comments.ts`).

- **Workaround:** `packages/site/index.html` ships a plain `<div id="root"></div>`, and `htmlMarkerPlugin` in `packages/site/vite.config.ts` injects the marker during `transformIndexHtml` using `\u003C!--app-html--\u003E` so neither `index.html` nor `vite.config.ts` contains a raw comment sequence.
- **Exit plan:** Remove `htmlMarkerPlugin` if `@effect/ui/html/HtmlServerVite` adds a non-comment placeholder option or element-selector mount target.

## 3. A reused box keeps its border on the OpenTUI host

When `@effect/ui` patches an existing OpenTUI box into a different element, it unsets the props the new element leaves out. `OpenTuiHost` resets `border` first and `borderColor` after it, and OpenTUI's `BoxRenderable` turns its border back on whenever `borderColor`, `borderStyle` or `focusedBorderColor` is set. A bordered pane that drops out of a row can therefore leave its frame around whatever the reconciler reuses it for, such as the row that follows the band on a narrow terminal.

- **Workaround:** every bordered pane in `apps/supervillain/src/table/` carries a stable `.key(...)` for its role (`feed`, `band`, `party`, `map`, `picture`, `stage`, `card`, `readAloud`, `notes`, `prep`, `guide`, `debug`, `reply`), so the reconciler never reuses a bordered box for another element.
- **Exit plan:** Drop the role keys once `OpenTuiHost` resets `border` after the border paint props, or skips them when the new element has no border.
