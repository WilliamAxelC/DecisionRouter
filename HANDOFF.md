# Handoff — DecisionRouter

## Last updated
- Date: 2026-12-07
- Agent/model: Antigravity
- Branch @ commit: `main` (cancellable `Esc` ACP/API probing, QwenPaw/NOC Cowork/GDEClaw/CSIO CoDev & lesser-known ACP presets with hermetic `mergeAcpEnv`, Step 2a `[v]` Env + Step 2b `[h]` Auth/Headers forms, single-form `[4] Models` custom provider editor)

## Current state
- **5-Step Interactive Setup Wizard & Control Center (`src/tui/setup-wizard.ts`, `src/tui/app.ts`, `src/tui/screen.ts`, `src/tui/setup.ts`)**:
  - First run or `pnpm setup` opens the standalone 5-step wizard (`1 Source -> 2a ACP -> 2b APIs -> 3 Tiers -> 4 Classifier -> 5 Review`); `pnpm ui` / `decision-router` opens the full 6-tab Control Center (`Dashboard`, `Setup`, `Settings`, `Models`, `Keys`, `Logs`).
  - Step 2a surfaces core ACP CLIs (`agy`, `claude-code-acp`, `codex-acp`, `opencode`, `gemini-cli`, `goose`) plus installed QwenPaw/lesser-known ACP agents (`noc-cowork`, `gdeclaw`, `csio-codev`, `qwenpaw`, `kimi`, `kiro-cli`, `auggie`, `cline`), `[a]` preset picker, `[v]` env editor (`acpEnv`), and `Esc`-cancellable `[p]` probing.
  - Step 2b & `[4] Models -> Providers` support custom OpenAI/Anthropic/Gemini-compatible gateways with `[e]` URL/key/model form, `[h]` `authHeader`/`authPrefix`/`queryParams`/`headers` form, and `Esc`-cancellable `/models` probing (`probeOpenAICompatModels`).
  - All `80x24` & `120x36` frames approved by `tui-ux-critic` (`9.7–9.9/10`, `0 P0 / 0 P1`).
- **Hermetic ACP Runner & Cancellable Probe (`src/providers/acp-adapter.ts`)**:
  - `mergeAcpEnv` preserves single-casing `Path`/`PATH` on Windows, prepends `PATH`/`PATH_PREPEND` overrides + `<installDir>/Scripts` + `<installDir>` onto `PATH`, and defaults `PYTHONNOUSERSITE=1` for `qwenpaw`/`copaw` executables.
  - `probeAcpAgentModels` uses staged `initialize` (`5s/8s/12s`) + total (`10s/14s/18s`) timeouts, `configOptions` + `availableModels` parsing, non-blocking handshake request responses, and immediate `AbortSignal` tree kill.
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
- Test routing: `pnpm cli test-route "<prompt>" --config config.yaml`
- Typecheck / Build / Test: `pnpm typecheck && pnpm build && pnpm test`

## Gotchas
- Windows `NOC Cowork` / `GDEClaw` / `CSIO CoDev Studio` share `Scripts\qwenpaw.exe acp --agent default` and require per-brand `QWENPAW_WORKING_DIR` / `QWENPAW_SECRET_DIR` under `%USERPROFILE%` (plus `PYTHONNOUSERSITE=1` and `Scripts` + install root on `Path`), all handled automatically by `EXTRA_ACP_AGENT_PRESETS` and `mergeAcpEnv`.
- Do NOT mix `PATH` and `Path` keys in Windows `spawn` `env` objects; `mergeAcpEnv` consolidates into one case-preserving key.
- `resolveAcpBinary` isolates temp `binDir` test runs (`hasExplicitBinDir`) while discovering `PATH` binaries normally at runtime.
- Uses Node 22 built-in `node:sqlite` (`DatabaseSync`), emitting a harmless experimental warning on startup.
