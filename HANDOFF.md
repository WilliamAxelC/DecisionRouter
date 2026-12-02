# Handoff — DecisionRouter

## Last updated
- Date: 2026-12-02
- Agent/model: Antigravity (Gemini 4 Neon High)
- Branch @ commit: `main` (added `AutoCalibrator` capability-gap priors + SQLite-persisted online threshold adaptation + completed 80/80 ACP effort benchmark report)

## Current state
- **DecisionRouter v2 + Auto-Calibration, Reasoning-Effort & Antigravity ACP Routing** implemented in TypeScript (Node 22 + Hono + `node:sqlite`) and documented in [README.md](README.md), [DESIGN.md](DESIGN.md), and [CHANGELOG.md](CHANGELOG.md):
  - **Automatic Threshold Calibration (`AutoCalibrator`, `src/router/auto-calibrator.ts`)**: `autoCalibrate: true` computes cold-start priors from capability/effort gaps (`computeColdStartPrior`) and persists pair-isolated (`profile::light=>smart`) online updates in SQLite `calibration_state` (`src/storage/db.ts`) driven by reactive escalations, user pushback (`user_is_correcting`), and cascade retries (`src/router/engine.ts`). Surfaced via `X-Router-Risk-Threshold`, `GET /_router/api/status`, and `cli stats`.
  - Tier candidates accept `thinkingLevel` (`MINIMAL` | `LOW` | `MEDIUM` | `HIGH` | `XHIGH`) emitted to `generationConfig.thinkingConfig.thinkingLevel` in [gemini-adapter.ts](src/providers/gemini-adapter.ts) or mapped to `-low`/`-medium`/`-high`/`-xhigh` ACP model suffixes in [acp-adapter.ts](src/providers/acp-adapter.ts), surfaced via `X-Router-Thinking-Level`.
  - Providers accept `type: "acp"` with `acpProfiles`, `acpCwd`, `acpBinDir`, and `acpDangerouslySkipPermissions` (`src/config/schema.ts`, `src/providers/registry.ts`, `config.example.yaml`).
  - `resolveAcpBinary` normalizes nested profile `HOME` directories via `os.userInfo().homedir`, and `detectAcpBannerError` catches inline ACP quota/auth/empty banners as `AcpError(429, ..., retryAfterMs)`.
- **Hard Real-World Live Benchmark Suite (`bench/hard/`) — 80/80 (100%) ACP Effort Run Completed**:
  - `data/benchmarks/hard-suite/effort-acp.db` (`gemini-4-hydrogen@LOW` vs `@XHIGH` across `agy,agy2,agy3,agy5`, `gemini-decision-1` classifier) finished **80/80 pairs**:
    - `Light-Only (@LOW)`: **56/80 (70.0%)** (`9.0s` mean, `7.35x` faster, `78.8%` cheaper)
    - `Smart-Only (@XHIGH)`: **58/80 (72.5%)** (`66.0s` mean)
    - `DecisionRouter v2 (auto:quality)`: **58/80 (72.5%)**, `100%` retained (`4.8%` saved)
    - `DecisionRouter v2 (auto:balanced)`: **57/80 (71.3%)**, `98.3%` retained, `1.85x` faster (`41.5%` saved)
    - `DecisionRouter v2 (auto:eco)`: **57/80 (71.3%)**, `98.3%` retained, `2.50x` faster (`54.1%` saved)
    - `DecisionRouter v2 (auto:calibrated)`: **57/80 (71.3%)**, `98.3%` retained, `1.92x` faster (`43.1%` saved, `46` light / `34` high) without manual threshold tuning.
- **Verified checks passing (post-final code edit):**
  - `pnpm typecheck` and `pnpm build`: exit code 0.
  - `pnpm test` (`vitest run`): **9 test files passed, 42 tests passed** (including `tests/auto-calibrator.test.ts` and `tests/acp-adapter.test.ts`).
- Local gitignored `.env`, `config.yaml` (tiers set to `gemini-4-hydrogen@LOW` / `@XHIGH`), and `.venv-bench/` configured cleanly.

## In progress
- None (no background benchmark processes running).

## Next steps
- Optional: fix strict `livebench-math` formatting comparisons (`4i\sqrt{5}` vs `4 i \sqrt{5}`, 5x repeated choice letters) and run `pnpm bench:hard:effort:acp -- --regrade` offline against `effort-acp.db`.
- Push local `main` commits when ready.

## Waiting on the user
- None.

## Build, test, deploy
- Install: `pnpm install`
- Typecheck: `pnpm typecheck`
- Build: `pnpm build`
- Test: `pnpm test`
- ACP effort benchmark run / status / regrade: `pnpm bench:hard:effort:acp -- --notify` / `pnpm bench:hard:effort:acp -- --status` / `pnpm bench:hard:effort:acp -- --regrade`
- Direct-API effort benchmark status / regrade / resume: `pnpm bench:hard:effort -- --status` / `pnpm bench:hard:effort -- --regrade` / `pnpm bench:hard:effort -- --notify`
- Structural & trap benchmark: `pnpm bench`
- Pareto benchmark: `pnpm bench:pareto`

## Gotchas
- ACP `session/prompt` returns `usage.outputTokens` inclusive of `thoughtTokens`; [acp-adapter.ts](src/providers/acp-adapter.ts) subtracts `thoughtTokens` before returning `outputTokens` to avoid double-counting.
- Keep `<= 1` active ACP session per profile (`agy`, `agy2`, `agy3`, `agy5`) and `<= 4` concurrent local ACP processes; ensure `ai-renderer` locks don't overlap before running local ACP.
- Wrapper scripts like `/home/agent/.local/bin/agy2` force `--dangerously-skip-permissions`; `resolveAcpBinary` executes `<profile>.bin` directly with `HOME=~/.gemini/profiles/<profile>` so read-only / no-tool prompts stay tool-locked via `session/request_permission -> cancelled`.
- Uses Node 22 built-in `node:sqlite` (`DatabaseSync`), which emits a harmless Node experimental warning on startup.
