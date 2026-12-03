# DecisionRouter v2: Per-Step, Cache-Aware LLM Routing with Multi-Probe Classification and Online Calibration

**Version:** 2.0 | **Date:** December 2026 | **Codebase:** TypeScript (Node 22, Hono, `node:sqlite`)

---

## Executive Abstract

Static LLM routing breaks down as soon as requests move past single-turn Q&A. Point a coding agent at a naive router and one of two things happens: it drops a warm KV prefix cache to chase a slightly cheaper model (paying `1.25x` write prices instead of `0.1x` cached reads), or it hardcodes one expensive frontier endpoint across trivial greetings, mid-loop tool plumbing, and genuine hard reasoning.

**DecisionRouter v2** is a local-first, cross-protocol HTTP proxy (`OpenAI` and `Anthropic` APIs) that routes each individual LLM call across multi-rung model ladders, reasoning-effort tiers, and domain specialists. Every routing step pairs deterministic `<1ms` fast paths (pre-gates, cache-stickiness economics, tool-loop escalation) with a single zero-output-token prefill pass on Google AI Studio's `gemini-decision-1` (`POST /v1beta/decisions`) and an online capability-gap threshold calibrator (`AutoCalibrator`) backed by SQLite.

Across controlled evaluations, DecisionRouter v2 moves from our initial `v1` baseline (`70.2%`, `25` regrets) to **84/84 (100%, 0 regrets)** on a 7-family industry benchmark suite while cutting simulated cost by **48.6%** (`1.84x` speedup), holds **100% accuracy** on a 21-task unseen held-out set under both `auto:quality` and `auto:balanced`, and on an unsaturated **80-task live suite across 9 public benchmarks** retains **96.6%-98.3%** of top-model (`gemini-4-neon@HIGH`) accuracy at **2.22x-2.88x faster** latency and **55.9%-63.2% lower cost**.

---

## 1. Problem Statement: Why Naive LLM Routing Fails in Production

Building and benchmarking DecisionRouter across real agent traces and unsaturated public suites exposed four recurring failure modes in naive routing designs:

1. **Prompt-Cache Thrashing in Agent Loops.** Modern agent sessions carry 10k-100k tokens of system prompts, tool schemas, and prior file reads. Switching mid-session from a mid-tier model (`0.1x` cached input rate) to a cheaper uncached model forces a full `1.0x` prefill (or `1.25x` cache write). The downgrade loses money.
2. **Coarse Argmax Blindness.** Our `v1` classifier asked for a 4-way categorical tier (`trivial` / `standard` / `complex` / `frontier`). It achieved only **59/84 (70.2%)** on the industry suite with **25 regrets** because discrete labels hid borderline math, execution-tracing, and trap questions until failure occurred.
3. **Model-Swap Threshold Drift.** Hand-tuned risk thresholds do not transfer across model pairs. A threshold calibrated for `gemini-3.8-flash` versus `gemini-4-hydrogen` misallocates traffic as soon as an operator swaps in `gemini-4-hydrogen@LOW` versus `@XHIGH`, or `gemini-4-hydrogen@MEDIUM` versus `gemini-4-neon@HIGH`.
4. **Reasoning-Effort Overthinking.** Running `gemini-4-hydrogen@XHIGH` across all 80 hard tasks averaged **12,738 thinking tokens** (`66.0s` mean latency, `$18.90`) versus `@LOW`'s **482 thinking tokens** (`9.0s`, `$4.01`). That `26.4x` jump in reasoning tokens yielded only `+2.5pp` net accuracy (`72.5%` vs `70.0%`), gaining four tasks while introducing two overthinking regressions on straightforward tool-calling and Python tasks (`bfcl-live_multiple_0-0-0` spent 7,002 thinking tokens and failed; `bcb-BigCodeBench-532` spent 19,056 thinking tokens and failed).

---

## 2. System Architecture & Switching Granularity

DecisionRouter treats **one HTTP inference call** (one step inside an agentic tool loop) as the primary routing unit. Session affinity prevents destructive cache resets, while per-step evaluation lets the proxy handle new turns, errors, and domain shifts immediately. Never switching mid-stream preserves upstream KV cache integrity.

```mermaid
flowchart LR
  Client["Client (OpenAI / Anthropic SDK)"] --> Parse["Canonical IR & Feature Extraction (<1ms)"]
  Parse --> FastGate{"Override / Escalation / Pre-Gate / Warm Tool Loop?"}
  FastGate -- "Yes" --> Select["Tier Candidates & Breaker Sort"]
  FastGate -- "No" --> Probe["gemini-decision-1 Multi-Probe (/v1beta/decisions)"]
  Probe --> SelfCheck{"Dual-Gated self_answer?"}
  SelfCheck -- "Yes (0 hops)" --> DirectOut["Inline Decision Response"]
  SelfCheck -- "No" --> Cal["AutoCalibrator (standard / high / frontier)"]
  Cal --> DomainCheck{"domain = coding / reasoning & complex+?"}
  DomainCheck -- "Yes" --> Spec["Specialist Candidates (e.g. Opus 5.5)"]
  DomainCheck -- "No" --> Sticky["shouldStayCacheSticky (>= 5% net savings)"]
  Sticky --> Select
  Spec --> Select
  Select --> Upstream["Upstream Pool (Gemini / OpenAI / Anthropic / Warm ACP)"]
  Upstream --> Cascade{"Non-Stream Structural / Draft Failure?"}
  Cascade -- "Retry Higher Rung" --> Escalate["Record Failure & Upgrade Tier"]
  Cascade -- "OK" --> Telemetry["SQLite Log, Calibration EWMA & X-Router-* Headers"]
```

### Decision Pipeline Order

1. **Direct Passthrough & Header Overrides (`<1ms`, zero quota).** `direct/<provider>/<model>`, explicit configured model IDs, `X-Router-Model`, and `X-Router-Tier` bypass classification entirely.
2. **Feature Extraction & Deterministic Escalation (`<1ms`).** Extracts estimated token count, vision attachments, tool count, tool-loop continuation state, consecutive tool errors (`>= 2`), repeated identical tool calls, fuzzy `editFailOscillation` (repeated edits to the same file path across failed tool calls), and regex user correction signals, plus a trimmed turn snippet (`maxContextChars = 1800`). Any deterministic failure signal forces a tier bump and locks an elevated floor for `escalationLockTurns` (default `2`) turns.
3. **Hard Capability Gates & Trivial Pre-Gate (`<1ms`).** Image inputs route to `specialist:vision`; contexts `>= 80,000` estimated tokens route to `specialist:long_context`; fresh-session greetings route directly to `trivial` (`source: "pre_gate"`).
4. **Mid-Loop Cache-Stickiness Fast Path (`<1ms`, zero classifier RPM).** Active tool-loop continuations stay on the warm session model when its circuit breaker is healthy. On new user turns proposing a downgrade, `shouldStayCacheSticky()` computes exact break-even cost when `cachedTokens >= 512` (using `cachedInputPer1M`, `inputPer1M`, `deltaInputTokens`, and `300` assumed output tokens) and only switches if the cheaper model saves **more than 5% net cost**.
5. **Short-Follow-Up Context Inertia.** When `contextInertiaEnabled` is active and a session previously peaked at `complex` or `frontier`, short referential follow-ups ("do the same for billing") inherit that floor instead of dropping back to `trivial`.

---

## 3. Zero-Output-Token Multi-Probe Routing (`gemini-decision-1`)

When fast paths do not short-circuit a request, DecisionRouter runs a single prefill pass against Google AI Studio's Decisions API (`POST /v1beta/decisions` on `gemini-decision-1`, emitting zero generated tokens):

| Probe Key | Type | Role in Routing |
| --- | --- | --- |
| `error_risk` | `noul` | Probability a lightweight fast model makes a math, logic, code, or factual mistake |
| `needs_reasoning` | `noul` | Probability the step needs multi-step math, execution tracing, or trap detection |
| `difficulty` | `score` (0-4) | Rubric rating from trivial formatting (0) to formal proof / architecture (4) |
| `domain` | `choice` | Classifies primary domain (`coding`, `math_reasoning`, `general`) at zero extra latency |
| `user_is_correcting` | `noul` | Multi-turn only: detects subtle pushback without explicit keywords (`>= 0.65` escalates) |
| `self_answer` | `choice` | Included only when `extractDiscreteChoiceQuestion()` finds a finite 2-20 option set |

Continuous probe outputs combine into a single calibrated risk score:

```text
riskScore = 0.40 * error_risk + 0.35 * needs_reasoning + 0.25 * clamp(difficulty / 4, 0, 1)
```

Two controls turn that vector into safe production behavior:

- **Dual-Gated Inline `"self"` Tier.** Pure classification, MCQ, and boolean JSON-template tasks answer inline directly from `gemini-decision-1` with zero upstream hops, but **only** if `self_answer.confidence >= selfConfidenceMin` (`0.88` on `auto:quality`) **and** `riskScore < selfMaxRisk` (`0.35` on `auto:quality`). High-confidence guesses on tricky logic puzzles (`riskScore >= selfMaxRisk`) still escalate upstream.
- **Zero-Extra-Latency Specialist Promotion.** When `domain` returns `coding` or `math_reasoning` with `confidence >= 0.65`, `DecisionEngine` promotes the request to `tiers.specialists.coding` or `tiers.specialists.reasoning` **only if** `riskScore` already placed it in `complex` or `frontier` and specialist candidates exist. Simple questions ("How do I print Hello World in Python?") remain on Tier 1.

When Decisions API keys are absent or rate-limited, `GeminiDecisionClassifier` falls back through `generateContent` models (`gemini-2.5-flash-lite`, `gemini-2.5-flash`) and then to deterministic `<1ms` local heuristics.

---

## 4. Multi-Rung Online Calibration (`AutoCalibrator`)

Two-tier routing (`flash` vs `frontier`) forces an ugly compromise: either send borderline requests to expensive frontier models (`9.7%` savings on `3.5-flash-lite` vs `hydrogen@XHIGH`), or accept double-digit regret. A **3-rung vertical ladder** (`fast Tier 1 -> mid-tier workhorse Tier 2 -> frontier Tier 3`, plus domain specialists) captures most of the Pareto curve with only two learned thresholds (`highRiskThreshold` and `frontierRiskThreshold`).

`AutoCalibrator` calibrates every `(profile, boundary, light=>smart)` tuple independently in SQLite (`calibration_state`):

### Cold-Start Capability-Gap Priors

`computeColdStartPrior` estimates each model's relative capability as `baseStrength * effortMultiplier`, where `baseStrength` maps from configured `outputPer1M` pricing (`clamp(0.15 + 0.55 * log10(outputPer1M + 1), 0.15, 1.0)`) or family heuristics, and effort multipliers scale from `MINIMAL=0.72`, `LOW=0.84`, `MEDIUM=0.92`, `HIGH=0.97`, to `XHIGH=1.0`.

- On the `high` boundary (`standard => complex`), pairs with a large gap (`ratio <= 0.55`, such as `3.5-flash-lite` to `hydrogen`) start conservatively at the profile's base threshold (`0.30`). Near-peer pairs (`ratio > 0.55`, such as `hydrogen@LOW => @XHIGH` at `0.84`) shift upward (`base + excess * 0.58 * (max - base)`) so the router does not over-spend from turn one.
- On the `frontier` boundary (`complex => frontier`), early upward shifts above `0.80` caused cold-start misses on `livebench-math` (`0.8198` skipped `lb-math-2191e02b65` at `risk=0.825`). Anchoring `frontier` cold-start strictly to `profile.frontierRiskThreshold` (`0.78`) fixed this and lifted `3-Rung AutoCalibrator` accuracy on `livebench-math` from `25%` to `37.5%`.
- Multi-rung thresholds enforce strict monotonic ordering (`standard <= high - 0.06` when distinct `trivial` is present; `frontier >= high + 0.08`).

### Asymmetric Online EWMA Adaptation

Three live runtime failure signals drive `recordLightOutcome(..., failed: true)`: non-streaming cascade verification retries (structural JSON/tool/empty-output checks or optional `decision-1` draft verification), multi-turn user pushback (`user_is_correcting >= 0.65` or regex), and consecutive tool-loop escalations.

- **Tighten fast on failures.** Threshold drops by `-0.015` to `-0.06` (scaled by `lr = 1 / (1 + 0.02 * lightSamples)`), pulling the boundary below the failing `riskScore`.
- **Relax slowly near the boundary.** Clean passes nudge the threshold up by at most `+0.02` **only** when `ewmaFailureRate < targetFailureRate * 1.25` **and** `riskScore >= effectiveThreshold - 0.25`. A thousand trivial `"hi"` prompts (`risk = 0.05`) never inflate a production threshold.

---

## 5. Production Resilience & Protocol Hardening

- **Cross-Protocol Canonical IR.** Translates cleanly between OpenAI (`/v1/chat/completions`, `/v1/models`) and Anthropic (`/v1/messages`, SSE 9-frame tool-use lifecycle). Preserves Anthropic `system` `cache_control` breakpoints, isolates Anthropic thinking signatures away from OpenAI/Gemini upstreams, and recursively strips unsupported JSON Schema keywords (`$schema`, `additionalProperties`, nullable `anyOf`/`oneOf`, empty `properties: {}`) before Gemini `functionDeclarations` calls.
- **Multi-Key Quarantine & Circuit Breakers.** Rotates `providers.<name>.apiKeys` and `decisionModel.apiKeys`, applies cooldowns on `429`/`5xx`, permanently quarantines `401`/`403` keys so invalid keys are never spammed, and trips per-model circuit breakers pre-stream.
- **Warm Antigravity ACP Pool (`WarmAcpWorker`).** Local CLI agents (`agy`..`agy5`) run via `type: "acp"` stdio JSON-RPC 2.0. `WarmAcpWorker` keeps one initialized child process per profile across sequential sessions (`120s` idle teardown), enforces `<= 1` concurrent call per profile, subtracts `thoughtTokens` from ACP's inclusive `outputTokens`, normalizes nested `HOME` directories so tool permissions stay strictly cancelled when disabled, parses inline quota banners (`Resets in 64h47m45s` -> `429` + `retryAfterMs`), and fails over across healthy profiles before flushing stream chunks.
- **Zero-Dependency Setup TUI & Observability.** `pnpm setup` launches an interactive ANSI wizard (`src/tui/setup.ts`) that discovers API keys (names only) and ACP profiles, runs live model probes, builds validated `hybrid-3tier` / `acp-3tier` / `gemini-free` / `custom` configs with `.bak` backups, and previews `AutoCalibrator` cold-start priors. Every response carries `X-Router-*` diagnostic headers alongside `/_router` dashboard telemetry (`calibration`, `acpProfiles`, `circuitBreakers`, `geminiQuota`).

---

## 6. Empirical Evaluation

### A. Industry Standard Suite & Held-Out Validation (`BENCHMARK_REPORT.md`)

Evaluated across 84 tasks in 7 benchmarks (`mmlu-pro`, `gsm8k-math`, `bbh`, `arc-commonsense`, `truthfulqa-crt`, `cruxeval-code`, `superglue-nlu`), a 21-task unseen held-out set, and structural agent/protocol tests using live `gemini-decision-1`:

| Arm / Profile | 84-Task Acc | Regret | Self-Handled | Cost Savings | Speedup | Held-Out (21 Tasks) |
| --- | --- | --- | --- | --- | --- | --- |
| Light-Only (`3.8-flash`) | 51/84 (60.7%) | 32 | 0 | 93.1% ($0.0065) | - | 57.1% |
| Smart-Only (`4-hydrogen`) | 84/84 (100%) | 0 | 0 | 0% ($0.0932) | 1.00x | 100% |
| v1 Router (4-way argmax) | 59/84 (70.2%) | 25 | 11 (100%) | 83.9% ($0.0150) | - | - |
| **v2 (`auto:quality`)** | **84/84 (100%)** | **0** | **38 (100%)** | **48.6%** ($0.0480) | **1.84x** | **100%** (42.9% saved, 1.66x) |
| **v2 (`auto:balanced`)** | - | 0 (held-out) | 9 (held-out) | - | - | **100%** (51.8% saved, 1.96x) |
| **v2 (`auto:eco`)** | - | 2 (held-out) | 11 (held-out) | - | - | **90.5%** (70.2% saved, 3.06x) |

Structural audit (`pnpm bench`): **5/5 (100%)** short-follow-up context traps survived (up from `1/5 = 20%` in `v1`), **95.2%** cache-stickiness across 5 agent trajectories (29 steps, **100%** escalation recall, **79.99%** cost savings vs Claude Opus), and **0** user-facing errors across 30 failover stress requests (`p50 = 0.15ms`).

### B. 80-Task Unsaturated Live Suite & Multi-Rung Ladders (`LADDER_BENCHMARK_REPORT.md`)

Evaluated live across 80 harder, unsaturated tasks in 9 public benchmarks (`BigCodeBench-Hard`, `AIME 2025`, `LiveBench Reasoning/Math/Data`, `SimpleQA Verified`, `IFEval`, `BFCL v4`, `MultiChallenge`):

| Arm / Configuration (80/80 Paired) | Accuracy | Retained vs `neon@HIGH` | Regret | Split (`r1 / r2 / r3`) | Mean Latency | Speedup | Cost USD (Savings) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Single: `gemini-3.5-flash-lite@LOW` | 46/80 (57.5%) | 79.3% | 13 | 80 / 0 / 0 | 3,135ms | 15.29x | $0.035 (99.8%) |
| Single: `gemini-4-hydrogen@LOW` | 56/80 (70.0%) | 96.6% | 3 | 0 / 80 / 0 | 8,977ms | 5.34x | $4.009 (81.6%) |
| Single: `gemini-4-hydrogen@MEDIUM` | 55/80 (68.8%) | 94.8% | 4 | 0 / 80 / 0 | 11,426ms | 4.20x | $5.005 (77.0%) |
| Single: `gemini-4-hydrogen@XHIGH` | 58/80 (72.5%) | 100.0% | 2 | 0 / 80 / 0 | 66,017ms | 0.73x | $18.900 (13.2%) |
| Single: `gemini-4-neon@HIGH` | 58/80 (72.5%) | 100.0% | 0 | 0 / 0 / 80 | 47,950ms | 1.00x | $21.782 (0.0%) |
| 2-Tier Calibrated: `3.5-flash-lite => hydrogen@XHIGH` | 57/80 (71.3%) | 98.3% | 2 | 20 / 0 / 60 | 61,602ms | 0.78x | $17.076 (21.6%) |
| 2-Tier Calibrated: `hydrogen@MEDIUM => neon@HIGH` | 56/80 (70.0%) | 96.6% | 3 | 42 / 0 / 38 | 34,314ms | 1.40x | $15.432 (29.2%) |
| **3-Rung Hybrid Static (`auto:quality`)** | **56/80 (70.0%)** | **96.6%** | 3 | 20 / 41 / 19 | 17,853ms | **2.69x** | $8.093 (**62.8%**) |
| **3-Rung Hybrid `AutoCalibrator`** (`flash-lite` -> `hyd@MED` -> `neon@HIGH`) | **56/80 (70.0%)** | **96.6%** | 3 | 18 / 39 / 23 | 21,558ms | **2.22x** | $9.605 (**55.9%**) |
| **3-Rung ACP `AutoCalibrator`** (`hyd@LOW` -> `hyd@MED` -> `neon@HIGH`) | **57/80 (71.3%)** | **98.3%** | **2** | 42 / 24 / 14 | 16,664ms | **2.88x** | $8.014 (**63.2%**) |
| 3-Rung Oracle Ceiling (Hybrid) | 60/80 (75.0%) | 103.4% | 0 | 66 / 12 / 2 | 6,088ms | 7.88x | $1.732 (92.1%) |

Notice the structural win of three rungs over two. Pairwise `3.5-flash-lite => hydrogen@XHIGH` hits 71.3% accuracy but saves only `21.6%` versus Neon (`9.7%` vs XHIGH) because every request above `riskScore = 0.30` lands directly on the most expensive model. Inserting `hydrogen@MEDIUM` as Rung 2 absorbs `39-41` middle requests, lifting speedup to `2.22x-2.69x` and cost savings to `55.9%-62.8%` with identical or near-identical accuracy. On `BigCodeBench-Hard`, every Gemini 4 model topped out at `40%`, motivating our live `domain=coding` specialist route to `claude-opus-5-5@HIGH` (`423ms` classification latency verified via `pnpm cli test-route`).

### Observed Friction & Artifacts

- **Strict Math Grading Artifacts.** Several `livebench-math` misses in `HARD_BENCHMARK_REPORT.md` are formatting mismatches (`4i\sqrt{5}` vs `4 i \sqrt{5}`, `DDDDD` vs `D`) rather than mathematical errors.
- **Free-Tier Availability Variance.** Probing Google AI Studio free keys on December 3, 2026 showed `gemini-3.5-flash-lite` (`415ms`), `gemini-3.1-flash-lite`, `gemini-3-flash-preview` (`1.5s`), `gemma-4-26b-a4b-it`, and `gemini-decision-1` healthy (`HTTP 200`), while `gemini-3.8-flash` / `3.7` / `3.6` / `4-hydrogen` returned `HTTP 503` overload errors and `gemini-4-neon` returned `429` (`limit: 0`), making ACP failover valuable in hybrid deployments.

---

## 7. Operational Boundaries, Security Model & Getting Started

- **Known Limitations.** Non-streaming cascade retries cannot rescue an already-flushed SSE stream once tokens reach the client; online `AutoCalibrator` adaptation requires either multi-turn feedback or structural verification signals; local ACP throughput is bounded to one active session per authenticated profile.
- **Security & Privacy.** Default bind is `127.0.0.1:4000` with optional Bearer/`x-api-key` `ROUTER_AUTH_TOKEN` enforcement. SQLite stores token counts, costs, tiers, and calibration state without logging prompt/response payloads. All `X-Router-*` headers strip CR/LF and non-ASCII characters.

### Quick Start

```bash
pnpm install && pnpm build
pnpm setup
pnpm start
```

See [DESIGN.md](DESIGN.md) for pipeline internals and [BENCHMARK_REPORT.md](BENCHMARK_REPORT.md), [HARD_BENCHMARK_REPORT.md](HARD_BENCHMARK_REPORT.md), and [LADDER_BENCHMARK_REPORT.md](LADDER_BENCHMARK_REPORT.md) for full task tables.
