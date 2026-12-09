# Handoff — DecisionRouter

## Last updated
- Date: 2026-12-08
- Agent/model: Antigravity
- Branch @ commit: `main` (IPv4-first DNS startup, `gemini-decision-1` + `gemini-3.5-flash` defaults, ACP `⟦ ... ⟧` grader stripping + tier-aware `maxTokens` + ACP `router-arm` serialization, decision-model latency & theoretical Gemini API projection, parallel cross-tier calibration/benchmark/preflight lanes, cross-tier fallback chain & failover/error logging, multi-model head-to-head `model-compare` mode, Light/Medium/Smart `ab-compare`, per-band median latency & cost, theoretical/oracle router cost, classifier timeout cooldowns, pricing provenance, full-width wrapping TUI details/report modals, and unified bounded retries)

## Current state
- **Report & Diagnostic Exporting (`src/utils/report-export.ts`, `src/tui/app.ts`, `src/server.ts`, `src/dashboard/ui.ts`, `src/cli.ts`)**:
  - Any TUI report modal (`[e]`), `[1] Dashboard` (`[e]` **Export Debug Bundle**), and `[6] Logs` (`[e]` daemon logs / recent decisions) export `.md`, `.json`, and `.csv` files under `data/exports/` with automatic redaction (`sanitizeConfigForExport`, `redactLogLines`).
  - Web dashboard (`/_router`) exposes `/_router/api/export` (`scope=bundle|stats|decisions|status|calibration`, `format=json|md|csv`), `/_router/api/reports`, and traversal-safe `/_router/api/reports/:category/:name`, with toolbar/card download buttons and an inline `min(1400px, 96vw)` Saved Reports preview/download modal.
  - CLI `decision-router export [--format bundle|json|md|csv] [--hours 24] [--limit 200] [--out path]` generates redacted debug bundles or streams JSON/Markdown/CSV.
- **Non-Blocking Calibration & Benchmark Suite (`src/tui/app.ts`, `src/router/calibration-suite.ts`, `src/router/benchmark-suite.ts`, `src/cli.ts`)**:
  - 20-probe active calibration (`[c]` on Dashboard and after Setup Step 5) runs asynchronously in the background without freezing the TUI (`modalLock` unused), showing live phase, progress bar, pass/fail/error counts, current item, and recent events on Dashboard (`80x24` & `120x36`), in the status bar across all `[1-6]` tabs, and inside `[v]` full-width wrapping details modal (`wrapAnsi`, `cols - 4` width, `Up`/`Down`/`PgUp`/`PgDn`/`Home`/`End` scroll, up to `40` retained events & `200`-char error excerpts); supports `[K]` `AbortSignal` cancellation without writing partial thresholds to SQLite and `[X]` dismiss after completion.
  - Built-in 32-task stratified Benchmark Suite supports `fast` (8 tasks), `balanced` (16 tasks), and `complete` (32 tasks) presets round-robin interleaved across difficulty bands, across `router-only`, `ab-compare` (Light + Medium + Smart baselines), `model-compare` (multi-model head-to-head leaderboard & pairwise matrix via `--models` CLI or TUI checklist), and `routing-only` modes with configurable profile, classifier toggle, concurrency, and `data/benchmarks/` JSON/Markdown artifact saving (`[b]` in TUI Dashboard or `decision-router benchmark` / `pnpm benchmark`).
  - Active calibration (`src/router/calibration-suite.ts`), benchmark baselines/head-to-head (`src/router/benchmark-suite.ts`), and preflight (`src/router/preflight.ts`) now execute across the 3 model tiers in parallel via `buildModelExecutionLanes` (`src/router/lane-scheduler.ts`) — running distinct HTTP providers and multi-profile ACP pools concurrently, splitting concurrency on shared HTTP providers, and keeping single-profile ACP models serialized in their own lane (opt-out via `parallelModels: false` or CLI `--sequential`).
  - Shared preflight health check (`src/router/preflight.ts`) serializes single-profile ACP probes (`60s` timeout), retries transient failures (`408`/`429`/`5xx`/network/stream/empty-response) with exponential backoff across both HTTP APIs and ACP models, and verifies non-empty responses before calibration (`[c]`) or benchmark (`[b]`) (`--skip-preflight` flag supported on CLI).
  - Both CLI ([cli.ts](src/cli.ts)) and server ([index.ts](src/index.ts)) force `dns.setDefaultResultOrder("ipv4first")` on startup for IPv4-only VPNs; `DecisionModelConfigSchema` and `config.example.yaml` default to `gemini-decision-1` (`api: "decisions"`, `timeoutMs: 4000`) with `gemini-3.5-flash-lite` / `gemini-3.5-flash` replacing retired `gemini-2.5-*` defaults; benchmark/calibration strip `⟦ ... ⟧` ACP annotations (`stripAcpAnnotations`), allocate `2048`/`4096` `max_tokens`, and serialize `router-arm` to `concurrency=1` when single-profile ACP providers are in the active tiers.
  - Benchmark reports surface overall & per-band median (`p50`) latency and per-task cost, `latencyBreakdownMs` (`decision`/`upstream`/`retryOverhead`), `byModel` routing breakdown, matched-task pair comparisons (`vsLight`/`vsMedium`/`vsSmart`), zero-extra-call `theoreticalRouter` (**Empirical Oracle**, **Ideal-Tier Router**, **Classifier Overhead** with dedicated local/custom-api decision-model latency breakdown, E2E share, and **Theoretical Gemini API Comparison** vs `gemini/gemini-decision-1` ~420ms across both execution and `routing-only` modes, plus `classifierLatency` in calibration reports), `routingAudit` initial-tier accuracy + 4×4 confusion matrix + `classifierLastError`, `runMeta.warnings` (classifier fallback, default `$1/$4` pricing via `resolveModelPricing`, single-profile ACP queueing), failure `actualSnippet`s, and JSON `taskRecords`; both benchmark and calibration accumulate recovery-pass latency/cost rather than overwriting and surface live `[retry]` updates cleanly.
- **5-Step Interactive Setup Wizard & Custom API Options (`src/tui/setup-wizard.ts`, `src/tui/app.ts`, `src/config/editor.ts`, `src/tui/setup.ts`)**:
  - First run or `pnpm setup` opens the standalone 5-step wizard (`1 Source -> 2a ACP -> 2b APIs -> 3 Tiers -> 4 Classifier -> 5 Review`); `pnpm ui` / `decision-router` opens the full 6-tab Control Center (`Dashboard`, `Setup`, `Settings`, `Models`, `Keys`, `Logs`).
  - Explicit `[+]` Add Custom actions exist at top of Step 2a ACP, Step 2b APIs, `[4] Models -> Providers`, `[5] Keys`, and `[a]` on `[1] Dashboard`.
  - `[4] Models -> Providers` supports `[h]` `authHeader`/`authPrefix`/`queryParams`/`headers` editing (`upsertProviderAuthHeadersRaw`, preserved on `upsertCustomProviderRaw` edits) and `Esc`-cancellable `[p]` `/models` live probing.
  - `[3] Settings -> Classifier Mode` supports `custom-api` (`openai`/`anthropic`/`gemini` custom base URL, model ID, optional `.env` key) and accurately displays `custom-api (<provider>: <model>)` instead of mislabeling keyless/custom classifiers.
  - Dashboard (`Client Mdl` / `Model`), Setup Step 5 Review (`Client Model`), and `[p]` Client Integration Snippets (`buildClientSnippets` with `ANTHROPIC_MODEL` / `OPENAI_MODEL`, all routed profile names, and `direct/<provider>/<model>` format) surface the exact model string clients should configure.
  - All `80x24` & `120x36` frames render cleanly within terminal bounds.
- **Hermetic ACP Runner, `.env` Propagation & Diagnostics (`src/providers/acp-adapter.ts`, `src/tui/app.ts`, `src/config/loader.ts`, `src/cli.ts`)**:
  - `buildEffectiveEnv` in TUI and sibling `.env` + empty-var backfill in `loadConfig` ensure `.env` credentials work immediately; `.env`/config saves call `resetAcpAdapterState` to clear stale cooldowns; `package.json` `prestart` runs `tsc` so `pnpm start` never runs stale `dist/`.
  - `WarmAcpWorker` / `runAcpPrompt` / `AcpAdapter` scope session RPC errors (`AcpError.scope`) separately from process crashes (no 365-day quarantine on healthy `acpCommand` models), retry transient `5xx`/short-`429` session & single-profile process errors (`maxRetries`/`retryBaseDelayMs`, `clearAcpTransientCooldowns`), isolate `qwenpaw.error` chunks from SSE streams, capture `_meta.usage`, send `qwenpaw.ephemeral`, ignore stale `session/close` errors, reply `-32601` to server->client RPC calls, and filter large QwenPaw catalogs via `filterDiscoveredAcpModels`.
  - HTTP adapters share `retryWithBackoff`, `computeRetryDelayMs`, `isRetryableError`, `parseJsonUpstreamResponse` (catching HTML & HTTP 200 `{ error }` payloads, including `invalid token`/`bad token` 401s), `waitForProviderRpmSlot` / `Retry-After` backoff (`rateLimitPerMin`/`rpm`, `maxRetries`, `retryBaseDelayMs`), case-insensitive headers, `stream_options` 400 fallback, and unified `queryParams`/`authHeader`/`lastError` diagnostics on `GeminiAdapter` and `GeminiDecisionClassifier` (`/_router/api/status`); `DecisionEngine.getTierCandidates` builds a full cross-tier fallback chain (target tier -> upward -> downward), `dispatchCandidates` fails over across remaining healthy candidates with structured `FailoverEvent` + `[DecisionRouter] [failover]` logs, and `server.ts` / `DecisionStore` / TUI `[6] Logs` / `/_router` / debug exports surface `X-Router-Failover-From`, `X-Router-Failover-Details`, `failover_summary`, and `ERR <status>` rows on total upstream failures.
  - `resolveAcpSpawnSpec` automatically bypasses Windows QwenPaw/CoPaw pip console launchers (`...\Scripts\qwenpaw.exe` / `copaw.exe`) by running the sibling `python.exe -u -c "from <pkg>.cli.main import cli; cli()"` (optionally prepending `acpPythonBootstrap`) across probe and runtime sessions (`PYTHONUNBUFFERED=1`, `PYTHONNOUSERSITE=1`), while `mergeAcpEnv` preserves single-casing `Path`/`PATH` and prepends `Scripts` + install root.
  - `extractAcpModelsFromSessionResult`, `probeAcpAgentModels`, `WarmAcpWorker`, and `runAcpPrompt` handle both camelCase and snake_case (`acp` v0.12.2), use `close` rather than `exit`, and enforce staged `initialize` + total timeouts with `AbortSignal` tree kill.
- **Multi-Provider Classifier & Cross-Platform Daemon (`src/router/gemini-classifier.ts`, `src/runtime/daemon.ts`)**:
  - Supports `gemini`, `openai` (keyless localhost or authenticated gateway), `anthropic`, and `heuristic` (`<1ms`), plus Windows & POSIX detached daemon management.

## In progress
- None.

## Next steps
- Optional: pass `AbortSignal` into `discoverEnvironment` during Step 2b secondary local/Gemini probe.

## Waiting on the user
- None.

## Build, test, deploy
- Control Center TUI: `pnpm ui` (or `decision-router` on interactive TTY)
- Interactive 5-step Setup Wizard: `pnpm setup`
- Non-interactive Setup: `pnpm setup -- --non-interactive --preset gemini-free`
- Daemon lifecycle: `pnpm cli start --daemon`, `pnpm status`, `pnpm logs`, `pnpm restart`, `pnpm stop`
- Active calibration: `pnpm calibrate` (or `pnpm cli calibrate --profile all --dry-run`)
- Benchmark suite: `pnpm benchmark -- --preset fast --mode router-only` (or `--mode ab-compare`, `--mode model-compare --models provider/m1,provider/m2`, `--mode routing-only`)
- Test routing: `pnpm cli test-route "<prompt>" --config config.yaml`
- Export debug bundle: `pnpm cli export` (or `--format json|md|csv --out path`)
- Standalone ACP model probe: `decision-router probe-acp qwenpaw` (or `kimi`, `kiro-cli`, `--all`, `--runtime-provider openai-env`, `--json`)
- Typecheck / Build / Test: `pnpm typecheck && pnpm build && pnpm test` (verified 2026-12-08: `tsc --noEmit -p tsconfig.bench.json`, `tsc` -> `dist/`, `16/16` files / `96/96` tests passing in `14.31s`)

## Gotchas
- Windows `Scripts\qwenpaw.exe` / `Scripts\copaw.exe` pip console launchers detach a child process and return EOF immediately on stdio pipes; `resolveAcpSpawnSpec` rewrites them to sibling `python.exe -u -c "from <pkg>.cli.main import cli; cli()"` (with optional `acpPythonBootstrap`) and requires `PYTHONNOUSERSITE=1` + `PYTHONUNBUFFERED=1`.
- `bench/industry/mock-llms.ts` sets `maxRetries: 0` on simulated fault-injection providers (`gemini`, `smart`) so `PersistentRateLimitQueue` exercises its own queue retry telemetry (`rateLimitedRetries`).
- Cold-headless QwenPaw `default` agents without configured `providers`/`active_model` return `0` `available_models` (`--runtime-provider openai-env` may still need verification against the target Windows build if not surfaced in `session/new`).
- Do NOT mix `PATH` and `Path` keys in Windows `spawn` `env` objects; `mergeAcpEnv` consolidates into one case-preserving key.
- `resolveAcpBinary` isolates temp `binDir` test runs (`hasExplicitBinDir`) while discovering `PATH` binaries normally at runtime.
- Uses Node 22 built-in `node:sqlite` (`DatabaseSync`), emitting a harmless experimental warning on startup.
