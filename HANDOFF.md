# Handoff — DecisionRouter

## Last updated
- Date: 2026-11-30
- Agent/model: Antigravity (Gemini 4 Neon High)
- Branch @ commit: `main` (fixed ACP base-home resolution, inline ACP quota-banner 429 detection with `retryAfterMs`, purged 5 poisoned rows, and resumed `bench:hard:effort:acp`)

## Current state
- **DecisionRouter v2 + Gemini Reasoning-Effort & Antigravity ACP Routing** implemented in TypeScript (Node 22 + Hono + `node:sqlite`) and documented in [README.md](README.md), [DESIGN.md](DESIGN.md), and [CHANGELOG.md](CHANGELOG.md):
  - Tier candidates accept `thinkingLevel` (`MINIMAL` | `LOW` | `MEDIUM` | `HIGH` | `XHIGH`) emitted to `generationConfig.thinkingConfig.thinkingLevel` in [gemini-adapter.ts](src/providers/gemini-adapter.ts) or mapped to `-low`/`-medium`/`-high`/`-xhigh` ACP model suffixes in [acp-adapter.ts](src/providers/acp-adapter.ts), surfaced via `X-Router-Thinking-Level`.
  - Providers accept `type: "acp"` with `acpProfiles`, `acpCwd`, `acpBinDir`, and `acpDangerouslySkipPermissions` (`src/config/schema.ts`, `src/providers/registry.ts`, `config.example.yaml`).
  - `resolveAcpBinary` normalizes nested profile `HOME` directories (e.g. inside `agy4` sessions) back to the base home via `os.userInfo().homedir` so `agy` runs with `HOME=/home/agent` and `agy2`–`agy5` run `<profile>.bin` directly without wrapper-injected `--dangerously-skip-permissions`.
  - `detectAcpBannerError` catches inline ACP quota/auth/empty banners (e.g. `⚠ Individual quota reached... Resets in XhYmZs.` returned as `end_turn` with 0 tokens) and raises `AcpError(429, ..., retryAfterMs)`, which `ResilientAcpPool` uses to park exhausted profiles cleanly without poisoning `live_responses`.
  - Cascade retry and candidate deduplication distinguish `(provider, model, thinkingLevel)` cleanly so `LOW -> XHIGH` upgrades work on a single model without invalidating KV prefix caches.
- **Hard Real-World Live Benchmark Suite (`bench/hard/`)** supports both `--backend gemini` and parallel `--backend acp` (`pnpm bench:hard:effort:acp` via [acp-pool.ts](bench/hard/acp-pool.ts) & [run.ts](bench/hard/run.ts)):
  - Uses `--acp-profiles agy,agy2,agy3,agy5` (`--acp-concurrency 4`) driving `gemini-4-hydrogen@LOW` vs `gemini-4-hydrogen@XHIGH` into `data/benchmarks/hard-suite/effort-acp.db` (seeded with the `80/80` `decision_cache` rows from `hard-bench.db`; earlier direct-API `effort-bench.db` snapshot preserved cleanly).
  - Purged the 5 poisoned zero-token/`Individual quota reached` rows from `effort-acp.db`, leaving `8` valid completed runs (`light=5/80`, `high=3/80`, `paired=2/80`, `decisions=80/80`).
  - Direct-API fixes preserved: omitted `8192` `maxTokens` cap (`300s` timeout), `Answer:` prefix stripping in `gradeLiveBenchExact`, and `--regrade` support.
- **Verified checks passing (post-final code edit):**
  - `pnpm typecheck` and `pnpm build`: exit code 0.
  - `pnpm test` (`vitest run`): **8 test files passed, 39 tests passed** (including `tests/acp-adapter.test.ts`).
- Local gitignored `.env`, `config.yaml` (updated tiers to `gemini-4-hydrogen@LOW` / `@XHIGH`), and `.venv-bench/` configured cleanly.

## In progress
- Detached ACP live daemon (`setsid nohup pnpm bench:hard:effort:acp -- --notify` writing to `data/benchmarks/hard-suite/effort-acp-runner.log`) draining all 80 task pairs across `agy,agy2,agy3,agy5` (`concurrency=4`) and sending a `#worker-ping` notification upon completion.

## Next steps
- Check `pnpm bench:hard:effort:acp -- --status` or read [HARD_BENCHMARK_REPORT.md](HARD_BENCHMARK_REPORT.md) once the ACP daemon finishes.

## Waiting on the user
- None.

## Build, test, deploy
- Install: `pnpm install`
- Typecheck: `pnpm typecheck`
- Build: `pnpm build`
- Test: `pnpm test`
- ACP effort benchmark run / status: `pnpm bench:hard:effort:acp -- --notify` / `pnpm bench:hard:effort:acp -- --status`
- Direct-API effort benchmark status / regrade / resume: `pnpm bench:hard:effort -- --status` / `pnpm bench:hard:effort -- --regrade` / `pnpm bench:hard:effort -- --notify`
- Structural & trap benchmark: `pnpm bench`
- Pareto benchmark: `pnpm bench:pareto`

## Gotchas
- ACP `session/prompt` returns `usage.outputTokens` inclusive of `thoughtTokens`; [acp-adapter.ts](src/providers/acp-adapter.ts) subtracts `thoughtTokens` before returning `outputTokens` to avoid double-counting.
- Keep `<= 1` active ACP session per profile (`agy`, `agy2`, `agy3`, `agy5`) and `<= 4` concurrent local ACP processes; ensure `ai-renderer` locks don't overlap before running local ACP.
- Wrapper scripts like `/home/agent/.local/bin/agy2` force `--dangerously-skip-permissions`; `resolveAcpBinary` executes `<profile>.bin` directly with `HOME=~/.gemini/profiles/<profile>` so read-only / no-tool prompts stay tool-locked via `session/request_permission -> cancelled`.
- Uses Node 22 built-in `node:sqlite` (`DatabaseSync`), which emits a harmless Node experimental warning on startup.
