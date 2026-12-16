# Supervillain

Commit only on request. Limit subjects to 72 characters. Keep host names, IPs, usernames and credentials in the ignored root `.env` or GitHub Actions settings. Use GitHub Issues for requests, not external PRs.

## Workspace boundaries

- The GM's machine is authoritative. In `packages/domain`, import only `effect` and `@alchemy.run/domain`. Capture randomness, timestamps and external facts in accepted payloads. Replay must run without I/O, a clock, randomness or an Effect runtime.
- In `packages/platform-jsonl`, the single writer must halt on unexpected file length or an event it cannot apply. Lenient readers must report skipped unknown events.
- In `apps/supervillain`, own I/O and lifetimes in host services and layers. The terminal UI sees only `TableView`. Keep GM notes out of every player view, including MCP.
- Route MCP commands through the same `intake` as typed lines. Never accept `HOST_FACT_KEYS` from an agent. SSH keys establish identity independently of display names.
- For `pf2e`, follow `docs/ORC-NOTICE.md`. Exclude Paizo trademarks and Reserved Material from code, UI and public copy.

## Changes and releases

- Settle product decisions through throwaway prototypes and live play. Rewrite docs to describe current behavior. Add ADRs only with implementing code. Put workarounds in `docs/issues/`, terms in `GLOSSARY.md` and credits in `NOTICE` or the ORC notice.
- Keep source, tests, config and scripts comment-free. Only `examples/campaign/**` may use teaching comments. Allow only `as const` assertions. Avoid em dashes in site and terminal copy.
- Run `bun run check` and `bun test --parallel`. Resolve red CI the same day. Use Node 26+ for TypeScript lint plugins and `scripts/smoke.sh` for real TTY checks.
- Pushing changes to `packages/site/**`, `packages/domain/**` or `scripts/install.sh` on main deploys the public site. Stable version tags also deploy the relay after checksum and provenance verification.
- For OpenTUI, inspect `git -C ~/Developer/clones/github.com/anomalyco/opentui show v0.9.9:<path>`. Use `~/Developer/projects/supervillain-old` only for read-only research. Never copy its code.
