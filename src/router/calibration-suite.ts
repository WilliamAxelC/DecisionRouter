import type { ProfileConfig, RouterConfig } from "../config/schema.js";
import {
  isRetryableError,
  retryWithBackoff,
  UpstreamError,
  type UpstreamResult,
} from "../providers/base.js";
import {
  clearAcpTransientCooldowns,
  getUpstreamAdapter,
} from "../providers/registry.js";
import type { CalibrationRecord, DecisionStore } from "../storage/db.js";
import type { BaseTier, CandidateRef, CanonicalRequest } from "../types/ir.js";
import {
  AutoCalibrator,
  type CalibrationBoundary,
  type CalibrationSample,
  formatCandidateKey,
  resolveTierLadder,
  type TierPairInfo,
} from "./auto-calibrator.js";
import { extractFeatures } from "./features.js";
import { GeminiDecisionClassifier } from "./gemini-classifier.js";
import {
  summarizeClassifierLatency,
  type ClassifierLatencySummary,
} from "./classifier-metrics.js";
import { buildModelExecutionLanes } from "./lane-scheduler.js";
import {
  runCandidatePreflight,
  type PreflightProbeResult,
  type PreflightSummary,
} from "./preflight.js";

export interface CalibrationProbe {
  id: string;
  band: BaseTier;
  fallbackRiskScore: number;
  prompt: string;
  responseFormat?: { type: "json_object" };
  expectedHint: string;
  grade: (responseText: string) => boolean;
}

export interface ProbeOutcome {
  probeId: string;
  band: BaseTier;
  riskScore: number;
  passed: boolean;
  latencyMs: number;
  error?: string;
}

export interface ModelCalibrationSummary {
  candidateKey: string;
  roles: string[];
  passed: number;
  total: number;
  validTasks?: number;
  infraErrors?: number;
  taskFailures?: number;
  errors: number;
  accuracyPct: number | null;
  avgLatencyMs: number;
  preflightFailed?: boolean;
  lastError?: string;
  byBand: Record<BaseTier, { passed: number; total: number }>;
}

export interface ProfileCalibrationSummary {
  profile: string;
  before: {
    standardRiskThreshold?: number;
    highRiskThreshold: number;
    frontierRiskThreshold?: number;
  };
  after: {
    standardRiskThreshold?: number;
    highRiskThreshold: number;
    frontierRiskThreshold?: number;
  };
  boundaries: CalibrationRecord[];
  skippedBoundaries: Array<{ boundary: CalibrationBoundary; reason: string }>;
}

export interface ActiveCalibrationReport {
  probesEvaluated: number;
  usedClassifier: boolean;
  classifierProvider?: string;
  classifierLatency?: ClassifierLatencySummary;
  dryRun: boolean;
  parallelLanes?: number;
  cancelled?: boolean;
  abortedReason?: string;
  preflight?: PreflightSummary;
  models: ModelCalibrationSummary[];
  profiles: ProfileCalibrationSummary[];
}

export interface CalibrationProgressEvent {
  phase: "preflight" | "classify" | "probe" | "solve";
  candidateKey?: string;
  probeId?: string;
  band?: BaseTier;
  completed: number;
  total: number;
  passed?: boolean;
  retrying?: boolean;
  error?: string;
  latencyMs?: number;
}

export interface RunActiveCalibrationOptions {
  config: RouterConfig;
  store?: DecisionStore;
  calibrator?: AutoCalibrator;
  profileNames?: string[];
  concurrency?: number;
  useClassifier?: boolean;
  dryRun?: boolean;
  skipPreflight?: boolean;
  parallelModels?: boolean;
  maxRecoveryPasses?: number;
  recoveryDelayMs?: number;
  probes?: CalibrationProbe[];
  geminiReferenceDecisionMs?: number;
  signal?: AbortSignal;
  onProgress?: (ev: CalibrationProgressEvent) => void;
}

/**
 * Strips trailing or inline ACP session summary blocks (`⟦ ... ⟧`, including truncated tails)
 * appended by agent runtimes so deterministic graders only inspect the model's actual answer.
 */
export function stripAcpAnnotations(text: string): string {
  return text.replace(/\s*⟦[\s\S]*?(?:⟧|$)/g, "").trim();
}

function stripCodeFences(text: string): string {
  const trimmed = stripAcpAnnotations(text);
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  return (fenced ? fenced[1] : trimmed).trim();
}

export function extractFinalInteger(text: string): number | null {
  const trimmed = stripAcpAnnotations(text);
  if (!trimmed) return null;
  if (/^-?\d+$/.test(trimmed)) {
    return Number(trimmed);
  }
  const boxed = trimmed.match(/\\boxed\{\s*(-?\d+)\s*\}/);
  if (boxed) {
    return Number(boxed[1]);
  }
  const labeled = trimmed.match(
    /(?:final\s+answer|answer|result|output|total|value)\s*(?:is|=|:)\s*\*{0,2}(-?\d+)\*{0,2}/i,
  );
  if (labeled) {
    return Number(labeled[1]);
  }
  const allInts = [...trimmed.matchAll(/(?<![A-Za-z0-9_.])-?\d+(?![A-Za-z0-9_.])/g)];
  if (allInts.length === 0) return null;
  return Number(allInts[allInts.length - 1][0]);
}

export function parseJsonValue(text: string): unknown {
  const unwrapped = stripCodeFences(text);
  try {
    return JSON.parse(unwrapped);
  } catch {
    const objStart = unwrapped.indexOf("{");
    const objEnd = unwrapped.lastIndexOf("}");
    if (objStart >= 0 && objEnd > objStart) {
      try {
        return JSON.parse(unwrapped.slice(objStart, objEnd + 1));
      } catch {
        // continue
      }
    }
    const arrStart = unwrapped.indexOf("[");
    const arrEnd = unwrapped.lastIndexOf("]");
    if (arrStart >= 0 && arrEnd > arrStart) {
      try {
        return JSON.parse(unwrapped.slice(arrStart, arrEnd + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

export const CALIBRATION_PROBES: CalibrationProbe[] = [
  // Trivial band (0.06 - 0.18)
  {
    id: "triv-01",
    band: "trivial",
    fallbackRiskScore: 0.06,
    prompt: "What is the chemical symbol for gold? Reply with only the symbol.",
    expectedHint: "Au",
    grade: (text) => /\bAu\b/.test(text.trim()),
  },
  {
    id: "triv-02",
    band: "trivial",
    fallbackRiskScore: 0.09,
    prompt:
      'Return valid JSON only with keys "status" set to "ok" and "code" set to 200. No markdown or extra keys.',
    responseFormat: { type: "json_object" },
    expectedHint: '{"status":"ok","code":200}',
    grade: (text) => {
      const val = parseJsonValue(text);
      if (!val || typeof val !== "object" || Array.isArray(val)) return false;
      const rec = val as Record<string, unknown>;
      return (
        Object.keys(rec).length === 2 &&
        rec.status === "ok" &&
        rec.code === 200
      );
    },
  },
  {
    id: "triv-03",
    band: "trivial",
    fallbackRiskScore: 0.12,
    prompt: "Compute (18 + 24) / 6. Reply with only the integer.",
    expectedHint: "7",
    grade: (text) => extractFinalInteger(text) === 7,
  },
  {
    id: "triv-04",
    band: "trivial",
    fallbackRiskScore: 0.15,
    prompt:
      'Convert the comma-separated list "red, green, blue" into a JSON array of uppercase strings. Return ONLY the JSON array.',
    expectedHint: '["RED","GREEN","BLUE"]',
    grade: (text) => {
      const val = parseJsonValue(text);
      return (
        Array.isArray(val) &&
        val.length === 3 &&
        val[0] === "RED" &&
        val[1] === "GREEN" &&
        val[2] === "BLUE"
      );
    },
  },
  {
    id: "triv-05",
    band: "trivial",
    fallbackRiskScore: 0.18,
    prompt:
      "What does len('DecisionRouter') evaluate to in Python? Reply with only the integer.",
    expectedHint: "14",
    grade: (text) => extractFinalInteger(text) === 14,
  },

  // Standard band (0.24 - 0.48)
  {
    id: "std-01",
    band: "standard",
    fallbackRiskScore: 0.24,
    prompt:
      "Trace this Python snippet and give the final printed value (reply with only the integer):\nxs = [2, 5, 1, 8, 3]\nys = [x * 2 for x in xs if x % 2 == 1]\nprint(sum(ys))",
    expectedHint: "18",
    grade: (text) => extractFinalInteger(text) === 18,
  },
  {
    id: "std-02",
    band: "standard",
    fallbackRiskScore: 0.3,
    prompt:
      "Given table orders(id, customer, amount) with rows (1,'A',40), (2,'B',25), (3,'A',35), (4,'B',60), (5,'C',120): what integer does SELECT MAX(total) FROM (SELECT SUM(amount) AS total FROM orders GROUP BY customer HAVING COUNT(*) >= 2); return? Reply with only the integer.",
    expectedHint: "85",
    grade: (text) => extractFinalInteger(text) === 85,
  },
  {
    id: "std-03",
    band: "standard",
    fallbackRiskScore: 0.36,
    prompt:
      "Compute (0b10110 ^ 0b01101) + (25 & 14) in decimal, where ^ is bitwise XOR and & is bitwise AND. Reply with only the integer.",
    expectedHint: "35",
    grade: (text) => extractFinalInteger(text) === 35,
  },
  {
    id: "std-04",
    band: "standard",
    fallbackRiskScore: 0.42,
    prompt:
      'Return ONLY a JSON object matching {"primes": [<all prime numbers between 10 and 20 in ascending order>], "sum": <integer sum of those primes>}. No markdown.',
    responseFormat: { type: "json_object" },
    expectedHint: '{"primes":[11,13,17,19],"sum":60}',
    grade: (text) => {
      const val = parseJsonValue(text);
      if (!val || typeof val !== "object" || Array.isArray(val)) return false;
      const rec = val as Record<string, unknown>;
      return (
        Array.isArray(rec.primes) &&
        rec.primes.length === 4 &&
        rec.primes[0] === 11 &&
        rec.primes[1] === 13 &&
        rec.primes[2] === 17 &&
        rec.primes[3] === 19 &&
        rec.sum === 60
      );
    },
  },
  {
    id: "std-05",
    band: "standard",
    fallbackRiskScore: 0.48,
    prompt:
      "What does this JavaScript code print? Reply with ONLY the comma-separated numbers:\nconst fns = [];\nfor (var i = 0; i < 3; i++) fns.push(() => i);\nfor (let j = 0; j < 2; j++) fns.push(() => j);\nconsole.log(fns.map(f => f()).join(','));",
    expectedHint: "3,3,3,0,1",
    grade: (text) => /3\s*,\s*3\s*,\s*3\s*,\s*0\s*,\s*1/.test(text),
  },

  // Complex band (0.55 - 0.76)
  {
    id: "cpx-01",
    band: "complex",
    fallbackRiskScore: 0.55,
    prompt:
      "What integer does this Python code print? Reply with only the integer.\nfrom functools import lru_cache\n@lru_cache(None)\ndef f(n):\n    if n <= 1: return 1\n    return f(n - 1) + 2 * f(n - 2) - (n % 2)\nprint(f(6))",
    expectedHint: "37",
    grade: (text) => extractFinalInteger(text) === 37,
  },
  {
    id: "cpx-02",
    band: "complex",
    fallbackRiskScore: 0.61,
    prompt:
      "Find the smallest positive integer x such that 7*x ≡ 5 (mod 29) and x ≡ 3 (mod 4). Reply with only the integer.",
    expectedHint: "67",
    grade: (text) => extractFinalInteger(text) === 67,
  },
  {
    id: "cpx-03",
    band: "complex",
    fallbackRiskScore: 0.67,
    prompt:
      "How many binary strings of length 7 have NO two adjacent 1s AND contain at least two 1s? Reply with only the integer.",
    expectedHint: "26",
    grade: (text) => extractFinalInteger(text) === 26,
  },
  {
    id: "cpx-04",
    band: "complex",
    fallbackRiskScore: 0.72,
    prompt:
      "What integer does this Python code print? Reply with only the integer.\ndef g(x, acc=[]):\n    acc = acc + [x]\n    return acc\ndef h(x, acc=[]):\n    acc.append(x)\n    return sum(acc)\na = g(2)\nb = g(4, a)\nprint(len(b) * 10 + h(3) + h(5) - len(g(9)))",
    expectedHint: "30",
    grade: (text) => extractFinalInteger(text) === 30,
  },
  {
    id: "cpx-05",
    band: "complex",
    fallbackRiskScore: 0.76,
    prompt:
      "0/1 knapsack: you have 6 items with (weight, value): (3, 7), (4, 9), (2, 5), (5, 12), (6, 13), (3, 6). Maximum bag capacity is 11. Find the maximum achievable total value. Reply with only the integer.",
    expectedHint: "26",
    grade: (text) => extractFinalInteger(text) === 26,
  },

  // Frontier band (0.81 - 0.94)
  {
    id: "frn-01",
    band: "frontier",
    fallbackRiskScore: 0.81,
    prompt:
      "A directed graph on nodes 0..5 has weighted edges (u->v: w): 0->1:10, 0->2:4, 1->3:9, 2->1:3, 2->4:14, 1->4:12, 3->5:15, 4->5:8, 3->4:2. You may traverse AT MOST ONE edge for cost 0 (all other traversed edges pay full weight). What is the minimum cost path from 0 to 5? Reply with only the integer.",
    expectedHint: "12",
    grade: (text) => extractFinalInteger(text) === 12,
  },
  {
    id: "frn-02",
    band: "frontier",
    fallbackRiskScore: 0.85,
    prompt: "Compute (3^2026 + 5^2026) mod 101. Reply with only the integer.",
    expectedHint: "35",
    grade: (text) => extractFinalInteger(text) === 35,
  },
  {
    id: "frn-03",
    band: "frontier",
    fallbackRiskScore: 0.88,
    prompt:
      "Five suspects A, B, C, D, E: exactly TWO are guilty and three are innocent. Both guilty suspects lie, and all three innocent suspects tell the truth.\nA: 'C is innocent and E is guilty.'\nB: 'D is guilty.'\nC: 'A is innocent and at least one of B or D is guilty.'\nD: 'Exactly one of B and C is guilty.'\nE: 'B is innocent.'\nWhich two suspects are guilty? Reply with ONLY the two uppercase letters sorted alphabetically (e.g. AB).",
    expectedHint: "BE",
    grade: (text) =>
      /(?<![A-Za-z])B(?:\s*(?:,|and|&)\s*|\s*)E(?![A-Za-z])/.test(text.trim()),
  },
  {
    id: "frn-04",
    band: "frontier",
    fallbackRiskScore: 0.91,
    prompt:
      "Two players alternate removing 1, 3, or 4 stones from one of three piles of sizes (13, 18, 25); normal play (last player to move wins). How many distinct legal opening moves leave the first player in a forced winning position? Reply with only the integer.",
    expectedHint: "3",
    grade: (text) => extractFinalInteger(text) === 3,
  },
  {
    id: "frn-05",
    band: "frontier",
    fallbackRiskScore: 0.94,
    prompt:
      "How many non-empty subsets of {1, 2, 3, 4, 5, 6, 7, 8, 9, 10} have element sum divisible by 5? Reply with only the integer.",
    expectedHint: "207",
    grade: (text) => extractFinalInteger(text) === 207,
  },
];

export async function extractResultText(result: UpstreamResult): Promise<string> {
  if (result.kind === "response") {
    return result.response.content
      .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
      .map((b) => b.text)
      .join("\n");
  }
  const chunks: string[] = [];
  for await (const ev of result.stream) {
    if (ev.type === "error") {
      throw new UpstreamError({
        status: 502,
        retryable: true,
        provider: "calibration",
        model: "stream",
        message: ev.message || "Upstream stream error",
      });
    } else if (ev.type === "text_delta") {
      chunks.push(ev.text);
    }
  }
  return chunks.join("");
}

export function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === "AbortError";
}

function makeAbortError(): Error {
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

/**
 * Races an async operation against an optional `AbortSignal`, cleaning up listeners
 * so high-fanout benchmark/calibration loops never leak event handlers.
 */
export async function raceWithAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    throw makeAbortError();
  }
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        onAbort = () => {
          promise.catch(() => {});
          reject(makeAbortError());
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

export async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  let cursor = 0;
  const workerCount = Math.min(Math.max(1, concurrency), Math.max(1, items.length));
  const workers = Array.from({ length: workerCount }, async () => {
    while (!signal?.aborted) {
      const idx = cursor++;
      if (idx >= items.length) break;
      await fn(items[idx]);
    }
  });
  await Promise.all(workers);
}

function buildProbeRequest(
  probe: CalibrationProbe,
  cand?: CandidateRef,
): CanonicalRequest {
  return {
    protocol: "openai",
    requestedModel: cand?.model ?? "auto",
    messages: [
      {
        role: "user",
        content: [{ type: "text", text: probe.prompt }],
      },
    ],
    ...(probe.responseFormat ? { responseFormat: probe.responseFormat } : {}),
    ...(cand?.thinkingLevel ? { thinkingLevel: cand.thinkingLevel } : {}),
    temperature: 0,
    maxTokens:
      probe.band === "complex" || probe.band === "frontier" ? 4096 : 2048,
    stream: false,
    headers: {},
  };
}

function readThresholdsSnapshot(
  calibrator: AutoCalibrator,
  profileName: string,
  profile: ProfileConfig,
) {
  const eff = calibrator.getEffectiveThresholds(profileName, profile);
  return {
    ...(eff.standardState
      ? { standardRiskThreshold: eff.standardRiskThreshold }
      : {}),
    highRiskThreshold: eff.highRiskThreshold,
    ...(eff.frontierState
      ? { frontierRiskThreshold: eff.frontierRiskThreshold }
      : {}),
  };
}

/**
 * Runs active empirical calibration probes across every distinct model rung
 * configured in the router's tier ladder and fits AutoCalibrator thresholds to
 * measured pass/fail capabilities.
 */
export async function runActiveCalibration(
  options: RunActiveCalibrationOptions,
): Promise<ActiveCalibrationReport> {
  const { config, store } = options;
  const probes = options.probes ?? CALIBRATION_PROBES;
  const dryRun = options.dryRun ?? false;
  const concurrency = Math.max(1, Math.min(8, options.concurrency ?? 2));
  const dm = config.decisionModel;
  const isLocalOpenAi =
    dm.provider === "openai" &&
    /^https?:\/\/(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\])(?::\d+)?\b/i.test(
      dm.baseUrl.trim(),
    );
  const useClassifier =
    (options.useClassifier ?? true) &&
    dm.provider !== "heuristic" &&
    (dm.apiKeys.length > 0 || isLocalOpenAi);

  const targetProfileNames =
    options.profileNames && options.profileNames.length > 0
      ? options.profileNames
      : [config.profiles.auto ? "auto" : Object.keys(config.profiles)[0]].filter(
          (n): n is string => Boolean(n),
        );

  const activeProfiles = targetProfileNames.filter(
    (name) => config.profiles[name]?.autoCalibrate,
  );

  const ladder = resolveTierLadder(config);
  const candidateMap = new Map<
    string,
    { cand: CandidateRef; roles: Set<string> }
  >();
  const registerCand = (cand: CandidateRef | undefined, role: string) => {
    if (!cand || !config.providers[cand.provider]) return;
    const key = formatCandidateKey(cand);
    const existing = candidateMap.get(key);
    if (existing) {
      existing.roles.add(role);
    } else {
      candidateMap.set(key, { cand, roles: new Set([role]) });
    }
  };

  if (ladder.standardPair) {
    registerCand(ladder.standardPair.lightCand, "standard.light");
    registerCand(ladder.standardPair.smartCand, "standard.smart");
  }
  registerCand(ladder.highPair.lightCand, "high.light");
  registerCand(ladder.highPair.smartCand, "high.smart");
  if (ladder.frontierPair) {
    registerCand(ladder.frontierPair.lightCand, "frontier.light");
    registerCand(ladder.frontierPair.smartCand, "frontier.smart");
  }

  // 0. Preflight health check across distinct candidate rungs
  let preflight: PreflightSummary | undefined;
  const unreachableByKey = new Map<string, PreflightProbeResult>();
  if (!options.skipPreflight && candidateMap.size > 0 && !options.signal?.aborted) {
    preflight = await runCandidatePreflight({
      config,
      candidates: [...candidateMap.values()].map((v) => v.cand),
      concurrency,
      signal: options.signal,
      onProgress: (ev) => {
        options.onProgress?.({
          phase: "preflight",
          candidateKey: ev.result.candidateKey,
          completed: ev.completed,
          total: ev.total,
          passed: ev.result.ok,
          latencyMs: ev.result.latencyMs,
          ...(ev.result.error ? { error: ev.result.error } : {}),
        });
      },
    });
    for (const r of preflight.results) {
      if (!r.ok) unreachableByKey.set(r.candidateKey, r);
    }
  }

  const allPreflightUnreachable = Boolean(preflight?.allUnreachable);
  const abortedReason =
    !options.signal?.aborted && allPreflightUnreachable
      ? "Preflight failed: all calibration candidates are unreachable; kept prior thresholds"
      : undefined;

  // 1. Assign probe risk scores (live classifier when enabled & any candidate reachable)
  const classifier =
    useClassifier && !allPreflightUnreachable ? new GeminiDecisionClassifier() : null;
  const primaryProfile = activeProfiles[0] ?? "auto";
  const riskScores = new Map<string, number>();
  const classifierLatenciesMs: number[] = [];
  let usedClassifierCount = 0;

  if (!allPreflightUnreachable && !options.signal?.aborted) {
    let classifiedCompleted = 0;
    const classifyConcurrency = classifier ? Math.min(4, concurrency) : probes.length;
    await runWithConcurrency(
      probes,
      classifyConcurrency,
      async (probe) => {
        if (options.signal?.aborted) return;
        let score = probe.fallbackRiskScore;
        if (classifier) {
          const req = buildProbeRequest(probe);
          const features = extractFeatures(req, config.decisionModel.maxContextChars);
          try {
            const c0 = performance.now();
            const res = await raceWithAbort(
              classifier.classify(
                features,
                primaryProfile,
                config.decisionModel,
                { allowSelfAnswer: false },
              ),
              options.signal,
            );
            if (res) {
              classifierLatenciesMs.push(
                Number((performance.now() - c0).toFixed(1)),
              );
              if (res.riskScore !== undefined) {
                score = res.riskScore;
              }
              usedClassifierCount++;
            }
          } catch (err) {
            if (isAbortError(err)) return;
            // fallback cleanly to deterministic prior score
          }
        }
        if (options.signal?.aborted) return;
        riskScores.set(probe.id, score);
        classifiedCompleted += 1;
        options.onProgress?.({
          phase: "classify",
          probeId: probe.id,
          band: probe.band,
          completed: classifiedCompleted,
          total: probes.length,
        });
      },
      options.signal,
    );
  }

  // 2. Execute probes across reachable configured rung models in parallel provider lanes
  const outcomesByModel = new Map<string, Map<string, ProbeOutcome>>();
  const jobs: Array<{ key: string; cand: CandidateRef; probe: CalibrationProbe }> = [];
  const reachableEntries: Array<[string, { cand: CandidateRef; roles: Set<string> }]> = [];
  for (const [key, entry] of candidateMap.entries()) {
    outcomesByModel.set(key, new Map());
    if (unreachableByKey.has(key)) continue;
    reachableEntries.push([key, entry]);
    for (const probe of probes) {
      jobs.push({ key, cand: entry.cand, probe });
    }
  }
  const totalProbeJobs = reachableEntries.length * probes.length;
  let executedParallelLanes = 0;

  let completedProbes = 0;
  const isPermanentCalError = (message: string | undefined): boolean =>
    Boolean(
      message &&
        /token quota is not enough|insufficient[_\s-]?quota|quota exceeded|invalid token|invalid api key|authentication failed|account.*suspended/i.test(
          message,
        ),
    );
  const shouldRetryCalError = (err: unknown, attempt: number): boolean => {
    if (isAbortError(err)) return false;
    if (isRetryableError(err)) return true;
    if (err instanceof UpstreamError && (err.status === 400 || err.status === 422)) {
      return false;
    }
    return attempt === 0;
  };

  const runProbeJob = async (
    job: { key: string; cand: CandidateRef; probe: CalibrationProbe },
    isRecovery = false,
  ): Promise<ProbeOutcome | null> => {
    if (options.signal?.aborted) return null;
    const providerCfg = config.providers[job.cand.provider];
    const adapter = getUpstreamAdapter(providerCfg.type);
    const req = buildProbeRequest(job.probe, job.cand);
    const t0 = performance.now();
    let passed = false;
    let error: string | undefined;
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
          const cfg =
            remainingBudgetMs < attemptBaseCfg.timeoutMs
              ? { ...attemptBaseCfg, timeoutMs: Math.max(200, remainingBudgetMs) }
              : attemptBaseCfg;
          const result = await raceWithAbort(
            adapter.send(req, job.cand.provider, cfg, job.cand.model),
            options.signal,
          );
          const text = await raceWithAbort(extractResultText(result), options.signal);
          passed = job.probe.grade(stripAcpAnnotations(text));
        },
        {
          maxRetries,
          baseDelayMs,
          totalBudgetMs,
          signal: options.signal,
          shouldRetry: (err, attempt) => shouldRetryCalError(err, attempt),
          onRetry: () => {
            if (providerCfg.type === "acp") {
              clearAcpTransientCooldowns(job.cand.provider);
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
    const latencyMs = Number((performance.now() - t0).toFixed(1));
    const outcome: ProbeOutcome = {
      probeId: job.probe.id,
      band: job.probe.band,
      riskScore: riskScores.get(job.probe.id) ?? job.probe.fallbackRiskScore,
      passed,
      latencyMs,
      ...(error ? { error } : {}),
    };
    outcomesByModel.get(job.key)!.set(job.probe.id, outcome);
    return outcome;
  };

  if (!options.signal?.aborted && reachableEntries.length > 0 && probes.length > 0) {
    const lanes = buildModelExecutionLanes(
      config,
      reachableEntries,
      ([, entry]) => entry.cand.provider,
      { concurrency, parallelModels: options.parallelModels ?? true },
    );
    executedParallelLanes = lanes.length;
    const maxParallelLanes = Math.min(Math.max(1, lanes.length), 6);

    await runWithConcurrency(
      lanes,
      maxParallelLanes,
      async (lane) => {
        for (const { item: [key, entry], perItemConcurrency } of lane.items) {
          if (options.signal?.aborted) break;
          await runWithConcurrency(
            probes,
            perItemConcurrency,
            async (probe) => {
              const outcome = await runProbeJob(
                { key, cand: entry.cand, probe },
                false,
              );
              if (!outcome || options.signal?.aborted) return;
              completedProbes += 1;
              options.onProgress?.({
                phase: "probe",
                candidateKey: key,
                probeId: probe.id,
                band: probe.band,
                completed: completedProbes,
                total: totalProbeJobs,
                passed: outcome.passed,
                ...(outcome.error ? { error: outcome.error } : {}),
                latencyMs: outcome.latencyMs,
              });
            },
            options.signal,
          );
        }
      },
      options.signal,
    );

    // Deferred end-of-pass recovery for probes that failed with infra errors
    const maxRecoveryPasses = Math.max(0, options.maxRecoveryPasses ?? 2);
    const permanentStoppedKeys = new Set<string>();
    for (let pass = 0; pass < maxRecoveryPasses && !options.signal?.aborted; pass++) {
      const failedJobs = jobs.filter((job) => {
        if (permanentStoppedKeys.has(job.key)) return false;
        const provCfg = config.providers[job.cand.provider];
        if (!provCfg || provCfg.timeoutMs <= 500) return false;
        return Boolean(outcomesByModel.get(job.key)?.get(job.probe.id)?.error);
      });
      if (failedJobs.length === 0) break;

      const delayMs = options.recoveryDelayMs ?? (pass === 0 ? 2_500 : 5_000);
      await new Promise<void>((resolve) => {
        if (delayMs <= 0 || options.signal?.aborted) {
          resolve();
          return;
        }
        const timer = setTimeout(() => {
          options.signal?.removeEventListener("abort", onAbort);
          resolve();
        }, delayMs);
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        options.signal?.addEventListener("abort", onAbort, { once: true });
      });
      if (options.signal?.aborted) break;

      const failedByModel = new Map<
        string,
        { key: string; cand: CandidateRef; probes: CalibrationProbe[] }
      >();
      for (const job of failedJobs) {
        if (config.providers[job.cand.provider]?.type === "acp") {
          clearAcpTransientCooldowns(job.cand.provider);
        }
        let group = failedByModel.get(job.key);
        if (!group) {
          group = { key: job.key, cand: job.cand, probes: [] };
          failedByModel.set(job.key, group);
        }
        group.probes.push(job.probe);
      }

      const recoveryLanes = buildModelExecutionLanes(
        config,
        [...failedByModel.values()],
        (m) => m.cand.provider,
        { concurrency: 1, parallelModels: options.parallelModels ?? true },
      );
      const maxRecoveryLaneConc = Math.min(Math.max(1, recoveryLanes.length), 6);

      await runWithConcurrency(
        recoveryLanes,
        maxRecoveryLaneConc,
        async (lane) => {
          for (const { item: group } of lane.items) {
            if (options.signal?.aborted) break;
            if (permanentStoppedKeys.has(group.key)) continue;
            let consecutivePerm = 0;
            for (const probe of group.probes) {
              if (options.signal?.aborted) break;
              if (permanentStoppedKeys.has(group.key)) break;
              const outcome = await runProbeJob(
                { key: group.key, cand: group.cand, probe },
                true,
              );
              if (!outcome || options.signal?.aborted) break;
              options.onProgress?.({
                phase: "probe",
                candidateKey: group.key,
                probeId: probe.id,
                band: probe.band,
                completed: completedProbes,
                total: totalProbeJobs,
                passed: outcome.passed,
                retrying: true,
                ...(outcome.error ? { error: outcome.error } : {}),
                latencyMs: outcome.latencyMs,
              });
              if (outcome.error && isPermanentCalError(outcome.error)) {
                consecutivePerm += 1;
                if (consecutivePerm >= 2) {
                  permanentStoppedKeys.add(group.key);
                }
              } else {
                consecutivePerm = 0;
              }
            }
          }
        },
        options.signal,
      );
    }
  }

  // 3. Summarize per-model performance
  const modelSummaries: ModelCalibrationSummary[] = [];
  for (const [key, entry] of candidateMap.entries()) {
    const emptyBands: Record<BaseTier, { passed: number; total: number }> = {
      trivial: { passed: 0, total: 0 },
      standard: { passed: 0, total: 0 },
      complex: { passed: 0, total: 0 },
      frontier: { passed: 0, total: 0 },
    };
    const preflightFail = unreachableByKey.get(key);
    if (preflightFail) {
      modelSummaries.push({
        candidateKey: key,
        roles: [...entry.roles],
        passed: 0,
        total: 0,
        validTasks: 0,
        infraErrors: 1,
        taskFailures: 0,
        errors: 1,
        accuracyPct: null,
        avgLatencyMs: preflightFail.latencyMs,
        preflightFailed: true,
        ...(preflightFail.error ? { lastError: preflightFail.error } : {}),
        byBand: emptyBands,
      });
      continue;
    }

    const outcomes = [...outcomesByModel.get(key)!.values()];
    const byBand = emptyBands;
    let passed = 0;
    let errors = 0;
    let totalLat = 0;
    let firstErr: string | undefined;
    for (const o of outcomes) {
      byBand[o.band].total += 1;
      if (o.error) {
        errors += 1;
        if (!firstErr) firstErr = o.error;
      } else if (o.passed) {
        passed += 1;
        byBand[o.band].passed += 1;
      }
      totalLat += o.latencyMs;
    }
    const total = outcomes.length;
    const validTasks = Math.max(0, total - errors);
    const taskFailures = Math.max(0, validTasks - passed);
    modelSummaries.push({
      candidateKey: key,
      roles: [...entry.roles],
      passed,
      total,
      validTasks,
      infraErrors: errors,
      taskFailures,
      errors,
      accuracyPct:
        validTasks > 0 ? Number(((passed / validTasks) * 100).toFixed(1)) : null,
      avgLatencyMs: total > 0 ? Number((totalLat / total).toFixed(1)) : 0,
      ...(firstErr ? { lastError: firstErr } : {}),
      byBand,
    });
  }

  const classifierLatency = summarizeClassifierLatency({
    provider: dm.provider,
    model: dm.models[0]?.id ?? dm.provider,
    baseUrl: dm.baseUrl,
    latenciesMs: classifierLatenciesMs,
    referenceLatencyMs: options.geminiReferenceDecisionMs,
  });

  // Do NOT solve or persist partial thresholds to SQLite when cancelled mid-run
  if (options.signal?.aborted) {
    return {
      probesEvaluated: probes.length,
      usedClassifier: usedClassifierCount > 0,
      ...(useClassifier ? { classifierProvider: dm.provider } : {}),
      ...(classifierLatency ? { classifierLatency } : {}),
      dryRun,
      ...(executedParallelLanes > 0 ? { parallelLanes: executedParallelLanes } : {}),
      cancelled: true,
      ...(preflight ? { preflight } : {}),
      models: modelSummaries,
      profiles: [],
    };
  }

  // 4. Solve empirical thresholds per profile in order: high -> standard -> frontier
  let workingCalibrator =
    options.calibrator ?? new AutoCalibrator(config, dryRun ? undefined : store);
  if (dryRun && store && !options.calibrator) {
    // Seed an isolated dry-run calibrator without writing back to SQLite
    workingCalibrator = new AutoCalibrator(config);
    for (const rec of store.loadCalibrationStates()) {
      (workingCalibrator as unknown as { states: Map<string, CalibrationRecord> }).states.set(
        rec.pairKey,
        { ...rec },
      );
    }
  } else if (dryRun && options.calibrator) {
    const cloned = new AutoCalibrator(config);
    for (const rec of options.calibrator.getSnapshot()) {
      (cloned as unknown as { states: Map<string, CalibrationRecord> }).states.set(
        rec.pairKey,
        { ...rec },
      );
    }
    workingCalibrator = cloned;
  }

  const orderedBoundaries: Array<{ boundary: CalibrationBoundary; pair?: TierPairInfo }> = [
    { boundary: "high", pair: ladder.highPair },
    { boundary: "standard", pair: ladder.standardPair },
    { boundary: "frontier", pair: ladder.frontierPair },
  ];

  const profileSummaries: ProfileCalibrationSummary[] = [];
  const summaryByKey = new Map(modelSummaries.map((m) => [m.candidateKey, m]));

  for (let i = 0; i < activeProfiles.length; i++) {
    const profileName = activeProfiles[i];
    const profile = config.profiles[profileName];
    const before = readThresholdsSnapshot(workingCalibrator, profileName, profile);
    const updatedBoundaries: CalibrationRecord[] = [];
    const skippedBoundaries: Array<{ boundary: CalibrationBoundary; reason: string }> = [];

    for (const item of orderedBoundaries) {
      const pair = item.pair;
      if (!pair || !pair.lightCand || !pair.smartCand) continue;
      if (pair.lightKey === pair.smartKey) {
        skippedBoundaries.push({
          boundary: item.boundary,
          reason: `Light and smart rungs resolve to identical model (${pair.lightKey})`,
        });
        continue;
      }

      const lightOutcomes = outcomesByModel.get(pair.lightKey);
      const smartOutcomes = outcomesByModel.get(pair.smartKey);
      const lightSummary = summaryByKey.get(pair.lightKey);
      const smartSummary = summaryByKey.get(pair.smartKey);

      if (!lightOutcomes || !smartOutcomes || !lightSummary || !smartSummary) {
        skippedBoundaries.push({
          boundary: item.boundary,
          reason: `Missing provider config for ${pair.lightKey} or ${pair.smartKey}`,
        });
        continue;
      }

      const lightBad =
        Boolean(lightSummary.preflightFailed) ||
        lightSummary.errors === lightSummary.total;
      const smartBad =
        Boolean(smartSummary.preflightFailed) ||
        smartSummary.errors === smartSummary.total;

      if (lightBad || smartBad) {
        const badKey = lightBad ? pair.lightKey : pair.smartKey;
        const badSummary = lightBad ? lightSummary : smartSummary;
        const detail = badSummary.preflightFailed
          ? `preflight failed: ${badSummary.lastError ?? "connection failed"}`
          : `${badSummary.errors}/${badSummary.total} errors${badSummary.lastError ? `: ${badSummary.lastError}` : ""}`;
        skippedBoundaries.push({
          boundary: item.boundary,
          reason: `Upstream unreachable on ${badKey} (${detail}); kept prior threshold`,
        });
        continue;
      }

      const samples: CalibrationSample[] = probes.map((probe) => {
        const lOut = lightOutcomes.get(probe.id)!;
        const sOut = smartOutcomes.get(probe.id)!;
        return {
          riskScore: riskScores.get(probe.id) ?? probe.fallbackRiskScore,
          lightPassed: lOut.passed,
          smartPassed: sOut.passed,
        };
      });

      const rec = workingCalibrator.calibrateBoundaryFromSamples({
        profileName,
        profile,
        boundary: item.boundary,
        samples,
      });
      if (rec) {
        updatedBoundaries.push({ ...rec });
      }
    }

    const after = readThresholdsSnapshot(workingCalibrator, profileName, profile);
    profileSummaries.push({
      profile: profileName,
      before,
      after,
      boundaries: updatedBoundaries,
      skippedBoundaries,
    });

    options.onProgress?.({
      phase: "solve",
      completed: i + 1,
      total: activeProfiles.length,
    });
  }

  return {
    probesEvaluated: probes.length,
    usedClassifier: usedClassifierCount > 0,
    ...(useClassifier ? { classifierProvider: dm.provider } : {}),
    ...(classifierLatency ? { classifierLatency } : {}),
    dryRun,
    ...(executedParallelLanes > 0 ? { parallelLanes: executedParallelLanes } : {}),
    cancelled: false,
    ...(abortedReason ? { abortedReason } : {}),
    ...(preflight ? { preflight } : {}),
    models: modelSummaries,
    profiles: profileSummaries,
  };
}

/**
 * Formats an ActiveCalibrationReport for CLI terminal display.
 */
export function formatActiveCalibrationReport(
  report: ActiveCalibrationReport,
): string {
  const classifierLabel = report.usedClassifier
    ? (report.classifierProvider ?? "gemini")
    : "fallback-prior";
  const lines: string[] = [
    `DecisionRouter Active Calibration (${report.probesEvaluated} probes, classifier=${classifierLabel}, dryRun=${report.dryRun})`,
    ...(report.abortedReason
      ? [`[INFRA ABORT — ${report.abortedReason}]`]
      : report.cancelled
        ? ["[CANCELLED — partial results; saved thresholds unchanged]"]
        : []),
    ...(report.preflight && report.preflight.unreachable > 0
      ? [
          "",
          `Preflight Health Check: ${report.preflight.reachable}/${report.preflight.checked} reachable`,
          ...report.preflight.results.map(
            (r) =>
              `  - ${r.candidateKey}: ${r.ok ? "OK" : "FAIL"} (${r.latencyMs}ms)${r.error ? ` | ${r.error.replace(/\s+/g, " ").trim().slice(0, 200)}` : ""}`,
          ),
        ]
      : []),
    "",
    "Model Probe Results:",
  ];

  for (const m of report.models) {
    const validDenom = m.validTasks ?? m.total;
    const accStr = m.accuracyPct === null ? "n/a" : `${m.accuracyPct}%`;
    const bandStr = (["trivial", "standard", "complex", "frontier"] as BaseTier[])
      .map((b) => `${b}=${m.byBand[b].passed}/${m.byBand[b].total}`)
      .join(" ");
    lines.push(
      `  - ${m.candidateKey} [${m.roles.join(", ")}]: ${m.preflightFailed ? "PREFLIGHT FAIL (n/a)" : `${m.passed}/${validDenom} valid (${accStr})`} | ${m.avgLatencyMs}ms avg${m.errors > 0 ? ` | infraErr=${m.errors}` : ""}${m.lastError ? ` | err=${m.lastError.replace(/\s+/g, " ").trim().slice(0, 200)}` : ""} | ${bandStr}`,
    );
  }

  lines.push("", "Calibrated Profile Thresholds:");
  for (const p of report.profiles) {
    const fmtThresh = (t: ProfileCalibrationSummary["after"]) =>
      [
        t.standardRiskThreshold !== undefined
          ? `std=${t.standardRiskThreshold}`
          : null,
        `high=${t.highRiskThreshold}`,
        t.frontierRiskThreshold !== undefined
          ? `frontier=${t.frontierRiskThreshold}`
          : null,
      ]
        .filter(Boolean)
        .join(" | ");
    lines.push(`  - ${p.profile}: ${fmtThresh(p.before)}  ->  ${fmtThresh(p.after)}`);
    for (const s of p.skippedBoundaries) {
      lines.push(`      [skipped ${s.boundary}] ${s.reason}`);
    }
  }

  if (report.classifierLatency) {
    const cl = report.classifierLatency;
    const kindTag =
      cl.endpointKind !== "gemini" && cl.endpointKind !== "heuristic"
        ? ` [${cl.endpointKind}]`
        : "";
    lines.push(
      "",
      `Decision Model Latency (${cl.provider}/${cl.model}${kindTag}, calls=${cl.calls}): med=${cl.p50Ms}ms avg=${cl.avgMs}ms p95=${cl.p95Ms}ms (min=${cl.minMs}ms, max=${cl.maxMs}ms)`,
    );
    if (cl.geminiApiProjection) {
      const g = cl.geminiApiProjection;
      lines.push(
        `  Theoretical Gemini API Comparison (vs ${g.referenceModel} ~${g.referenceLatencyMs}ms): decDelta=${g.decisionDeltaP50Ms >= 0 ? "-" : "+"}${Math.abs(g.decisionDeltaP50Ms)}ms/task med (${g.decisionSpeedupP50}x) | totalSaved=${(g.projectedTotalTimeSavedMs / 1000).toFixed(2)}s — ${g.note}`,
      );
    }
  }

  return lines.join("\n");
}
