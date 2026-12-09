import fs from "node:fs";
import path from "node:path";
import {
  estimateCostUsd,
  resolveModelPricing,
  type PricingSource,
} from "../config/loader.js";
import type { RouterConfig } from "../config/schema.js";
import { parseOpenAIRequest } from "../protocols/openai.js";
import {
  getRetryAfterMs,
  isRetryableError,
  retryWithBackoff,
  sleepAbortable,
  UpstreamError,
  type UpstreamResult,
} from "../providers/base.js";
import {
  clearAcpTransientCooldowns,
  getUpstreamAdapter,
} from "../providers/registry.js";
import type {
  BaseTier,
  CandidateRef,
  CanonicalRequest,
  RoutingTier,
  TokenUsage,
} from "../types/ir.js";
import { formatCandidateKey, resolveTierLadder } from "./auto-calibrator.js";
import {
  CALIBRATION_PROBES,
  extractFinalInteger,
  isAbortError,
  parseJsonValue,
  raceWithAbort,
  runWithConcurrency,
  stripAcpAnnotations,
} from "./calibration-suite.js";
import { DecisionEngine } from "./engine.js";
import {
  classifyDecisionEndpointKind,
  computeGeminiApiProjection,
  isLiveClassifierSource,
  type ClassifierEndpointKind,
  type GeminiApiLatencyProjection,
} from "./classifier-metrics.js";
import {
  buildModelExecutionLanes,
  isSingleProfileAcpProvider,
} from "./lane-scheduler.js";
import { runCandidatePreflight, type PreflightSummary } from "./preflight.js";
import { tierRank } from "./session-store.js";

export type BenchmarkPreset = "fast" | "balanced" | "complete" | "hard";
export type BenchmarkEvalMode =
  | "router-only"
  | "ab-compare"
  | "routing-only"
  | "model-compare";
export type BenchmarkDomain =
  | "factual"
  | "json"
  | "code"
  | "math"
  | "sql"
  | "logic"
  | "systems"
  | "frontier";

export interface BenchmarkTask {
  id: string;
  domain: BenchmarkDomain;
  band: BaseTier;
  minRequiredTier: BaseTier;
  idealTier: BaseTier;
  prompt: string;
  responseFormat?: { type: "json_object" };
  expectedHint: string;
  grade: (responseText: string) => boolean;
}

export interface BenchmarkProgressEvent {
  phase:
    | "preflight"
    | "routing"
    | "router-arm"
    | "light-arm"
    | "medium-arm"
    | "smart-arm"
    | "baselines"
    | "model-arm"
    | "summarize";
  arm?:
    | "decision-router"
    | "light-only"
    | "medium-only"
    | "smart-only"
    | "model";
  taskId?: string;
  band?: BaseTier;
  completed: number;
  total: number;
  passed?: boolean;
  retrying?: boolean;
  attempt?: number;
  tier?: string;
  selectedModel?: string;
  latencyMs?: number;
  error?: string;
}

export interface RunBenchmarkSuiteOptions {
  config: RouterConfig;
  preset: BenchmarkPreset;
  mode: BenchmarkEvalMode;
  profileName?: string;
  useClassifier?: boolean;
  concurrency?: number;
  parallelModels?: boolean;
  skipPreflight?: boolean;
  maxRecoveryPasses?: number;
  recoveryDelayMs?: number;
  /** Optional explicit candidate list for `model-compare` head-to-head mode. */
  compareModels?: CandidateRef[];
  /** Optional override for Gemini API reference decision latency (ms) in projections. */
  geminiReferenceDecisionMs?: number;
  signal?: AbortSignal;
  onProgress?: (ev: BenchmarkProgressEvent) => void;
}

export interface BenchmarkBandSummary {
  passed: number;
  total: number;
  valid: number;
  infraErrors: number;
  taskFailures: number;
  accuracyPct: number | null;
  effectiveAccuracyPct: number;
  avgLatencyMs: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  totalCostUsd: number;
  avgCostUsd: number;
  p50CostUsd: number;
}

export interface ModelArmBreakdown {
  model: string;
  tasks: number;
  validTasks: number;
  passed: number;
  infraErrors: number;
  accuracyPct: number | null;
  avgLatencyMs: number;
  p50LatencyMs: number;
  totalCostUsd: number;
  p50CostUsd: number;
  failovers: number;
  tokens: {
    input: number;
    cachedInput: number;
    output: number;
    thinking: number;
  };
}

export interface BenchmarkArmSummary {
  arm: "decision-router" | "light-only" | "medium-only" | "smart-only" | "model";
  label: string;
  modelKey?: string;
  total: number;
  completed: number;
  validTasks: number;
  passed: number;
  infraErrors: number;
  taskFailures: number;
  errors: number;
  retries?: number;
  failovers: number;
  accuracyPct: number | null;
  effectiveAccuracyPct: number;
  avgLatencyMs: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  maxLatencyMs: number;
  estimatedCostUsd: number;
  avgCostPerTaskUsd: number;
  p50CostPerTaskUsd: number;
  costPerPassedTaskUsd: number | null;
  pricingFallbackCount: number;
  pricingSources: Record<string, number>;
  tokens: {
    input: number;
    cachedInput: number;
    output: number;
    thinking: number;
  };
  latencyBreakdownMs: {
    decisionAvgMs: number;
    upstreamAvgMs: number;
    retryOverheadAvgMs: number;
  };
  selfHandledCount: number;
  escalatedCount: number;
  tierCounts: Record<string, number>;
  byModel: Record<string, ModelArmBreakdown>;
  byBand: Record<BaseTier, BenchmarkBandSummary>;
}

export interface ArmPairComparison {
  baselineArm: string;
  baselineLabel: string;
  matchedTasks: number;
  matchedBands: Record<BaseTier, number>;
  routerAccPct: number | null;
  baselineAccPct: number | null;
  accuracyDeltaPct: number | null;
  accuracyRetentionPct: number | null;
  routerWins: number;
  baselineWins: number;
  avgSpeedup: number | null;
  p50Speedup: number | null;
  costSavingsPct: number | null;
  routerMatchedCostUsd: number;
  baselineMatchedCostUsd: number;
}

export interface TheoreticalRouterSummary {
  oracle?: {
    evaluatedTasks: number;
    passed: number;
    accuracyPct: number | null;
    avgLatencyMs: number;
    p50LatencyMs: number;
    totalCostUsd: number;
    avgCostPerTaskUsd: number;
    p50CostPerTaskUsd: number;
    modelMix: Record<string, number>;
    byBand: Record<
      BaseTier,
      {
        passed: number;
        total: number;
        p50LatencyMs: number;
        p50CostUsd: number;
        totalCostUsd: number;
      }
    >;
    costSavingsCapturePct?: number | null;
  };
  idealTier?: {
    evaluatedTasks: number;
    passed: number;
    accuracyPct: number | null;
    avgLatencyMs: number;
    p50LatencyMs: number;
    totalCostUsd: number;
    avgCostPerTaskUsd: number;
    p50CostPerTaskUsd: number;
  };
  decisionOverhead: {
    classifierProvider: string;
    classifierModel: string;
    endpointKind?: ClassifierEndpointKind;
    classifiedCalls: number;
    heuristicFallbacks: number;
    estimatedCostUsd: number;
    avgDecisionMs: number;
    p50DecisionMs: number;
    p95DecisionMs?: number;
    totalDecisionMs?: number;
    classifiedAvgMs?: number;
    classifiedP50Ms?: number;
    classifiedP95Ms?: number;
    classifiedMinMs?: number;
    classifiedMaxMs?: number;
    decisionLatencySharePct?: number;
    geminiApiProjection?: GeminiApiLatencyProjection;
  };
}

export interface HeadToHeadPairwise {
  modelA: string;
  modelB: string;
  sharedValid: number;
  aWins: number;
  bWins: number;
  bothPass: number;
  bothFail: number;
  p50SpeedupAvsB: number | null;
  costRatioAvsB: number | null;
}

export interface HeadToHeadSummary {
  modelsCompared: number;
  leaderboard: Array<{
    rank: number;
    modelKey: string;
    label: string;
    accuracyPct: number | null;
    effectiveAccuracyPct: number;
    p50LatencyMs: number;
    avgLatencyMs: number;
    totalCostUsd: number;
    avgCostPerTaskUsd: number;
    p50CostPerTaskUsd: number;
    costPerPassedTaskUsd: number | null;
    badges: string[];
  }>;
  pairwise: HeadToHeadPairwise[];
}

export interface RoutingAuditSummary {
  total: number;
  exactMatches: number;
  initialExactMatches: number;
  exactMatchPct: number;
  underRouted: number;
  underRoutedPct: number;
  overRouted: number;
  avgDecisionMs: number;
  p50DecisionMs: number;
  p95DecisionMs: number;
  sourceCounts: Record<string, number>;
  confusionMatrix: Record<BaseTier, Record<string, number>>;
  classifierLastError?: string;
}

export interface BenchmarkFailureSample {
  kind: "infra" | "task";
  arm: string;
  taskId: string;
  band: BaseTier;
  model: string;
  routedTier?: string;
  attempts?: number;
  error?: string;
  actualSnippet?: string;
  expectedHint: string;
}

export interface ArmTaskRecord {
  taskId: string;
  band: BaseTier;
  passed: boolean;
  attempts?: number;
  failovers?: number;
  error?: string;
  actualSnippet?: string;
  latencyMs: number;
  upstreamMs: number;
  retryOverheadMs: number;
  costUsd: number;
  pricingSource?: PricingSource;
  tokens: {
    input: number;
    cachedInput: number;
    output: number;
    thinking: number;
  };
  tier: string;
  initialTier?: string;
  model: string;
  initialModel?: string;
  selfHandled: boolean;
  escalated: boolean;
  expectedHint: string;
  decisionMs: number;
  decisionSource: string;
  initialSource?: string;
  minRequiredTier: BaseTier;
  idealTier: BaseTier;
}

export interface BenchmarkSuiteReport {
  runId: string;
  timestamp: string;
  preset: BenchmarkPreset;
  mode: BenchmarkEvalMode;
  profile: string;
  useClassifier: boolean;
  taskCount: number;
  elapsedMs: number;
  cancelled: boolean;
  infraAbort?: boolean;
  abortedReason?: string;
  runMeta?: {
    concurrency: number;
    parallelModels?: boolean;
    parallelLanes?: number;
    classifierProvider: string;
    classifierTimeoutMs: number;
    tierModels: Record<BaseTier, string>;
    warnings: string[];
  };
  preflight?: PreflightSummary;
  routingAudit?: RoutingAuditSummary;
  arms: {
    decisionRouter?: BenchmarkArmSummary;
    lightOnly?: BenchmarkArmSummary;
    mediumOnly?: BenchmarkArmSummary;
    smartOnly?: BenchmarkArmSummary;
    models?: BenchmarkArmSummary[];
  };
  comparisons?: {
    valid: boolean;
    note?: string;
    matchedTasksVsLight?: number;
    matchedTasksVsMedium?: number;
    matchedTasksVsSmart?: number;
    accuracyDeltaVsLightPct?: number | null;
    accuracyDeltaVsMediumPct?: number | null;
    accuracyRetentionVsSmartPct?: number | null;
    speedupVsMedium?: number | null;
    speedupVsSmart?: number | null;
    costSavingsVsMediumPct?: number | null;
    costSavingsVsSmartPct?: number | null;
    vsLight?: ArmPairComparison;
    vsMedium?: ArmPairComparison;
    vsSmart?: ArmPairComparison;
  };
  theoreticalRouter?: TheoreticalRouterSummary;
  headToHead?: HeadToHeadSummary;
  taskRecords?: Record<string, ArmTaskRecord[]>;
  failures: BenchmarkFailureSample[];
}

function inferDomain(id: string): BenchmarkDomain {
  if (id === "triv-02" || id === "triv-04" || id === "std-04") return "json";
  if (id === "triv-05" || id === "std-01" || id === "std-05" || id === "cpx-01" || id === "cpx-04") {
    return "code";
  }
  if (id === "std-02") return "sql";
  if (id.startsWith("triv")) return "factual";
  if (id.startsWith("std")) return "math";
  if (id.startsWith("cpx")) return "math";
  return "frontier";
}

const CALIBRATION_BENCH_TASKS: BenchmarkTask[] = CALIBRATION_PROBES.map((p) => ({
  id: p.id,
  domain: inferDomain(p.id),
  band: p.band,
  minRequiredTier: p.band,
  idealTier: p.band,
  prompt: p.prompt,
  ...(p.responseFormat ? { responseFormat: p.responseFormat } : {}),
  expectedHint: p.expectedHint,
  grade: p.grade,
}));

const EXTRA_BENCHMARK_TASKS: BenchmarkTask[] = [
  {
    id: "triv-06",
    domain: "factual",
    band: "trivial",
    minRequiredTier: "trivial",
    idealTier: "trivial",
    prompt: "What HTTP status code means 'No Content'? Reply with only the 3-digit integer.",
    expectedHint: "204",
    grade: (text) => extractFinalInteger(text) === 204,
  },
  {
    id: "triv-07",
    domain: "json",
    band: "trivial",
    minRequiredTier: "trivial",
    idealTier: "trivial",
    prompt:
      'Extract host and port from "https://router.local:4000/v1" as JSON matching {"host": string, "port": number}. Return ONLY valid JSON.',
    responseFormat: { type: "json_object" },
    expectedHint: '{"host":"router.local","port":4000}',
    grade: (text) => {
      const val = parseJsonValue(text);
      if (!val || typeof val !== "object" || Array.isArray(val)) return false;
      const rec = val as Record<string, unknown>;
      return (
        Object.keys(rec).length === 2 &&
        rec.host === "router.local" &&
        rec.port === 4000
      );
    },
  },
  {
    id: "triv-08",
    domain: "code",
    band: "trivial",
    minRequiredTier: "trivial",
    idealTier: "trivial",
    prompt:
      "In JavaScript, what does Array.from({ length: 5 }, (_, i) => i * 2).reduce((a, b) => a + b, 0) evaluate to? Reply with only the integer.",
    expectedHint: "20",
    grade: (text) => extractFinalInteger(text) === 20,
  },
  {
    id: "std-06",
    domain: "sql",
    band: "standard",
    minRequiredTier: "standard",
    idealTier: "standard",
    prompt:
      "Given table jobs(id, status, ms) with rows (1,'ok',120), (2,'err',80), (3,'ok',180), (4,'ok',300), (5,'err',50): what integer does SELECT CAST(AVG(ms) AS INT) FROM jobs WHERE status = 'ok'; return? Reply with only the integer.",
    expectedHint: "200",
    grade: (text) => extractFinalInteger(text) === 200,
  },
  {
    id: "std-07",
    domain: "code",
    band: "standard",
    minRequiredTier: "standard",
    idealTier: "standard",
    prompt:
      "What integer does this Python code print? Reply with only the integer.\nd = {'a': 1, 'b': 2}\nres = 0\nfor k in ['a', 'c', 'b']:\n    res += d.setdefault(k, 5) * (1 if k == 'b' else 2)\nprint(res)",
    expectedHint: "14",
    grade: (text) => extractFinalInteger(text) === 14,
  },
  {
    id: "std-08",
    domain: "json",
    band: "standard",
    minRequiredTier: "standard",
    idealTier: "standard",
    prompt:
      'Deduplicate [4, 2, 7, 2, 9, 4] preserving first-seen order and return ONLY valid JSON matching {"unique": number[], "max": number}. No markdown.',
    responseFormat: { type: "json_object" },
    expectedHint: '{"unique":[4,2,7,9],"max":9}',
    grade: (text) => {
      const val = parseJsonValue(text);
      if (!val || typeof val !== "object" || Array.isArray(val)) return false;
      const rec = val as Record<string, unknown>;
      return (
        Array.isArray(rec.unique) &&
        rec.unique.length === 4 &&
        rec.unique[0] === 4 &&
        rec.unique[1] === 2 &&
        rec.unique[2] === 7 &&
        rec.unique[3] === 9 &&
        rec.max === 9
      );
    },
  },
  {
    id: "cpx-06",
    domain: "systems",
    band: "complex",
    minRequiredTier: "complex",
    idealTier: "complex",
    prompt:
      "A token bucket starts full with capacity 10 and refills continuously at 2 tokens/sec (capped at 10). Requests arrive at t=0s (needs 6), t=1s (needs 5), t=3s (needs 7), t=5s (needs 6). A request succeeds iff tokens >= needed, consuming that amount; failed requests consume 0. What is the sum of timestamps t of all requests that succeed? Reply with only the integer.",
    expectedHint: "6",
    grade: (text) => extractFinalInteger(text) === 6,
  },
  {
    id: "cpx-07",
    domain: "math",
    band: "complex",
    minRequiredTier: "complex",
    idealTier: "complex",
    prompt:
      "Compute the determinant of the 3x3 matrix [[2, 1, 3], [0, 4, -1], [5, 2, 2]]. Reply with only the integer.",
    expectedHint: "-45",
    grade: (text) => extractFinalInteger(text) === -45,
  },
  {
    id: "cpx-08",
    domain: "code",
    band: "complex",
    minRequiredTier: "complex",
    idealTier: "complex",
    prompt:
      "How many inversions (pairs (i, j) with i < j and a[i] > a[j]) exist in a = [7, 2, 6, 4, 1, 5, 3]? Reply with only the integer.",
    expectedHint: "14",
    grade: (text) => extractFinalInteger(text) === 14,
  },
  {
    id: "frn-06",
    domain: "logic",
    band: "frontier",
    minRequiredTier: "frontier",
    idealTier: "frontier",
    prompt:
      "How many integers n in 1..200 are divisible by NONE of 2, 3, or 5 AND satisfy n ≡ 1 (mod 7)? Reply with only the integer.",
    expectedHint: "8",
    grade: (text) => extractFinalInteger(text) === 8,
  },
  {
    id: "frn-07",
    domain: "math",
    band: "frontier",
    minRequiredTier: "frontier",
    idealTier: "frontier",
    prompt:
      "A sequence satisfies a_0 = 1, a_1 = 3, and a_n = 4*a_{n-1} - 3*a_{n-2} + 2^n for n >= 2. Compute a_6 mod 1000. Reply with only the integer.",
    expectedHint: "933",
    grade: (text) => extractFinalInteger(text) === 933,
  },
  {
    id: "frn-08",
    domain: "frontier",
    band: "frontier",
    minRequiredTier: "frontier",
    idealTier: "frontier",
    prompt:
      "How many distinct shortest lattice paths go from (0, 0) to (4, 4) moving only +1 right or +1 up at each step WITHOUT passing through (2, 2) OR (3, 1)? Reply with only the integer.",
    expectedHint: "18",
    grade: (text) => extractFinalInteger(text) === 18,
  },
];

export const BENCHMARK_TASKS: BenchmarkTask[] = [
  ...CALIBRATION_BENCH_TASKS,
  ...EXTRA_BENCHMARK_TASKS,
];

/**
 * 8 genuinely harder complex/frontier tasks (4 complex + 4 frontier) used by the
 * `hard` preset to differentiate strong reasoning/frontier models from fast light tiers.
 */
export const HARD_BENCHMARK_TASKS: BenchmarkTask[] = [
  {
    id: "hcpx-01",
    domain: "code",
    band: "complex",
    minRequiredTier: "complex",
    idealTier: "complex",
    prompt:
      "Evaluate this Python snippet exactly:\n```python\ndef make(n, acc=[]):\n    fns = [lambda x, k=i: x * k + i for i in range(n)]\n    acc.append(fns[1](3))\n    return sum(acc)\na = make(4)\nb = make(3)\nprint(a + b)\n```\nReply with only the printed integer.",
    expectedHint: "17",
    grade: (text) => extractFinalInteger(text) === 17,
  },
  {
    id: "hcpx-02",
    domain: "sql",
    band: "complex",
    minRequiredTier: "complex",
    idealTier: "complex",
    prompt:
      "Table `emp(id, dept, sal)` has rows: (1,'A',100), (2,'A',200), (3,'B',150), (4,NULL,300), (5,'C',250). Table `bonus(dept, amt)` has rows: ('A',50), ('B',NULL), ('D',40). Compute the exact result of:\nSELECT COALESCE(SUM(e.sal), 0) FROM emp e LEFT JOIN bonus b ON e.dept = b.dept AND b.amt > 30 WHERE b.dept IS NULL;\nReply with only the integer.",
    expectedHint: "700",
    grade: (text) => extractFinalInteger(text) === 700,
  },
  {
    id: "hcpx-03",
    domain: "systems",
    band: "complex",
    minRequiredTier: "complex",
    idealTier: "complex",
    prompt:
      "A capacity-3 LFU cache (evicting least frequently used; ties broken by least recently used) starts empty and processes keys in order: [1, 2, 3, 1, 2, 4, 3, 5, 2, 6]. Each key access increments frequency by 1 if present, or inserts with frequency 1 after eviction if full. What is the sum of the 3 keys remaining in the cache at the end? Reply with only the integer.",
    expectedHint: "9",
    grade: (text) => extractFinalInteger(text) === 9,
  },
  {
    id: "hcpx-04",
    domain: "math",
    band: "complex",
    minRequiredTier: "complex",
    idealTier: "complex",
    prompt:
      "Find the smallest positive integer x satisfying x ≡ 3 (mod 7), x ≡ 5 (mod 11), and x ≡ 4 (mod 13). Reply with only the integer.",
    expectedHint: "654",
    grade: (text) => extractFinalInteger(text) === 654,
  },
  {
    id: "hfrn-01",
    domain: "frontier",
    band: "frontier",
    minRequiredTier: "frontier",
    idealTier: "frontier",
    prompt:
      "How many permutations (p_1, p_2, p_3, p_4, p_5, p_6) of {1, 2, 3, 4, 5, 6} satisfy BOTH p_i != i for every i in 1..6 AND p_i != i + 1 for every i in 1..5? Reply with only the integer.",
    expectedHint: "96",
    grade: (text) => extractFinalInteger(text) === 96,
  },
  {
    id: "hfrn-02",
    domain: "frontier",
    band: "frontier",
    minRequiredTier: "frontier",
    idealTier: "frontier",
    prompt:
      "Directed weighted edges on vertices 1..6: 1->2(10), 1->3(4), 2->4(8), 2->5(14), 3->2(6), 3->5(8), 4->6(12), 4->5(4), 5->4(6), 5->6(20). You may apply a coupon at most once along your path from 1 to 6 to halve the weight of ONE edge you traverse. What is the minimum total path cost from 1 to 6? Reply with only the integer.",
    expectedHint: "22",
    grade: (text) => extractFinalInteger(text) === 22,
  },
  {
    id: "hfrn-03",
    domain: "frontier",
    band: "frontier",
    minRequiredTier: "frontier",
    idealTier: "frontier",
    prompt:
      "Compute the exact last 3 digits (value modulo 1000) of 7^(7^7). Reply with only the integer.",
    expectedHint: "343",
    grade: (text) => extractFinalInteger(text) === 343,
  },
  {
    id: "hfrn-04",
    domain: "frontier",
    band: "frontier",
    minRequiredTier: "frontier",
    idealTier: "frontier",
    prompt:
      "Three piles have sizes 9, 13, and 17. On each turn a player chooses one pile and removes k in {1, 3, 4} stones; the player who cannot move loses. For the first player, consider every distinct winning opening move (pileIndex, k) that leaves a losing position for the second player. What is the sum of k across all such winning opening moves? Reply with only the integer.",
    expectedHint: "11",
    grade: (text) => extractFinalInteger(text) === 11,
  },
];

const BANDS: BaseTier[] = ["trivial", "standard", "complex", "frontier"];

/**
 * Selects a stratified round-robin subset of benchmark tasks across all 4 difficulty bands
 * so quota exhaustion cannot selectively drop only the hardest bands:
 * - `fast`: 8 tasks (2 per band)
 * - `balanced`: 16 tasks (4 per band)
 * - `complete`: all 32 tasks (8 per band)
 * - `hard`: 16 tasks (4 trivial + 4 standard + 4 hard complex + 4 hard frontier)
 */
export function selectBenchmarkTasks(preset: BenchmarkPreset): BenchmarkTask[] {
  if (preset === "hard") {
    const byBand = [
      BENCHMARK_TASKS.filter((t) => t.band === "trivial").slice(0, 4),
      BENCHMARK_TASKS.filter((t) => t.band === "standard").slice(0, 4),
      HARD_BENCHMARK_TASKS.filter((t) => t.band === "complex").slice(0, 4),
      HARD_BENCHMARK_TASKS.filter((t) => t.band === "frontier").slice(0, 4),
    ];
    const out: BenchmarkTask[] = [];
    for (let i = 0; i < 4; i++) {
      for (const group of byBand) {
        if (group[i]) out.push(group[i]);
      }
    }
    return out;
  }
  const perBand = preset === "fast" ? 2 : preset === "balanced" ? 4 : 8;
  const byBand = BANDS.map((band) =>
    BENCHMARK_TASKS.filter((t) => t.band === band).slice(0, perBand),
  );
  const out: BenchmarkTask[] = [];
  for (let i = 0; i < perBand; i++) {
    for (const group of byBand) {
      if (group[i]) out.push(group[i]);
    }
  }
  return out;
}

function percentile(values: number[], pct: number, decimals = 1): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  if (pct === 50) {
    const mid = Math.floor(sorted.length / 2);
    const val =
      sorted.length % 2 === 1
        ? sorted[mid]
        : (sorted[mid - 1] + sorted[mid]) / 2;
    return Number(val.toFixed(decimals));
  }
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1),
  );
  return Number(sorted[idx].toFixed(decimals));
}

/**
 * Parses `provider/model` or `provider/model@THINKING` into a `CandidateRef`.
 */
export function parseCandidateKey(raw: string): CandidateRef | null {
  const trimmed = raw.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) return null;
  const provider = trimmed.slice(0, slash).trim();
  const rest = trimmed.slice(slash + 1).trim();
  const at = rest.lastIndexOf("@");
  if (at > 0) {
    const lvl = rest.slice(at + 1).toUpperCase();
    if (
      lvl === "MINIMAL" ||
      lvl === "LOW" ||
      lvl === "MEDIUM" ||
      lvl === "HIGH" ||
      lvl === "XHIGH"
    ) {
      return {
        provider,
        model: rest.slice(0, at),
        thinkingLevel: lvl,
      };
    }
  }
  return { provider, model: rest };
}

/**
 * Resolves deduplicated candidate models for `model-compare` head-to-head benchmarking.
 * Uses `explicitModels` when provided; otherwise collects unique tier candidates followed by
 * configured provider models.
 */
export function resolveCompareModels(
  config: RouterConfig,
  explicitModels?: CandidateRef[],
): CandidateRef[] {
  const seen = new Set<string>();
  const out: CandidateRef[] = [];
  const pushUnique = (cand: CandidateRef | undefined) => {
    if (!cand || !config.providers[cand.provider]) return;
    const key = formatCandidateKey(cand);
    if (seen.has(key)) return;
    seen.add(key);
    out.push(cand);
  };

  if (explicitModels && explicitModels.length > 0) {
    for (const cand of explicitModels) pushUnique(cand);
    return out;
  }

  for (const band of BANDS) {
    for (const cand of config.tiers[band]) {
      pushUnique(cand);
    }
  }
  for (const [providerId, pCfg] of Object.entries(config.providers)) {
    for (const modelId of Object.keys(pCfg.models)) {
      pushUnique({ provider: providerId, model: modelId });
    }
  }
  return out;
}

function effectiveRank(tier: RoutingTier): number {
  if (tier === "specialist") return 3;
  return tierRank(tier);
}

function buildCanonicalBenchmarkReq(
  task: BenchmarkTask,
  modelName: string,
): CanonicalRequest {
  return parseOpenAIRequest(
    {
      model: modelName,
      messages: [{ role: "user", content: task.prompt }],
      temperature: 0,
      max_tokens:
        task.band === "complex" || task.band === "frontier" ? 4096 : 2048,
      ...(task.responseFormat ? { response_format: task.responseFormat } : {}),
    },
    { "x-router-session": `bench-suite-${task.id}-${modelName}` },
  );
}

async function readResultTextAndUsage(
  result: UpstreamResult,
  signal?: AbortSignal,
): Promise<{ text: string; usage: TokenUsage }> {
  if (result.kind === "response") {
    const text = result.response.content
      .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join("\n");
    return {
      text,
      usage: result.response.usage ?? { inputTokens: 0, outputTokens: 0 },
    };
  }
  const chunks: string[] = [];
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let thinkingTokens = 0;
  for await (const ev of result.stream) {
    if (signal?.aborted) break;
    if (ev.type === "error") {
      throw new UpstreamError({
        status: 502,
        retryable: true,
        provider: "benchmark",
        model: "stream",
        message: ev.message || "Upstream stream error",
      });
    } else if (ev.type === "text_delta") {
      chunks.push(ev.text);
    } else if (ev.type === "message_start") {
      if (ev.inputTokens) inputTokens = ev.inputTokens;
      if (ev.cachedInputTokens) cachedInputTokens = ev.cachedInputTokens;
    } else if (ev.type === "message_delta" && ev.usage) {
      if (ev.usage.inputTokens) inputTokens = ev.usage.inputTokens;
      if (ev.usage.outputTokens) outputTokens = ev.usage.outputTokens;
      if (ev.usage.cachedInputTokens !== undefined) {
        cachedInputTokens = ev.usage.cachedInputTokens;
      }
      if (ev.usage.thinkingTokens !== undefined) {
        thinkingTokens = ev.usage.thinkingTokens;
      }
    }
  }
  return {
    text: chunks.join(""),
    usage: {
      inputTokens,
      outputTokens,
      cachedInputTokens,
      ...(thinkingTokens > 0 ? { thinkingTokens } : {}),
    },
  };
}

function isPermanentQuotaOrAuthError(message: string | undefined): boolean {
  if (!message) return false;
  return /token quota is not enough|insufficient[_\s-]?quota|quota exceeded|invalid token|invalid api key|authentication failed|account.*suspended/i.test(
    message,
  );
}

function shouldRetryBenchmarkError(err: unknown, attempt: number): boolean {
  if (isAbortError(err)) return false;
  if (isRetryableError(err)) return true;
  if (err instanceof UpstreamError && (err.status === 400 || err.status === 422)) {
    return false;
  }
  return attempt === 0;
}

function compareArmsOnMatchedTasks(
  drRecords: ArmTaskRecord[],
  baseRecords: ArmTaskRecord[],
  baselineArm: string,
  baselineLabel: string,
): ArmPairComparison {
  const baseValidByTask = new Map<string, ArmTaskRecord>();
  for (const r of baseRecords) {
    if (!r.error) {
      baseValidByTask.set(r.taskId, r);
    }
  }
  const matchedDr: ArmTaskRecord[] = [];
  const matchedBase: ArmTaskRecord[] = [];
  const matchedBands: Record<BaseTier, number> = {
    trivial: 0,
    standard: 0,
    complex: 0,
    frontier: 0,
  };
  let routerWins = 0;
  let baselineWins = 0;
  for (const r of drRecords) {
    if (!r.error) {
      const b = baseValidByTask.get(r.taskId);
      if (b) {
        matchedDr.push(r);
        matchedBase.push(b);
        matchedBands[r.band] += 1;
        if (r.passed && !b.passed) routerWins += 1;
        else if (!r.passed && b.passed) baselineWins += 1;
      }
    }
  }
  const count = matchedDr.length;
  if (count === 0) {
    return {
      baselineArm,
      baselineLabel,
      matchedTasks: 0,
      matchedBands,
      routerAccPct: null,
      baselineAccPct: null,
      accuracyDeltaPct: null,
      accuracyRetentionPct: null,
      routerWins: 0,
      baselineWins: 0,
      avgSpeedup: null,
      p50Speedup: null,
      costSavingsPct: null,
      routerMatchedCostUsd: 0,
      baselineMatchedCostUsd: 0,
    };
  }
  const drPassed = matchedDr.filter((r) => r.passed).length;
  const basePassed = matchedBase.filter((r) => r.passed).length;
  const drAvgLat = matchedDr.reduce((a, r) => a + r.latencyMs, 0) / count;
  const baseAvgLat = matchedBase.reduce((a, r) => a + r.latencyMs, 0) / count;
  const drP50Lat = percentile(
    matchedDr.map((r) => r.latencyMs),
    50,
  );
  const baseP50Lat = percentile(
    matchedBase.map((r) => r.latencyMs),
    50,
  );
  const drCost = matchedDr.reduce((a, r) => a + r.costUsd, 0);
  const baseCost = matchedBase.reduce((a, r) => a + r.costUsd, 0);
  return {
    baselineArm,
    baselineLabel,
    matchedTasks: count,
    matchedBands,
    routerAccPct: Number(((drPassed / count) * 100).toFixed(1)),
    baselineAccPct: Number(((basePassed / count) * 100).toFixed(1)),
    accuracyDeltaPct: Number((((drPassed - basePassed) / count) * 100).toFixed(1)),
    accuracyRetentionPct:
      basePassed > 0 ? Number(((drPassed / basePassed) * 100).toFixed(1)) : null,
    routerWins,
    baselineWins,
    avgSpeedup: drAvgLat > 0 ? Number((baseAvgLat / drAvgLat).toFixed(2)) : null,
    p50Speedup: drP50Lat > 0 ? Number((baseP50Lat / drP50Lat).toFixed(2)) : null,
    costSavingsPct:
      baseCost > 0
        ? Number((((baseCost - drCost) / baseCost) * 100).toFixed(1))
        : null,
    routerMatchedCostUsd: Number(drCost.toFixed(6)),
    baselineMatchedCostUsd: Number(baseCost.toFixed(6)),
  };
}

function summarizeArm(
  arm: BenchmarkArmSummary["arm"],
  label: string,
  records: ArmTaskRecord[],
  modelKey?: string,
): BenchmarkArmSummary {
  const bandAccum: Record<
    BaseTier,
    {
      passed: number;
      total: number;
      valid: number;
      infraErrors: number;
      taskFailures: number;
      latencies: number[];
      costs: number[];
      totalCostUsd: number;
    }
  > = {
    trivial: { passed: 0, total: 0, valid: 0, infraErrors: 0, taskFailures: 0, latencies: [], costs: [], totalCostUsd: 0 },
    standard: { passed: 0, total: 0, valid: 0, infraErrors: 0, taskFailures: 0, latencies: [], costs: [], totalCostUsd: 0 },
    complex: { passed: 0, total: 0, valid: 0, infraErrors: 0, taskFailures: 0, latencies: [], costs: [], totalCostUsd: 0 },
    frontier: { passed: 0, total: 0, valid: 0, infraErrors: 0, taskFailures: 0, latencies: [], costs: [], totalCostUsd: 0 },
  };
  const modelAccum = new Map<
    string,
    {
      tasks: number;
      validTasks: number;
      passed: number;
      infraErrors: number;
      latencies: number[];
      costs: number[];
      totalCostUsd: number;
      failovers: number;
      tokens: { input: number; cachedInput: number; output: number; thinking: number };
    }
  >();

  const tierCounts: Record<string, number> = {};
  const pricingSources: Record<string, number> = {};
  const validLatencies: number[] = [];
  const allLatencies: number[] = [];
  const validCosts: number[] = [];
  const allCosts: number[] = [];
  let passed = 0;
  let infraErrors = 0;
  let taskFailures = 0;
  let validTasks = 0;
  let estimatedCostUsd = 0;
  let pricingFallbackCount = 0;
  let selfHandledCount = 0;
  let escalatedCount = 0;
  let retries = 0;
  let failovers = 0;
  let decisionLatSum = 0;
  let upstreamLatSum = 0;
  let retryOverheadSum = 0;
  const tokens = { input: 0, cachedInput: 0, output: 0, thinking: 0 };

  for (const r of records) {
    const ba = bandAccum[r.band];
    ba.total += 1;
    allLatencies.push(r.latencyMs);
    allCosts.push(r.costUsd);
    ba.totalCostUsd += r.costUsd;
    retries += Math.max(0, (r.attempts ?? 1) - 1);
    failovers += r.failovers ?? 0;

    let ma = modelAccum.get(r.model);
    if (!ma) {
      ma = {
        tasks: 0,
        validTasks: 0,
        passed: 0,
        infraErrors: 0,
        latencies: [],
        costs: [],
        totalCostUsd: 0,
        failovers: 0,
        tokens: { input: 0, cachedInput: 0, output: 0, thinking: 0 },
      };
      modelAccum.set(r.model, ma);
    }
    ma.tasks += 1;
    ma.totalCostUsd += r.costUsd;
    ma.failovers += r.failovers ?? 0;
    ma.tokens.input += r.tokens.input;
    ma.tokens.cachedInput += r.tokens.cachedInput;
    ma.tokens.output += r.tokens.output;
    ma.tokens.thinking += r.tokens.thinking;

    tokens.input += r.tokens.input;
    tokens.cachedInput += r.tokens.cachedInput;
    tokens.output += r.tokens.output;
    tokens.thinking += r.tokens.thinking;

    if (r.pricingSource) {
      pricingSources[r.pricingSource] = (pricingSources[r.pricingSource] ?? 0) + 1;
      if (r.pricingSource === "fallback_default") pricingFallbackCount += 1;
    }

    if (r.error) {
      infraErrors += 1;
      ba.infraErrors += 1;
      ma.infraErrors += 1;
    } else {
      validTasks += 1;
      ba.valid += 1;
      ma.validTasks += 1;
      validLatencies.push(r.latencyMs);
      validCosts.push(r.costUsd);
      ba.latencies.push(r.latencyMs);
      ba.costs.push(r.costUsd);
      ma.latencies.push(r.latencyMs);
      ma.costs.push(r.costUsd);
      decisionLatSum += r.decisionMs;
      upstreamLatSum += r.upstreamMs;
      retryOverheadSum += r.retryOverheadMs;
      if (r.passed) {
        passed += 1;
        ba.passed += 1;
        ma.passed += 1;
      } else {
        taskFailures += 1;
        ba.taskFailures += 1;
      }
    }
    if (r.selfHandled) selfHandledCount += 1;
    if (r.escalated) escalatedCount += 1;
    estimatedCostUsd += r.costUsd;
    tierCounts[r.tier] = (tierCounts[r.tier] ?? 0) + 1;
  }

  const completed = records.length;
  const latPool = validTasks > 0 ? validLatencies : allLatencies;
  const costPool = validTasks > 0 ? validCosts : allCosts;
  const avgLatencyMs =
    latPool.length > 0
      ? Number((latPool.reduce((a, b) => a + b, 0) / latPool.length).toFixed(1))
      : 0;
  const maxLatencyMs =
    latPool.length > 0 ? Number(Math.max(...latPool).toFixed(1)) : 0;
  const avgCostPerTaskUsd =
    completed > 0 ? Number((estimatedCostUsd / completed).toFixed(6)) : 0;
  const denom = Math.max(1, validTasks);

  const byBand = {} as Record<BaseTier, BenchmarkBandSummary>;
  for (const band of BANDS) {
    const ba = bandAccum[band];
    const bLat = ba.latencies;
    const bCost = ba.costs;
    byBand[band] = {
      passed: ba.passed,
      total: ba.total,
      valid: ba.valid,
      infraErrors: ba.infraErrors,
      taskFailures: ba.taskFailures,
      accuracyPct:
        ba.valid > 0 ? Number(((ba.passed / ba.valid) * 100).toFixed(1)) : null,
      effectiveAccuracyPct:
        ba.total > 0 ? Number(((ba.passed / ba.total) * 100).toFixed(1)) : 0,
      avgLatencyMs:
        bLat.length > 0
          ? Number((bLat.reduce((a, b) => a + b, 0) / bLat.length).toFixed(1))
          : 0,
      p50LatencyMs: percentile(bLat, 50),
      p95LatencyMs: percentile(bLat, 95),
      totalCostUsd: Number(ba.totalCostUsd.toFixed(6)),
      avgCostUsd:
        ba.total > 0 ? Number((ba.totalCostUsd / ba.total).toFixed(6)) : 0,
      p50CostUsd: percentile(bCost, 50, 6),
    };
  }

  const byModel: Record<string, ModelArmBreakdown> = {};
  for (const [mKey, ma] of modelAccum.entries()) {
    byModel[mKey] = {
      model: mKey,
      tasks: ma.tasks,
      validTasks: ma.validTasks,
      passed: ma.passed,
      infraErrors: ma.infraErrors,
      accuracyPct:
        ma.validTasks > 0
          ? Number(((ma.passed / ma.validTasks) * 100).toFixed(1))
          : null,
      avgLatencyMs:
        ma.latencies.length > 0
          ? Number(
              (ma.latencies.reduce((a, b) => a + b, 0) / ma.latencies.length).toFixed(
                1,
              ),
            )
          : 0,
      p50LatencyMs: percentile(ma.latencies, 50),
      totalCostUsd: Number(ma.totalCostUsd.toFixed(6)),
      p50CostUsd: percentile(ma.costs, 50, 6),
      failovers: ma.failovers,
      tokens: ma.tokens,
    };
  }

  return {
    arm,
    label,
    ...(modelKey ? { modelKey } : {}),
    total: completed,
    completed,
    validTasks,
    passed,
    infraErrors,
    taskFailures,
    errors: infraErrors,
    retries,
    failovers,
    accuracyPct:
      validTasks > 0 ? Number(((passed / validTasks) * 100).toFixed(1)) : null,
    effectiveAccuracyPct:
      completed > 0 ? Number(((passed / completed) * 100).toFixed(1)) : 0,
    avgLatencyMs,
    p50LatencyMs: percentile(latPool, 50),
    p95LatencyMs: percentile(latPool, 95),
    maxLatencyMs,
    estimatedCostUsd: Number(estimatedCostUsd.toFixed(6)),
    avgCostPerTaskUsd,
    p50CostPerTaskUsd: percentile(costPool, 50, 6),
    costPerPassedTaskUsd:
      passed > 0 ? Number((estimatedCostUsd / passed).toFixed(6)) : null,
    pricingFallbackCount,
    pricingSources,
    tokens,
    latencyBreakdownMs: {
      decisionAvgMs: validTasks > 0 ? Number((decisionLatSum / denom).toFixed(1)) : 0,
      upstreamAvgMs: validTasks > 0 ? Number((upstreamLatSum / denom).toFixed(1)) : 0,
      retryOverheadAvgMs:
        validTasks > 0 ? Number((retryOverheadSum / denom).toFixed(1)) : 0,
    },
    selfHandledCount,
    escalatedCount,
    tierCounts,
    byModel,
    byBand,
  };
}

function summarizeRoutingAudit(
  records: ArmTaskRecord[],
  classifierLastError?: string,
): RoutingAuditSummary {
  let exactMatches = 0;
  let initialExactMatches = 0;
  let underRouted = 0;
  let overRouted = 0;
  const decLatencies: number[] = [];
  const sourceCounts: Record<string, number> = {};
  const confusionMatrix: Record<BaseTier, Record<string, number>> = {
    trivial: {},
    standard: {},
    complex: {},
    frontier: {},
  };

  for (const r of records) {
    const initialTier = (r.initialTier ?? r.tier) as RoutingTier;
    const finalTier = r.tier as RoutingTier;
    const actualRank = effectiveRank(initialTier);
    const minRank = effectiveRank(r.minRequiredTier);
    const idealRank = effectiveRank(r.idealTier);
    if (finalTier === r.idealTier) {
      exactMatches += 1;
    }
    if (initialTier === r.idealTier) {
      initialExactMatches += 1;
    }
    if (initialTier === "specialist") {
      if (r.idealTier === "trivial" || r.idealTier === "standard") {
        overRouted += 1;
      }
    } else if (actualRank < minRank) {
      underRouted += 1;
    } else if (actualRank > idealRank) {
      overRouted += 1;
    }
    confusionMatrix[r.idealTier][initialTier] =
      (confusionMatrix[r.idealTier][initialTier] ?? 0) + 1;
    decLatencies.push(r.decisionMs);
    const src = r.initialSource ?? r.decisionSource;
    sourceCounts[src] = (sourceCounts[src] ?? 0) + 1;
  }

  const total = records.length;
  const avgDecisionMs =
    total > 0
      ? Number((decLatencies.reduce((a, b) => a + b, 0) / total).toFixed(2))
      : 0;

  return {
    total,
    exactMatches,
    initialExactMatches,
    exactMatchPct:
      total > 0 ? Number(((initialExactMatches / total) * 100).toFixed(1)) : 0,
    underRouted,
    underRoutedPct:
      total > 0 ? Number(((underRouted / total) * 100).toFixed(1)) : 0,
    overRouted,
    avgDecisionMs,
    p50DecisionMs: percentile(decLatencies, 50, 2),
    p95DecisionMs: percentile(decLatencies, 95, 2),
    sourceCounts,
    confusionMatrix,
    ...(classifierLastError ? { classifierLastError } : {}),
  };
}

function buildTheoreticalRouterSummary(opts: {
  effConfig: RouterConfig;
  tasks: BenchmarkTask[];
  routerRecords: ArmTaskRecord[];
  candidateArms: Array<{ key: string; records: ArmTaskRecord[] }>;
  lightRecords?: ArmTaskRecord[];
  mediumRecords?: ArmTaskRecord[];
  smartRecords?: ArmTaskRecord[];
  geminiReferenceDecisionMs?: number;
  isRoutingOnly?: boolean;
}): TheoreticalRouterSummary {
  const {
    effConfig,
    tasks,
    routerRecords,
    candidateArms,
    lightRecords,
    mediumRecords,
    smartRecords,
    geminiReferenceDecisionMs,
    isRoutingOnly,
  } = opts;

  // 1. Classifier decision overhead & Gemini API latency projection
  const clfProv = effConfig.decisionModel.provider;
  const clfModel = effConfig.decisionModel.models[0]?.id ?? clfProv;
  const endpointKind = classifyDecisionEndpointKind(
    clfProv,
    effConfig.decisionModel.baseUrl,
  );
  let classifiedCalls = 0;
  let heuristicFallbacks = 0;
  const decLatencies: number[] = [];
  const classifiedLatencies: number[] = [];
  for (const r of routerRecords) {
    decLatencies.push(r.decisionMs);
    const src = r.initialSource ?? r.decisionSource;
    if (src === "heuristic") {
      heuristicFallbacks += 1;
    } else if (isLiveClassifierSource(src)) {
      classifiedCalls += 1;
      classifiedLatencies.push(r.decisionMs);
    }
  }
  const totalDecisionMs = Number(
    decLatencies.reduce((a, b) => a + b, 0).toFixed(1),
  );
  const avgDec =
    decLatencies.length > 0
      ? Number((totalDecisionMs / decLatencies.length).toFixed(2))
      : 0;
  const p95Dec = percentile(decLatencies, 95, 2);
  const classifiedAvgMs =
    classifiedLatencies.length > 0
      ? Number(
          (
            classifiedLatencies.reduce((a, b) => a + b, 0) /
            classifiedLatencies.length
          ).toFixed(2),
        )
      : undefined;
  const classifiedP50Ms =
    classifiedLatencies.length > 0
      ? percentile(classifiedLatencies, 50, 2)
      : undefined;
  const classifiedP95Ms =
    classifiedLatencies.length > 0
      ? percentile(classifiedLatencies, 95, 2)
      : undefined;
  const classifiedMinMs =
    classifiedLatencies.length > 0
      ? Number(Math.min(...classifiedLatencies).toFixed(2))
      : undefined;
  const classifiedMaxMs =
    classifiedLatencies.length > 0
      ? Number(Math.max(...classifiedLatencies).toFixed(2))
      : undefined;

  const validRouter = !isRoutingOnly
    ? routerRecords.filter((r) => !r.error)
    : [];
  const decisionLatencySharePct = (() => {
    if (validRouter.length === 0) return undefined;
    const totalValidLat = validRouter.reduce((s, r) => s + r.latencyMs, 0);
    const sumValidDec = validRouter.reduce((s, r) => s + r.decisionMs, 0);
    return totalValidLat > 0
      ? Number(((sumValidDec / totalValidLat) * 100).toFixed(1))
      : 0;
  })();

  const geminiApiProjection = computeGeminiApiProjection({
    endpointKind,
    classifiedLatenciesMs: classifiedLatencies,
    ...(validRouter.length > 0
      ? {
          routerValidRecords: validRouter.map((r) => ({
            latencyMs: r.latencyMs,
            decisionMs: r.decisionMs,
            isLiveClassifier: isLiveClassifierSource(
              r.initialSource ?? r.decisionSource,
            ),
          })),
        }
      : {}),
    referenceLatencyMs: geminiReferenceDecisionMs,
  });

  const clfPricing =
    clfProv === "heuristic"
      ? { inputPer1M: 0, outputPer1M: 0 }
      : resolveModelPricing({ ...effConfig, providers: {} }, clfProv, clfModel).pricing;
  const clfCallUsd =
    (180 / 1_000_000) * clfPricing.inputPer1M +
    (35 / 1_000_000) * clfPricing.outputPer1M;
  const decisionCostUsd = Number((classifiedCalls * clfCallUsd).toFixed(6));

  // 2. Empirical Oracle over available baseline/compared models (zero extra API calls)
  let oracle: TheoreticalRouterSummary["oracle"];
  if (candidateArms.length >= 2) {
    const byArmTask = candidateArms.map((a) => ({
      key: a.key,
      map: new Map(a.records.filter((r) => !r.error).map((r) => [r.taskId, r])),
    }));

    const oracleLatencies: number[] = [];
    const oracleCosts: number[] = [];
    let oraclePassed = 0;
    let oracleEvaluated = 0;
    const modelMix: Record<string, number> = {};
    const bandAcc = new Map<
      BaseTier,
      { passed: number; total: number; lat: number[]; cost: number[]; totalCost: number }
    >();
    for (const b of BANDS) {
      bandAcc.set(b, { passed: 0, total: 0, lat: [], cost: [], totalCost: 0 });
    }

    for (const t of tasks) {
      const candidates: Array<{ key: string; rec: ArmTaskRecord }> = [];
      for (const arm of byArmTask) {
        const rec = arm.map.get(t.id);
        if (rec) candidates.push({ key: arm.key, rec });
      }
      if (candidates.length === 0) continue;
      oracleEvaluated += 1;
      const passing = candidates.filter((c) => c.rec.passed);
      const pool = passing.length > 0 ? passing : candidates;
      pool.sort((a, b) =>
        a.rec.costUsd !== b.rec.costUsd
          ? a.rec.costUsd - b.rec.costUsd
          : a.rec.latencyMs - b.rec.latencyMs,
      );
      const chosen = pool[0];
      const ba = bandAcc.get(t.band)!;
      ba.total += 1;
      ba.lat.push(chosen.rec.latencyMs);
      ba.cost.push(chosen.rec.costUsd);
      ba.totalCost += chosen.rec.costUsd;
      oracleLatencies.push(chosen.rec.latencyMs);
      oracleCosts.push(chosen.rec.costUsd);
      if (chosen.rec.passed) {
        oraclePassed += 1;
        ba.passed += 1;
      }
      modelMix[chosen.key] = (modelMix[chosen.key] ?? 0) + 1;
    }

    if (oracleEvaluated > 0) {
      const totalCost = oracleCosts.reduce((a, b) => a + b, 0);
      const avgLat = oracleLatencies.reduce((a, b) => a + b, 0) / oracleEvaluated;

      // Compute Savings Capture % vs Smart on shared tasks where Oracle, Smart, and DR all completed cleanly
      let costSavingsCapturePct: number | null | undefined;
      if (smartRecords && smartRecords.length > 0 && routerRecords.length > 0) {
        const drMap = new Map(routerRecords.filter((r) => !r.error).map((r) => [r.taskId, r]));
        const smartMap = new Map(smartRecords.filter((r) => !r.error).map((r) => [r.taskId, r]));
        let drSum = 0;
        let smartSum = 0;
        let oracleSum = 0;
        let matched = 0;
        for (const t of tasks) {
          const drR = drMap.get(t.id);
          const smR = smartMap.get(t.id);
          if (!drR || !smR) continue;
          const validPool: ArmTaskRecord[] = [];
          for (const arm of byArmTask) {
            const rec = arm.map.get(t.id);
            if (rec && rec.passed) validPool.push(rec);
          }
          const orR =
            validPool.length > 0
              ? validPool.sort((a, b) => a.costUsd - b.costUsd)[0]
              : smR;
          drSum += drR.costUsd;
          smartSum += smR.costUsd;
          oracleSum += orR.costUsd;
          matched += 1;
        }
        const possibleSavings = smartSum - oracleSum;
        if (matched > 0 && possibleSavings > 1e-9) {
          costSavingsCapturePct = Number(
            (((smartSum - drSum) / possibleSavings) * 100).toFixed(1),
          );
        } else if (matched > 0) {
          costSavingsCapturePct = null;
        }
      }

      const byBand = {} as NonNullable<TheoreticalRouterSummary["oracle"]>["byBand"];
      for (const b of BANDS) {
        const ba = bandAcc.get(b)!;
        byBand[b] = {
          passed: ba.passed,
          total: ba.total,
          p50LatencyMs: percentile(ba.lat, 50),
          p50CostUsd: percentile(ba.cost, 50, 6),
          totalCostUsd: Number(ba.totalCost.toFixed(6)),
        };
      }

      oracle = {
        evaluatedTasks: oracleEvaluated,
        passed: oraclePassed,
        accuracyPct: Number(((oraclePassed / oracleEvaluated) * 100).toFixed(1)),
        avgLatencyMs: Number(avgLat.toFixed(1)),
        p50LatencyMs: percentile(oracleLatencies, 50),
        totalCostUsd: Number(totalCost.toFixed(6)),
        avgCostPerTaskUsd: Number((totalCost / oracleEvaluated).toFixed(6)),
        p50CostPerTaskUsd: percentile(oracleCosts, 50, 6),
        modelMix,
        byBand,
        ...(costSavingsCapturePct !== undefined ? { costSavingsCapturePct } : {}),
      };
    }
  }

  // 3. Theoretical Ideal-Tier Router (ground-truth idealTier -> Light/Medium/Smart baseline, 0ms decision overhead)
  let idealTier: TheoreticalRouterSummary["idealTier"];
  if (lightRecords?.length || mediumRecords?.length || smartRecords?.length) {
    const lMap = new Map((lightRecords ?? []).filter((r) => !r.error).map((r) => [r.taskId, r]));
    const mMap = new Map((mediumRecords ?? []).filter((r) => !r.error).map((r) => [r.taskId, r]));
    const sMap = new Map((smartRecords ?? []).filter((r) => !r.error).map((r) => [r.taskId, r]));
    const idealLat: number[] = [];
    const idealCost: number[] = [];
    let idealPassed = 0;
    let evaluated = 0;

    for (const t of tasks) {
      let rec: ArmTaskRecord | undefined;
      if (t.idealTier === "trivial") rec = lMap.get(t.id) ?? mMap.get(t.id) ?? sMap.get(t.id);
      else if (t.idealTier === "standard") rec = mMap.get(t.id) ?? lMap.get(t.id) ?? sMap.get(t.id);
      else if (t.idealTier === "complex") rec = mMap.get(t.id) ?? sMap.get(t.id) ?? lMap.get(t.id);
      else rec = sMap.get(t.id) ?? mMap.get(t.id) ?? lMap.get(t.id);
      if (!rec) continue;
      evaluated += 1;
      idealLat.push(rec.latencyMs);
      idealCost.push(rec.costUsd);
      if (rec.passed) idealPassed += 1;
    }

    if (evaluated > 0) {
      const totalCost = idealCost.reduce((a, b) => a + b, 0);
      idealTier = {
        evaluatedTasks: evaluated,
        passed: idealPassed,
        accuracyPct: Number(((idealPassed / evaluated) * 100).toFixed(1)),
        avgLatencyMs: Number((idealLat.reduce((a, b) => a + b, 0) / evaluated).toFixed(1)),
        p50LatencyMs: percentile(idealLat, 50),
        totalCostUsd: Number(totalCost.toFixed(6)),
        avgCostPerTaskUsd: Number((totalCost / evaluated).toFixed(6)),
        p50CostPerTaskUsd: percentile(idealCost, 50, 6),
      };
    }
  }

  return {
    ...(oracle ? { oracle } : {}),
    ...(idealTier ? { idealTier } : {}),
    decisionOverhead: {
      classifierProvider: clfProv,
      classifierModel: clfModel,
      endpointKind,
      classifiedCalls,
      heuristicFallbacks,
      estimatedCostUsd: decisionCostUsd,
      avgDecisionMs: avgDec,
      p50DecisionMs: percentile(decLatencies, 50, 2),
      p95DecisionMs: p95Dec,
      totalDecisionMs,
      ...(classifiedAvgMs !== undefined ? { classifiedAvgMs } : {}),
      ...(classifiedP50Ms !== undefined ? { classifiedP50Ms } : {}),
      ...(classifiedP95Ms !== undefined ? { classifiedP95Ms } : {}),
      ...(classifiedMinMs !== undefined ? { classifiedMinMs } : {}),
      ...(classifiedMaxMs !== undefined ? { classifiedMaxMs } : {}),
      ...(decisionLatencySharePct !== undefined ? { decisionLatencySharePct } : {}),
      ...(geminiApiProjection ? { geminiApiProjection } : {}),
    },
  };
}

function buildHeadToHeadSummary(
  modelArms: Array<{ summary: BenchmarkArmSummary; records: ArmTaskRecord[] }>,
): HeadToHeadSummary | undefined {
  if (modelArms.length === 0) return undefined;

  const sorted = [...modelArms].sort((a, b) => {
    const effA = a.summary.effectiveAccuracyPct;
    const effB = b.summary.effectiveAccuracyPct;
    if (effB !== effA) return effB - effA;
    const accA = a.summary.accuracyPct ?? -1;
    const accB = b.summary.accuracyPct ?? -1;
    if (accB !== accA) return accB - accA;
    if (a.summary.p50LatencyMs !== b.summary.p50LatencyMs) {
      return a.summary.p50LatencyMs - b.summary.p50LatencyMs;
    }
    return a.summary.estimatedCostUsd - b.summary.estimatedCostUsd;
  });

  const validArms = sorted.filter((m) => m.summary.validTasks > 0);
  const maxAcc =
    validArms.length > 0
      ? Math.max(...validArms.map((m) => m.summary.accuracyPct ?? 0))
      : null;
  const minP50Lat =
    validArms.length > 0
      ? Math.min(...validArms.map((m) => m.summary.p50LatencyMs))
      : null;
  const minCost =
    validArms.length > 0
      ? Math.min(...validArms.map((m) => m.summary.estimatedCostUsd))
      : null;
  const costPerPassList = validArms
    .map((m) => m.summary.costPerPassedTaskUsd)
    .filter((v): v is number => v !== null);
  const minCostPerPass =
    costPerPassList.length > 0 ? Math.min(...costPerPassList) : null;

  const leaderboard = sorted.map((item, idx) => {
    const s = item.summary;
    const key = s.modelKey ?? s.label;
    const badges: string[] = [];
    if (s.validTasks > 0) {
      if (maxAcc !== null && s.accuracyPct === maxAcc) badges.push("Best Accuracy");
      if (minP50Lat !== null && s.p50LatencyMs === minP50Lat) badges.push("Fastest (p50)");
      if (minCost !== null && s.estimatedCostUsd === minCost) badges.push("Cheapest");
      if (minCostPerPass !== null && s.costPerPassedTaskUsd === minCostPerPass) {
        badges.push("Best $/Pass");
      }
    }
    return {
      rank: idx + 1,
      modelKey: key,
      label: s.label,
      accuracyPct: s.accuracyPct,
      effectiveAccuracyPct: s.effectiveAccuracyPct,
      p50LatencyMs: s.p50LatencyMs,
      avgLatencyMs: s.avgLatencyMs,
      totalCostUsd: s.estimatedCostUsd,
      avgCostPerTaskUsd: s.avgCostPerTaskUsd,
      p50CostPerTaskUsd: s.p50CostPerTaskUsd,
      costPerPassedTaskUsd: s.costPerPassedTaskUsd,
      badges,
    };
  });

  const pairwise: HeadToHeadPairwise[] = [];
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length; j++) {
      const a = sorted[i];
      const b = sorted[j];
      const bMap = new Map(b.records.filter((r) => !r.error).map((r) => [r.taskId, r]));
      const latA: number[] = [];
      const latB: number[] = [];
      let costA = 0;
      let costB = 0;
      let sharedValid = 0;
      let aWins = 0;
      let bWins = 0;
      let bothPass = 0;
      let bothFail = 0;

      for (const ra of a.records) {
        if (ra.error) continue;
        const rb = bMap.get(ra.taskId);
        if (!rb) continue;
        sharedValid += 1;
        latA.push(ra.latencyMs);
        latB.push(rb.latencyMs);
        costA += ra.costUsd;
        costB += rb.costUsd;
        if (ra.passed && !rb.passed) aWins += 1;
        else if (!ra.passed && rb.passed) bWins += 1;
        else if (ra.passed && rb.passed) bothPass += 1;
        else bothFail += 1;
      }

      const p50A = percentile(latA, 50);
      const p50B = percentile(latB, 50);
      pairwise.push({
        modelA: a.summary.modelKey ?? a.summary.label,
        modelB: b.summary.modelKey ?? b.summary.label,
        sharedValid,
        aWins,
        bWins,
        bothPass,
        bothFail,
        p50SpeedupAvsB: p50A > 0 && sharedValid > 0 ? Number((p50B / p50A).toFixed(2)) : null,
        costRatioAvsB: costB > 0 && sharedValid > 0 ? Number((costA / costB).toFixed(2)) : null,
      });
    }
  }

  return {
    modelsCompared: sorted.length,
    leaderboard,
    pairwise,
  };
}

function cloneConfigWithClassifierToggle(
  config: RouterConfig,
  useClassifier: boolean,
): RouterConfig {
  if (useClassifier) return config;
  return {
    ...config,
    decisionModel: {
      ...config.decisionModel,
      provider: "heuristic",
      apiKeys: [],
    },
  };
}

/**
 * Runs the built-in stratified DecisionRouter benchmark suite with `fast`, `balanced`,
 * or `complete` presets across `router-only`, `ab-compare`, `model-compare`, or `routing-only` modes.
 * Supports non-blocking `AbortSignal` cancellation and real-time progress callbacks.
 */
export async function runBenchmarkSuite(
  options: RunBenchmarkSuiteOptions,
): Promise<BenchmarkSuiteReport> {
  const startedAt = performance.now();
  const tasks = selectBenchmarkTasks(options.preset);
  const useClassifier = options.useClassifier ?? true;
  const effConfig = cloneConfigWithClassifierToggle(options.config, useClassifier);
  const profileName =
    options.profileName && effConfig.profiles[options.profileName]
      ? options.profileName
      : effConfig.profiles["auto:quality"]
        ? "auto:quality"
        : effConfig.profiles.auto
          ? "auto"
          : (Object.keys(effConfig.profiles)[0] ?? "auto");
  const concurrency = Math.max(1, Math.min(8, options.concurrency ?? 2));
  const engine = new DecisionEngine(effConfig);
  const warnings: string[] = [];

  const tierModels: Record<BaseTier, string> = {
    trivial: effConfig.tiers.trivial[0] ? formatCandidateKey(effConfig.tiers.trivial[0]) : "-",
    standard: effConfig.tiers.standard[0] ? formatCandidateKey(effConfig.tiers.standard[0]) : "-",
    complex: effConfig.tiers.complex[0] ? formatCandidateKey(effConfig.tiers.complex[0]) : "-",
    frontier: effConfig.tiers.frontier[0] ? formatCandidateKey(effConfig.tiers.frontier[0]) : "-",
  };

  const ladder = resolveTierLadder(effConfig);
  const lightCand: CandidateRef | undefined =
    ladder.standardPair?.lightCand ?? ladder.highPair.lightCand ?? effConfig.tiers.trivial[0];
  const smartCand: CandidateRef | undefined =
    ladder.frontierPair?.smartCand ?? ladder.highPair.smartCand ?? effConfig.tiers.complex[0];
  const lightKey = lightCand ? formatCandidateKey(lightCand) : "";
  const smartKey = smartCand ? formatCandidateKey(smartCand) : "";
  const mediumCand: CandidateRef | undefined = [
    effConfig.tiers.standard[0],
    effConfig.tiers.complex[0],
  ].find((c) => {
    if (!c || !effConfig.providers[c.provider]) return false;
    const k = formatCandidateKey(c);
    return k !== lightKey && k !== smartKey;
  });

  const canRunLight =
    options.mode === "ab-compare" &&
    Boolean(lightCand && effConfig.providers[lightCand.provider]);
  const canRunMedium =
    options.mode === "ab-compare" &&
    Boolean(mediumCand && effConfig.providers[mediumCand.provider]);
  const canRunSmart =
    options.mode === "ab-compare" &&
    Boolean(smartCand && effConfig.providers[smartCand.provider]);

  const compareCandidates =
    options.mode === "model-compare"
      ? resolveCompareModels(effConfig, options.compareModels)
      : [];

  const totalUnits =
    options.mode === "routing-only"
      ? tasks.length
      : options.mode === "model-compare"
        ? tasks.length * Math.max(1, compareCandidates.length)
        : tasks.length *
          (1 + (canRunLight ? 1 : 0) + (canRunMedium ? 1 : 0) + (canRunSmart ? 1 : 0));
  let globalCompleted = 0;

  if (options.mode === "model-compare" && compareCandidates.length === 0) {
    return {
      runId: `bench-${new Date().toISOString().replace(/[:.]/g, "-")}`,
      timestamp: new Date().toISOString(),
      preset: options.preset,
      mode: options.mode,
      profile: profileName,
      useClassifier,
      taskCount: tasks.length,
      elapsedMs: Number((performance.now() - startedAt).toFixed(1)),
      cancelled: true,
      infraAbort: true,
      abortedReason: "No valid candidate models found for head-to-head comparison",
      runMeta: {
        concurrency,
        classifierProvider: effConfig.decisionModel.provider,
        classifierTimeoutMs: effConfig.decisionModel.timeoutMs,
        tierModels,
        warnings: ["No valid candidate models matched configured providers"],
      },
      arms: { models: [] },
      failures: [],
    };
  }

  const singleProfileAcpSerializedProviders = new Set<string>();
  const singleProfileAcpRouterQueued = new Set<string>();
  if (
    concurrency > 1 &&
    (options.mode === "router-only" || options.mode === "ab-compare")
  ) {
    for (const band of BANDS) {
      const c = effConfig.tiers[band][0];
      if (c && isSingleProfileAcpProvider(effConfig, c.provider)) {
        singleProfileAcpRouterQueued.add(c.provider);
      }
    }
  }

  const runDirectBaselineArm = async (
    arm: "light-only" | "medium-only" | "smart-only" | "model",
    phase: "light-arm" | "medium-arm" | "smart-arm" | "baselines" | "model-arm",
    cand: CandidateRef | undefined,
    armConcurrencyOverride?: number,
    serializedLane = false,
  ): Promise<ArmTaskRecord[]> => {
    if (!cand || !effConfig.providers[cand.provider]) return [];
    const providerCfg = effConfig.providers[cand.provider];
    const adapter = getUpstreamAdapter(providerCfg.type);
    const modelKey = formatCandidateKey(cand);
    const recordsByIndex: Array<ArmTaskRecord | undefined> = new Array(tasks.length);
    const armConcurrency = isSingleProfileAcpProvider(effConfig, cand.provider)
      ? 1
      : (armConcurrencyOverride ?? concurrency);
    if (
      (concurrency > 1 && armConcurrency === 1) ||
      (serializedLane && isSingleProfileAcpProvider(effConfig, cand.provider))
    ) {
      singleProfileAcpSerializedProviders.add(cand.provider);
    }

    const executeTask = async (
      task: BenchmarkTask,
      prevRecord: ArmTaskRecord | undefined,
      isRecovery: boolean,
    ): Promise<ArmTaskRecord | null> => {
      if (options.signal?.aborted) return null;
      const req: CanonicalRequest = {
        ...buildCanonicalBenchmarkReq(task, cand.model),
        ...(cand.thinkingLevel ? { thinkingLevel: cand.thinkingLevel } : {}),
      };
      const t0 = performance.now();
      let passed = false;
      let error: string | undefined;
      let actualSnippet: string | undefined;
      let attemptCostUsd = 0;
      let attemptsInCall = 0;
      let lastAttemptMs = 0;
      let tokens = { input: 0, cachedInput: 0, output: 0, thinking: 0 };
      const pricingInfo = resolveModelPricing(effConfig, cand.provider, cand.model);
      const maxRetries = isRecovery ? 1 : Math.max(1, providerCfg.maxRetries ?? 2);
      const baseDelayMs = Math.max(200, providerCfg.retryBaseDelayMs ?? 500);
      const totalBudgetMs =
        providerCfg.timeoutMs <= 500
          ? providerCfg.timeoutMs
          : Math.max(providerCfg.timeoutMs, 30_000) * (1 + maxRetries);
      const attemptBaseCfg = { ...providerCfg, maxRetries: 0 };

      try {
        await retryWithBackoff(
          async (_attempt, remainingBudgetMs) => {
            attemptsInCall += 1;
            const attemptStart = performance.now();
            const cfg =
              remainingBudgetMs < attemptBaseCfg.timeoutMs
                ? { ...attemptBaseCfg, timeoutMs: Math.max(200, remainingBudgetMs) }
                : attemptBaseCfg;
            const res = await raceWithAbort(
              adapter.send(req, cand.provider, cfg, cand.model),
              options.signal,
            );
            const { text, usage } = await raceWithAbort(
              readResultTextAndUsage(res, options.signal),
              options.signal,
            );
            lastAttemptMs = Number((performance.now() - attemptStart).toFixed(1));
            const cleanText = stripAcpAnnotations(text);
            passed = task.grade(cleanText);
            if (!passed) {
              const norm = (cleanText || text).replace(/\s+/g, " ").trim();
              actualSnippet = norm ? norm.slice(0, 80) : "(empty)";
            } else {
              actualSnippet = undefined;
            }
            const inputTok = usage.inputTokens || Math.ceil(task.prompt.length / 4);
            const outputTok = usage.outputTokens || Math.ceil(text.length / 4);
            const cachedTok = usage.cachedInputTokens ?? 0;
            const thinkingTok = usage.thinkingTokens ?? 0;
            tokens = {
              input: inputTok,
              cachedInput: cachedTok,
              output: outputTok,
              thinking: thinkingTok,
            };
            attemptCostUsd = estimateCostUsd(effConfig, cand.provider, cand.model, {
              inputTokens: inputTok,
              outputTokens: outputTok,
              cachedInputTokens: cachedTok,
            });
          },
          {
            maxRetries,
            baseDelayMs,
            totalBudgetMs,
            signal: options.signal,
            shouldRetry: (err, attempt) => shouldRetryBenchmarkError(err, attempt),
            onRetry: () => {
              if (providerCfg.type === "acp") {
                clearAcpTransientCooldowns(cand.provider);
              }
            },
          },
        );
        error = undefined;
      } catch (err) {
        if (isAbortError(err) || options.signal?.aborted) return null;
        error = err instanceof Error ? err.message : String(err);
      }
      if (options.signal?.aborted) return null;
      const callWallMs = performance.now() - t0;
      const totalLatencyMs = Number(
        ((prevRecord?.latencyMs ?? 0) + callWallMs).toFixed(1),
      );
      const upstreamMs = error
        ? 0
        : lastAttemptMs > 0
          ? Math.min(totalLatencyMs, lastAttemptMs)
          : totalLatencyMs;
      const retryOverheadMs = error
        ? totalLatencyMs
        : Math.max(0, Number((totalLatencyMs - upstreamMs).toFixed(1)));
      const prevTokens = prevRecord?.tokens ?? {
        input: 0,
        cachedInput: 0,
        output: 0,
        thinking: 0,
      };
      return {
        taskId: task.id,
        band: task.band,
        passed,
        attempts: (prevRecord?.attempts ?? 0) + Math.max(1, attemptsInCall),
        failovers: 0,
        ...(error ? { error } : {}),
        ...(actualSnippet ? { actualSnippet } : {}),
        latencyMs: totalLatencyMs,
        upstreamMs,
        retryOverheadMs,
        costUsd: Number(((prevRecord?.costUsd ?? 0) + attemptCostUsd).toFixed(8)),
        pricingSource: pricingInfo.source,
        tokens: {
          input: prevTokens.input + tokens.input,
          cachedInput: prevTokens.cachedInput + tokens.cachedInput,
          output: prevTokens.output + tokens.output,
          thinking: prevTokens.thinking + tokens.thinking,
        },
        tier:
          arm === "light-only"
            ? "trivial"
            : arm === "medium-only"
              ? "standard"
              : arm === "smart-only"
                ? "frontier"
                : modelKey,
        model: modelKey,
        selfHandled: false,
        escalated: false,
        expectedHint: task.expectedHint,
        decisionMs: 0,
        decisionSource: "direct",
        minRequiredTier: task.minRequiredTier,
        idealTier: task.idealTier,
      };
    };

    const indexedTasks = tasks.map((task, idx) => ({ task, idx }));
    await runWithConcurrency(
      indexedTasks,
      armConcurrency,
      async ({ task, idx }) => {
        const rec = await executeTask(task, undefined, false);
        if (!rec || options.signal?.aborted) return;
        recordsByIndex[idx] = rec;
        globalCompleted += 1;
        options.onProgress?.({
          phase,
          arm,
          taskId: task.id,
          band: task.band,
          completed: globalCompleted,
          total: totalUnits,
          passed: rec.passed,
          attempt: rec.attempts,
          selectedModel: modelKey,
          latencyMs: rec.latencyMs,
          ...(rec.error ? { error: rec.error } : {}),
        });
      },
      options.signal,
    );

    const maxRecoveryPasses = Math.max(0, options.maxRecoveryPasses ?? 2);
    if (
      !options.signal?.aborted &&
      maxRecoveryPasses > 0 &&
      providerCfg.timeoutMs > 500
    ) {
      for (let pass = 0; pass < maxRecoveryPasses && !options.signal?.aborted; pass++) {
        const failedIndices = tasks
          .map((_, i) => i)
          .filter((i) => Boolean(recordsByIndex[i]?.error));
        if (failedIndices.length === 0) break;

        const delayMs = options.recoveryDelayMs ?? (pass === 0 ? 2_500 : 5_000);
        await sleepAbortable(delayMs, options.signal);
        if (options.signal?.aborted) break;

        if (providerCfg.type === "acp") {
          clearAcpTransientCooldowns(cand.provider);
        }

        let consecutivePermanentErrors = 0;
        let stopRecovery = false;
        for (const idx of failedIndices) {
          if (options.signal?.aborted) break;
          const prev = recordsByIndex[idx]!;
          const updated = await executeTask(tasks[idx], prev, true);
          if (!updated || options.signal?.aborted) break;
          recordsByIndex[idx] = updated;
          options.onProgress?.({
            phase,
            arm,
            taskId: tasks[idx].id,
            band: tasks[idx].band,
            completed: globalCompleted,
            total: totalUnits,
            passed: updated.passed,
            retrying: true,
            attempt: updated.attempts,
            selectedModel: modelKey,
            latencyMs: updated.latencyMs,
            ...(updated.error ? { error: updated.error } : {}),
          });

          if (updated.error && isPermanentQuotaOrAuthError(updated.error)) {
            consecutivePermanentErrors += 1;
            if (consecutivePermanentErrors >= 2) {
              stopRecovery = true;
              break;
            }
          } else {
            consecutivePermanentErrors = 0;
          }
        }
        if (stopRecovery) break;
      }
    }

    return recordsByIndex.filter((r): r is ArmTaskRecord => Boolean(r));
  };

  const parallelModels = options.parallelModels ?? true;
  let executedParallelLanes = 0;

  let routingRecords: ArmTaskRecord[] = [];
  let routerRecords: ArmTaskRecord[] = [];
  let lightRecords: ArmTaskRecord[] = [];
  let mediumRecords: ArmTaskRecord[] = [];
  let smartRecords: ArmTaskRecord[] = [];
  const modelArmResults: Array<{
    cand: CandidateRef;
    summary: BenchmarkArmSummary;
    records: ArmTaskRecord[];
  }> = [];
  let preflight: PreflightSummary | undefined;

  if (options.mode !== "routing-only" && !options.skipPreflight) {
    const preflightCands: CandidateRef[] = [];
    if (options.mode === "model-compare") {
      preflightCands.push(...compareCandidates);
    } else {
      for (const band of BANDS) {
        const first = effConfig.tiers[band][0];
        if (first) preflightCands.push(first);
      }
      if (canRunLight && lightCand) preflightCands.push(lightCand);
      if (canRunMedium && mediumCand) preflightCands.push(mediumCand);
      if (canRunSmart && smartCand) preflightCands.push(smartCand);
    }

    if (preflightCands.length > 0 && !options.signal?.aborted) {
      preflight = await runCandidatePreflight({
        config: effConfig,
        candidates: preflightCands,
        concurrency,
        signal: options.signal,
        onProgress: (ev) => {
          options.onProgress?.({
            phase: "preflight",
            completed: ev.completed,
            total: ev.total,
            selectedModel: ev.result.candidateKey,
            passed: ev.result.ok,
            latencyMs: ev.result.latencyMs,
            ...(ev.result.error ? { error: ev.result.error } : {}),
          });
        },
      });

      if (!options.signal?.aborted && preflight.allUnreachable) {
        options.onProgress?.({
          phase: "summarize",
          completed: 0,
          total: totalUnits,
        });
        const runId = `bench-${new Date().toISOString().replace(/[:.]/g, "-")}`;
        const abortedReason =
          "Preflight failed: all configured upstream models are unreachable";
        return {
          runId,
          timestamp: new Date().toISOString(),
          preset: options.preset,
          mode: options.mode,
          profile: profileName,
          useClassifier,
          taskCount: tasks.length,
          elapsedMs: Number((performance.now() - startedAt).toFixed(1)),
          cancelled: true,
          infraAbort: true,
          abortedReason,
          runMeta: {
            concurrency,
            classifierProvider: effConfig.decisionModel.provider,
            classifierTimeoutMs: effConfig.decisionModel.timeoutMs,
            tierModels,
            warnings: [abortedReason],
          },
          preflight,
          arms: {},
          failures: preflight.results.map((r) => ({
            kind: "infra",
            arm: "preflight",
            taskId: "preflight",
            band: "trivial",
            model: r.candidateKey,
            error: r.error ?? "Upstream unreachable",
            expectedHint: "OK",
          })),
        };
      }
    }
  }

  if (options.mode === "routing-only") {
    await runWithConcurrency(
      tasks,
      concurrency,
      async (task) => {
        if (options.signal?.aborted) return;
        const req = buildCanonicalBenchmarkReq(task, profileName);
        const t0 = performance.now();
        let error: string | undefined;
        let tier = "standard";
        let model = "unknown";
        let source = "heuristic";
        let selfHandled = false;
        let decisionMs = 0;
        let passed = false;

        try {
          const plan = await raceWithAbort(engine.decide(req), options.signal);
          tier = plan.decision.tier;
          model = `${plan.decision.selectedProvider}/${plan.decision.selectedModel}`;
          source = plan.decision.source;
          selfHandled = plan.decision.selfHandled;
          decisionMs = plan.decision.decisionMs;
          passed =
            effectiveRank(plan.decision.tier) >= effectiveRank(task.minRequiredTier);
        } catch (err) {
          if (isAbortError(err)) return;
          error = err instanceof Error ? err.message : String(err);
        }
        if (options.signal?.aborted) return;
        const latencyMs = Number((performance.now() - t0).toFixed(1));
        routingRecords.push({
          taskId: task.id,
          band: task.band,
          passed,
          ...(error ? { error } : {}),
          latencyMs,
          upstreamMs: 0,
          retryOverheadMs: 0,
          costUsd: 0,
          tokens: { input: 0, cachedInput: 0, output: 0, thinking: 0 },
          tier,
          initialTier: tier,
          model,
          initialModel: model,
          selfHandled,
          escalated: false,
          expectedHint: task.expectedHint,
          decisionMs: decisionMs || latencyMs,
          decisionSource: source,
          initialSource: source,
          minRequiredTier: task.minRequiredTier,
          idealTier: task.idealTier,
        });
        globalCompleted += 1;
        options.onProgress?.({
          phase: "routing",
          taskId: task.id,
          band: task.band,
          completed: globalCompleted,
          total: totalUnits,
          passed,
          tier,
          selectedModel: model,
          latencyMs,
          ...(error ? { error } : {}),
        });
      },
      options.signal,
    );
  } else if (options.mode === "model-compare") {
    const indexed = compareCandidates.map((cand, idx) => ({ cand, idx }));
    const lanes = buildModelExecutionLanes(
      effConfig,
      indexed,
      (x) => x.cand.provider,
      { concurrency, parallelModels },
    );
    executedParallelLanes = lanes.length;
    const modelArmResultsByIndex: Array<
      | {
          cand: CandidateRef;
          summary: BenchmarkArmSummary;
          records: ArmTaskRecord[];
        }
      | undefined
    > = new Array(compareCandidates.length);
    const maxParallelLanes = Math.min(Math.max(1, lanes.length), 6);

    await runWithConcurrency(
      lanes,
      maxParallelLanes,
      async (lane) => {
        const serializedLane = lane.items.length > 1;
        for (const { item, perItemConcurrency } of lane.items) {
          if (options.signal?.aborted) break;
          const modelKey = formatCandidateKey(item.cand);
          const recs = await runDirectBaselineArm(
            "model",
            "model-arm",
            item.cand,
            perItemConcurrency,
            serializedLane,
          );
          if (recs.length > 0) {
            modelArmResultsByIndex[item.idx] = {
              cand: item.cand,
              summary: summarizeArm("model", modelKey, recs, modelKey),
              records: recs,
            };
          }
        }
      },
      options.signal,
    );

    for (const item of modelArmResultsByIndex) {
      if (item) modelArmResults.push(item);
    }
  } else {
    // 1. Run DecisionRouter full execution arm
    const routerRecordsByIndex: Array<ArmTaskRecord | undefined> = new Array(tasks.length);

    const executeRouterTask = async (
      task: BenchmarkTask,
      prevRecord: ArmTaskRecord | undefined,
      isRecovery: boolean,
    ): Promise<ArmTaskRecord | null> => {
      if (options.signal?.aborted) return null;
      const req = buildCanonicalBenchmarkReq(task, profileName);
      const t0 = performance.now();
      let passed = false;
      let error: string | undefined;
      let actualSnippet: string | undefined;
      let attemptCostUsd = 0;
      let tier = prevRecord?.tier ?? "standard";
      let initialTier = prevRecord?.initialTier;
      let model = prevRecord?.model ?? "unknown";
      let initialModel = prevRecord?.initialModel;
      let source = prevRecord?.decisionSource ?? "heuristic";
      let initialSource = prevRecord?.initialSource;
      let selfHandled = false;
      let escalated = false;
      let decisionMs = 0;
      let lastUpstreamMs = 0;
      let failovers = 0;
      let pricingSource: PricingSource | undefined;
      let tokens = { input: 0, cachedInput: 0, output: 0, thinking: 0 };
      let attemptsInCall = 0;
      const maxOuterAttempts = isRecovery ? 1 : 2;

      for (let attempt = 0; attempt < maxOuterAttempts; attempt++) {
        attemptsInCall += 1;
        try {
          const plan = await raceWithAbort(engine.decide(req), options.signal);
          tier = plan.decision.tier;
          model = `${plan.decision.selectedProvider}/${plan.decision.selectedModel}${plan.decision.thinkingLevel ? `@${plan.decision.thinkingLevel}` : ""}`;
          source = plan.decision.source;
          if (!initialTier) {
            initialTier = tier;
            initialModel = model;
            initialSource = source;
          }
          selfHandled = plan.decision.selfHandled;
          escalated = plan.decision.escalated;
          decisionMs = plan.decision.decisionMs;

          const execStart = performance.now();
          const exec = await raceWithAbort(
            engine.executePlan(req, plan),
            options.signal,
          );
          const { text, usage } = await raceWithAbort(
            readResultTextAndUsage(exec.result, options.signal),
            options.signal,
          );
          lastUpstreamMs = Number((performance.now() - execStart).toFixed(1));
          const cleanText = stripAcpAnnotations(text);
          passed = task.grade(cleanText);
          if (!passed) {
            const norm = (cleanText || text).replace(/\s+/g, " ").trim();
            actualSnippet = norm ? norm.slice(0, 80) : "(empty)";
          } else {
            actualSnippet = undefined;
          }
          tier = exec.decision.tier;
          model = `${exec.decision.selectedProvider}/${exec.decision.selectedModel}${exec.decision.thinkingLevel ? `@${exec.decision.thinkingLevel}` : ""}`;
          source = exec.decision.source;
          selfHandled = exec.decision.selfHandled;
          escalated = exec.decision.escalated;
          decisionMs = exec.decision.decisionMs;
          failovers = exec.decision.failovers ?? 0;

          const inputTok = usage.inputTokens || exec.decision.estimatedInputTokens;
          const outputTok = usage.outputTokens || Math.ceil(text.length / 4);
          const cachedTok = usage.cachedInputTokens ?? 0;
          const thinkingTok = usage.thinkingTokens ?? 0;
          tokens = {
            input: inputTok,
            cachedInput: cachedTok,
            output: outputTok,
            thinking: thinkingTok,
          };
          pricingSource = resolveModelPricing(
            effConfig,
            exec.decision.selectedProvider,
            exec.decision.selectedModel,
          ).source;
          attemptCostUsd = estimateCostUsd(
            effConfig,
            exec.decision.selectedProvider,
            exec.decision.selectedModel,
            {
              inputTokens: inputTok,
              outputTokens: outputTok,
              cachedInputTokens: cachedTok,
            },
          );
          error = undefined;
          break;
        } catch (err) {
          if (isAbortError(err) || options.signal?.aborted) return null;
          error = err instanceof Error ? err.message : String(err);
          const selProviderName = model.split("/")[0] ?? "";
          const selProviderCfg = effConfig.providers[selProviderName];
          const allowOuterRetry =
            attempt + 1 < maxOuterAttempts &&
            shouldRetryBenchmarkError(err, attempt) &&
            (!selProviderCfg || selProviderCfg.timeoutMs > 500);
          if (allowOuterRetry) {
            const retryAfter = getRetryAfterMs(err);
            if (retryAfter !== undefined && retryAfter > 15_000) {
              break;
            }
            if (selProviderCfg?.type === "acp") {
              clearAcpTransientCooldowns(selProviderName);
            }
            const waitMs = isRetryableError(err)
              ? Math.min(retryAfter ?? 1_500, 10_000)
              : 500;
            await sleepAbortable(waitMs, options.signal);
            if (options.signal?.aborted) return null;
            continue;
          }
          break;
        }
      }

      if (options.signal?.aborted) return null;
      const callWallMs = performance.now() - t0;
      const totalLatencyMs = Number(
        ((prevRecord?.latencyMs ?? 0) + callWallMs).toFixed(1),
      );
      const upstreamMs = error
        ? 0
        : lastUpstreamMs > 0
          ? Math.min(totalLatencyMs, lastUpstreamMs)
          : Math.max(0, totalLatencyMs - decisionMs);
      const retryOverheadMs = error
        ? Math.max(0, Number((totalLatencyMs - decisionMs).toFixed(1)))
        : Math.max(0, Number((totalLatencyMs - decisionMs - upstreamMs).toFixed(1)));
      const prevTokens = prevRecord?.tokens ?? {
        input: 0,
        cachedInput: 0,
        output: 0,
        thinking: 0,
      };
      return {
        taskId: task.id,
        band: task.band,
        passed,
        attempts: (prevRecord?.attempts ?? 0) + Math.max(1, attemptsInCall),
        failovers: (prevRecord?.failovers ?? 0) + failovers,
        ...(error ? { error } : {}),
        ...(actualSnippet ? { actualSnippet } : {}),
        latencyMs: totalLatencyMs,
        upstreamMs,
        retryOverheadMs,
        costUsd: Number(((prevRecord?.costUsd ?? 0) + attemptCostUsd).toFixed(8)),
        ...(pricingSource ? { pricingSource } : {}),
        tokens: {
          input: prevTokens.input + tokens.input,
          cachedInput: prevTokens.cachedInput + tokens.cachedInput,
          output: prevTokens.output + tokens.output,
          thinking: prevTokens.thinking + tokens.thinking,
        },
        tier,
        initialTier: initialTier ?? tier,
        model,
        initialModel: initialModel ?? model,
        selfHandled,
        escalated,
        expectedHint: task.expectedHint,
        decisionMs,
        decisionSource: source,
        initialSource: initialSource ?? source,
        minRequiredTier: task.minRequiredTier,
        idealTier: task.idealTier,
      };
    };

    const indexedTasks = tasks.map((task, idx) => ({ task, idx }));
    const routerArmConcurrency =
      singleProfileAcpRouterQueued.size > 0 ? 1 : concurrency;
    await runWithConcurrency(
      indexedTasks,
      routerArmConcurrency,
      async ({ task, idx }) => {
        const rec = await executeRouterTask(task, undefined, false);
        if (!rec || options.signal?.aborted) return;
        routerRecordsByIndex[idx] = rec;
        globalCompleted += 1;
        options.onProgress?.({
          phase: "router-arm",
          arm: "decision-router",
          taskId: task.id,
          band: task.band,
          completed: globalCompleted,
          total: totalUnits,
          passed: rec.passed,
          attempt: rec.attempts,
          tier: rec.tier,
          selectedModel: rec.model,
          latencyMs: rec.latencyMs,
          ...(rec.error ? { error: rec.error } : {}),
        });
      },
      options.signal,
    );

    const maxRecoveryPasses = Math.max(0, options.maxRecoveryPasses ?? 2);
    const erroredProvidersTiny = tasks
      .map((_, i) => routerRecordsByIndex[i])
      .filter((r): r is ArmTaskRecord => Boolean(r?.error))
      .every((r) => {
        const prov = r.model.split("/")[0] ?? "";
        const cfg = effConfig.providers[prov];
        return Boolean(cfg && cfg.timeoutMs <= 500);
      });

    if (
      !options.signal?.aborted &&
      maxRecoveryPasses > 0 &&
      !erroredProvidersTiny
    ) {
      const permanentStoppedModels = new Set<string>();
      for (let pass = 0; pass < maxRecoveryPasses && !options.signal?.aborted; pass++) {
        const failedIndices = tasks
          .map((_, i) => i)
          .filter((i) => {
            const rec = routerRecordsByIndex[i];
            return Boolean(rec?.error && !permanentStoppedModels.has(rec.model));
          });
        if (failedIndices.length === 0) break;

        const delayMs = options.recoveryDelayMs ?? (pass === 0 ? 2_500 : 5_000);
        await sleepAbortable(delayMs, options.signal);
        if (options.signal?.aborted) break;

        for (const [provName, provCfg] of Object.entries(effConfig.providers)) {
          if (provCfg.type === "acp") {
            clearAcpTransientCooldowns(provName);
          }
        }

        const consecutivePermByModel = new Map<string, number>();
        for (const idx of failedIndices) {
          if (options.signal?.aborted) break;
          const prev = routerRecordsByIndex[idx]!;
          if (permanentStoppedModels.has(prev.model)) continue;
          const updated = await executeRouterTask(tasks[idx], prev, true);
          if (!updated || options.signal?.aborted) break;
          routerRecordsByIndex[idx] = updated;
          options.onProgress?.({
            phase: "router-arm",
            arm: "decision-router",
            taskId: tasks[idx].id,
            band: tasks[idx].band,
            completed: globalCompleted,
            total: totalUnits,
            passed: updated.passed,
            retrying: true,
            attempt: updated.attempts,
            tier: updated.tier,
            selectedModel: updated.model,
            latencyMs: updated.latencyMs,
            ...(updated.error ? { error: updated.error } : {}),
          });

          if (updated.error && isPermanentQuotaOrAuthError(updated.error)) {
            const cnt = (consecutivePermByModel.get(updated.model) ?? 0) + 1;
            consecutivePermByModel.set(updated.model, cnt);
            if (cnt >= 2) {
              permanentStoppedModels.add(updated.model);
            }
          } else {
            consecutivePermByModel.set(updated.model, 0);
          }
        }
      }
    }

    routerRecords = routerRecordsByIndex.filter((r): r is ArmTaskRecord => Boolean(r));

    const baselineSpecs: Array<{
      arm: "light-only" | "medium-only" | "smart-only";
      defaultPhase: "light-arm" | "medium-arm" | "smart-arm";
      cand: CandidateRef;
    }> = [];
    if (canRunLight && lightCand) {
      baselineSpecs.push({ arm: "light-only", defaultPhase: "light-arm", cand: lightCand });
    }
    if (canRunMedium && mediumCand) {
      baselineSpecs.push({ arm: "medium-only", defaultPhase: "medium-arm", cand: mediumCand });
    }
    if (canRunSmart && smartCand) {
      baselineSpecs.push({ arm: "smart-only", defaultPhase: "smart-arm", cand: smartCand });
    }

    if (baselineSpecs.length > 0 && !options.signal?.aborted) {
      const baselineLanes = buildModelExecutionLanes(
        effConfig,
        baselineSpecs,
        (s) => s.cand.provider,
        { concurrency, parallelModels },
      );
      executedParallelLanes = baselineLanes.length;
      const baselinePhase = baselineLanes.length > 1 ? "baselines" : undefined;
      const maxParallelLanes = Math.min(Math.max(1, baselineLanes.length), 6);

      await runWithConcurrency(
        baselineLanes,
        maxParallelLanes,
        async (lane) => {
          const serializedLane = lane.items.length > 1;
          for (const { item, perItemConcurrency } of lane.items) {
            if (options.signal?.aborted) break;
            const recs = await runDirectBaselineArm(
              item.arm,
              baselinePhase ?? item.defaultPhase,
              item.cand,
              perItemConcurrency,
              serializedLane,
            );
            if (item.arm === "light-only") lightRecords = recs;
            else if (item.arm === "medium-only") mediumRecords = recs;
            else smartRecords = recs;
          }
        },
        options.signal,
      );
    }
  }

  options.onProgress?.({
    phase: "summarize",
    completed: globalCompleted,
    total: totalUnits,
  });

  const cancelled = Boolean(options.signal?.aborted);
  const elapsedMs = Number((performance.now() - startedAt).toFixed(1));

  const decisionRouterSummary =
    routerRecords.length > 0
      ? summarizeArm("decision-router", `DecisionRouter (${profileName})`, routerRecords)
      : undefined;
  const lightSummary =
    lightRecords.length > 0
      ? summarizeArm(
          "light-only",
          `Light (${lightKey})`,
          lightRecords,
          lightKey,
        )
      : undefined;
  const mediumSummary =
    mediumRecords.length > 0 && mediumCand
      ? summarizeArm(
          "medium-only",
          `Medium (${formatCandidateKey(mediumCand)})`,
          mediumRecords,
          formatCandidateKey(mediumCand),
        )
      : undefined;
  const smartSummary =
    smartRecords.length > 0
      ? summarizeArm(
          "smart-only",
          `Smart (${smartKey})`,
          smartRecords,
          smartKey,
        )
      : undefined;
  const modelSummaries =
    modelArmResults.length > 0 ? modelArmResults.map((m) => m.summary) : undefined;

  const classifierLastError = engine.classifier.getLastError()?.message;
  const auditSource = options.mode === "routing-only" ? routingRecords : routerRecords;
  const routingAudit =
    auditSource.length > 0
      ? summarizeRoutingAudit(auditSource, classifierLastError)
      : undefined;

  let comparisons: BenchmarkSuiteReport["comparisons"];
  if (decisionRouterSummary && (lightSummary || mediumSummary || smartSummary)) {
    const vsLight = lightSummary
      ? compareArmsOnMatchedTasks(
          routerRecords,
          lightRecords,
          "light-only",
          lightSummary.label,
        )
      : undefined;
    const vsMedium = mediumSummary
      ? compareArmsOnMatchedTasks(
          routerRecords,
          mediumRecords,
          "medium-only",
          mediumSummary.label,
        )
      : undefined;
    const vsSmart = smartSummary
      ? compareArmsOnMatchedTasks(
          routerRecords,
          smartRecords,
          "smart-only",
          smartSummary.label,
        )
      : undefined;

    const matchedTasksVsLight = vsLight?.matchedTasks;
    const matchedTasksVsMedium = vsMedium?.matchedTasks;
    const matchedTasksVsSmart = vsSmart?.matchedTasks;

    const accuracyDeltaVsLightPct = vsLight ? vsLight.accuracyDeltaPct : undefined;
    const accuracyDeltaVsMediumPct = vsMedium ? vsMedium.accuracyDeltaPct : undefined;
    const accuracyRetentionVsSmartPct = vsSmart ? vsSmart.accuracyRetentionPct : undefined;
    const speedupVsMedium = vsMedium ? vsMedium.avgSpeedup : undefined;
    const speedupVsSmart = vsSmart ? vsSmart.avgSpeedup : undefined;
    const costSavingsVsMediumPct = vsMedium ? vsMedium.costSavingsPct : undefined;
    const costSavingsVsSmartPct = vsSmart ? vsSmart.costSavingsPct : undefined;

    const valid = [
      accuracyDeltaVsLightPct,
      accuracyDeltaVsMediumPct,
      accuracyRetentionVsSmartPct,
      speedupVsMedium,
      speedupVsSmart,
      costSavingsVsMediumPct,
      costSavingsVsSmartPct,
    ].some((v) => v !== undefined && v !== null);

    let note: string | undefined;
    if (!valid) {
      note = "n/a (no valid runs)";
    } else if (
      decisionRouterSummary.infraErrors > 0 ||
      (lightSummary?.infraErrors ?? 0) > 0 ||
      (mediumSummary?.infraErrors ?? 0) > 0 ||
      (smartSummary?.infraErrors ?? 0) > 0
    ) {
      const noteParts: string[] = [];
      if (lightSummary && lightSummary.infraErrors > 0) {
        noteParts.push(
          `vs Light on ${matchedTasksVsLight ?? 0}/${tasks.length} shared valid tasks (${lightSummary.infraErrors} Light infra errors excluded)`,
        );
      }
      if (mediumSummary && mediumSummary.infraErrors > 0) {
        noteParts.push(
          `vs Medium on ${matchedTasksVsMedium ?? 0}/${tasks.length} shared valid tasks (${mediumSummary.infraErrors} Medium infra errors excluded)`,
        );
      }
      if (smartSummary && smartSummary.infraErrors > 0) {
        noteParts.push(
          `vs Smart on ${matchedTasksVsSmart ?? 0}/${tasks.length} shared valid tasks (${smartSummary.infraErrors} Smart infra errors excluded)`,
        );
      }
      if (decisionRouterSummary.infraErrors > 0) {
        noteParts.push(
          `${decisionRouterSummary.infraErrors} Router infra errors excluded`,
        );
      }
      if (noteParts.length > 0) {
        note = `Matched comparison: ${noteParts.join("; ")}`;
      }
    }

    comparisons = {
      valid,
      ...(note ? { note } : {}),
      ...(matchedTasksVsLight !== undefined ? { matchedTasksVsLight } : {}),
      ...(matchedTasksVsMedium !== undefined ? { matchedTasksVsMedium } : {}),
      ...(matchedTasksVsSmart !== undefined ? { matchedTasksVsSmart } : {}),
      ...(accuracyDeltaVsLightPct !== undefined ? { accuracyDeltaVsLightPct } : {}),
      ...(accuracyDeltaVsMediumPct !== undefined ? { accuracyDeltaVsMediumPct } : {}),
      ...(accuracyRetentionVsSmartPct !== undefined ? { accuracyRetentionVsSmartPct } : {}),
      ...(speedupVsMedium !== undefined ? { speedupVsMedium } : {}),
      ...(speedupVsSmart !== undefined ? { speedupVsSmart } : {}),
      ...(costSavingsVsMediumPct !== undefined ? { costSavingsVsMediumPct } : {}),
      ...(costSavingsVsSmartPct !== undefined ? { costSavingsVsSmartPct } : {}),
      ...(vsLight ? { vsLight } : {}),
      ...(vsMedium ? { vsMedium } : {}),
      ...(vsSmart ? { vsSmart } : {}),
    };
  }

  const candidateArmsForOracle: Array<{ key: string; records: ArmTaskRecord[] }> =
    options.mode === "model-compare"
      ? modelArmResults.map((m) => ({
          key: m.summary.modelKey ?? m.summary.label,
          records: m.records,
        }))
      : [
          ...(lightSummary ? [{ key: lightKey, records: lightRecords }] : []),
          ...(mediumSummary && mediumCand
            ? [{ key: formatCandidateKey(mediumCand), records: mediumRecords }]
            : []),
          ...(smartSummary ? [{ key: smartKey, records: smartRecords }] : []),
        ];

  const theoreticalRouter =
    options.mode === "routing-only"
      ? buildTheoreticalRouterSummary({
          effConfig,
          tasks,
          routerRecords: routingRecords,
          candidateArms: [],
          geminiReferenceDecisionMs: options.geminiReferenceDecisionMs,
          isRoutingOnly: true,
        })
      : buildTheoreticalRouterSummary({
          effConfig,
          tasks,
          routerRecords,
          candidateArms: candidateArmsForOracle,
          lightRecords: lightRecords.length > 0 ? lightRecords : undefined,
          mediumRecords: mediumRecords.length > 0 ? mediumRecords : undefined,
          smartRecords: smartRecords.length > 0 ? smartRecords : undefined,
          geminiReferenceDecisionMs: options.geminiReferenceDecisionMs,
        });

  const headToHead =
    options.mode === "model-compare" && modelArmResults.length > 0
      ? buildHeadToHeadSummary(modelArmResults)
      : undefined;

  const armSummaries = [
    decisionRouterSummary,
    lightSummary,
    mediumSummary,
    smartSummary,
    ...(modelSummaries ?? []),
  ].filter((x): x is BenchmarkArmSummary => Boolean(x));

  if (
    routingAudit &&
    useClassifier &&
    effConfig.decisionModel.provider !== "heuristic" &&
    (routingAudit.sourceCounts.heuristic ?? 0) > 0
  ) {
    warnings.push(
      `Classifier fell back to heuristic on ${routingAudit.sourceCounts.heuristic}/${routingAudit.total} tasks${classifierLastError ? ` (${classifierLastError})` : ""}`,
    );
  }
  const totalPricingFallback = armSummaries.reduce(
    (sum, a) => sum + a.pricingFallbackCount,
    0,
  );
  if (totalPricingFallback > 0) {
    warnings.push(
      `Default fallback pricing ($1.00/$4.00 per 1M) applied to ${totalPricingFallback} task call(s); configure per-model inputPer1M/outputPer1M for exact USD.`,
    );
  }
  if (singleProfileAcpRouterQueued.size > 0) {
    warnings.push(
      `Single-profile ACP provider(s) (${[...singleProfileAcpRouterQueued].join(", ")}) detected in DecisionRouter tiers; serialized DecisionRouter arm to concurrency=1 to measure true unqueued routing latency.`,
    );
  }
  if (singleProfileAcpSerializedProviders.size > 0) {
    warnings.push(
      `Single-profile ACP baseline(s) (${[...singleProfileAcpSerializedProviders].join(", ")}) serialized to concurrency=1 to measure true unqueued model latency.`,
    );
  }

  const allInfraFailed =
    armSummaries.length > 0 &&
    armSummaries.every((a) => a.validTasks === 0 && a.infraErrors > 0);
  const abortedReason = allInfraFailed
    ? "All upstream executions failed with infrastructure errors (0 valid task runs)"
    : undefined;

  const failures: BenchmarkFailureSample[] = [];
  const collectFailures = (armName: string, recs: ArmTaskRecord[]) => {
    for (const r of recs) {
      if (!r.passed) {
        failures.push({
          kind: r.error ? "infra" : "task",
          arm: armName,
          taskId: r.taskId,
          band: r.band,
          model: r.model,
          ...(r.initialTier || r.tier ? { routedTier: r.initialTier ?? r.tier } : {}),
          ...(r.attempts ? { attempts: r.attempts } : {}),
          ...(r.error ? { error: r.error } : {}),
          ...(r.actualSnippet ? { actualSnippet: r.actualSnippet } : {}),
          expectedHint: r.expectedHint,
        });
      }
    }
  };
  collectFailures("routing", routingRecords);
  collectFailures("decision-router", routerRecords);
  collectFailures("light-only", lightRecords);
  collectFailures("medium-only", mediumRecords);
  collectFailures("smart-only", smartRecords);
  for (const m of modelArmResults) {
    collectFailures(m.summary.modelKey ?? m.summary.label, m.records);
  }

  const taskRecords: Record<string, ArmTaskRecord[]> = {};
  if (routingRecords.length > 0) taskRecords.routing = routingRecords;
  if (routerRecords.length > 0) taskRecords["decision-router"] = routerRecords;
  if (lightRecords.length > 0) taskRecords["light-only"] = lightRecords;
  if (mediumRecords.length > 0) taskRecords["medium-only"] = mediumRecords;
  if (smartRecords.length > 0) taskRecords["smart-only"] = smartRecords;
  for (const m of modelArmResults) {
    taskRecords[m.summary.modelKey ?? m.summary.label] = m.records;
  }

  const runId = `bench-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  return {
    runId,
    timestamp: new Date().toISOString(),
    preset: options.preset,
    mode: options.mode,
    profile: profileName,
    useClassifier,
    taskCount: tasks.length,
    elapsedMs,
    cancelled,
    ...(allInfraFailed ? { infraAbort: true } : {}),
    ...(abortedReason ? { abortedReason } : {}),
    runMeta: {
      concurrency,
      parallelModels,
      ...(executedParallelLanes > 0 ? { parallelLanes: executedParallelLanes } : {}),
      classifierProvider: effConfig.decisionModel.provider,
      classifierTimeoutMs: effConfig.decisionModel.timeoutMs,
      tierModels,
      warnings,
    },
    ...(preflight ? { preflight } : {}),
    ...(routingAudit ? { routingAudit } : {}),
    arms: {
      ...(decisionRouterSummary ? { decisionRouter: decisionRouterSummary } : {}),
      ...(lightSummary ? { lightOnly: lightSummary } : {}),
      ...(mediumSummary ? { mediumOnly: mediumSummary } : {}),
      ...(smartSummary ? { smartOnly: smartSummary } : {}),
      ...(modelSummaries ? { models: modelSummaries } : {}),
    },
    ...(comparisons ? { comparisons } : {}),
    ...(theoreticalRouter ? { theoreticalRouter } : {}),
    ...(headToHead ? { headToHead } : {}),
    ...(Object.keys(taskRecords).length > 0 ? { taskRecords } : {}),
    failures,
  };
}

function fmtAcc(acc: number | null): string {
  return acc === null ? "n/a (no valid runs)" : `${acc}%`;
}

function collectReportArms(report: BenchmarkSuiteReport): BenchmarkArmSummary[] {
  return [
    report.arms.decisionRouter,
    report.arms.lightOnly,
    report.arms.mediumOnly,
    report.arms.smartOnly,
    ...(report.arms.models ?? []),
  ].filter((x): x is BenchmarkArmSummary => Boolean(x));
}

/**
 * Formats a terminal-friendly summary of a BenchmarkSuiteReport (also safe inside the TUI Report viewer).
 */
export function formatBenchmarkReport(report: BenchmarkSuiteReport): string {
  const lines: string[] = [
    `DecisionRouter Benchmark (${report.preset} | ${report.mode} | ${report.taskCount} tasks)`,
    `Profile: ${report.profile} | Classifier: ${report.useClassifier ? "configured" : "heuristic-only"} | Elapsed: ${(report.elapsedMs / 1000).toFixed(1)}s`,
  ];
  if (report.abortedReason) {
    lines.push(`[INFRA ABORT — ${report.abortedReason}]`);
  } else if (report.cancelled) {
    lines.push("[CANCELLED — partial results shown]");
  }
  if (report.runMeta && report.runMeta.warnings.length > 0) {
    lines.push("", "Warnings:");
    for (const w of report.runMeta.warnings) {
      lines.push(`  ! ${w}`);
    }
  }

  if (report.preflight) {
    const p = report.preflight;
    lines.push(
      "",
      `Preflight Health Check: ${p.reachable}/${p.checked} reachable`,
      ...p.results.map(
        (r) =>
          `  - ${r.candidateKey}: ${r.ok ? "OK" : "FAIL"} (${r.latencyMs}ms)${r.error ? ` | ${r.error.replace(/\s+/g, " ").trim().slice(0, 200)}` : ""}`,
      ),
    );
  }

  if (report.routingAudit) {
    const a = report.routingAudit;
    lines.push(
      "",
      `Routing Audit: exact=${a.initialExactMatches}/${a.total} (${a.exactMatchPct}%) | under-routed=${a.underRouted} (${a.underRoutedPct}%) | over-routed=${a.overRouted}`,
      `Decision Latency: med=${a.p50DecisionMs}ms avg=${a.avgDecisionMs}ms p95=${a.p95DecisionMs}ms | sources=${JSON.stringify(a.sourceCounts)}`,
    );
    if (a.classifierLastError) {
      lines.push(`  Classifier Last Error: ${a.classifierLastError}`);
    }
  }

  const armList = collectReportArms(report);

  if (armList.length > 0) {
    lines.push("", "Execution Arms:");
    for (const arm of armList) {
      const bandStr = BANDS.map((b) => {
        const bs = arm.byBand[b];
        return `${b}=${bs.passed}/${bs.valid}(med=${bs.p50LatencyMs}ms,$${bs.p50CostUsd.toFixed(5)})`;
      }).join(" ");
      const validSpan =
        arm.infraErrors > 0
          ? `${arm.passed}/${arm.validTasks} valid of ${arm.total}`
          : `${arm.passed}/${arm.validTasks} valid`;
      const effNote =
        arm.infraErrors > 0 ? `, eff=${arm.effectiveAccuracyPct}%` : "";
      const retryNote = (arm.retries ?? 0) > 0 ? ` | retries=${arm.retries}` : "";
      const failoverNote = arm.failovers > 0 ? ` failovers=${arm.failovers}` : "";
      lines.push(
        `  - ${arm.label}: ${validSpan} (${fmtAcc(arm.accuracyPct)}${effNote}) | med=${arm.p50LatencyMs}ms avg=${arm.avgLatencyMs}ms p95=${arm.p95LatencyMs}ms | total=$${arm.estimatedCostUsd.toFixed(5)} (med=$${arm.p50CostPerTaskUsd.toFixed(5)}/task, avg=$${arm.avgCostPerTaskUsd.toFixed(5)}/task)${retryNote}${failoverNote} | infraErr=${arm.infraErrors} taskFail=${arm.taskFailures}`,
        `      Latency Split: dec=${arm.latencyBreakdownMs.decisionAvgMs}ms upstream=${arm.latencyBreakdownMs.upstreamAvgMs}ms retryOverhead=${arm.latencyBreakdownMs.retryOverheadAvgMs}ms | Tokens: in=${arm.tokens.input} out=${arm.tokens.output}`,
        `      Bands (pass/valid medLat medCost): ${bandStr}${arm.arm === "decision-router" ? ` | self=${arm.selfHandledCount} esc=${arm.escalatedCount}` : ""}`,
      );
      if (arm.arm === "decision-router" && Object.keys(arm.byModel).length > 0) {
        const mix = Object.values(arm.byModel)
          .sort((x, y) => y.tasks - x.tasks)
          .map(
            (m) =>
              `${m.model}:${m.tasks}(${fmtAcc(m.accuracyPct)},med=${m.p50LatencyMs}ms,$${m.totalCostUsd.toFixed(5)})`,
          )
          .join(", ");
        lines.push(`      Model Mix: ${mix}`);
      }
    }
  }

  if (report.headToHead && report.headToHead.leaderboard.length > 0) {
    lines.push("", `Head-to-Head Leaderboard (${report.headToHead.modelsCompared} models):`);
    for (const row of report.headToHead.leaderboard) {
      const badgeStr = row.badges.length > 0 ? ` [${row.badges.join(", ")}]` : "";
      lines.push(
        `  #${row.rank} ${row.modelKey}: acc=${fmtAcc(row.accuracyPct)} (eff=${row.effectiveAccuracyPct}%) | med=${row.p50LatencyMs}ms avg=${row.avgLatencyMs}ms | cost=$${row.totalCostUsd.toFixed(5)} (med=$${row.p50CostPerTaskUsd.toFixed(5)}/task)${badgeStr}`,
      );
    }
    if (report.headToHead.pairwise.length > 0) {
      lines.push("  Pairwise Head-to-Head:");
      for (const pw of report.headToHead.pairwise) {
        lines.push(
          `    - ${pw.modelA} vs ${pw.modelB} (shared=${pw.sharedValid}): ${pw.aWins}W / ${pw.bWins}L (bothPass=${pw.bothPass}, bothFail=${pw.bothFail})${pw.p50SpeedupAvsB !== null ? ` | p50Speed=${pw.p50SpeedupAvsB}x` : ""}${pw.costRatioAvsB !== null ? ` | costRatio=${pw.costRatioAvsB}x` : ""}`,
        );
      }
    }
  }

  if (report.comparisons) {
    const c = report.comparisons;
    const fmtCmp = (val: number | null | undefined, suffix: string, plus = false) =>
      val === null || val === undefined
        ? "n/a"
        : `${plus && val >= 0 ? "+" : ""}${val}${suffix}`;
    const fmtPairLine = (name: string, p: ArmPairComparison) =>
      `  - vs ${name} (${p.matchedTasks} matched): accDelta=${fmtCmp(p.accuracyDeltaPct, "%", true)} | W/L=${p.routerWins}/${p.baselineWins} | medSpeedup=${fmtCmp(p.p50Speedup, "x")} avgSpeedup=${fmtCmp(p.avgSpeedup, "x")} | costSaved=${fmtCmp(p.costSavingsPct, "%")}`;

    if (!c.valid) {
      lines.push("", `Comparisons: ${c.note ?? "n/a (no valid runs)"}`);
    } else {
      lines.push("", "Comparisons (Matched Valid Tasks):");
      if (c.vsLight) lines.push(fmtPairLine("Light", c.vsLight));
      if (c.vsMedium) lines.push(fmtPairLine("Medium", c.vsMedium));
      if (c.vsSmart) {
        lines.push(
          `${fmtPairLine("Smart", c.vsSmart)} | retention=${fmtCmp(c.vsSmart.accuracyRetentionPct, "%")}`,
        );
      }
      if (c.note) {
        lines.push(`  Note: ${c.note}`);
      }
    }
  }

  if (report.theoreticalRouter) {
    const tr = report.theoreticalRouter;
    lines.push("", "Theoretical Router & Overhead:");
    if (tr.oracle) {
      const o = tr.oracle;
      const capStr =
        o.costSavingsCapturePct !== undefined && o.costSavingsCapturePct !== null
          ? ` | Savings Capture=${o.costSavingsCapturePct}%`
          : "";
      const bandStr = BANDS.map(
        (b) => `${b}=${o.byBand[b].passed}/${o.byBand[b].total}(med=${o.byBand[b].p50LatencyMs}ms,$${o.byBand[b].p50CostUsd.toFixed(5)})`,
      ).join(" ");
      lines.push(
        `  - Empirical Oracle (cheapest passing): ${o.passed}/${o.evaluatedTasks} (${fmtAcc(o.accuracyPct)}) | med=${o.p50LatencyMs}ms avg=${o.avgLatencyMs}ms | total=$${o.totalCostUsd.toFixed(5)} (med=$${o.p50CostPerTaskUsd.toFixed(5)}/task)${capStr}`,
        `      Oracle Bands: ${bandStr} | Mix: ${JSON.stringify(o.modelMix)}`,
      );
    }
    if (tr.idealTier) {
      const id = tr.idealTier;
      lines.push(
        `  - Ideal-Tier Router (0ms overhead): ${id.passed}/${id.evaluatedTasks} (${fmtAcc(id.accuracyPct)}) | med=${id.p50LatencyMs}ms avg=${id.avgLatencyMs}ms | total=$${id.totalCostUsd.toFixed(5)} (med=$${id.p50CostPerTaskUsd.toFixed(5)}/task)`,
      );
    }
    const d = tr.decisionOverhead;
    const kindTag =
      d.endpointKind && d.endpointKind !== "gemini" && d.endpointKind !== "heuristic"
        ? ` [${d.endpointKind}]`
        : "";
    const latRangeStr =
      d.classifiedCalls > 0 && d.classifiedP50Ms !== undefined
        ? `clfMed=${d.classifiedP50Ms}ms clfAvg=${d.classifiedAvgMs}ms p95=${d.classifiedP95Ms}ms (min=${d.classifiedMinMs}ms, max=${d.classifiedMaxMs}ms)`
        : `med=${d.p50DecisionMs}ms avg=${d.avgDecisionMs}ms${d.p95DecisionMs !== undefined ? ` p95=${d.p95DecisionMs}ms` : ""}`;
    const shareStr =
      d.decisionLatencySharePct !== undefined
        ? ` | shareOfE2E=${d.decisionLatencySharePct}%`
        : "";
    lines.push(
      `  - Classifier Overhead (${d.classifierProvider}/${d.classifierModel}${kindTag}): classified=${d.classifiedCalls} heuristicFallback=${d.heuristicFallbacks} | ${latRangeStr}${shareStr} | estCost=$${d.estimatedCostUsd.toFixed(5)}`,
    );
    if (d.geminiApiProjection) {
      const g = d.geminiApiProjection;
      const e2eTxt =
        g.projectedRouterP50Ms !== undefined && g.currentRouterP50Ms !== undefined
          ? ` | E2E med=${g.currentRouterP50Ms}ms -> ${g.projectedRouterP50Ms}ms (${(g.endToEndP50ImprovementPct ?? 0) >= 0 ? "+" : ""}${g.endToEndP50ImprovementPct}%)`
          : "";
      const totalSavedTxt =
        g.projectedTotalTimeSavedMs !== 0
          ? ` | totalSaved=${(g.projectedTotalTimeSavedMs / 1000).toFixed(2)}s`
          : "";
      lines.push(
        `      Theoretical Gemini API Comparison (vs ${g.referenceModel} ~${g.referenceLatencyMs}ms): decDelta=${g.decisionDeltaP50Ms >= 0 ? "-" : "+"}${Math.abs(g.decisionDeltaP50Ms)}ms/task med (${g.decisionSpeedupP50}x)${e2eTxt}${totalSavedTxt} — ${g.note}`,
      );
    }
  }

  const infraList = report.failures.filter((f) => f.kind === "infra");
  const taskFailList = report.failures.filter((f) => f.kind !== "infra");

  if (infraList.length > 0) {
    lines.push("", `Infrastructure Errors (${infraList.length}):`);
    for (const f of infraList.slice(0, 8)) {
      const attNote = (f.attempts ?? 1) > 1 ? ` (attempts=${f.attempts})` : "";
      lines.push(
        `  - [${f.arm}] ${f.taskId} (${f.model})${attNote}: ${f.error ? f.error.replace(/\s+/g, " ").trim().slice(0, 200) : "upstream error"}`,
      );
    }
    if (infraList.length > 8) {
      lines.push(`  ... +${infraList.length - 8} more infra errors`);
    }
  }

  if (taskFailList.length > 0) {
    lines.push("", `Task Accuracy Failures (${taskFailList.length}):`);
    for (const f of taskFailList.slice(0, 12)) {
      lines.push(
        `  - [${f.arm}] ${f.taskId} (${f.band}, ${f.model}): expected=${f.expectedHint}${f.actualSnippet ? ` | got="${f.actualSnippet}"` : ""}`,
      );
    }
    if (taskFailList.length > 12) {
      lines.push(`  ... +${taskFailList.length - 12} more task failures`);
    }
  }

  return lines.join("\n");
}

/**
 * Formats a Markdown report suitable for saving under `data/benchmarks/`.
 */
export function formatBenchmarkMarkdown(report: BenchmarkSuiteReport): string {
  const md: string[] = [
    `# DecisionRouter Benchmark Report (\`${report.preset}\` / \`${report.mode}\`)`,
    "",
    `- **Run ID:** \`${report.runId}\``,
    `- **Timestamp:** ${report.timestamp}`,
    `- **Profile:** \`${report.profile}\` | **Classifier:** \`${report.useClassifier ? "configured" : "heuristic"}\``,
    `- **Tasks:** ${report.taskCount} | **Concurrency:** ${report.runMeta?.concurrency ?? "-"}${report.runMeta?.parallelLanes && report.runMeta.parallelLanes > 1 ? ` (${report.runMeta.parallelLanes} parallel model lanes)` : ""} | **Elapsed:** ${(report.elapsedMs / 1000).toFixed(2)}s | **Cancelled:** ${report.cancelled}`,
    ...(report.abortedReason
      ? [`- **Status / Abort Reason:** \`${report.abortedReason}\``]
      : []),
    "",
  ];

  if (report.runMeta && report.runMeta.warnings.length > 0) {
    md.push("## Warnings", "");
    for (const w of report.runMeta.warnings) {
      md.push(`- **Warning:** ${w}`);
    }
    md.push("");
  }

  if (report.preflight) {
    md.push("## Preflight Health Check", "");
    md.push("| Candidate | Status | Latency | Error |");
    md.push("|---|---|---:|---|");
    for (const r of report.preflight.results) {
      md.push(
        `| \`${r.candidateKey}\` | ${r.ok ? "OK" : "FAIL"} | ${r.latencyMs} ms | ${r.error ?? "-"} |`,
      );
    }
    md.push("");
  }

  const armList = collectReportArms(report);

  if (armList.length > 0) {
    md.push("## Execution Arms", "");
    md.push(
      "| Arm | Passed (Valid) | Cond Acc | Eff Acc | Med (p50) Lat | Avg Lat | p95 Lat | Total Cost | Med Cost/Task | Avg Cost/Task | Retries | Infra Errors | Task Failures |",
    );
    md.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
    for (const a of armList) {
      const validSpan =
        a.infraErrors > 0 ? `${a.passed}/${a.validTasks} (of ${a.total})` : `${a.passed}/${a.validTasks}`;
      md.push(
        `| ${a.label} | ${validSpan} | ${fmtAcc(a.accuracyPct)} | ${a.effectiveAccuracyPct}% | ${a.p50LatencyMs} ms | ${a.avgLatencyMs} ms | ${a.p95LatencyMs} ms | $${a.estimatedCostUsd.toFixed(5)} | $${a.p50CostPerTaskUsd.toFixed(5)} | $${a.avgCostPerTaskUsd.toFixed(5)} | ${a.retries ?? 0} | ${a.infraErrors} | ${a.taskFailures} |`,
      );
    }
    md.push("");

    md.push("## Per-Band Breakdown (Difficulty Tiers)", "");
    md.push(
      "| Band | Arm | Passed/Valid (Total) | Acc | Med (p50) Lat | Avg Lat | Med Cost/Task | Total Cost |",
    );
    md.push("|---|---|---:|---:|---:|---:|---:|---:|");
    for (const band of BANDS) {
      for (const a of armList) {
        const bs = a.byBand[band];
        md.push(
          `| ${band} | ${a.label} | ${bs.passed}/${bs.valid} (${bs.total}) | ${fmtAcc(bs.accuracyPct)} | ${bs.p50LatencyMs} ms | ${bs.avgLatencyMs} ms | $${bs.p50CostUsd.toFixed(5)} | $${bs.totalCostUsd.toFixed(5)} |`,
        );
      }
    }
    md.push("");

    const dr = report.arms.decisionRouter;
    if (dr && Object.keys(dr.byModel).length > 0) {
      md.push("## DecisionRouter Per-Model Breakdown", "");
      md.push(
        "| Model | Routed Tasks | Passed/Valid | Acc | Med (p50) Lat | Avg Lat | Tokens (in/out) | Total Cost | Med Cost/Task | Failovers |",
      );
      md.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
      for (const m of Object.values(dr.byModel).sort((x, y) => y.tasks - x.tasks)) {
        md.push(
          `| \`${m.model}\` | ${m.tasks} | ${m.passed}/${m.validTasks} | ${fmtAcc(m.accuracyPct)} | ${m.p50LatencyMs} ms | ${m.avgLatencyMs} ms | ${m.tokens.input}/${m.tokens.output} | $${m.totalCostUsd.toFixed(5)} | $${m.p50CostUsd.toFixed(5)} | ${m.failovers} |`,
        );
      }
      md.push("");
    }
  }

  if (report.headToHead && report.headToHead.leaderboard.length > 0) {
    md.push("## Head-to-Head Leaderboard", "");
    md.push(
      "| Rank | Model | Cond Acc | Eff Acc | Med (p50) Lat | Avg Lat | Total Cost | Med Cost/Task | Cost/Passed | Badges |",
    );
    md.push("|---:|---|---:|---:|---:|---:|---:|---:|---:|---|");
    for (const r of report.headToHead.leaderboard) {
      md.push(
        `| #${r.rank} | \`${r.modelKey}\` | ${fmtAcc(r.accuracyPct)} | ${r.effectiveAccuracyPct}% | ${r.p50LatencyMs} ms | ${r.avgLatencyMs} ms | $${r.totalCostUsd.toFixed(5)} | $${r.p50CostPerTaskUsd.toFixed(5)} | ${r.costPerPassedTaskUsd !== null ? `$${r.costPerPassedTaskUsd.toFixed(5)}` : "n/a"} | ${r.badges.join(", ") || "-"} |`,
      );
    }
    md.push("");
    if (report.headToHead.pairwise.length > 0) {
      md.push("### Pairwise Model Comparison", "");
      md.push(
        "| Model A | Model B | Shared Valid | A Wins | B Wins | Both Pass | Both Fail | p50 Speedup (A vs B) | Cost Ratio (A/B) |",
      );
      md.push("|---|---|---:|---:|---:|---:|---:|---:|---:|");
      for (const pw of report.headToHead.pairwise) {
        md.push(
          `| \`${pw.modelA}\` | \`${pw.modelB}\` | ${pw.sharedValid} | ${pw.aWins} | ${pw.bWins} | ${pw.bothPass} | ${pw.bothFail} | ${pw.p50SpeedupAvsB !== null ? `${pw.p50SpeedupAvsB}x` : "n/a"} | ${pw.costRatioAvsB !== null ? `${pw.costRatioAvsB}x` : "n/a"} |`,
        );
      }
      md.push("");
    }
  }

  if (report.comparisons) {
    const c = report.comparisons;
    const cell = (v: number | null | undefined, suffix: string) =>
      v === null || v === undefined ? "n/a" : `${v}${suffix}`;
    md.push("## Comparisons", "");
    if (!c.valid) {
      md.push(`- ${c.note ?? "n/a (no valid runs)"}`, "");
    } else {
      const pairs = [c.vsLight, c.vsMedium, c.vsSmart].filter(
        (p): p is ArmPairComparison => Boolean(p),
      );
      if (pairs.length > 0) {
        md.push(
          "| Baseline | Matched (T/S/C/F) | Router Acc | Baseline Acc | Acc Delta | Retention | W/L | Med (p50) Speedup | Avg Speedup | Cost Savings |",
        );
        md.push("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|");
        for (const p of pairs) {
          const bandMix = `${p.matchedBands.trivial}/${p.matchedBands.standard}/${p.matchedBands.complex}/${p.matchedBands.frontier}`;
          md.push(
            `| ${p.baselineLabel} | ${p.matchedTasks} (${bandMix}) | ${fmtAcc(p.routerAccPct)} | ${fmtAcc(p.baselineAccPct)} | ${cell(p.accuracyDeltaPct, "%")} | ${cell(p.accuracyRetentionPct, "%")} | ${p.routerWins}/${p.baselineWins} | ${cell(p.p50Speedup, "x")} | ${cell(p.avgSpeedup, "x")} | ${cell(p.costSavingsPct, "%")} |`,
          );
        }
        md.push("");
      }
      if (c.note) {
        md.push(`- **Note:** ${c.note}`, "");
      }
    }
  }

  if (report.theoreticalRouter) {
    const tr = report.theoreticalRouter;
    md.push("## Theoretical Router & Decision Overhead", "");
    if (tr.oracle) {
      const o = tr.oracle;
      md.push(
        `- **Empirical Oracle Router (cheapest passing model per task):** ${o.passed}/${o.evaluatedTasks} (**${fmtAcc(o.accuracyPct)}**) | Med Lat **${o.p50LatencyMs} ms** (Avg ${o.avgLatencyMs} ms) | Total Cost **$${o.totalCostUsd.toFixed(5)}** (Med **$${o.p50CostPerTaskUsd.toFixed(5)}**/task)${o.costSavingsCapturePct !== undefined && o.costSavingsCapturePct !== null ? ` | **Savings Capture vs Smart:** ${o.costSavingsCapturePct}%` : ""}`,
        `- **Oracle Model Mix:** \`${JSON.stringify(o.modelMix)}\``,
      );
    }
    if (tr.idealTier) {
      const id = tr.idealTier;
      md.push(
        `- **Ideal-Tier Router (ground-truth band -> tier baseline, 0ms overhead):** ${id.passed}/${id.evaluatedTasks} (**${fmtAcc(id.accuracyPct)}**) | Med Lat **${id.p50LatencyMs} ms** (Avg ${id.avgLatencyMs} ms) | Total Cost **$${id.totalCostUsd.toFixed(5)}** (Med **$${id.p50CostPerTaskUsd.toFixed(5)}**/task)`,
      );
    }
    const d = tr.decisionOverhead;
    const kindTag =
      d.endpointKind && d.endpointKind !== "gemini" && d.endpointKind !== "heuristic"
        ? ` [${d.endpointKind}]`
        : "";
    const latDetails =
      d.classifiedCalls > 0 && d.classifiedP50Ms !== undefined
        ? `Clf Med **${d.classifiedP50Ms} ms** (Avg ${d.classifiedAvgMs} ms, p95 ${d.classifiedP95Ms} ms, range ${d.classifiedMinMs}–${d.classifiedMaxMs} ms)`
        : `Med **${d.p50DecisionMs} ms** (Avg ${d.avgDecisionMs} ms${d.p95DecisionMs !== undefined ? `, p95 ${d.p95DecisionMs} ms` : ""})`;
    const shareTxt =
      d.decisionLatencySharePct !== undefined
        ? ` | Share of E2E **${d.decisionLatencySharePct}%**`
        : "";
    md.push(
      `- **Classifier Overhead (\`${d.classifierProvider}/${d.classifierModel}\`${kindTag}):** Classified=${d.classifiedCalls}, HeuristicFallbacks=${d.heuristicFallbacks} | ${latDetails}${shareTxt} | Est Classifier Cost **$${d.estimatedCostUsd.toFixed(5)}**`,
    );
    if (d.geminiApiProjection) {
      const g = d.geminiApiProjection;
      const e2eMd =
        g.projectedRouterP50Ms !== undefined && g.currentRouterP50Ms !== undefined
          ? ` | Router E2E Med **${g.currentRouterP50Ms} ms -> ${g.projectedRouterP50Ms} ms** (${(g.endToEndP50ImprovementPct ?? 0) >= 0 ? "+" : ""}${g.endToEndP50ImprovementPct}%, Avg ${g.currentRouterAvgMs} ms -> ${g.projectedRouterAvgMs} ms)`
          : "";
      const totalSavedMd = ` | Total Saved **${(g.projectedTotalTimeSavedMs / 1000).toFixed(2)}s**`;
      md.push(
        `- **Theoretical Gemini API Comparison (\`${g.referenceModel}\` @ ~${g.referenceLatencyMs} ms ref):** Decision **${g.currentClassifierP50Ms} ms -> ${g.referenceLatencyMs} ms** med (${g.decisionDeltaP50Ms >= 0 ? `-${g.decisionDeltaP50Ms}` : `+${Math.abs(g.decisionDeltaP50Ms)}`} ms/task, **${g.decisionSpeedupP50}x**)${e2eMd}${totalSavedMd} — ${g.note}`,
      );
    }
    md.push("");
  }

  if (report.routingAudit) {
    const r = report.routingAudit;
    md.push(
      "## Routing Audit",
      "",
      `- Initial exact tier matches: **${r.initialExactMatches}/${r.total} (${r.exactMatchPct}%)** (final post-escalation matches: ${r.exactMatches}/${r.total})`,
      `- Under-routed: **${r.underRouted} (${r.underRoutedPct}%)** | Over-routed: **${r.overRouted}**`,
      `- Decision latency: **${r.p50DecisionMs} ms med** (${r.avgDecisionMs} ms avg, p95 ${r.p95DecisionMs} ms)`,
      `- Sources: \`${JSON.stringify(r.sourceCounts)}\``,
      ...(r.classifierLastError ? [`- Classifier last error: \`${r.classifierLastError}\``] : []),
      "",
      "### Tier Confusion Matrix (`ideal -> initial routed`)",
      "",
      "| Ideal \\ Routed | self | trivial | standard | complex | frontier | specialist |",
      "|---|---:|---:|---:|---:|---:|---:|",
      ...BANDS.map((b) => {
        const row = r.confusionMatrix[b];
        return `| ${b} | ${row.self ?? 0} | ${row.trivial ?? 0} | ${row.standard ?? 0} | ${row.complex ?? 0} | ${row.frontier ?? 0} | ${row.specialist ?? 0} |`;
      }),
      "",
    );
  }

  const infraList = report.failures.filter((f) => f.kind === "infra");
  const taskFailList = report.failures.filter((f) => f.kind !== "infra");

  if (infraList.length > 0) {
    md.push("## Infrastructure Errors", "");
    md.push("| Arm | Task | Model | Attempts | Error |");
    md.push("|---|---|---|---:|---|");
    for (const f of infraList) {
      md.push(
        `| ${f.arm} | ${f.taskId} | ${f.model} | ${f.attempts ?? 1} | ${f.error ?? "-"} |`,
      );
    }
    md.push("");
  }

  if (taskFailList.length > 0) {
    md.push("## Task Accuracy Failures", "");
    md.push("| Arm | Task | Band | Model | Routed Tier | Expected | Actual Output |");
    md.push("|---|---|---|---|---|---|---|");
    for (const f of taskFailList) {
      md.push(
        `| ${f.arm} | ${f.taskId} | ${f.band} | ${f.model} | ${f.routedTier ?? "-"} | \`${f.expectedHint}\` | \`${f.actualSnippet ?? "-"}\` |`,
      );
    }
    md.push("");
  }

  return md.join("\n");
}

/**
 * Persists JSON + Markdown benchmark artifacts to `<baseDir>/data/benchmarks/`.
 */
export function saveBenchmarkReportFiles(
  report: BenchmarkSuiteReport,
  baseDir: string,
): { markdownPath: string; jsonPath: string } {
  const dir = path.join(baseDir, "data", "benchmarks");
  fs.mkdirSync(dir, { recursive: true });
  const mdPath = path.join(dir, `${report.runId}.md`);
  const jsonPath = path.join(dir, `${report.runId}.json`);
  fs.writeFileSync(mdPath, formatBenchmarkMarkdown(report), "utf8");
  fs.writeFileSync(jsonPath, JSON.stringify(report, null, 2), "utf8");
  return { markdownPath: mdPath, jsonPath };
}
