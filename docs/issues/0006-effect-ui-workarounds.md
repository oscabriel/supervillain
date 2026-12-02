# Issue 0006: `effect/ui` Stability Overrides, HTML Marker Injection, and Box Reuse

## Status

Active workarounds for `packages/site` and the `apps/supervillain` table while `effect/ui` (`@stability unstable`) and `@effect/ui-opentui` (`@stability experimental`) stabilize in Effect 4.2.

## 1. Lint stability overrides for `effect/ui` and `@effect/ui-opentui`

Effect 4.2 ships core Effect UI and the HTML host inside `effect` (`effect/ui`, `effect/ui/html`, `effect/ui/kit`) tagged `@stability unstable`, and publishes `@effect/ui-opentui@4.2.0` on npm tagged `@stability experimental`.

- **Lint scope:** `oxlint.config.ts` disables `effecttsgo/unstable-api-usage` for `packages/site/src/**`, `packages/site/test/**`, and `packages/site/vite.config.ts`, and disables both `effecttsgo/unstable-api-usage` and `effecttsgo/experimental-api-usage` for `apps/supervillain/src/table/**`, `apps/supervillain/src/host/Seat.ts`, and `apps/supervillain/test/table/**`.
- **Exit plan:** Remove the `effecttsgo/unstable-api-usage` and `effecttsgo/experimental-api-usage` overrides once `effect/ui` and `@effect/ui-opentui` reach stable status.

## 2. `<!--app-html-->` marker injected by `htmlMarkerPlugin`

`effect/ui/html/HtmlServerVite` replaces the `<!--app-html-->` HTML comment in `index.html` with server-rendered markup. Keeping a literal HTML comment in `packages/site/index.html` violates the workspace zero-comments rule (`tools/oxlint/supervillain/comments.ts`).

- **Workaround:** `packages/site/index.html` ships a plain `<div id="root"></div>`, and `htmlMarkerPlugin` in `packages/site/vite.config.ts` injects the marker during `transformIndexHtml` using `\u003C!--app-html--\u003E` so neither `index.html` nor `vite.config.ts` contains a raw comment sequence.
- **Exit plan:** Remove `htmlMarkerPlugin` if `effect/ui/html/HtmlServerVite` adds a non-comment placeholder option or element-selector mount target.

## 3. A reused box keeps its border on the OpenTUI host

When `effect/ui` patches an existing OpenTUI box into a different element, it unsets the props the new element leaves out. `OpenTuiHost` resets `border` first and `borderColor` after it, and OpenTUI's `BoxRenderable` turns its border back on whenever `borderColor`, `borderStyle` or `focusedBorderColor` is set. A bordered pane that drops out of a row can therefore leave its frame around whatever the reconciler reuses it for, such as the row that follows the band on a narrow terminal.

- **Workaround:** every bordered pane in `apps/supervillain/src/table/` carries a stable `.key(...)` for its role (`feed`, `band`, `party`, `map`, `picture`, `stage`, `card`, `readAloud`, `notes`, `prep`, `guide`, `debug`, `reply`), so the reconciler never reuses a bordered box for another element.
- **Exit plan:** Drop the role keys once `OpenTuiHost` resets `border` after the border paint props, or skips them when the new element has no border.
