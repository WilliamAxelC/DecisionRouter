# DecisionRouter

A local-first, cross-protocol LLM model router HTTP proxy (`OpenAI` + `Anthropic` endpoints) that routes every LLM step using Google AI Studio's free Gemini tier, prompt-cache stickiness, automatic error escalation, and pre-stream circuit-breaker failover.

> **Technical Whitepaper:** Read [WHITEPAPER.md](WHITEPAPER.md) for architecture details, `AutoCalibrator` threshold math, and full 84-task + 80-task live benchmarks.
>
> **Huawei Edition (`huawei` branch):** Includes built-in ACP discovery & launcher presets for **NOC Cowork**, **GDEClaw**, and **CSIO CoDev Studio** (`--local-diagnostics`) plus preconfigured **Huawei Ascend API** (`huawei-ascend` at [`http://models.ascend.huawei.com/v1`](http://models.ascend.huawei.com/v1) via `HUAWEI_ASCEND_API_KEY`). If you need an API key/endpoint for routing or an agent, get one at **[models.ascend.huawei.com](http://models.ascend.huawei.com)**.

## Features

- **Dual Wire Protocols**: Exposes `POST /v1/chat/completions`, `GET /v1/models`, and `POST /v1/messages` with full cross-provider translation (text, images, tool calls, streaming SSE, and safe thinking-block handling).
- **Per-Step Switching + Cache Stickiness**: Evaluates each agent step independently, stays sticky mid-tool-loop when prompt-cache reuse beats switching cost, and immediately escalates on consecutive tool errors, repeated tool loops, or user pushback.
- **Gemini Free-Tier Waterfall**: Sends only compact metadata + trimmed recent turn (`<=1800` chars) to `gemini-2.5-flash-lite` / `gemini-2.5-flash` with strict JSON schema output, local RPM/RPD tracking, multi-key rotation, and silent `<1ms` heuristic fallback on timeout/`429`.
- **Ordered Fallbacks + Circuit Breaker**: Pre-stream failover across multiple providers per tier (Anthropic, OpenAI, Gemini, Ollama/vLLM/LM Studio, or custom compatible APIs).
- **Observability**: `X-Router-*` headers on every response, SQLite decision/savings log (`node:sqlite`), CLI `stats` & `test-route`, and a built-in web dashboard at `/_router`.

## Quick Start (Windows, macOS & Linux)

Requires **Node.js 22+** (built-in `node:sqlite` — zero native C++ build tools needed on Windows).

1. **Install dependencies:**
   ```bash
   pnpm install
   # or with npm:
   npm install
   ```

2. **Open the Terminal UI Control Center:**
   ```bash
   pnpm ui
   # or after build / global link:
   decision-router
   ```
   On first run (when `config.yaml` doesn't exist yet), or via `pnpm setup`, the Control Center opens the **5-step Setup Wizard**:
   1. **Choose Model Sources** — **Hybrid (ACP + API)**, **ACP Agents Only (Any ACP CLI)**, **API Keys / Local Servers Only**, or **Express Quick-Fill**
   2. **ACP Agents & API/Local Providers** — enable/add any ACP agent (`agy`, `@zed-industries/claude-agent-acp`, `codex-acp`, `opencode`, `gemini --experimental-acp`, `goose`, `qwenpaw`/`copaw` including Windows installs like **NOC Cowork**, **GDEClaw**, **CSIO CoDev Studio**, plus **Kimi**, **Kiro**, **Auggie**, **Cline**, or custom `command + args + acpEnv`), edit per-agent env (`[v]`), select **Huawei Ascend API (`models.ascend.huawei.com`)** or add custom APIs with `authHeader`/`authPrefix`/`queryParams`/`headers` (`[a]`/`[h]`), and run fast `Esc`-cancellable model probing (`[p]`)
   3. **3 Tiers & Specialist** — assign your own Tier 1/2/3 models (+ optional Coding Specialist, thinking level, fallbacks, and Layout A/B mapping)
   4. **Decision Classifier** — choose **Gemini Decisions API**, **Gemini Flash Lite**, **OpenAI-Compat / Local** (Ollama, LM Studio, vLLM, OpenRouter, DeepSeek, Groq), **Anthropic Haiku**, or **Heuristic-Only (`<1ms`, zero keys)**
   5. **Review & Apply** — dry-run route tester (`t`), server host/port/auth (`h`), preflight `.env` key check, and **Save & Start** / **Calibrate**

3. **Or manage everything directly from CLI:**
   ```bash
   # One-command non-interactive setup
   pnpm setup -- --non-interactive --preset gemini-free

   # Start / stop / restart / inspect background daemon (Windows & POSIX)
   pnpm cli start --daemon
   pnpm status
   pnpm logs -- --lines 50 --follow
   pnpm restart
   pnpm stop
   ```

   Endpoints once running:
   - OpenAI: `http://127.0.0.1:4000/v1/chat/completions`
   - Anthropic: `http://127.0.0.1:4000/v1/messages`
   - Web Dashboard: `http://127.0.0.1:4000/_router`

## Terminal UI Control Center (`pnpm ui`)

Launch with `pnpm ui` (or `decision-router` on any interactive terminal — Windows Terminal, PowerShell, CMD, macOS Terminal, Linux):
- **`[1] Dashboard`** — live running/stopped status, PID, uptime, start/stop/restart actions, inline route tester (`t`), active calibration (`c`), client setup snippets (`p`), 24h cost savings, and `AutoCalibrator` thresholds.
- **`[2] Setup`** — 5-step Setup Wizard: Source Mode (Hybrid / ACP Only / API Only / Express) -> Generic ACP Agents (`command + args` + live `session/new` model probing) & API/Local Providers -> Custom 3 Tiers + Coding Specialist -> Multi-Provider Classifier (`gemini`, `openai`, `anthropic`, `heuristic`) -> Review, Dry-Run Test Route & **Save & Start** (with split-pane Live Draft Summary sidebar on wide terminals).
- **`[3] Settings`** — interactive editor for server host/port/auth/dashboard, decision classifier mode, per-profile risk thresholds & toggles, circuit breaker, and model intercepts (saves safely to `config.yaml` with `.bak` backup without ever expanding `${ENV_VAR}` secrets).
- **`[4] Models`** — switch between **Tier Ladder** (set primary/fallback models and `thinkingLevel` per tier/specialist) and **Providers** (toggle any of the 14 built-in providers or add custom OpenAI/Anthropic/Gemini-compatible endpoints).
- **`[5] Keys`** — manage `.env` API keys & `ROUTER_AUTH_TOKEN` with masked display (`AIza...4k9d`) and live connectivity probes (`p`).
- **`[6] Logs`** — live tail of daemon logs (`data/runtime/router.log`) and recent SQLite routing decisions.

## Client Integration

### OpenAI SDK / Cursor / Generic Clients
Point base URL to `http://127.0.0.1:4000/v1` and set `model` to a routing profile:
- `auto` — balanced cost/quality routing (`trivial` → `frontier`)
- `auto:quality` — high retention (`~97%+` quality)
- `auto:balanced` — balanced latency/cost/accuracy
- `auto:eco` — cost-minimizing (`trivial` → `complex`)
- `auto:coding` — coding-focused defaults
- `auto:max` — high-capability (`complex` → `frontier`)
- `direct/<provider>/<model>` — explicit passthrough (e.g. `direct/anthropic/claude-sonnet-4-6`)

### Claude Code / Anthropic SDK

**macOS / Linux (Bash / Zsh):**
```bash
export ANTHROPIC_BASE_URL="http://127.0.0.1:4000"
export ANTHROPIC_AUTH_TOKEN="${ROUTER_AUTH_TOKEN:-local}"
```

**Windows (PowerShell):**
```powershell
$env:ANTHROPIC_BASE_URL="http://127.0.0.1:4000"
$env:ANTHROPIC_AUTH_TOKEN="local"
```

**Windows (CMD):**
```cmd
set ANTHROPIC_BASE_URL=http://127.0.0.1:4000
set ANTHROPIC_AUTH_TOKEN=local
```

Add an `intercepts` rule in `config.yaml` (or under `[3] Settings` in the TUI) if you want hardcoded `claude-*` model names routed automatically:
```yaml
intercepts:
  - pattern: "claude-*"
    profile: "auto:coding"
```

### Per-Request Headers
- `X-Router-Tier: trivial | standard | complex | frontier` — force a specific tier
- `X-Router-Model: <provider>/<model>` — force a specific upstream model
- `X-Router-Session: <id>` — explicit session ID for prompt-cache stickiness

## CLI Commands

```bash
# Open interactive Control Center TUI (or `pnpm ui`)
decision-router

# Start foreground or background daemon
pnpm cli start --config config.yaml --port 4000
pnpm cli start --daemon --config config.yaml --port 4000

# Background daemon lifecycle & logs
pnpm status
pnpm restart
pnpm stop
pnpm logs -- --lines 50 --follow

# Standalone 5-step interactive wizard (or non-interactive CI/script preset) & active calibration
pnpm setup
pnpm calibrate

# Probe ACP agent models directly (including Windows NOC Cowork / GDEClaw / CSIO CoDev Studio)
pnpm cli probe-acp noc-cowork
pnpm cli probe-acp --all --json

# Preview routing decision without sending an upstream LLM call
pnpm cli test-route "Fix the race condition in our distributed lock manager" --profile auto

# Print 24h SQLite stats summary
pnpm cli stats --hours 24
```

## Benchmarks

Run the real-world-adjacent benchmark suite (single-turn routing accuracy, short-follow-up context traps, 12-step cache-aware agent loops, free-tier quota/failover stress, and MCP/Anthropic protocol audits):

```bash
# Default simulated mode (no API keys required, $0 cost)
pnpm bench

# Pure heuristic + cache-sticky baseline (no Gemini classifier)
pnpm bench:heuristic

# Live Google AI Studio classifier mode (requires GEMINI_API_KEY; upstreams remain mocked = $0)
pnpm bench:live

# Filter by suite or emit JSON report
pnpm bench --suite agent --json --out data/bench-report.json

# General text-out LLM benchmark (Light-Only vs Smart-Only vs DecisionRouter: accuracy, speed, cost, router logs)
pnpm bench:text

# Live-model text-out benchmark (requires GEMINI_API_KEY + configured light/smart provider keys)
pnpm bench:text:live --limit 10 --light gemini/gemini-2.5-flash-lite --smart anthropic/claude-sonnet-4-6

# 84-task Industry Benchmark Suite (MMLU-Pro, GSM8K-Math, BBH, ARC, TruthfulQA/CRT, CruxEval, SuperGLUE)
# Uses a persistent SQLite rate-limit-aware job queue (non-blocking 429/503 backoff + resume)
pnpm bench:industry
pnpm bench:industry:live-decision
pnpm bench:industry:live

# v2 Pareto Threshold Calibration (84-task sweep + 21-task unseen held-out validation + structural audit)
pnpm bench:pareto
```

See [BENCHMARK_REPORT.md](BENCHMARK_REPORT.md) for the latest benchmark results.

## Docker

```bash
cp .env.example .env
cp config.example.yaml config.yaml
docker compose up -d --build
```
