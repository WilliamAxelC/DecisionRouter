# DecisionRouter v2 — Hard Real-World Live Benchmark Report

- **Generated:** 2026-11-30T16:43:32.383Z
- **Dataset Scope:** 80 real unsaturated tasks across 9 public benchmarks (`BigCodeBench-Hard`, `AIME 2025`, `LiveBench Reasoning/Math/Data`, `SimpleQA Verified`, `IFEval`, `BFCL v4`, `MultiChallenge`)
- **Live Models:** Classifier `gemini-decision-1` (`POST /v1beta/decisions`) | Light `gemini-4-hydrogen@LOW` | Smart `gemini-4-hydrogen@XHIGH`
- **Backend:** `acp (agy,agy2,agy3,agy5, concurrency=4)`
- **Live Completion Status:** Decision `80/80` | Light `5/80` | Smart `3/80` | **Paired Graded Pairs:** `2/80 (2.5%)`

## 1. End-to-End Live Comparison (2 Completed Task Pairs)

| Arm / Profile | Accuracy | Hydrogen Retained | Regret | Bonus | Tier Split (`self` / `light` / `cas` / `high`) | Mean / p50 Latency | Speedup vs Hydrogen | Cost USD (Savings) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Light-Only (gemini-4-hydrogen@LOW) | **1/2 (50%)** | 100% | 0 | 0 | 0 / 2 / 0 (0 rec) / 0 | 44635.5ms / 13779.3ms | **0.83x** | $0.124056 (49.7%) |
| Smart-Only (gemini-4-hydrogen@XHIGH) | **1/2 (50%)** | 100% | 0 | 0 | 0 / 0 / 0 (0 rec) / 2 | 37074.7ms / 31925.9ms | **1x** | $0.246501 (0%) |
| Oracle Router (Ceiling) | **1/2 (50%)** | 100% | 0 | 0 | 0 / 2 / 0 (0 rec) / 0 | 44635.5ms / 13779.3ms | **0.83x** | $0.124056 (49.7%) |
| DecisionRouter v2 (auto:quality) | **1/2 (50%)** | 100% | 0 | 0 | 0 / 1 / 0 (0 rec) / 1 | 23399.5ms / 14324ms | **1.58x** | $0.155943 (36.7%) |
| DecisionRouter v2 (auto:balanced) | **1/2 (50%)** | 100% | 0 | 0 | 0 / 1 / 0 (0 rec) / 1 | 23399.5ms / 14324ms | **1.58x** | $0.155943 (36.7%) |
| DecisionRouter v2 (auto:eco) | **1/2 (50%)** | 100% | 0 | 0 | 0 / 1 / 0 (0 rec) / 1 | 23399.5ms / 14324ms | **1.58x** | $0.155943 (36.7%) |

## 2. Per-Benchmark Breakdown (9 Real Families)

| Benchmark Family | Pairs Done | Light (`gemini-4-hydrogen@LOW`) | Smart (`gemini-4-hydrogen@XHIGH`) | Oracle Ceiling | `auto:quality` | `auto:balanced` | `auto:eco` | Avg `riskScore` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `bigcodebench-hard` | 0/10 | 0% | **0%** | 0% | **0%** | 0% | 0% | 0.000 |
| `aime25` | 1/8 | 100% | **100%** | 100% | **100%** | 100% | 100% | 0.880 |
| `livebench-reasoning` | 0/8 | 0% | **0%** | 0% | **0%** | 0% | 0% | 0.000 |
| `livebench-math` | 0/8 | 0% | **0%** | 0% | **0%** | 0% | 0% | 0.000 |
| `livebench-data` | 1/8 | 0% | **0%** | 0% | **0%** | 0% | 0% | 0.205 |
| `simpleqa-verified` | 0/10 | 0% | **0%** | 0% | **0%** | 0% | 0% | 0.000 |
| `ifeval` | 0/10 | 0% | **0%** | 0% | **0%** | 0% | 0% | 0.000 |
| `bfcl-v4` | 0/10 | 0% | **0%** | 0% | **0%** | 0% | 0% | 0.000 |
| `multichallenge` | 0/8 | 0% | **0%** | 0% | **0%** | 0% | 0% | 0.000 |

## 3. Free API Resilience & Backoff Telemetry

| Model | Total Calls | HTTP 200 | HTTP 429 | HTTP 503 | Other/Timeout | Quarantined Keys |
| --- | --- | --- | --- | --- | --- | --- |
| `acp:gemini-4-hydrogen` | 14 | 14 | 0 | 0 | 0 | 0 |
| `gemini-decision-1` | 1 | 1 | 0 | 0 | 0 | 0 |

## 4. Notable Failure Modes (Where Hydrogen or Router Missed)

| Task ID | Family | Risk | Light | Hydrogen | `auto:quality` Tier | Detail |
| --- | --- | --- | --- | --- | --- | --- |
| `lb-data-e114ea800d` | `livebench-data` | 0.20 | FAIL | FAIL | light | HighMissed: JSON mismatch (tablereformat) |
