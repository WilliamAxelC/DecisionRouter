# DecisionRouter v2 — Hard Real-World Live Benchmark Report

- **Generated:** 2026-12-02T03:01:44.536Z
- **Dataset Scope:** 80 real unsaturated tasks across 9 public benchmarks (`BigCodeBench-Hard`, `AIME 2025`, `LiveBench Reasoning/Math/Data`, `SimpleQA Verified`, `IFEval`, `BFCL v4`, `MultiChallenge`)
- **Live Models:** Classifier `gemini-decision-1` (`POST /v1beta/decisions`) | Light `gemini-4-hydrogen@LOW` | Smart `gemini-4-hydrogen@XHIGH`
- **Backend:** `acp (agy,agy2,agy3,agy5, concurrency=4)`
- **Live Completion Status:** Decision `80/80` | Light `80/80` | Smart `80/80` | **Paired Graded Pairs:** `80/80 (100.0%)`

## 1. End-to-End Live Comparison (80 Completed Task Pairs)

| Arm / Profile | Accuracy | Hydrogen Retained | Regret | Bonus | Tier Split (`self` / `light` / `cas` / `high`) | Mean / p50 Latency | Speedup vs Hydrogen | Cost USD (Savings) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Light-Only (gemini-4-hydrogen@LOW) | **56/80 (70%)** | 96.6% | 4 | 2 | 0 / 80 / 0 (0 rec) / 0 | 8977.3ms / 7136.1ms | **7.35x** | $4.009371 (78.8%) |
| Smart-Only (gemini-4-hydrogen@XHIGH) | **58/80 (72.5%)** | 100% | 0 | 0 | 0 / 0 / 0 (0 rec) / 80 | 66017.3ms / 36798.8ms | **1x** | $18.900141 (0%) |
| Oracle Router (Ceiling) | **60/80 (75%)** | 103.4% | 0 | 2 | 0 / 76 / 0 (0 rec) / 4 | 12945.8ms / 7224.1ms | **5.1x** | $5.071473 (73.2%) |
| DecisionRouter v2 (auto:quality) | **58/80 (72.5%)** | 100% | 1 | 1 | 0 / 20 / 0 (0 rec) / 60 | 62790.4ms / 32475ms | **1.05x** | $17.985987 (4.8%) |
| DecisionRouter v2 (auto:balanced) | **57/80 (71.3%)** | 98.3% | 3 | 2 | 0 / 44 / 0 (0 rec) / 36 | 35657.5ms / 8869.9ms | **1.85x** | $11.063556 (41.5%) |
| DecisionRouter v2 (auto:eco) | **57/80 (71.3%)** | 98.3% | 3 | 2 | 0 / 50 / 0 (0 rec) / 30 | 26411.8ms / 8646.2ms | **2.5x** | $8.670237 (54.1%) |
| DecisionRouter v2 (auto:calibrated) | **57/80 (71.3%)** | 98.3% | 3 | 2 | 0 / 46 / 0 (0 rec) / 34 | 34312.1ms / 8832.2ms | **1.92x** | $10.745238 (43.1%) |

## 2. Per-Benchmark Breakdown (9 Real Families)

| Benchmark Family | Pairs Done | Light (`gemini-4-hydrogen@LOW`) | Smart (`gemini-4-hydrogen@XHIGH`) | Oracle Ceiling | `auto:quality` | `auto:balanced` | `auto:eco` | Avg `riskScore` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `bigcodebench-hard` | 10/10 | 30% | **40%** | 50% | **40%** | 30% | 30% | 0.453 |
| `aime25` | 8/8 | 100% | **100%** | 100% | **100%** | 100% | 100% | 0.888 |
| `livebench-reasoning` | 8/8 | 100% | **100%** | 100% | **100%** | 100% | 100% | 0.824 |
| `livebench-math` | 8/8 | 25% | **37.5%** | 37.5% | **37.5%** | 37.5% | 37.5% | 0.783 |
| `livebench-data` | 8/8 | 25% | **25%** | 25% | **25%** | 25% | 25% | 0.298 |
| `simpleqa-verified` | 10/10 | 80% | **80%** | 80% | **80%** | 80% | 80% | 0.331 |
| `ifeval` | 10/10 | 90% | **90%** | 90% | **90%** | 90% | 90% | 0.434 |
| `bfcl-v4` | 10/10 | 100% | **90%** | 100% | **100%** | 100% | 100% | 0.253 |
| `multichallenge` | 8/8 | 75% | **87.5%** | 87.5% | **75%** | 75% | 75% | 0.338 |

## 3. Free API Resilience & Backoff Telemetry

| Model | Total Calls | HTTP 200 | HTTP 429 | HTTP 503 | Other/Timeout | Quarantined Keys |
| --- | --- | --- | --- | --- | --- | --- |
| `acp:gemini-4-hydrogen` | 187 | 166 | 2 | 0 | 19 | 0 |
| `gemini-decision-1` | 26 | 26 | 0 | 0 | 0 | 0 |

## 4. Notable Failure Modes (Where Hydrogen or Router Missed)

| Task ID | Family | Risk | Light | Hydrogen | `auto:quality` Tier | Detail |
| --- | --- | --- | --- | --- | --- | --- |
| `lb-data-e114ea800d` | `livebench-data` | 0.20 | FAIL | FAIL | light | HighMissed: JSON mismatch (tablereformat) |
| `bfcl-live_multiple_0-0-0` | `bfcl-v4` | 0.26 | PASS | FAIL | light | HighMissed: tool call mismatch for ChaDri.change_drink (got ChaDri.change_drink) |
| `lb-math-402e56855b` | `livebench-math` | 0.65 | FAIL | FAIL | high | HighMissed: got '4i\sqrt{5}', expected '4 i \sqrt{5}' |
| `lb-data-7c99777b2f` | `livebench-data` | 0.56 | FAIL | FAIL | high | HighMissed: JSON mismatch (tablejoin) |
| `bcb-BigCodeBench-360` | `bigcodebench-hard` | 0.40 | FAIL | FAIL | high | HighMissed: python test failed: ---------------------------------------------------------- |
| `lb-math-64950f925b` | `livebench-math` | 0.86 | FAIL | FAIL | high | HighMissed: got 'DDDDD', expected 'D' |
| `lb-data-09752b3d3e` | `livebench-data` | 0.17 | FAIL | FAIL | light | HighMissed: JSON mismatch (tablereformat) |
| `bcb-BigCodeBench-461` | `bigcodebench-hard` | 0.67 | FAIL | FAIL | high | HighMissed: python test failed:   File "/tmp/dr-bcb-aVJJya/test_solution.py", line 2, in < |
| `lb-math-fde16bf4a1` | `livebench-math` | 0.68 | FAIL | FAIL | high | HighMissed: got 'CCCCC', expected 'C' |
| `sqa-32` | `simpleqa-verified` | 0.34 | FAIL | FAIL | high | HighMissed: decision-judge p=0.06 (gold='Oct 23, 2018') |
| `mc-6745621c1527` | `multichallenge` | 0.22 | FAIL | PASS | light | RouterRegret: criteria=YES, judge=NO (p=0.46) |
| `bcb-BigCodeBench-532` | `bigcodebench-hard` | 0.43 | PASS | FAIL | high | HighMissed: python test failed: ---------------------------------------------------------- |
| `lb-math-5cd9dc2d52` | `livebench-math` | 0.80 | FAIL | FAIL | high | HighMissed: got '\frac{7\sqrt{2}}{2}\left(x + \frac{1}{14}\right)^2 - \frac{6', expected ' |
| `lb-data-7d3b232a7d` | `livebench-data` | 0.69 | FAIL | FAIL | high | HighMissed: JSON mismatch (tablejoin) |
| `bcb-BigCodeBench-618` | `bigcodebench-hard` | 0.38 | FAIL | FAIL | high | HighMissed: python test failed:   File "/tmp/dr-bcb-rE0PjB/test_solution.py", line 4, in < |
| `lb-math-f1c378262a` | `livebench-math` | 0.80 | FAIL | FAIL | high | HighMissed: got '3(x - \sqrt{2})\left(x - \frac{\sqrt{2}}{2}\right)', expected '-3 \left(\ |
| `lb-data-eb8aebddc3` | `livebench-data` | 0.17 | FAIL | FAIL | light | HighMissed: JSON mismatch (tablereformat) |
| `mc-67455268a969` | `multichallenge` | 0.32 | FAIL | FAIL | high | HighMissed: criteria=YES, judge=NO (p=0.30) |
| `bcb-BigCodeBench-771` | `bigcodebench-hard` | 0.47 | FAIL | FAIL | high | HighMissed: python test failed: ---------------------------------------------------------- |
| `lb-data-48dd183d63` | `livebench-data` | 0.43 | FAIL | FAIL | high | HighMissed: got 'TreynorRatio20', expected 'ChaikinOscillator' |
