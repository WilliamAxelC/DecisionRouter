# Handoff — DecisionRouter

## Last updated
- Date: 2026-12-03
- Agent/model: Antigravity (Gemini 4 Neon High)
- Branch @ commit: `main` (added `domain` specialist probe, warm ACP process reuse + per-profile failover, `AutoCalibrator` frontier cold-start anchor, live 3-tier hybrid `config.yaml`, and `decision-router setup` TUI)

## Current state
- **DecisionRouter v2 + Hybrid 3-Tier, Specialist & Warm ACP Routing** implemented in TypeScript (Node 22 + Hono + `node:sqlite`) and documented in [README.md](README.md), [DESIGN.md](DESIGN.md), [CHANGELOG.md](CHANGELOG.md), and [LADDER_BENCHMARK_REPORT.md](LADDER_BENCHMARK_REPORT.md):
  - **`domain` Specialist Probe (`src/router/gemini-classifier.ts`, `src/router/engine.ts`)**: `POST /v1beta/decisions` includes a zero-extra-latency `domain` `choice` (`coding` / `math_reasoning` / `general`); requests classified as `complex` or `frontier` with `confidence >= 0.65` promote to `tiers.specialists.coding` / `reasoning` when configured, while low-risk requests remain on light tiers. Verified live via `pnpm cli test-route` (`dom=coding` -> `acp/claude-opus-5-5@HIGH`).
  - **Hardened `AcpAdapter` (`src/providers/acp-adapter.ts`, `src/server.ts`, `src/index.ts`)**: `WarmAcpWorker` reuses initialized `agy` stdio JSON-RPC child processes across sequential sessions (`idleTimeoutMs` default 120s), enforces `<= 1` concurrent call per profile, tracks per-profile `429`/`5xx`/`401` cooldowns & quarantines, fails over across `acpProfiles` (both non-streaming and pre-chunk streaming), exposes `getProfileStatus()` via `/_router/api/status`, and cleans up on shutdown.
  - **`AutoCalibrator` Tuning & Pricing (`src/router/auto-calibrator.ts`, `src/config/loader.ts`)**: `frontier` boundary cold-starts anchored at `profile.frontierRiskThreshold` (`0.78`) rather than boosting prematurely; fixed `estimateModelStrength` word boundaries so `gemini-*` names don't match `mini`; added `claude-opus-5-5` & `claude-sonnet-5-5` pricing defaults.
  - **Interactive Setup TUI (`src/tui/setup.ts`, `src/cli.ts`, `pnpm setup`)**: Discovers env keys (names only), local ACP profiles + live model lists, and live Gemini free-tier model availability; offers arrow-key TUI wizard (`hybrid-3tier`, `acp-3tier`, `gemini-free`, `custom`), `AutoCalibrator` cold-start preview, `.bak` backup writes, and `--non-interactive` support.
  - **Updated 3-Rung Ladder Benchmark (`LADDER_BENCHMARK_REPORT.md`, 80/80)**: With tuned frontier prior, `3-Rung AutoCalibrator` improved to **56/80 (70.0%, 96.6% retained, 2.22x faster, 55.9% saved)** on `3.5-flash-lite`→`hydrogen@MEDIUM`→`neon@HIGH` (`livebench-math` `25% -> 37.5%`) and **57/80 (71.3%, 98.3% retained, 2.88x faster, 63.2% saved)** on the ACP ladder.
- **Verified checks passing (post-final code edit):**
  - `pnpm typecheck` and `pnpm build`: exit code 0.
  - `pnpm test` (`vitest run`): **10 test files passed, 47 tests passed** (including new tests in `tests/router.test.ts`, `tests/acp-adapter.test.ts`, `tests/auto-calibrator.test.ts`, and `tests/setup-tui.test.ts`).
- Local gitignored `config.yaml` is now configured for the **3-tier hybrid + coding specialist ladder**: `gemini/gemini-3.5-flash-lite` -> `acp/gemini-4-hydrogen@LOW` -> `acp/gemini-4-neon@HIGH`, with `acp/claude-opus-5-5@HIGH` as `specialists.coding` across `agy..agy5`.

## In progress
- None.

## Next steps
- Optional: fix strict `livebench-math` formatting comparisons (`4i\sqrt{5}` vs `4 i \sqrt{5}`, 5x repeated choice letters) in `bench/hard/graders.ts` and regrade offline via `--regrade`.
- Push local `main` commits when ready.

## Waiting on the user
- None.

## Build, test, deploy
- Setup wizard: `pnpm setup` (or `pnpm setup -- --non-interactive --preset hybrid-3tier`)
- Start proxy: `pnpm start` (or `pnpm dev`)
- Test routing: `pnpm cli test-route "<prompt>" --config config.yaml`
- Typecheck / Build / Test: `pnpm typecheck && pnpm build && pnpm test`
- 3-rung ladder report: `pnpm bench:hard:ladder`

## Gotchas
- `estimateModelStrength` uses `\b` word boundaries (`(?<!o4-)\bmini\b`) so `gemini-*` names without `outputPer1M` are never misclassified as `mini`.
- `bench/hard/run.ts` falls back to `tiers.standard[0].thinkingLevel` when `--light-thinking` is omitted.
- ACP `session/prompt` returns `usage.outputTokens` inclusive of `thoughtTokens`; [acp-adapter.ts](src/providers/acp-adapter.ts) subtracts `thoughtTokens` before returning `outputTokens`.
- Wrapper scripts like `/home/agent/.local/bin/agy2` force `--dangerously-skip-permissions`; `resolveAcpBinary` executes `<profile>.bin` directly with `HOME=~/.gemini/profiles/<profile>` (`agy` uses `/home/agent/.local/bin/agy` directly).
- Uses Node 22 built-in `node:sqlite` (`DatabaseSync`), which emits a harmless experimental warning on startup.
