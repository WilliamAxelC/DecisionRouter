# DecisionRouter v2 — Multi-Rung Ladder & AutoCalibrator Benchmark Report

- **Generated:** 2026-12-03T03:30:07.629Z
- **Dataset Scope:** 80 real unsaturated tasks across 9 public benchmarks (`BigCodeBench-Hard`, `AIME 2025`, `LiveBench Reasoning/Math/Data`, `SimpleQA Verified`, `IFEval`, `BFCL v4`, `MultiChallenge`)
- **Cached Responses Available:** `gemini-3.5-flash-lite` (80/80), `gemini-4-hydrogen@LOW` (80/80), `gemini-4-hydrogen@MEDIUM` (80/80), `gemini-4-hydrogen@XHIGH` (80/80), `gemini-4-neon@HIGH` (80/80), `gemini-decision-1` (80/80)

## 1. Mixed-Family 3-Rung Ladder: `gemini-3.5-flash-lite` → `gemini-4-hydrogen@MEDIUM` → `gemini-4-neon@HIGH` (80/80 Paired Tasks)

| Arm / Profile | Accuracy | Retention vs `gemini-4-neon@HIGH` | Regret | Bonus | Split (`self / r1 / r2 / r3`) | Mean / p50 Latency | Speedup | Cost USD (Savings) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Single: gemini-3.5-flash-lite | **46/80 (57.5%)** | 79.3% | 13 | 1 | 0 / 80 / 0 / 0 (0 cas, 0 rec) | 3135.2ms / 2178.1ms | **15.29x** | $0.034928 (99.8%) |
| Single: gemini-4-hydrogen@MEDIUM | **55/80 (68.8%)** | 94.8% | 4 | 1 | 0 / 0 / 80 / 0 (0 cas, 0 rec) | 11425.6ms / 10485ms | **4.2x** | $5.005386 (77%) |
| Single: gemini-4-hydrogen@LOW | **56/80 (70%)** | 96.6% | 3 | 1 | 0 / 0 / 80 / 0 (0 cas, 0 rec) | 8977.3ms / 7136.1ms | **5.34x** | $4.009371 (81.6%) |
| Single: gemini-4-hydrogen@XHIGH | **58/80 (72.5%)** | 100% | 2 | 2 | 0 / 0 / 80 / 0 (0 cas, 0 rec) | 66017.3ms / 36798.8ms | **0.73x** | $18.900141 (13.2%) |
| Single: gemini-4-neon@HIGH | **58/80 (72.5%)** | 100% | 0 | 0 | 0 / 0 / 0 / 80 (0 cas, 0 rec) | 47950.2ms / 24482ms | **1x** | $21.781840 (0%) |
| 2-Tier Calibrated: 3.5-flash-lite => hydrogen@XHIGH | **57/80 (71.3%)** | 98.3% | 2 | 1 | 0 / 20 / 0 / 60 (0 cas, 0 rec) | 61602ms / 32475ms | **0.78x** | $17.075567 (21.6%) |
| 2-Tier Calibrated: hydrogen@LOW => hydrogen@XHIGH | **57/80 (71.3%)** | 98.3% | 2 | 1 | 0 / 46 / 0 / 34 (0 cas, 0 rec) | 34312.1ms / 8832.2ms | **1.4x** | $10.745238 (50.7%) |
| 2-Tier Calibrated: hydrogen@MEDIUM => neon@HIGH | **56/80 (70%)** | 96.6% | 3 | 1 | 0 / 42 / 0 / 38 (0 cas, 0 rec) | 34313.5ms / 13607ms | **1.4x** | $15.431938 (29.2%) |
| 3-Rung Oracle Ceiling | **60/80 (75%)** | 103.4% | 0 | 2 | 0 / 66 / 12 / 2 (0 cas, 0 rec) | 6087.8ms / 2351.1ms | **7.88x** | $1.731596 (92.1%) |
| 3-Rung Static: auto:quality | **56/80 (70%)** | 96.6% | 3 | 1 | 0 / 20 / 41 / 19 (0 cas, 0 rec) | 17853ms / 11302.7ms | **2.69x** | $8.092745 (62.8%) |
| 3-Rung Static: auto:balanced | **53/80 (66.3%)** | 91.4% | 6 | 1 | 0 / 44 / 19 / 17 (0 cas, 0 rec) | 14993.5ms / 4010.7ms | **3.2x** | $6.507496 (70.1%) |
| 3-Rung Static: auto:eco | **51/80 (63.7%)** | 87.9% | 8 | 1 | 0 / 50 / 30 / 0 (0 cas, 0 rec) | 6926.4ms / 2965.7ms | **6.92x** | $2.204116 (89.9%) |
| 3-Rung AutoCalibrator (auto:calibrated) | **56/80 (70%)** | 96.6% | 3 | 1 | 0 / 18 / 39 / 23 (0 cas, 0 rec) | 21558.2ms / 11302.7ms | **2.22x** | $9.604843 (55.9%) |

## 2. Full ACP 3-Rung Ladder: `gemini-4-hydrogen@LOW` → `gemini-4-hydrogen@MEDIUM` → `gemini-4-neon@HIGH` (80/80 Paired Tasks)

| Arm / Profile | Accuracy | Retention vs `gemini-4-neon@HIGH` | Regret | Bonus | Split (`self / r1 / r2 / r3`) | Mean / p50 Latency | Speedup | Cost USD (Savings) |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Single: gemini-4-hydrogen@LOW | **56/80 (70%)** | 96.6% | 3 | 1 | 0 / 80 / 0 / 0 (0 cas, 0 rec) | 8977.3ms / 7136.1ms | **5.34x** | $4.009371 (81.6%) |
| Single: gemini-4-hydrogen@MEDIUM | **55/80 (68.8%)** | 94.8% | 4 | 1 | 0 / 0 / 80 / 0 (0 cas, 0 rec) | 11425.6ms / 10485ms | **4.2x** | $5.005386 (77%) |
| Single: gemini-4-hydrogen@XHIGH | **58/80 (72.5%)** | 100% | 2 | 2 | 0 / 0 / 80 / 0 (0 cas, 0 rec) | 66017.3ms / 36798.8ms | **0.73x** | $18.900141 (13.2%) |
| Single: gemini-4-neon@HIGH | **58/80 (72.5%)** | 100% | 0 | 0 | 0 / 0 / 0 / 80 (0 cas, 0 rec) | 47950.2ms / 24482ms | **1x** | $21.781840 (0%) |
| 2-Tier Calibrated: hydrogen@LOW => hydrogen@XHIGH | **57/80 (71.3%)** | 98.3% | 2 | 1 | 0 / 46 / 0 / 34 (0 cas, 0 rec) | 34312.1ms / 8832.2ms | **1.4x** | $10.745238 (50.7%) |
| 2-Tier Calibrated: hydrogen@MEDIUM => neon@HIGH | **56/80 (70%)** | 96.6% | 3 | 1 | 0 / 42 / 0 / 38 (0 cas, 0 rec) | 34313.5ms / 13607ms | **1.4x** | $15.431938 (29.2%) |
| 2-Tier Calibrated: hydrogen@LOW => neon@HIGH | **57/80 (71.3%)** | 98.3% | 2 | 1 | 0 / 39 / 0 / 41 (0 cas, 0 rec) | 36933.7ms / 11776ms | **1.3x** | $16.542160 (24.1%) |
| 3-Rung Oracle Ceiling | **60/80 (75%)** | 103.4% | 0 | 2 | 0 / 76 / 2 / 2 (0 cas, 0 rec) | 10759.2ms / 7224.1ms | **4.46x** | $4.825327 (77.8%) |
| 3-Rung Static: auto:quality | **57/80 (71.3%)** | 98.3% | 3 | 2 | 0 / 20 / 41 / 19 (0 cas, 0 rec) | 19015.2ms / 11402.2ms | **2.52x** | $8.995668 (58.7%) |
| 3-Rung Static: auto:balanced | **57/80 (71.3%)** | 98.3% | 2 | 1 | 0 / 44 / 19 / 17 (0 cas, 0 rec) | 17671.5ms / 7785.9ms | **2.71x** | $8.510773 (60.9%) |
| 3-Rung Static: auto:eco | **56/80 (70%)** | 96.6% | 3 | 1 | 0 / 50 / 30 / 0 (0 cas, 0 rec) | 10185.9ms / 7785.9ms | **4.71x** | $4.507944 (79.3%) |
| 3-Rung AutoCalibrator (auto:calibrated) | **57/80 (71.3%)** | 98.3% | 2 | 1 | 0 / 42 / 24 / 14 (0 cas, 0 rec) | 16663.6ms / 8646.2ms | **2.88x** | $8.014453 (63.2%) |

## 3. Learned `AutoCalibrator` Threshold Traces

| Section | Arm | Pair / Boundary Key | Prior | Final | Delta | Target Fail | EWMA Fail | Samples | Failures |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 3.5-flash-lite -> hydrogen@MEDIUM -> neon@HIGH | 2-Tier Calibrated: 3.5-flash-lite => hydrogen@XHIGH | `auto:quality::gemini/gemini-3.5-flash-lite=>gemini/gemini-4-hydrogen@XHIGH` | 0.3000 | **0.2960** | -0.0040 | 0.040 | 0.033 | 20 | 1 |
| 3.5-flash-lite -> hydrogen@MEDIUM -> neon@HIGH | 2-Tier Calibrated: hydrogen@LOW => hydrogen@XHIGH | `auto:quality::gemini/gemini-4-hydrogen@LOW=>gemini/gemini-4-hydrogen@XHIGH` | 0.5056 | **0.4459** | -0.0597 | 0.040 | 0.073 | 46 | 3 |
| 3.5-flash-lite -> hydrogen@MEDIUM -> neon@HIGH | 2-Tier Calibrated: hydrogen@MEDIUM => neon@HIGH | `auto:quality::gemini/gemini-4-hydrogen@MEDIUM=>gemini/gemini-4-neon@HIGH` | 0.4562 | **0.4110** | -0.0452 | 0.040 | 0.074 | 42 | 3 |
| 3.5-flash-lite -> hydrogen@MEDIUM -> neon@HIGH | 3-Rung AutoCalibrator (auto:calibrated) | `auto:quality::gemini/gemini-3.5-flash-lite=>gemini/gemini-4-hydrogen@MEDIUM` | 0.3000 | **0.3047** | +0.0047 | 0.040 | 0.030 | 18 | 1 |
| 3.5-flash-lite -> hydrogen@MEDIUM -> neon@HIGH | 3-Rung AutoCalibrator (auto:calibrated) | `auto:quality@frontier::gemini/gemini-4-hydrogen@MEDIUM=>gemini/gemini-4-neon@HIGH` | 0.7800 | **0.6998** | -0.0802 | 0.040 | 0.024 | 39 | 2 |
| hydrogen@LOW -> hydrogen@MEDIUM -> neon@HIGH (ACP) | 2-Tier Calibrated: hydrogen@LOW => hydrogen@XHIGH | `auto:quality::gemini/gemini-4-hydrogen@LOW=>gemini/gemini-4-hydrogen@XHIGH` | 0.5056 | **0.4459** | -0.0597 | 0.040 | 0.073 | 46 | 3 |
| hydrogen@LOW -> hydrogen@MEDIUM -> neon@HIGH (ACP) | 2-Tier Calibrated: hydrogen@MEDIUM => neon@HIGH | `auto:quality::gemini/gemini-4-hydrogen@MEDIUM=>gemini/gemini-4-neon@HIGH` | 0.4562 | **0.4110** | -0.0452 | 0.040 | 0.074 | 42 | 3 |
| hydrogen@LOW -> hydrogen@MEDIUM -> neon@HIGH (ACP) | 2-Tier Calibrated: hydrogen@LOW => neon@HIGH | `auto:quality::gemini/gemini-4-hydrogen@LOW=>gemini/gemini-4-neon@HIGH` | 0.4087 | **0.4038** | -0.0049 | 0.040 | 0.032 | 39 | 2 |
| hydrogen@LOW -> hydrogen@MEDIUM -> neon@HIGH (ACP) | 3-Rung AutoCalibrator (auto:calibrated) | `auto:quality::gemini/gemini-4-hydrogen@LOW=>gemini/gemini-4-hydrogen@MEDIUM` | 0.5574 | **0.4202** | -0.1372 | 0.040 | 0.043 | 42 | 3 |
| hydrogen@LOW -> hydrogen@MEDIUM -> neon@HIGH (ACP) | 3-Rung AutoCalibrator (auto:calibrated) | `auto:quality@frontier::gemini/gemini-4-hydrogen@MEDIUM=>gemini/gemini-4-neon@HIGH` | 0.7800 | **0.9200** | +0.1400 | 0.040 | 0.005 | 24 | 0 |

## 4. Per-Benchmark Breakdown — Mixed-Family 3-Rung Ladder (80/80)

| Benchmark Family | Pairs | `gemini-3.5-flash-lite` | `gemini-4-hydrogen@MEDIUM` | `gemini-4-neon@HIGH` | 3-Rung Oracle | `auto:quality` | `auto:balanced` | `auto:calibrated` | Avg `riskScore` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `bigcodebench-hard` | 10/10 | 20% | 30% | **40%** | 40% | 30% | 30% | **30%** | 0.453 |
| `aime25` | 8/8 | 75% | 100% | **100%** | 100% | 100% | 100% | **100%** | 0.888 |
| `livebench-reasoning` | 8/8 | 87.5% | 100% | **100%** | 100% | 100% | 100% | **100%** | 0.824 |
| `livebench-math` | 8/8 | 0% | 25% | **37.5%** | 37.5% | 37.5% | 37.5% | **37.5%** | 0.783 |
| `livebench-data` | 8/8 | 25% | 25% | **25%** | 25% | 25% | 25% | **25%** | 0.298 |
| `simpleqa-verified` | 10/10 | 50% | 80% | **80%** | 90% | 80% | 50% | **80%** | 0.331 |
| `ifeval` | 10/10 | 90% | 90% | **90%** | 90% | 90% | 90% | **90%** | 0.434 |
| `bfcl-v4` | 10/10 | 90% | 100% | **100%** | 100% | 90% | 90% | **90%** | 0.253 |
| `multichallenge` | 8/8 | 75% | 62.5% | **75%** | 87.5% | 75% | 75% | **75%** | 0.338 |
