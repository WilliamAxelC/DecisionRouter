# Handoff — DecisionRouter

## Last updated
- Date: 2026-11-30
- Agent/model: Antigravity (Gemini 4 Neon High)
- Branch @ commit: `main` (fixed `@XHIGH` `MAX_TOKENS` truncation, `gradeLiveBenchExact` `Answer:` prefix handling, added `--regrade`, pruned truncated rows, and restarted `bench:hard:effort`)

## Current state
- **DecisionRouter v2 + Gemini Reasoning-Effort Routing** implemented in TypeScript (Node 22 + Hono + `node:sqlite`) and documented in [README.md](README.md), [DESIGN.md](DESIGN.md), and [CHANGELOG.md](CHANGELOG.md):
  - Tier candidates accept `thinkingLevel` (`MINIMAL` | `LOW` | `MEDIUM` | `HIGH` | `XHIGH`) emitted to `generationConfig.thinkingConfig.thinkingLevel` in [gemini-adapter.ts](src/providers/gemini-adapter.ts) and surfaced via `X-Router-Thinking-Level`.
  - Cascade retry and candidate deduplication distinguish `(provider, model, thinkingLevel)` cleanly so `LOW -> XHIGH` upgrades work on a single model without invalidating KV prefix caches.
- **Hard Real-World Live Benchmark Suite (`bench/hard/`)** running `pnpm bench:hard:effort` (**`gemini-4-hydrogen@LOW` vs `gemini-4-hydrogen@XHIGH`**) across all **80 real unsaturated tasks** interleaved round-robin across all 9 public benchmarks:
  - Fixed `buildCanonicalRequestForTask` in [resilient-client.ts](bench/hard/resilient-client.ts) by omitting `maxTokens: 8192` (Gemini counts thinking tokens inside `maxOutputTokens`, which had caused 9/20 `@XHIGH` runs to hit `MAX_TOKENS` with empty text) and raised request timeout from `180s` to `300s`.
  - Fixed `gradeLiveBenchExact` in [graders.ts](bench/hard/graders.ts) to strip leading `Answer:` / `Final Answer:` prefixes, logged `fin=<finishReason>` in [run.ts](bench/hard/run.ts), and added `--regrade` for deterministic cached rows.
  - Pruned the 9 truncated `MAX_TOKENS` `@XHIGH` rows from `data/benchmarks/hard-suite/effort-bench.db` and re-graded the 24 remaining deterministic rows (flipping 3 `livebench-math` grades to PASS: `lb-math-ef6c6830eb` on `light`/`high` and `lb-math-2191e02b65` on `light`), starting the resumed run from `80/80` decisions, `20/80` `LOW`, `11/80` `XHIGH` (`11/80` paired: `LOW` 8/11 = 72.7%, `XHIGH` 9/11 = 81.8%).
- **Verified checks passing (post-final code edit):**
  - `pnpm typecheck` and `pnpm build`: exit code 0.
  - `pnpm test` (`vitest run`): **7 test files passed, 32 tests passed**.
- Local gitignored `.env`, `config.yaml` (updated tiers to `gemini-4-hydrogen@LOW` / `@XHIGH`), and `.venv-bench/` configured cleanly.

## In progress
- Detached background live daemon (`setsid nohup pnpm bench:hard:effort -- --notify` writing to `data/benchmarks/hard-suite/effort-runner.log`) draining the remaining tasks across `gemini-4-hydrogen@LOW` and `gemini-4-hydrogen@XHIGH` and sending a `#worker-ping` notification upon completion.

## Next steps
- Check `pnpm bench:hard:effort -- --status` or read [HARD_BENCHMARK_REPORT.md](HARD_BENCHMARK_REPORT.md) once the background daemon completes (shares `80 RPD` pool across both effort levels -> ~2 days for all 80 pairs, with all 9 families evenly populated along the way).

## Waiting on the user
- None.

## Build, test, deploy
- Install: `pnpm install`
- Typecheck: `pnpm typecheck`
- Build: `pnpm build`
- Test: `pnpm test`
- Effort benchmark status / regrade / resume: `pnpm bench:hard:effort -- --status` / `pnpm bench:hard:effort -- --regrade` / `pnpm bench:hard:effort -- --notify`
- Structural & trap benchmark: `pnpm bench`
- Pareto benchmark: `pnpm bench:pareto`

## Gotchas
- Running `LOW` and `XHIGH` on `gemini-4-hydrogen` shares the single `20 RPD/key` (`80 RPD` total) daily quota across both effort arms (`~2` days for `160` total generations across 80 tasks), vs independent daily pools for separate model IDs.
- Upstream free-tier Gemini uses `:streamGenerateContent?alt=sse` in `bench/hard/resilient-client.ts` because Node `undici` rejects slow thinking responses on non-streaming `:generateContent` with `UND_ERR_HEADERS_TIMEOUT`.
- Uses Node 22 built-in `node:sqlite` (`DatabaseSync`), which emits a harmless Node experimental warning on startup.
