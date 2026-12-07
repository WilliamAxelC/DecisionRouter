import fs from "node:fs";
import path from "node:path";
import { estimateCostUsd } from "../config/loader.js";
import type { RouterConfig } from "../config/schema.js";
import { parseOpenAIRequest } from "../protocols/openai.js";
import type { UpstreamResult } from "../providers/base.js";
import { getUpstreamAdapter } from "../providers/registry.js";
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
} from "./calibration-suite.js";
import { DecisionEngine } from "./engine.js";
import { tierRank } from "./session-store.js";

export type BenchmarkPreset = "fast" | "balanced" | "complete";
export type BenchmarkEvalMode = "router-only" | "ab-compare" | "routing-only";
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
  phase: "routing" | "router-arm" | "light-arm" | "smart-arm" | "summarize";
  arm?: "decision-router" | "light-only" | "smart-only";
  taskId?: string;
  band?: BaseTier;
  completed: number;
  total: number;
  passed?: boolean;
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
  signal?: AbortSignal;
  onProgress?: (ev: BenchmarkProgressEvent) => void;
}

export interface BenchmarkArmSummary {
  arm: "decision-router" | "light-only" | "smart-only";
  label: string;
  total: number;
  completed: number;
  passed: number;
  errors: number;
  accuracyPct: number;
  avgLatencyMs: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  estimatedCostUsd: number;
  selfHandledCount: number;
  escalatedCount: number;
  tierCounts: Record<string, number>;
  byBand: Record<BaseTier, { passed: number; total: number }>;
}

export interface RoutingAuditSummary {
  total: number;
  exactMatches: number;
  exactMatchPct: number;
  underRouted: number;
  underRoutedPct: number;
  overRouted: number;
  avgDecisionMs: number;
  p95DecisionMs: number;
  sourceCounts: Record<string, number>;
}

export interface BenchmarkFailureSample {
  arm: string;
  taskId: string;
  band: BaseTier;
  model: string;
  error?: string;
  expectedHint: string;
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
  routingAudit?: RoutingAuditSummary;
  arms: {
    decisionRouter?: BenchmarkArmSummary;
    lightOnly?: BenchmarkArmSummary;
    smartOnly?: BenchmarkArmSummary;
  };
  comparisons?: {
    accuracyDeltaVsLightPct?: number;
    accuracyRetentionVsSmartPct?: number;
    speedupVsSmart?: number;
    costSavingsVsSmartPct?: number;
  };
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

const BANDS: BaseTier[] = ["trivial", "standard", "complex", "frontier"];

/**
 * Selects a stratified subset of benchmark tasks for the chosen speed preset:
 * - `fast`: 8 tasks (2 per band)
 * - `balanced`: 16 tasks (4 per band)
 * - `complete`: all 32 tasks (8 per band)
 */
export function selectBenchmarkTasks(preset: BenchmarkPreset): BenchmarkTask[] {
  const perBand = preset === "fast" ? 2 : preset === "balanced" ? 4 : 8;
  const out: BenchmarkTask[] = [];
  for (const band of BANDS) {
    const group = BENCHMARK_TASKS.filter((t) => t.band === band);
    out.push(...group.slice(0, perBand));
  }
  return out;
}

function percentile(values: number[], pct: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1),
  );
  return Number(sorted[idx].toFixed(1));
}

function effectiveRank(tier: RoutingTier): number {
  if (tier === "specialist") return 2;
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
      max_tokens: 1024,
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
  for await (const ev of result.stream) {
    if (signal?.aborted) break;
    if (ev.type === "text_delta") {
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
    }
  }
  return {
    text: chunks.join(""),
    usage: { inputTokens, outputTokens, cachedInputTokens },
  };
}

interface ArmTaskRecord {
  taskId: string;
  band: BaseTier;
  passed: boolean;
  error?: string;
  latencyMs: number;
  costUsd: number;
  tier: string;
  model: string;
  selfHandled: boolean;
  escalated: boolean;
  expectedHint: string;
  decisionMs: number;
  decisionSource: string;
  minRequiredTier: BaseTier;
  idealTier: BaseTier;
}

function summarizeArm(
  arm: BenchmarkArmSummary["arm"],
  label: string,
  records: ArmTaskRecord[],
): BenchmarkArmSummary {
  const byBand: Record<BaseTier, { passed: number; total: number }> = {
    trivial: { passed: 0, total: 0 },
    standard: { passed: 0, total: 0 },
    complex: { passed: 0, total: 0 },
    frontier: { passed: 0, total: 0 },
  };
  const tierCounts: Record<string, number> = {};
  const latencies: number[] = [];
  let passed = 0;
  let errors = 0;
  let estimatedCostUsd = 0;
  let selfHandledCount = 0;
  let escalatedCount = 0;

  for (const r of records) {
    byBand[r.band].total += 1;
    if (r.passed) {
      passed += 1;
      byBand[r.band].passed += 1;
    }
    if (r.error) errors += 1;
    if (r.selfHandled) selfHandledCount += 1;
    if (r.escalated) escalatedCount += 1;
    estimatedCostUsd += r.costUsd;
    tierCounts[r.tier] = (tierCounts[r.tier] ?? 0) + 1;
    latencies.push(r.latencyMs);
  }

  const completed = records.length;
  const avgLatencyMs =
    completed > 0
      ? Number((latencies.reduce((a, b) => a + b, 0) / completed).toFixed(1))
      : 0;

  return {
    arm,
    label,
    total: completed,
    completed,
    passed,
    errors,
    accuracyPct:
      completed > 0 ? Number(((passed / completed) * 100).toFixed(1)) : 0,
    avgLatencyMs,
    p50LatencyMs: percentile(latencies, 50),
    p95LatencyMs: percentile(latencies, 95),
    estimatedCostUsd: Number(estimatedCostUsd.toFixed(6)),
    selfHandledCount,
    escalatedCount,
    tierCounts,
    byBand,
  };
}

function summarizeRoutingAudit(records: ArmTaskRecord[]): RoutingAuditSummary {
  let exactMatches = 0;
  let underRouted = 0;
  let overRouted = 0;
  const decLatencies: number[] = [];
  const sourceCounts: Record<string, number> = {};

  for (const r of records) {
    const tier = r.tier as RoutingTier;
    const actualRank = effectiveRank(tier);
    const minRank = effectiveRank(r.minRequiredTier);
    const idealRank = effectiveRank(r.idealTier);
    if (tier === r.idealTier) {
      exactMatches += 1;
    }
    if (actualRank < minRank) {
      underRouted += 1;
    } else if (actualRank > idealRank) {
      overRouted += 1;
    }
    decLatencies.push(r.decisionMs);
    sourceCounts[r.decisionSource] = (sourceCounts[r.decisionSource] ?? 0) + 1;
  }

  const total = records.length;
  const avgDecisionMs =
    total > 0
      ? Number((decLatencies.reduce((a, b) => a + b, 0) / total).toFixed(2))
      : 0;

  return {
    total,
    exactMatches,
    exactMatchPct:
      total > 0 ? Number(((exactMatches / total) * 100).toFixed(1)) : 0,
    underRouted,
    underRoutedPct:
      total > 0 ? Number(((underRouted / total) * 100).toFixed(1)) : 0,
    overRouted,
    avgDecisionMs,
    p95DecisionMs: percentile(decLatencies, 95),
    sourceCounts,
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
 * or `complete` presets across `router-only`, `ab-compare`, or `routing-only` modes.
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

  const ladder = resolveTierLadder(effConfig);
  const lightCand: CandidateRef | undefined =
    ladder.standardPair?.lightCand ?? ladder.highPair.lightCand ?? effConfig.tiers.trivial[0];
  const smartCand: CandidateRef | undefined =
    ladder.frontierPair?.smartCand ?? ladder.highPair.smartCand ?? effConfig.tiers.complex[0];

  const canRunLight =
    options.mode === "ab-compare" &&
    Boolean(lightCand && effConfig.providers[lightCand.provider]);
  const canRunSmart =
    options.mode === "ab-compare" &&
    Boolean(smartCand && effConfig.providers[smartCand.provider]);
  const totalUnits =
    options.mode === "routing-only"
      ? tasks.length
      : tasks.length * (1 + (canRunLight ? 1 : 0) + (canRunSmart ? 1 : 0));
  let globalCompleted = 0;

  const runDirectBaselineArm = async (
    arm: "light-only" | "smart-only",
    phase: "light-arm" | "smart-arm",
    cand: CandidateRef | undefined,
  ): Promise<ArmTaskRecord[]> => {
    const records: ArmTaskRecord[] = [];
    if (!cand || !effConfig.providers[cand.provider]) return records;
    const providerCfg = effConfig.providers[cand.provider];
    const adapter = getUpstreamAdapter(providerCfg.type);
    const modelKey = formatCandidateKey(cand);

    await runWithConcurrency(
      tasks,
      concurrency,
      async (task) => {
        if (options.signal?.aborted) return;
        const req: CanonicalRequest = {
          ...buildCanonicalBenchmarkReq(task, cand.model),
          ...(cand.thinkingLevel ? { thinkingLevel: cand.thinkingLevel } : {}),
        };
        const t0 = performance.now();
        let passed = false;
        let error: string | undefined;
        let costUsd = 0;
        try {
          const res = await raceWithAbort(
            adapter.send(req, cand.provider, providerCfg, cand.model),
            options.signal,
          );
          const { text, usage } = await raceWithAbort(
            readResultTextAndUsage(res, options.signal),
            options.signal,
          );
          passed = task.grade(text);
          costUsd = estimateCostUsd(effConfig, cand.provider, cand.model, {
            inputTokens: usage.inputTokens || Math.ceil(task.prompt.length / 4),
            outputTokens: usage.outputTokens || Math.ceil(text.length / 4),
            cachedInputTokens: usage.cachedInputTokens ?? 0,
          });
        } catch (err) {
          if (isAbortError(err)) return;
          error = err instanceof Error ? err.message : String(err);
        }
        if (options.signal?.aborted) return;
        const latencyMs = Number((performance.now() - t0).toFixed(1));
        records.push({
          taskId: task.id,
          band: task.band,
          passed,
          ...(error ? { error } : {}),
          latencyMs,
          costUsd,
          tier: arm === "light-only" ? "standard" : "frontier",
          model: modelKey,
          selfHandled: false,
          escalated: false,
          expectedHint: task.expectedHint,
          decisionMs: 0,
          decisionSource: "direct",
          minRequiredTier: task.minRequiredTier,
          idealTier: task.idealTier,
        });
        globalCompleted += 1;
        options.onProgress?.({
          phase,
          arm,
          taskId: task.id,
          band: task.band,
          completed: globalCompleted,
          total: totalUnits,
          passed,
          selectedModel: modelKey,
          latencyMs,
          ...(error ? { error } : {}),
        });
      },
      options.signal,
    );
    return records;
  };

  let routingRecords: ArmTaskRecord[] = [];
  let routerRecords: ArmTaskRecord[] = [];
  let lightRecords: ArmTaskRecord[] = [];
  let smartRecords: ArmTaskRecord[] = [];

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
          passed = effectiveRank(plan.decision.tier) >= effectiveRank(task.minRequiredTier);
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
          costUsd: 0,
          tier,
          model,
          selfHandled,
          escalated: false,
          expectedHint: task.expectedHint,
          decisionMs: decisionMs || latencyMs,
          decisionSource: source,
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
  } else {
    // 1. Run DecisionRouter full execution arm
    await runWithConcurrency(
      tasks,
      concurrency,
      async (task) => {
        if (options.signal?.aborted) return;
        const req = buildCanonicalBenchmarkReq(task, profileName);
        const t0 = performance.now();
        let passed = false;
        let error: string | undefined;
        let costUsd = 0;
        let tier = "standard";
        let model = "unknown";
        let source = "heuristic";
        let selfHandled = false;
        let escalated = false;
        let decisionMs = 0;

        try {
          const exec = await raceWithAbort(engine.execute(req), options.signal);
          const { text, usage } = await raceWithAbort(
            readResultTextAndUsage(exec.result, options.signal),
            options.signal,
          );
          passed = task.grade(text);
          tier = exec.decision.tier;
          model = `${exec.decision.selectedProvider}/${exec.decision.selectedModel}${exec.decision.thinkingLevel ? `@${exec.decision.thinkingLevel}` : ""}`;
          source = exec.decision.source;
          selfHandled = exec.decision.selfHandled;
          escalated = exec.decision.escalated;
          decisionMs = exec.decision.decisionMs;
          costUsd = estimateCostUsd(
            effConfig,
            exec.decision.selectedProvider,
            exec.decision.selectedModel,
            {
              inputTokens: usage.inputTokens || exec.decision.estimatedInputTokens,
              outputTokens: usage.outputTokens || Math.ceil(text.length / 4),
              cachedInputTokens: usage.cachedInputTokens ?? 0,
            },
          );
        } catch (err) {
          if (isAbortError(err)) return;
          error = err instanceof Error ? err.message : String(err);
        }

        if (options.signal?.aborted) return;
        const latencyMs = Number((performance.now() - t0).toFixed(1));
        routerRecords.push({
          taskId: task.id,
          band: task.band,
          passed,
          ...(error ? { error } : {}),
          latencyMs,
          costUsd,
          tier,
          model,
          selfHandled,
          escalated,
          expectedHint: task.expectedHint,
          decisionMs,
          decisionSource: source,
          minRequiredTier: task.minRequiredTier,
          idealTier: task.idealTier,
        });
        globalCompleted += 1;
        options.onProgress?.({
          phase: "router-arm",
          arm: "decision-router",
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

    if (canRunLight && !options.signal?.aborted) {
      lightRecords = await runDirectBaselineArm("light-only", "light-arm", lightCand);
    }
    if (canRunSmart && !options.signal?.aborted) {
      smartRecords = await runDirectBaselineArm("smart-only", "smart-arm", smartCand);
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
      ? summarizeArm("light-only", `Light (${formatCandidateKey(lightCand)})`, lightRecords)
      : undefined;
  const smartSummary =
    smartRecords.length > 0
      ? summarizeArm("smart-only", `Smart (${formatCandidateKey(smartCand)})`, smartRecords)
      : undefined;

  const auditSource = options.mode === "routing-only" ? routingRecords : routerRecords;
  const routingAudit =
    auditSource.length > 0 ? summarizeRoutingAudit(auditSource) : undefined;

  const comparisons: BenchmarkSuiteReport["comparisons"] =
    decisionRouterSummary && (lightSummary || smartSummary)
      ? {
          ...(lightSummary
            ? {
                accuracyDeltaVsLightPct: Number(
                  (decisionRouterSummary.accuracyPct - lightSummary.accuracyPct).toFixed(1),
                ),
              }
            : {}),
          ...(smartSummary
            ? {
                accuracyRetentionVsSmartPct:
                  smartSummary.accuracyPct > 0
                    ? Number(
                        (
                          (decisionRouterSummary.accuracyPct / smartSummary.accuracyPct) *
                          100
                        ).toFixed(1),
                      )
                    : 100,
                speedupVsSmart:
                  decisionRouterSummary.avgLatencyMs > 0
                    ? Number(
                        (smartSummary.avgLatencyMs / decisionRouterSummary.avgLatencyMs).toFixed(2),
                      )
                    : 1,
                costSavingsVsSmartPct:
                  smartSummary.estimatedCostUsd > 0
                    ? Number(
                        (
                          ((smartSummary.estimatedCostUsd -
                            decisionRouterSummary.estimatedCostUsd) /
                            smartSummary.estimatedCostUsd) *
                          100
                        ).toFixed(1),
                      )
                    : 0,
              }
            : {}),
        }
      : undefined;

  const failures: BenchmarkFailureSample[] = [];
  const collectFailures = (armName: string, recs: ArmTaskRecord[]) => {
    for (const r of recs) {
      if (!r.passed) {
        failures.push({
          arm: armName,
          taskId: r.taskId,
          band: r.band,
          model: r.model,
          ...(r.error ? { error: r.error } : {}),
          expectedHint: r.expectedHint,
        });
      }
    }
  };
  collectFailures("routing", routingRecords);
  collectFailures("decision-router", routerRecords);
  collectFailures("light-only", lightRecords);
  collectFailures("smart-only", smartRecords);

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
    ...(routingAudit ? { routingAudit } : {}),
    arms: {
      ...(decisionRouterSummary ? { decisionRouter: decisionRouterSummary } : {}),
      ...(lightSummary ? { lightOnly: lightSummary } : {}),
      ...(smartSummary ? { smartOnly: smartSummary } : {}),
    },
    ...(comparisons ? { comparisons } : {}),
    failures,
  };
}

/**
 * Formats a terminal-friendly summary of a BenchmarkSuiteReport (also safe inside the TUI Report viewer).
 */
export function formatBenchmarkReport(report: BenchmarkSuiteReport): string {
  const lines: string[] = [
    `DecisionRouter Benchmark (${report.preset} | ${report.mode} | ${report.taskCount} tasks)`,
    `Profile: ${report.profile} | Classifier: ${report.useClassifier ? "configured" : "heuristic-only"} | Elapsed: ${(report.elapsedMs / 1000).toFixed(1)}s`,
  ];
  if (report.cancelled) {
    lines.push("[CANCELLED — partial results shown]");
  }

  if (report.routingAudit) {
    const a = report.routingAudit;
    lines.push(
      "",
      `Routing Audit: exact=${a.exactMatches}/${a.total} (${a.exactMatchPct}%) | under-routed=${a.underRouted} (${a.underRoutedPct}%) | over-routed=${a.overRouted}`,
      `Decision Latency: avg=${a.avgDecisionMs}ms | p95=${a.p95DecisionMs}ms | sources=${JSON.stringify(a.sourceCounts)}`,
    );
  }

  const armList = [
    report.arms.decisionRouter,
    report.arms.lightOnly,
    report.arms.smartOnly,
  ].filter((x): x is BenchmarkArmSummary => Boolean(x));

  if (armList.length > 0) {
    lines.push("", "Execution Arms:");
    for (const arm of armList) {
      const bandStr = BANDS.map(
        (b) => `${b}=${arm.byBand[b].passed}/${arm.byBand[b].total}`,
      ).join(" ");
      lines.push(
        `  - ${arm.label}: ${arm.passed}/${arm.completed} (${arm.accuracyPct}%) | avg=${arm.avgLatencyMs}ms p95=${arm.p95LatencyMs}ms | $${arm.estimatedCostUsd.toFixed(4)} | err=${arm.errors}`,
        `      Bands: ${bandStr}${arm.arm === "decision-router" ? ` | self=${arm.selfHandledCount} esc=${arm.escalatedCount}` : ""}`,
      );
    }
  }

  if (report.comparisons) {
    const c = report.comparisons;
    const parts: string[] = [];
    if (c.accuracyDeltaVsLightPct !== undefined) {
      parts.push(`vs Light: ${c.accuracyDeltaVsLightPct >= 0 ? "+" : ""}${c.accuracyDeltaVsLightPct}% acc`);
    }
    if (c.accuracyRetentionVsSmartPct !== undefined) {
      parts.push(`Smart Retention: ${c.accuracyRetentionVsSmartPct}%`);
    }
    if (c.speedupVsSmart !== undefined) {
      parts.push(`Speedup: ${c.speedupVsSmart}x`);
    }
    if (c.costSavingsVsSmartPct !== undefined) {
      parts.push(`Cost Saved: ${c.costSavingsVsSmartPct}%`);
    }
    if (parts.length > 0) {
      lines.push("", `Comparisons: ${parts.join(" | ")}`);
    }
  }

  if (report.failures.length > 0) {
    lines.push("", `Failures (${report.failures.length}):`);
    for (const f of report.failures.slice(0, 12)) {
      lines.push(
        `  - [${f.arm}] ${f.taskId} (${f.band}, ${f.model}): expected=${f.expectedHint}${f.error ? ` | err=${f.error.slice(0, 60)}` : ""}`,
      );
    }
    if (report.failures.length > 12) {
      lines.push(`  ... +${report.failures.length - 12} more`);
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
    `- **Tasks:** ${report.taskCount} | **Elapsed:** ${(report.elapsedMs / 1000).toFixed(2)}s | **Cancelled:** ${report.cancelled}`,
    "",
  ];

  const armList = [
    report.arms.decisionRouter,
    report.arms.lightOnly,
    report.arms.smartOnly,
  ].filter((x): x is BenchmarkArmSummary => Boolean(x));

  if (armList.length > 0) {
    md.push("## Execution Arms", "");
    md.push("| Arm | Passed | Accuracy | Avg Latency | p95 Latency | Est Cost | Errors |");
    md.push("|---|---:|---:|---:|---:|---:|---:|");
    for (const a of armList) {
      md.push(
        `| ${a.label} | ${a.passed}/${a.completed} | ${a.accuracyPct}% | ${a.avgLatencyMs} ms | ${a.p95LatencyMs} ms | $${a.estimatedCostUsd.toFixed(5)} | ${a.errors} |`,
      );
    }
    md.push("");
  }

  if (report.routingAudit) {
    const r = report.routingAudit;
    md.push(
      "## Routing Audit",
      "",
      `- Exact tier matches: **${r.exactMatches}/${r.total} (${r.exactMatchPct}%)**`,
      `- Under-routed: **${r.underRouted} (${r.underRoutedPct}%)** | Over-routed: **${r.overRouted}**`,
      `- Decision latency: **${r.avgDecisionMs} ms avg** (p95 ${r.p95DecisionMs} ms)`,
      `- Sources: \`${JSON.stringify(r.sourceCounts)}\``,
      "",
    );
  }

  if (report.failures.length > 0) {
    md.push("## Failures", "");
    md.push("| Arm | Task | Band | Model | Expected | Error |");
    md.push("|---|---|---|---|---|---|");
    for (const f of report.failures) {
      md.push(
        `| ${f.arm} | ${f.taskId} | ${f.band} | ${f.model} | \`${f.expectedHint}\` | ${f.error ?? "-"} |`,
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
