# The table UI is `@effect/ui-opentui` over TableView, and every click sends a command line

## Decision

`apps/supervillain/src/table/` imports only `@opentui/core`, `@effect/ui`, `@effect/ui-opentui`, `effect`, `node:zlib`, and `@supervillain/domain` projections/types (enforced by `oxlint.config.ts`). Each seat receives a `TableView` whose `snapshots` stream batches updates on a ~16 ms frame interval with structural retention (`kept`); pane draw failures are caught by the `TablePanes` failure boundary, logged once, and recovered at the next snapshot. Clicking a map token, band row, or GM prep item never mutates state — it submits the exact slash-command line typing would send through `view.submit`, and seats render with `autoFocus: false` so the input line keeps keyboard focus.

## Why

Keeping the UI decoupled from host rooms and logs through `TableView` means local GM seats and remote SSH seats run one identical renderer (`OpenTuiHost.layerFromRenderer` per seat), every UI action is auditable in `events.jsonl`, and Up-arrow history recalls clicked commands naturally.

## What breaks if you change this

- Importing `@alchemy.run/domain`, `@supervillain/platform-jsonl`, or `host/` in `table/` fails `bun run check`.
- Passing `TableSnapshot` or `TableView` unboxed into `TablePanesProps` lets `@effect/ui`'s structural `Equal.equals` walk every feed line on every keystroke and throws outside the `TablePanes` failure boundary.
- Enabling mouse motion tracking (`all-motion`) floods SSH links on every pointer move; seats track button clicks, drags, and wheel only.
