# Handoff — DecisionRouter

## Last updated
- Date: 2026-12-07
- Agent/model: Antigravity
- Branch @ commit: `main` (working tree: Windows hardening, simplified Express setup, 6-tab Terminal UI Control Center, cross-platform daemon manager, `.env`/raw-YAML editor, and Windows + Ubuntu CI)

## Current state
- **Terminal UI Control Center (`src/tui/app.ts`, `src/tui/screen.ts`, `src/tui/setup.ts`, `src/cli.ts`, `package.json`)**:
  - Launching `pnpm ui` (or `decision-router` on any interactive TTY, including Windows Terminal / PowerShell / CMD) opens a zero-dependency full-screen Control Center with 6 tabs: `[1] Dashboard`, `[2] Setup`, `[3] Settings`, `[4] Models`, `[5] Keys`, `[6] Logs`.
  - Automatically opens on `[2] Setup` on first run when `config.yaml` does not exist yet.
  - Standalone `pnpm setup` now puts **Express Quick Setup** first with optional inline `.env` key entry and immediate daemon startup.
- **Cross-Platform Background Daemon (`src/runtime/daemon.ts`, `src/server.ts`, `src/index.ts`)**:
  - `decision-router start --daemon` (`-d`), `stop`, `restart`, `status [--json]`, and `logs [--follow|-f]` manage detached background processes across Windows (`windowsHide: true`, immediate parent `logFd` close, `taskkill /T /F` fallback, `SIGBREAK`) and POSIX (`SIGTERM`/`SIGKILL`).
  - Tokenized `POST /_router/api/shutdown` provides graceful shutdown even when `dashboardEnabled: false` or `authToken` is enabled.
- **Safe `.env` & Raw-YAML Editor (`src/config/env-file.ts`, `src/config/editor.ts`)**:
  - `.env` updates preserve comments and CRLF/LF line endings and sync `process.env`; raw-YAML edits validate interpolated copies via `RouterConfigSchema` while keeping `${ENV_VAR:-}` placeholders unexpanded on disk with `.bak` backups.
- **Windows Hardening (`src/providers/acp-adapter.ts`, `src/config/loader.ts`, `tests/hard-bench.test.ts`, `.github/workflows/ci.yml`)**:
  - Broadened ACP child env secret stripping (`_API_KEY`), added Windows shell argument quoting in `spawnAcpProcess`, case-insensitive env lookup + package-root `config.example.yaml` fallback in `loadConfig`, portable stdlib Python unittest in `tests/hard-bench.test.ts`, and GitHub Actions `[ubuntu-latest, windows-latest]` matrix CI.
- **Universal Multi-API Support, Generalized `AutoCalibrator` & `pnpm calibrate`** (integrated cleanly alongside the new TUI/daemon/Windows work across `src/config/schema.ts`, `src/providers/*`, `src/router/auto-calibrator.ts`, `src/router/calibration-suite.ts`, `src/router/engine.ts`).

## In progress
- None.

## Next steps
- Optional: fix strict `livebench-math` formatting comparisons (`4i\sqrt{5}` vs `4 i \sqrt{5}`, 5x repeated choice letters) in `bench/hard/graders.ts` and regrade offline via `--regrade`.

## Waiting on the user
- None.

## Build, test, deploy
- Control Center TUI: `pnpm ui` (or `decision-router` on interactive TTY)
- Setup wizard: `pnpm setup` (or `pnpm setup -- --non-interactive --preset gemini-free`)
- Daemon lifecycle: `pnpm cli start --daemon`, `pnpm status`, `pnpm logs`, `pnpm restart`, `pnpm stop`
- Active calibration: `pnpm calibrate` (or `pnpm cli calibrate --profile all --dry-run`)
- Start proxy foreground: `pnpm start` (or `pnpm dev`)
- Test routing: `pnpm cli test-route "<prompt>" --config config.yaml`
- Typecheck / Build / Test: `pnpm typecheck && pnpm build && pnpm test`
- 3-rung ladder report: `pnpm bench:hard:ladder`

## Gotchas
- `estimateModelStrength` uses `\b` word boundaries (`(?<!o4-)\bmini\b`) so `gemini-*` names without `outputPer1M` are never misclassified as `mini`.
- `bench/hard/run.ts` falls back to `tiers.standard[0].thinkingLevel` when `--light-thinking` is omitted.
- ACP `session/prompt` returns `usage.outputTokens` inclusive of `thoughtTokens`; [acp-adapter.ts](src/providers/acp-adapter.ts) subtracts `thoughtTokens` before returning `outputTokens`.
- Wrapper scripts like `~/.local/bin/agy2` force `--dangerously-skip-permissions`; `resolveAcpBinary` executes `<profile>.bin` directly with `HOME=~/.gemini/profiles/<profile>` (`agy` uses `~/.local/bin/agy` directly).
- Uses Node 22 built-in `node:sqlite` (`DatabaseSync`), which emits a harmless experimental warning on startup.
