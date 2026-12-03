# Handoff — DecisionRouter

## Last updated
- Date: 2026-12-03
- Agent/model: Antigravity (Gemini 4 Neon High)
- Branch @ commit: `main` (multi-rung `AutoCalibrator`, `ladder.ts` harness, and completed 80/80 runs for `3.5-flash-lite` vs `hydrogen@XHIGH`, `hydrogen@MEDIUM` vs `neon@HIGH`, and 3-tier ladders)

## Current state
- **DecisionRouter v2 + Multi-Rung Auto-Calibration, Reasoning-Effort & Antigravity ACP Routing** implemented in TypeScript (Node 22 + Hono + `node:sqlite`) and documented in [README.md](README.md), [DESIGN.md](DESIGN.md), [CHANGELOG.md](CHANGELOG.md), and [LADDER_BENCHMARK_REPORT.md](LADDER_BENCHMARK_REPORT.md):
  - **Multi-Rung `AutoCalibrator` (`src/router/auto-calibrator.ts`, `src/router/engine.ts`)**: `resolveTierLadder` and `AutoCalibrator` calibrate distinct `standard` (`trivial=>standard`), `high` (`standard=>complex`), and `frontier` (`complex=>frontier`) boundaries independently with monotonic separation (`frontierRiskThreshold >= highRiskThreshold + 0.08`) while creating zero extra DB records on 2-tier configs. Surfaced via `X-Router-Risk-Threshold` and `X-Router-Frontier-Threshold` ([server.ts](src/server.ts)).
  - **Built-in Model Pricing Defaults (`src/config/loader.ts`)**: `DEFAULT_PRICING` includes `gemini-3.5-flash-lite`, `gemini-3-flash-preview`, `gemini-3.8-flash`, `gemini-4-hydrogen`, `gemini-4-carbon`, and `gemini-4-neon`.
  - **Hard Real-World Live Benchmark Runs (`bench/hard/`) — All 80/80 Completed**:
    - **`3.5-flash-lite@LOW` vs `hydrogen@XHIGH`** (`data/benchmarks/hard-suite/flash-lite-vs-xhigh.db`, `80/80`, 0 errors): Light `46/80 (57.5%)` (`3.1s` mean, `21.06x` faster, `99.8%` cheaper) vs Smart `58/80 (72.5%)` (`66.0s`); `auto:quality` & `auto:calibrated` `57/80 (71.3%)`, `98.3%` retained (`prior 0.3 -> 0.296`); `auto:balanced` `53/80 (66.3%)`, `2.0x` faster, `52.1%` saved.
    - **`hydrogen@MEDIUM` vs `neon@HIGH`** (`data/benchmarks/hard-suite/neon-vs-hydrogen-acp.db`, ACP `agy,agy2,agy3,agy5`, `80/80`): Light `55/80 (68.8%)` (`11.4s` mean, `4.2x` faster, `77%` cheaper) vs Smart `58/80 (72.5%)` (`48.0s` mean); `auto:quality` `57/80 (71.3%)`, `98.3%` retained; `auto:calibrated` `56/80 (70.0%)`, `96.6%` retained, `1.4x` faster, `29.2%` saved (`prior 0.4562 -> 0.411`).
    - **3-Rung Ladders (`LADDER_BENCHMARK_REPORT.md`, `80/80`)**:
      - Mixed-family (`3.5-flash-lite` → `hydrogen@MEDIUM` → `neon@HIGH`): `3-Rung Static (auto:quality)` hit `56/80 (70.0%, 96.6% retained)`, `2.69x` faster, `62.8%` saved; `3-Rung AutoCalibrator` hit `55/80 (68.8%, 94.8% retained)`, `2.70x` faster, `64.3%` saved (`18/42/20` split, `high: 0.3000->0.3047`, `frontier: 0.8198->0.7175`).
      - ACP-only (`hydrogen@LOW` → `hydrogen@MEDIUM` → `neon@HIGH`): `3-Rung Static (auto:quality|balanced)` hit `57/80 (71.3%, 98.3% retained)`, `2.52x–2.71x` faster, `58.7%–60.9%` saved; `3-Rung AutoCalibrator` hit `56/80 (70.0%, 96.6% retained)`, `2.85x` faster, `64.1%` saved (`42/23/15` split).
- **Verified checks passing (post-final code edit):**
  - `pnpm typecheck` and `pnpm build`: exit code 0.
  - `pnpm test` (`vitest run`): **9 test files passed, 43 tests passed** (including multi-rung tests in [auto-calibrator.test.ts](tests/auto-calibrator.test.ts)).
- Local gitignored `.env`, `config.yaml` (includes `gemini-3.5-flash-lite`, `gemini-3.8-flash`, `gemini-4-hydrogen`, `gemini-4-neon`), and `.venv-bench/` configured cleanly.

## In progress
- None (no background benchmark processes running).

## Next steps
- Optional: update local `config.yaml` `tiers` to the recommended 3-tier ladder (`gemini-3.5-flash-lite` or `gemini-3-flash-preview` -> `gemini-4-hydrogen@LOW`/`@MEDIUM` -> `gemini-4-neon@HIGH`) if running the proxy live.
- Optional: fix strict `livebench-math` formatting comparisons (`4i\sqrt{5}` vs `4 i \sqrt{5}`, 5x repeated choice letters) and regrade offline via `--regrade`.
- Push local `main` commits when ready.

## Waiting on the user
- None.

## Build, test, deploy
- Install: `pnpm install`
- Typecheck: `pnpm typecheck`
- Build: `pnpm build`
- Test: `pnpm test`
- 3-rung ladder report: `pnpm bench:hard:ladder`
- ACP `hydrogen@MEDIUM` vs `neon@HIGH`: `pnpm bench:hard:neon:acp -- --status` / `--regrade`
- `3.5-flash-lite` vs cached `hydrogen@XHIGH`: `pnpm bench:hard:flash-lite-xhigh -- --status` / `--regrade`
- ACP effort benchmark (`LOW` vs `XHIGH`): `pnpm bench:hard:effort:acp -- --status` / `--regrade`
- Structural & Pareto benchmarks: `pnpm bench` / `pnpm bench:pareto`

## Gotchas
- `bench/hard/run.ts` falls back to `tiers.standard[0].thinkingLevel` when `--light-thinking` is omitted; `gemini-3.5-flash-lite` in `flash-lite-vs-xhigh.db` therefore ran with `@LOW` thinking via `config.yaml` (`46/80`, `3.1s` mean).
- On the free direct Gemini API (`2026-12-03` probe), `gemini-3.5-flash-lite`, `gemini-3.1-flash-lite`, `gemini-3-flash-preview`, `gemma-4-26b-a4b-it`, and `gemini-decision-1` return HTTP 200; `gemini-3.8-flash` / `3.7` / `3.6` / `3.5-flash` / `4-hydrogen` return 503/timeouts; `gemini-4-neon` / `4-carbon` / `3.1-pro-preview` have `limit: 0` (429); `2.5-*` and `4-argon` return 404. Use Antigravity ACP (`agy,agy2,agy3,agy4,agy5`) for `gemini-4-{hydrogen,carbon,neon}` and `claude-{sonnet,opus}-5-5`.
- ACP `session/prompt` returns `usage.outputTokens` inclusive of `thoughtTokens`; [acp-adapter.ts](src/providers/acp-adapter.ts) subtracts `thoughtTokens` before returning `outputTokens`.
- Wrapper scripts like `/home/agent/.local/bin/agy2` force `--dangerously-skip-permissions`; `resolveAcpBinary` executes `<profile>.bin` directly with `HOME=~/.gemini/profiles/<profile>` (`agy` uses `/home/agent/.local/bin/agy` directly).
- Uses Node 22 built-in `node:sqlite` (`DatabaseSync`), which emits a harmless experimental warning on startup.
