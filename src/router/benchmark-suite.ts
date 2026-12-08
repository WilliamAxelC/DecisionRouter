import fs from "node:fs";
import path from "node:path";
import { estimateCostUsd } from "../config/loader.js";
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
} from "./calibration-suite.js";
import { DecisionEngine } from "./engine.js";
import { runCandidatePreflight, type PreflightSummary } from "./preflight.js";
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
  phase: "preflight" | "routing" | "router-arm" | "light-arm" | "smart-arm" | "summarize";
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
  skipPreflight?: boolean;
  signal?: AbortSignal;
  onProgress?: (ev: BenchmarkProgressEvent) => void;
}

export interface BenchmarkArmSummary {
  arm: "decision-router" | "light-only" | "smart-only";
  label: string;
  total: number;
  completed: number;
  validTasks: number;
  passed: number;
  infraErrors: number;
  taskFailures: number;
  errors: number;
  accuracyPct: number | null;
  avgLatencyMs: number;
  p50LatencyMs: number;
  p95LatencyMs: number;
  estimatedCostUsd: number;
  selfHandledCount: number;
  escalatedCount: number;
  tierCounts: Record<string, number>;
  byBand: Record<
    BaseTier,
    {
      passed: number;
      total: number;
      valid: number;
      infraErrors: number;
      taskFailures: number;
    }
  >;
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
  kind: "infra" | "task";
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
  infraAbort?: boolean;
  abortedReason?: string;
  preflight?: PreflightSummary;
  routingAudit?: RoutingAuditSummary;
  arms: {
    decisionRouter?: BenchmarkArmSummary;
    lightOnly?: BenchmarkArmSummary;
    smartOnly?: BenchmarkArmSummary;
  };
  comparisons?: {
    valid: boolean;
    note?: string;
    accuracyDeltaVsLightPct?: number | null;
    accuracyRetentionVsSmartPct?: number | null;
    speedupVsSmart?: number | null;
    costSavingsVsSmartPct?: number | null;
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
  const byBand: Record<
    BaseTier,
    {
      passed: number;
      total: number;
      valid: number;
      infraErrors: number;
      taskFailures: number;
    }
  > = {
    trivial: { passed: 0, total: 0, valid: 0, infraErrors: 0, taskFailures: 0 },
    standard: { passed: 0, total: 0, valid: 0, infraErrors: 0, taskFailures: 0 },
    complex: { passed: 0, total: 0, valid: 0, infraErrors: 0, taskFailures: 0 },
    frontier: { passed: 0, total: 0, valid: 0, infraErrors: 0, taskFailures: 0 },
  };
  const tierCounts: Record<string, number> = {};
  const validLatencies: number[] = [];
  const allLatencies: number[] = [];
  let passed = 0;
  let infraErrors = 0;
  let taskFailures = 0;
  let validTasks = 0;
  let estimatedCostUsd = 0;
  let selfHandledCount = 0;
  let escalatedCount = 0;

  for (const r of records) {
    byBand[r.band].total += 1;
    allLatencies.push(r.latencyMs);
    if (r.error) {
      infraErrors += 1;
      byBand[r.band].infraErrors += 1;
    } else {
      validTasks += 1;
      byBand[r.band].valid += 1;
      validLatencies.push(r.latencyMs);
      if (r.passed) {
        passed += 1;
        byBand[r.band].passed += 1;
      } else {
        taskFailures += 1;
        byBand[r.band].taskFailures += 1;
      }
    }
    if (r.selfHandled) selfHandledCount += 1;
    if (r.escalated) escalatedCount += 1;
    estimatedCostUsd += r.costUsd;
    tierCounts[r.tier] = (tierCounts[r.tier] ?? 0) + 1;
  }

  const completed = records.length;
  const latPool = validTasks > 0 ? validLatencies : allLatencies;
  const avgLatencyMs =
    latPool.length > 0
      ? Number((latPool.reduce((a, b) => a + b, 0) / latPool.length).toFixed(1))
      : 0;

  return {
    arm,
    label,
    total: completed,
    completed,
    validTasks,
    passed,
    infraErrors,
    taskFailures,
    errors: infraErrors,
    accuracyPct:
      validTasks > 0 ? Number(((passed / validTasks) * 100).toFixed(1)) : null,
    avgLatencyMs,
    p50LatencyMs: percentile(latPool, 50),
    p95LatencyMs: percentile(latPool, 95),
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
        const maxRetries = Math.max(1, providerCfg.maxRetries ?? 2);
        const baseDelayMs = Math.max(200, providerCfg.retryBaseDelayMs ?? 500);
        const totalBudgetMs =
          providerCfg.timeoutMs <= 500
            ? providerCfg.timeoutMs
            : Math.max(providerCfg.timeoutMs, 30_000) * (1 + maxRetries);
        const attemptBaseCfg = { ...providerCfg, maxRetries: 0 };

        try {
          await retryWithBackoff(
            async (_attempt, remainingBudgetMs) => {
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
              passed = task.grade(text);
              costUsd = estimateCostUsd(effConfig, cand.provider, cand.model, {
                inputTokens: usage.inputTokens || Math.ceil(task.prompt.length / 4),
                outputTokens: usage.outputTokens || Math.ceil(text.length / 4),
                cachedInputTokens: usage.cachedInputTokens ?? 0,
              });
            },
            {
              maxRetries,
              baseDelayMs,
              totalBudgetMs,
              signal: options.signal,
              shouldRetry: (err) => isRetryableError(err),
              onRetry: () => {
                if (providerCfg.type === "acp") {
                  clearAcpTransientCooldowns(cand.provider);
                }
              },
            },
          );
          error = undefined;
        } catch (err) {
          if (isAbortError(err) || options.signal?.aborted) return;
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
  let preflight: PreflightSummary | undefined;

  if (options.mode !== "routing-only" && !options.skipPreflight) {
    const preflightCands: CandidateRef[] = [];
    for (const band of BANDS) {
      const first = effConfig.tiers[band][0];
      if (first) preflightCands.push(first);
    }
    if (canRunLight && lightCand) preflightCands.push(lightCand);
    if (canRunSmart && smartCand) preflightCands.push(smartCand);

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

        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const plan = await raceWithAbort(engine.decide(req), options.signal);
            tier = plan.decision.tier;
            model = `${plan.decision.selectedProvider}/${plan.decision.selectedModel}${plan.decision.thinkingLevel ? `@${plan.decision.thinkingLevel}` : ""}`;
            source = plan.decision.source;
            selfHandled = plan.decision.selfHandled;
            escalated = plan.decision.escalated;
            decisionMs = plan.decision.decisionMs;

            const exec = await raceWithAbort(
              engine.executePlan(req, plan),
              options.signal,
            );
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
            error = undefined;
            break;
          } catch (err) {
            if (isAbortError(err) || options.signal?.aborted) return;
            error = err instanceof Error ? err.message : String(err);
            const selProviderName = model.split("/")[0] ?? "";
            const selProviderCfg = effConfig.providers[selProviderName];
            const allowOuterRetry =
              attempt === 0 &&
              isRetryableError(err) &&
              (!selProviderCfg || selProviderCfg.timeoutMs > 500);
            if (allowOuterRetry) {
              const retryAfter = getRetryAfterMs(err);
              if (retryAfter !== undefined && retryAfter > 15_000) {
                break;
              }
              if (selProviderCfg?.type === "acp") {
                clearAcpTransientCooldowns(selProviderName);
              }
              await sleepAbortable(
                Math.min(retryAfter ?? 1_500, 10_000),
                options.signal,
              );
              if (options.signal?.aborted) return;
              continue;
            }
            break;
          }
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

  let comparisons: BenchmarkSuiteReport["comparisons"];
  if (decisionRouterSummary && (lightSummary || smartSummary)) {
    const drAcc = decisionRouterSummary.accuracyPct;
    const lightAcc = lightSummary?.accuracyPct ?? null;
    const smartAcc = smartSummary?.accuracyPct ?? null;

    const accuracyDeltaVsLightPct =
      lightSummary !== undefined
        ? drAcc !== null && lightAcc !== null
          ? Number((drAcc - lightAcc).toFixed(1))
          : null
        : undefined;

    const accuracyRetentionVsSmartPct =
      smartSummary !== undefined
        ? drAcc !== null && smartAcc !== null && smartAcc > 0
          ? Number(((drAcc / smartAcc) * 100).toFixed(1))
          : null
        : undefined;

    const speedupVsSmart =
      smartSummary !== undefined
        ? decisionRouterSummary.validTasks > 0 &&
          smartSummary.validTasks > 0 &&
          decisionRouterSummary.avgLatencyMs > 0
          ? Number(
              (
                smartSummary.avgLatencyMs / decisionRouterSummary.avgLatencyMs
              ).toFixed(2),
            )
          : null
        : undefined;

    const costSavingsVsSmartPct =
      smartSummary !== undefined
        ? decisionRouterSummary.validTasks > 0 &&
          smartSummary.validTasks > 0 &&
          smartSummary.estimatedCostUsd > 0
          ? Number(
              (
                ((smartSummary.estimatedCostUsd -
                  decisionRouterSummary.estimatedCostUsd) /
                  smartSummary.estimatedCostUsd) *
                100
              ).toFixed(1),
            )
          : null
        : undefined;

    const valid = [
      accuracyDeltaVsLightPct,
      accuracyRetentionVsSmartPct,
      speedupVsSmart,
      costSavingsVsSmartPct,
    ].some((v) => v !== undefined && v !== null);

    comparisons = {
      valid,
      ...(!valid ? { note: "n/a (no valid runs)" } : {}),
      ...(accuracyDeltaVsLightPct !== undefined
        ? { accuracyDeltaVsLightPct }
        : {}),
      ...(accuracyRetentionVsSmartPct !== undefined
        ? { accuracyRetentionVsSmartPct }
        : {}),
      ...(speedupVsSmart !== undefined ? { speedupVsSmart } : {}),
      ...(costSavingsVsSmartPct !== undefined ? { costSavingsVsSmartPct } : {}),
    };
  }

  const armSummaries = [
    decisionRouterSummary,
    lightSummary,
    smartSummary,
  ].filter((x): x is BenchmarkArmSummary => Boolean(x));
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
    ...(allInfraFailed ? { infraAbort: true } : {}),
    ...(abortedReason ? { abortedReason } : {}),
    ...(preflight ? { preflight } : {}),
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

function fmtAcc(acc: number | null): string {
  return acc === null ? "n/a (no valid runs)" : `${acc}%`;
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

  if (report.preflight) {
    const p = report.preflight;
    lines.push(
      "",
      `Preflight Health Check: ${p.reachable}/${p.checked} reachable`,
      ...p.results.map(
        (r) =>
          `  - ${r.candidateKey}: ${r.ok ? "OK" : "FAIL"} (${r.latencyMs}ms)${r.error ? ` | ${r.error.slice(0, 80)}` : ""}`,
      ),
    );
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
        (b) => `${b}=${arm.byBand[b].passed}/${arm.byBand[b].valid}`,
      ).join(" ");
      lines.push(
        `  - ${arm.label}: ${arm.passed}/${arm.validTasks} valid (${fmtAcc(arm.accuracyPct)}) | avg=${arm.avgLatencyMs}ms p95=${arm.p95LatencyMs}ms | $${arm.estimatedCostUsd.toFixed(4)} | infraErr=${arm.infraErrors} taskFail=${arm.taskFailures}`,
        `      Bands: ${bandStr}${arm.arm === "decision-router" ? ` | self=${arm.selfHandledCount} esc=${arm.escalatedCount}` : ""}`,
      );
    }
  }

  if (report.comparisons) {
    const c = report.comparisons;
    const fmtCmp = (val: number | null | undefined, suffix: string, plus = false) =>
      val === null || val === undefined
        ? "n/a"
        : `${plus && val >= 0 ? "+" : ""}${val}${suffix}`;
    const parts: string[] = [];
    if (c.accuracyDeltaVsLightPct !== undefined) {
      parts.push(`vs Light: ${fmtCmp(c.accuracyDeltaVsLightPct, "% acc", true)}`);
    }
    if (c.accuracyRetentionVsSmartPct !== undefined) {
      parts.push(`Smart Retention: ${fmtCmp(c.accuracyRetentionVsSmartPct, "%")}`);
    }
    if (c.speedupVsSmart !== undefined) {
      parts.push(`Speedup: ${fmtCmp(c.speedupVsSmart, "x")}`);
    }
    if (c.costSavingsVsSmartPct !== undefined) {
      parts.push(`Cost Saved: ${fmtCmp(c.costSavingsVsSmartPct, "%")}`);
    }
    if (parts.length > 0 || c.note) {
      lines.push(
        "",
        `Comparisons: ${c.valid ? parts.join(" | ") : c.note ?? "n/a (no valid runs)"}`,
      );
    }
  }

  const infraList = report.failures.filter((f) => f.kind === "infra");
  const taskFailList = report.failures.filter((f) => f.kind !== "infra");

  if (infraList.length > 0) {
    lines.push("", `Infrastructure Errors (${infraList.length}):`);
    for (const f of infraList.slice(0, 8)) {
      lines.push(
        `  - [${f.arm}] ${f.taskId} (${f.model}): ${f.error?.slice(0, 90) ?? "upstream error"}`,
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
        `  - [${f.arm}] ${f.taskId} (${f.band}, ${f.model}): expected=${f.expectedHint}`,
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
    `- **Tasks:** ${report.taskCount} | **Elapsed:** ${(report.elapsedMs / 1000).toFixed(2)}s | **Cancelled:** ${report.cancelled}`,
    ...(report.abortedReason
      ? [`- **Status / Abort Reason:** \`${report.abortedReason}\``]
      : []),
    "",
  ];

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

  const armList = [
    report.arms.decisionRouter,
    report.arms.lightOnly,
    report.arms.smartOnly,
  ].filter((x): x is BenchmarkArmSummary => Boolean(x));

  if (armList.length > 0) {
    md.push("## Execution Arms", "");
    md.push(
      "| Arm | Passed (Valid) | Accuracy | Avg Latency | p95 Latency | Est Cost | Infra Errors | Task Failures |",
    );
    md.push("|---|---:|---:|---:|---:|---:|---:|---:|");
    for (const a of armList) {
      md.push(
        `| ${a.label} | ${a.passed}/${a.validTasks} | ${fmtAcc(a.accuracyPct)} | ${a.avgLatencyMs} ms | ${a.p95LatencyMs} ms | $${a.estimatedCostUsd.toFixed(5)} | ${a.infraErrors} | ${a.taskFailures} |`,
      );
    }
    md.push("");
  }

  if (report.comparisons) {
    const c = report.comparisons;
    const cell = (v: number | null | undefined, suffix: string) =>
      v === null || v === undefined ? "n/a" : `${v}${suffix}`;
    md.push("## Comparisons", "");
    if (!c.valid) {
      md.push(`- ${c.note ?? "n/a (no valid runs)"}`, "");
    } else {
      if (c.accuracyDeltaVsLightPct !== undefined) {
        md.push(
          `- **Accuracy vs Light:** ${cell(c.accuracyDeltaVsLightPct, "%")}`,
        );
      }
      if (c.accuracyRetentionVsSmartPct !== undefined) {
        md.push(
          `- **Smart Accuracy Retention:** ${cell(c.accuracyRetentionVsSmartPct, "%")}`,
        );
      }
      if (c.speedupVsSmart !== undefined) {
        md.push(`- **Speedup vs Smart:** ${cell(c.speedupVsSmart, "x")}`);
      }
      if (c.costSavingsVsSmartPct !== undefined) {
        md.push(
          `- **Cost Savings vs Smart:** ${cell(c.costSavingsVsSmartPct, "%")}`,
        );
      }
      md.push("");
    }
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

  const infraList = report.failures.filter((f) => f.kind === "infra");
  const taskFailList = report.failures.filter((f) => f.kind !== "infra");

  if (infraList.length > 0) {
    md.push("## Infrastructure Errors", "");
    md.push("| Arm | Task | Model | Error |");
    md.push("|---|---|---|---|");
    for (const f of infraList) {
      md.push(`| ${f.arm} | ${f.taskId} | ${f.model} | ${f.error ?? "-"} |`);
    }
    md.push("");
  }

  if (taskFailList.length > 0) {
    md.push("## Task Accuracy Failures", "");
    md.push("| Arm | Task | Band | Model | Expected |");
    md.push("|---|---|---|---|---|");
    for (const f of taskFailList) {
      md.push(
        `| ${f.arm} | ${f.taskId} | ${f.band} | ${f.model} | \`${f.expectedHint}\` |`,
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
