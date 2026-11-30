# DecisionRouter v2 — Hard Real-World Live Benchmark Report

- **Generated:** 2026-11-30T16:18:36.675Z
- **Dataset Scope:** 80 real unsaturated tasks across 9 public benchmarks (`BigCodeBench-Hard`, `AIME 2025`, `LiveBench Reasoning/Math/Data`, `SimpleQA Verified`, `IFEval`, `BFCL v4`, `MultiChallenge`)
- **Live Models:** Classifier `gemini-decision-1` (`POST /v1beta/decisions`) | Light `gemini-4-hydrogen@LOW` | Smart `gemini-4-hydrogen@XHIGH`
- **Live Completion Status:** Decision `80/80` | Light `20/80` | Smart `11/80` | **Paired Graded Pairs:** `11/80 (13.8%)`

## 1. End-to-End Live Comparison (11 Completed Task Pairs)

| Arm / Profile | Accuracy | Hydrogen Retained | Regret | Bonus | Tier Split (`self` / `light` / `cas` / `high`) | Mean / p50 Latency | Speedup vs Hydrogen | Cost USD (Savings) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Light-Only (gemini-4-hydrogen@LOW) | **8/11 (72.7%)** | 88.9% | 1 | 0 | 0 / 11 / 0 (0 rec) / 0 | 18511.6ms / 10287.7ms | **1.57x** | $0.146973 (80.9%) |
| Smart-Only (gemini-4-hydrogen@XHIGH) | **9/11 (81.8%)** | 100% | 0 | 0 | 0 / 0 / 0 (0 rec) / 11 | 29086.4ms / 23402.7ms | **1x** | $0.770010 (0%) |
| Oracle Router (Ceiling) | **9/11 (81.8%)** | 100% | 0 | 0 | 0 / 10 / 0 (0 rec) / 1 | 16736.6ms / 10287.7ms | **1.74x** | $0.244563 (68.2%) |
| DecisionRouter v2 (auto:quality) | **8/11 (72.7%)** | 88.9% | 1 | 0 | 0 / 5 / 0 (0 rec) / 6 | 26924.7ms / 23832.7ms | **1.08x** | $0.436440 (43.3%) |
| DecisionRouter v2 (auto:balanced) | **8/11 (72.7%)** | 88.9% | 1 | 0 | 0 / 7 / 0 (0 rec) / 4 | 25235.2ms / 17017.1ms | **1.15x** | $0.366795 (52.4%) |
| DecisionRouter v2 (auto:eco) | **8/11 (72.7%)** | 88.9% | 1 | 0 | 0 / 7 / 0 (0 rec) / 4 | 25235.2ms / 17017.1ms | **1.15x** | $0.366795 (52.4%) |

## 2. Per-Benchmark Breakdown (9 Real Families)

| Benchmark Family | Pairs Done | Light (`gemini-4-hydrogen@LOW`) | Smart (`gemini-4-hydrogen@XHIGH`) | Oracle Ceiling | `auto:quality` | `auto:balanced` | `auto:eco` | Avg `riskScore` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `bigcodebench-hard` | 0/10 | 0% | **0%** | 0% | **0%** | 0% | 0% | 0.000 |
| `aime25` | 2/8 | 100% | **100%** | 100% | **100%** | 100% | 100% | 0.890 |
| `livebench-reasoning` | 1/8 | 100% | **100%** | 100% | **100%** | 100% | 100% | 0.722 |
| `livebench-math` | 1/8 | 100% | **100%** | 100% | **100%** | 100% | 100% | 0.802 |
| `livebench-data` | 2/8 | 50% | **50%** | 50% | **50%** | 50% | 50% | 0.165 |
| `simpleqa-verified` | 2/10 | 100% | **100%** | 100% | **100%** | 100% | 100% | 0.317 |
| `ifeval` | 0/10 | 0% | **0%** | 0% | **0%** | 0% | 0% | 0.000 |
| `bfcl-v4` | 2/10 | 50% | **100%** | 100% | **50%** | 50% | 50% | 0.285 |
| `multichallenge` | 1/8 | 0% | **0%** | 0% | **0%** | 0% | 0% | 0.129 |

## 3. Free API Resilience & Backoff Telemetry

| Model | Total Calls | HTTP 200 | HTTP 429 | HTTP 503 | Other/Timeout | Quarantined Keys |
| --- | --- | --- | --- | --- | --- | --- |
| `gemini-4-hydrogen` | 125 | 40 | 32 | 51 | 2 | 0 |
| `gemini-decision-1` | 4 | 4 | 0 | 0 | 0 | 0 |

## 4. Notable Failure Modes (Where Hydrogen or Router Missed)

| Task ID | Family | Risk | Light | Hydrogen | `auto:quality` Tier | Detail |
| --- | --- | --- | --- | --- | --- | --- |
| `lb-data-e114ea800d` | `livebench-data` | 0.20 | FAIL | FAIL | light | HighMissed: JSON mismatch (tablereformat) |
| `bfcl-live_multiple_0-0-0` | `bfcl-v4` | 0.26 | FAIL | PASS | light | RouterRegret: tool call mismatch for ChaDri.change_drink (got ChaDri.change_drink) |
| `mc-674552684d7f` | `multichallenge` | 0.13 | FAIL | FAIL | light | HighMissed: criteria=YES, judge=NO (p=0.06) |
