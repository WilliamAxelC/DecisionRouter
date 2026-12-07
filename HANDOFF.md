# Handoff — DecisionRouter

## Last updated
- Date: 2026-12-07
- Agent/model: Antigravity
- Branch @ commit: `main` (5-step ACP/API/3-Tier/Classifier Setup Wizard, generic ACP `acpCommand`/`acpArgs` + live probing, multi-provider classifier `gemini`/`openai`/`anthropic`/`heuristic`, `80x24`/`120x36` TUI overhaul approved by `tui-ux-critic`)

## Current state
- **5-Step Interactive Setup Wizard & Control Center (`src/tui/setup-wizard.ts`, `src/tui/app.ts`, `src/tui/screen.ts`, `src/tui/setup.ts`)**:
  - First run or `pnpm setup` opens the standalone 5-step wizard (`1 Source -> 2a ACP -> 2b APIs -> 3 Tiers -> 4 Classifier -> 5 Review`); `pnpm ui` / `decision-router` opens the full 6-tab Control Center (`Dashboard`, `Setup`, `Settings`, `Models`, `Keys`, `Logs`).
  - Both `80x24` and `120x36` split-pane (Live Draft Summary sidebar) layouts verified at 0 overflow and approved (`9.6-9.8/10`) after iterative `tui-ux-critic` visual/UX audits.
  - Non-interactive `pnpm setup -- --non-interactive --preset <name>` remains 100% intact for CI/automation.
- **Generic ACP Adapter & Live Probing (`src/config/schema.ts`, `src/providers/acp-adapter.ts`)**:
  - Supports both `agy` multi-profile pools (`acpProfiles`) and any custom ACP CLI via `acpCommand`, `acpArgs`, `acpThinkingSuffix`, `acpEnv`, `probeAcpAgentModels`, and cross-platform `findCommandOnPath`.
- **Multi-Provider Classifier (`src/config/schema.ts`, `src/router/gemini-classifier.ts`, `src/config/editor.ts`)**:
  - Supports `gemini`, `openai` (including keyless localhost Ollama/LM Studio/vLLM with `response_format` fallback), `anthropic` (`/v1/messages`), and `heuristic` (`<1ms`, zero external API calls).
- **Cross-Platform Daemon Manager, Safe `.env`/Raw-YAML Editor & Windows CI**:
  - Detached background daemon (`start --daemon`, `stop`, `restart`, `status`, `logs`), safe `.env`/YAML persistence (never writes secrets to `config.yaml`), and `[ubuntu-latest, windows-latest]` GitHub Actions CI.

## In progress
- None.

## Next steps
- None required; optional future enhancement: live SSE log stream inside `[6] Logs`.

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
- `estimateModelStrength` in [auto-calibrator.ts](src/router/auto-calibrator.ts) uses word boundaries so `gemini-*` names without `outputPer1M` are never misclassified as `mini`.
- Generic ACP CLIs (`claude-code-acp`, `codex-acp`, `opencode`, `gemini`, `goose`) set `acpThinkingSuffix: false` by default so model names aren't suffixed with `-low`/`-high`; only `agy` defaults `acpThinkingSuffix: true`.
- `resolveAcpBinary` isolates temp `binDir` test runs (`hasExplicitBinDir`) while discovering `PATH` binaries normally at runtime; wrapper scripts under `~/.local/bin/agy2` are bypassed via `<profile>.bin` + `HOME=~/.gemini/profiles/<profile>`.
- Uses Node 22 built-in `node:sqlite` (`DatabaseSync`), emitting a harmless experimental warning on startup.
