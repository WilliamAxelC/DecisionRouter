#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { getModelPricing, loadConfig } from "../../src/config/loader.js";
import type { ProfileConfig, RouterConfig } from "../../src/config/schema.js";
import {
  AutoCalibrator,
  type TierLadderOverride,
} from "../../src/router/auto-calibrator.js";
import { verifyResponseStructurally } from "../../src/router/cascade.js";
import type { ClassifierDecision } from "../../src/router/gemini-classifier.js";
import type { CalibrationRecord } from "../../src/storage/db.js";
import type {
  CandidateRef,
  CanonicalResponse,
  ThinkingLevel,
} from "../../src/types/ir.js";
import { fetchHardBenchTasks } from "./fetch.js";
import { buildCanonicalRequestForTask } from "./resilient-client.js";
import {
  HARD_BENCHMARK_FAMILIES,
  type DecisionProbeCache,
  type HardBenchmarkFamily,
  type HardBenchTask,
  type HardBenchToolCall,
  type LiveModelResponse,
  type SelfGradeRecord,
} from "./types.js";

interface LadderCliOpts {
  configPath?: string;
  reportPath: string;
  effortDb: string;
  neonDb: string;
  flashDb: string;
  hardDb: string;
  tier1Label: string;
}

interface RungSpec {
  label: string;
  responses: Map<string, LiveModelResponse>;
}

interface LadderArmRow {
  label: string;
  n: number;
  passed: number;
  accuracyPct: number;
  topRetentionPct: number;
  regretCount: number;
  bonusCount: number;
  selfCount: number;
  r1Count: number;
  r2Count: number;
  r3Count: number;
  cascadeCount: number;
  cascadeRecoveredCount: number;
  meanLatencyMs: number;
  p50LatencyMs: number;
  speedupVsTop: number;
  totalCostUsd: number;
  costSavingsVsTopPct: number;
}

interface LadderTraceRow {
  section: string;
  arm: string;
  record: CalibrationRecord;
}

interface LadderFamilyRow {
  family: HardBenchmarkFamily;
  completedPairs: number;
  totalTasks: number;
  r1AccPct: number;
  r2AccPct: number;
  r3AccPct: number;
  oracleAccPct: number;
  qualityAccPct: number;
  balancedAccPct: number;
  calibratedAccPct: number;
  avgRiskScore: number;
}

function parseArgs(argv: string[]): LadderCliOpts {
  let configPath: string | undefined;
  let reportPath = "LADDER_BENCHMARK_REPORT.md";
  let effortDb = "data/benchmarks/hard-suite/effort-acp.db";
  let neonDb = "data/benchmarks/hard-suite/neon-vs-hydrogen-acp.db";
  let flashDb = "data/benchmarks/hard-suite/flash-lite-vs-xhigh.db";
  let hardDb = "data/benchmarks/hard-suite/hard-bench.db";
  let tier1Label = "gemini-3.5-flash-lite";

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--config" && argv[i + 1]) configPath = argv[++i];
    else if (a === "--report" && argv[i + 1]) reportPath = argv[++i];
    else if (a === "--effort-db" && argv[i + 1]) effortDb = argv[++i];
    else if (a === "--neon-db" && argv[i + 1]) neonDb = argv[++i];
    else if (a === "--flash-db" && argv[i + 1]) flashDb = argv[++i];
    else if (a === "--hard-db" && argv[i + 1]) hardDb = argv[++i];
    else if (a === "--tier1-label" && argv[i + 1]) tier1Label = argv[++i];
  }

  return {
    configPath,
    reportPath,
    effortDb,
    neonDb,
    flashDb,
    hardDb,
    tier1Label,
  };
}

function stratifyRoundRobin(tasks: HardBenchTask[]): HardBenchTask[] {
  const byFamily = new Map<string, HardBenchTask[]>();
  for (const t of tasks) {
    const list = byFamily.get(t.family) ?? [];
    list.push(t);
    byFamily.set(t.family, list);
  }
  const out: HardBenchTask[] = [];
  const queues = [...byFamily.values()];
  let idx = 0;
  while (out.length < tasks.length) {
    let pushed = false;
    for (const q of queues) {
      if (idx < q.length) {
        out.push(q[idx]);
        pushed = true;
      }
    }
    if (!pushed) break;
    idx++;
  }
  return out;
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return Number(sorted[idx].toFixed(1));
}

function parseLabelToCandidate(label: string): CandidateRef {
  const [modelPart, thinkingPart] = label.split("@");
  const validLevel: ThinkingLevel | undefined =
    thinkingPart === "MINIMAL" ||
    thinkingPart === "LOW" ||
    thinkingPart === "MEDIUM" ||
    thinkingPart === "HIGH" ||
    thinkingPart === "XHIGH"
      ? thinkingPart
      : undefined;
  return {
    provider: "gemini",
    model: modelPart || label,
    ...(validLevel ? { thinkingLevel: validLevel } : {}),
  };
}

function costForResponse(
  config: RouterConfig,
  modelLabel: string,
  res: LiveModelResponse,
): number {
  const baseModel = modelLabel.split("@")[0];
  const pricing = getModelPricing(config, "gemini", baseModel);
  return (
    (res.promptTokens * pricing.inputPer1M +
      (res.outputTokens + res.thinkingTokens) * pricing.outputPer1M) /
    1_000_000
  );
}

function openDbReadOnly(dbPath: string): DatabaseSync | null {
  const abs = path.resolve(dbPath);
  if (!fs.existsSync(abs)) return null;
  return new DatabaseSync(abs, { readOnly: true });
}

function mergeDecisions(
  dbPaths: string[],
): Map<string, DecisionProbeCache> {
  const out = new Map<string, DecisionProbeCache>();
  for (const p of dbPaths) {
    const db = openDbReadOnly(p);
    if (!db) continue;
    try {
      const rows = db
        .prepare(`SELECT * FROM decision_cache`)
        .all() as Array<Record<string, unknown>>;
      for (const r of rows) {
        const taskId = String(r.task_id);
        if (out.has(taskId)) continue;
        out.set(taskId, {
          taskId,
          rawDecision: JSON.parse(String(r.classification_json)) as ClassifierDecision,
          latencyMs: Number(r.latency_ms),
          updatedAtMs: Number(r.updated_at_ms),
        });
      }
    } catch {
      // ignore missing table
    } finally {
      db.close();
    }
  }
  return out;
}

function mergeSelfGrades(dbPaths: string[]): Map<string, SelfGradeRecord> {
  const out = new Map<string, SelfGradeRecord>();
  for (const p of dbPaths) {
    const db = openDbReadOnly(p);
    if (!db) continue;
    try {
      const rows = db
        .prepare(`SELECT * FROM self_grades`)
        .all() as Array<Record<string, unknown>>;
      for (const r of rows) {
        const taskId = String(r.task_id);
        const profile = String(r.profile);
        const rec: SelfGradeRecord = {
          taskId,
          profile,
          answerText: String(r.answer_text),
          passed: Number(r.passed) === 1,
          gradeDetail: String(r.grade_detail),
          updatedAtMs: Number(r.updated_at_ms),
        };
        const key = `${taskId}:${profile}`;
        if (!out.has(key)) out.set(key, rec);
        if (!out.has(taskId)) out.set(taskId, rec);
      }
    } catch {
      // ignore missing table
    } finally {
      db.close();
    }
  }
  return out;
}

function mergeLiveResponses(
  sources: Array<{ dbPath: string; role: "light" | "high" }>,
): Map<string, LiveModelResponse> {
  const out = new Map<string, LiveModelResponse>();
  for (const src of sources) {
    const db = openDbReadOnly(src.dbPath);
    if (!db) continue;
    try {
      const rows = db
        .prepare(`SELECT * FROM live_responses WHERE model_role = ?`)
        .all(src.role) as Array<Record<string, unknown>>;
      for (const r of rows) {
        const taskId = String(r.task_id);
        if (out.has(taskId)) continue;
        const payload = JSON.parse(String(r.response_json)) as {
          text?: string;
          thinkingText?: string;
          toolCalls?: HardBenchToolCall[];
          finishReason?: string;
          httpStatus?: number;
        };
        out.set(taskId, {
          taskId,
          modelRole: src.role,
          modelName: String(r.model_name),
          text: payload.text ?? "",
          thinkingText: payload.thinkingText,
          toolCalls: payload.toolCalls ?? [],
          finishReason: payload.finishReason ?? "STOP",
          httpStatus: payload.httpStatus ?? 200,
          latencyMs: Number(r.latency_ms),
          promptTokens: Number(r.prompt_tokens),
          outputTokens: Number(r.output_tokens),
          thinkingTokens: Number(r.thinking_tokens),
          passed: Number(r.passed) === 1,
          gradeDetail: String(r.grade_detail),
          updatedAtMs: Number(r.updated_at_ms),
        });
      }
    } catch {
      // ignore missing table
    } finally {
      db.close();
    }
  }
  return out;
}

function checkStructuralCascade(
  task: HardBenchTask,
  res: LiveModelResponse,
  modelLabel: string,
): { triggered: boolean; verifyMs: number } {
  const req = buildCanonicalRequestForTask(task, "auto:quality", false);
  const casRes: CanonicalResponse = {
    id: task.id,
    model: modelLabel.split("@")[0],
    stopReason: res.finishReason === "MAX_TOKENS" ? "max_tokens" : "end_turn",
    content: [
      ...(res.text ? [{ type: "text" as const, text: res.text }] : []),
      ...(res.toolCalls ?? []).map((tc, i) => ({
        type: "tool_use" as const,
        id: `tc_${i}`,
        name: tc.name,
        input: tc.arguments,
      })),
    ],
    usage: {
      inputTokens: res.promptTokens,
      outputTokens: res.outputTokens,
    },
  };
  const t0 = performance.now();
  const struct = verifyResponseStructurally(req, casRes);
  return {
    triggered: !struct.ok,
    verifyMs: Number((performance.now() - t0).toFixed(2)),
  };
}

function canSelfAnswerTask(
  task: HardBenchTask,
  probe: DecisionProbeCache,
  profile: ProfileConfig,
): boolean {
  const d = probe.rawDecision;
  const riskScore = d.riskScore ?? 0.5;
  return (
    profile.allowSelfAnswer &&
    (task.tools?.length ?? 0) === 0 &&
    Boolean(d.directAnswer) &&
    (d.signals?.selfAnswerConfidence ?? 0) >= profile.selfConfidenceMin &&
    riskScore < profile.selfMaxRisk
  );
}

function evaluateLadderSection(params: {
  sectionName: string;
  config: RouterConfig;
  allTasks: HardBenchTask[];
  decisions: Map<string, DecisionProbeCache>;
  selfGrades: Map<string, SelfGradeRecord>;
  r1: RungSpec;
  r2: RungSpec;
  r3: RungSpec;
  extraSingleModels: RungSpec[];
  extraTwoModelPairs: Array<{ label: string; light: RungSpec; smart: RungSpec }>;
}): {
  pairedTasks: HardBenchTask[];
  arms: LadderArmRow[];
  traces: LadderTraceRow[];
  families: LadderFamilyRow[];
} {
  const {
    sectionName,
    config,
    allTasks,
    decisions,
    selfGrades,
    r1,
    r2,
    r3,
    extraSingleModels,
    extraTwoModelPairs,
  } = params;

  const pairedTasks = allTasks.filter(
    (t) =>
      decisions.has(t.id) &&
      r1.responses.has(t.id) &&
      r2.responses.has(t.id) &&
      r3.responses.has(t.id),
  );
  const n = pairedTasks.length;
  const traces: LadderTraceRow[] = [];

  const topPassedTotal = pairedTasks.filter(
    (t) => r3.responses.get(t.id)!.passed,
  ).length;
  const topMeanLat =
    n > 0
      ? pairedTasks.reduce((s, t) => s + r3.responses.get(t.id)!.latencyMs, 0) / n
      : 0;
  const topTotalCost = pairedTasks.reduce(
    (s, t) => s + costForResponse(config, r3.label, r3.responses.get(t.id)!),
    0,
  );

  const finalizeArm = (acc: {
    label: string;
    passed: number;
    regret: number;
    bonus: number;
    selfCount: number;
    r1Count: number;
    r2Count: number;
    r3Count: number;
    cascadeCount: number;
    cascadeRecoveredCount: number;
    lats: number[];
    totalCost: number;
  }): LadderArmRow => {
    const meanLat = n > 0 ? acc.lats.reduce((a, b) => a + b, 0) / n : 0;
    return {
      label: acc.label,
      n,
      passed: acc.passed,
      accuracyPct: n > 0 ? Number(((acc.passed / n) * 100).toFixed(1)) : 0,
      topRetentionPct:
        topPassedTotal > 0
          ? Number(((acc.passed / topPassedTotal) * 100).toFixed(1))
          : 0,
      regretCount: acc.regret,
      bonusCount: acc.bonus,
      selfCount: acc.selfCount,
      r1Count: acc.r1Count,
      r2Count: acc.r2Count,
      r3Count: acc.r3Count,
      cascadeCount: acc.cascadeCount,
      cascadeRecoveredCount: acc.cascadeRecoveredCount,
      meanLatencyMs: Number(meanLat.toFixed(1)),
      p50LatencyMs: percentile(acc.lats, 50),
      speedupVsTop:
        meanLat > 0 && topMeanLat > 0
          ? Number((topMeanLat / meanLat).toFixed(2))
          : 1,
      totalCostUsd: Number(acc.totalCost.toFixed(6)),
      costSavingsVsTopPct:
        topTotalCost > 0
          ? Number((((topTotalCost - acc.totalCost) / topTotalCost) * 100).toFixed(1))
          : 0,
    };
  };

  const buildSingleModelArm = (
    spec: RungSpec,
    slot: "r1" | "r2" | "r3",
  ): LadderArmRow | null => {
    if (!pairedTasks.every((t) => spec.responses.has(t.id))) return null;
    let passed = 0;
    let regret = 0;
    let bonus = 0;
    let totalCost = 0;
    const lats: number[] = [];

    for (const t of pairedTasks) {
      const res = spec.responses.get(t.id)!;
      const top = r3.responses.get(t.id)!;
      if (res.passed) passed++;
      if (top.passed && !res.passed) regret++;
      if (res.passed && !top.passed) bonus++;
      lats.push(res.latencyMs);
      totalCost += costForResponse(config, spec.label, res);
    }

    return finalizeArm({
      label: `Single: ${spec.label}`,
      passed,
      regret,
      bonus,
      selfCount: 0,
      r1Count: slot === "r1" ? n : 0,
      r2Count: slot === "r2" ? n : 0,
      r3Count: slot === "r3" ? n : 0,
      cascadeCount: 0,
      cascadeRecoveredCount: 0,
      lats,
      totalCost,
    });
  };

  const buildTwoModelCalibratedArm = (
    label: string,
    light: RungSpec,
    smart: RungSpec,
  ): LadderArmRow | null => {
    if (
      !pairedTasks.every(
        (t) => light.responses.has(t.id) && smart.responses.has(t.id),
      )
    ) {
      return null;
    }

    const qProfile = config.profiles["auto:quality"] ?? config.profiles.auto;
    const calibrator = new AutoCalibrator(config);
    const pair: TierLadderOverride = {
      lightCand: parseLabelToCandidate(light.label),
      smartCand: parseLabelToCandidate(smart.label),
    };

    let passed = 0;
    let regret = 0;
    let bonus = 0;
    let selfCount = 0;
    let r1Count = 0;
    let r3Count = 0;
    let cascadeCount = 0;
    let cascadeRecoveredCount = 0;
    let totalCost = 0;
    const lats: number[] = [];

    for (const t of pairedTasks) {
      const probe = decisions.get(t.id)!;
      const l = light.responses.get(t.id)!;
      const s = smart.responses.get(t.id)!;
      const top = r3.responses.get(t.id)!;
      const riskScore = probe.rawDecision.riskScore ?? 0.5;
      const cal = calibrator.getEffectiveThresholds("auto:quality", qProfile, pair);

      let taskPassed = false;
      let taskLat = probe.latencyMs;
      let taskCost = 0;

      if (canSelfAnswerTask(t, probe, qProfile)) {
        selfCount++;
        const sg = selfGrades.get(`${t.id}:auto:quality`) ?? selfGrades.get(t.id);
        taskPassed = sg ? sg.passed : false;
      } else if (riskScore >= cal.highRiskThreshold) {
        r3Count++;
        taskPassed = s.passed;
        taskLat += s.latencyMs;
        taskCost += costForResponse(config, smart.label, s);
      } else {
        const cas = qProfile.cascadeVerifyEnabled
          ? checkStructuralCascade(t, l, light.label)
          : { triggered: false, verifyMs: 0 };
        if (cas.triggered) {
          cascadeCount++;
          taskPassed = s.passed;
          if (!l.passed && s.passed) cascadeRecoveredCount++;
          taskLat += l.latencyMs + cas.verifyMs + s.latencyMs;
          taskCost +=
            costForResponse(config, light.label, l) +
            costForResponse(config, smart.label, s);
        } else {
          r1Count++;
          taskPassed = l.passed;
          taskLat += l.latencyMs;
          taskCost += costForResponse(config, light.label, l);
        }
        calibrator.recordLightOutcome({
          profileName: "auto:quality",
          profile: qProfile,
          boundary: "high",
          riskScore,
          failed: !l.passed && s.passed,
          overridePair: pair,
        });
      }

      if (taskPassed) passed++;
      if (top.passed && !taskPassed) regret++;
      if (taskPassed && !top.passed) bonus++;
      lats.push(taskLat);
      totalCost += taskCost;
    }

    for (const rec of calibrator.getSnapshot()) {
      traces.push({ section: sectionName, arm: label, record: rec });
    }

    return finalizeArm({
      label,
      passed,
      regret,
      bonus,
      selfCount,
      r1Count,
      r2Count: 0,
      r3Count,
      cascadeCount,
      cascadeRecoveredCount,
      lats,
      totalCost,
    });
  };

  const evaluateThreeRung = (
    profileName: string,
    label: string,
    useAutoCalibrator: boolean,
  ): {
    row: LadderArmRow;
    passMap: Map<string, boolean>;
  } => {
    const profile =
      config.profiles[profileName] ??
      config.profiles.auto ??
      Object.values(config.profiles)[0];
    const calibrator = useAutoCalibrator ? new AutoCalibrator(config) : undefined;
    const r1Cand = parseLabelToCandidate(r1.label);
    const r2Cand = parseLabelToCandidate(r2.label);
    const r3Cand = parseLabelToCandidate(r3.label);
    const ladderPair: TierLadderOverride | undefined = useAutoCalibrator
      ? {
          trivialCand: r1Cand,
          lightCand: r1Cand,
          smartCand: r2Cand,
          frontierCand: r3Cand,
        }
      : undefined;

    let passed = 0;
    let regret = 0;
    let bonus = 0;
    let selfCount = 0;
    let r1Count = 0;
    let r2Count = 0;
    let r3Count = 0;
    let cascadeCount = 0;
    let cascadeRecoveredCount = 0;
    let totalCost = 0;
    const lats: number[] = [];
    const passMap = new Map<string, boolean>();

    for (const t of pairedTasks) {
      const probe = decisions.get(t.id)!;
      const res1 = r1.responses.get(t.id)!;
      const res2 = r2.responses.get(t.id)!;
      const res3 = r3.responses.get(t.id)!;
      const riskScore = probe.rawDecision.riskScore ?? 0.5;

      const cal = calibrator?.getEffectiveThresholds(
        profileName,
        profile,
        ladderPair,
      );
      const highThresh = cal ? cal.highRiskThreshold : profile.highRiskThreshold;
      const frontierThresh = cal
        ? cal.frontierRiskThreshold
        : profile.frontierRiskThreshold;

      let taskPassed = false;
      let taskLat = probe.latencyMs;
      let taskCost = 0;

      if (canSelfAnswerTask(t, probe, profile)) {
        selfCount++;
        const sg =
          selfGrades.get(`${t.id}:${profileName}`) ?? selfGrades.get(t.id);
        taskPassed = sg ? sg.passed : false;
      } else if (riskScore >= frontierThresh && profile.maxTier === "frontier") {
        r3Count++;
        taskPassed = res3.passed;
        taskLat += res3.latencyMs;
        taskCost += costForResponse(config, r3.label, res3);
      } else if (
        riskScore >= highThresh &&
        profile.maxTier !== "trivial" &&
        profile.maxTier !== "standard"
      ) {
        const cas =
          profile.cascadeVerifyEnabled && profile.maxTier === "frontier"
            ? checkStructuralCascade(t, res2, r2.label)
            : { triggered: false, verifyMs: 0 };
        if (cas.triggered) {
          cascadeCount++;
          taskPassed = res3.passed;
          if (!res2.passed && res3.passed) cascadeRecoveredCount++;
          taskLat += res2.latencyMs + cas.verifyMs + res3.latencyMs;
          taskCost +=
            costForResponse(config, r2.label, res2) +
            costForResponse(config, r3.label, res3);
        } else {
          r2Count++;
          taskPassed = res2.passed;
          taskLat += res2.latencyMs;
          taskCost += costForResponse(config, r2.label, res2);
        }
        calibrator?.recordLightOutcome({
          profileName,
          profile,
          boundary: "frontier",
          riskScore,
          failed: !res2.passed && res3.passed,
          overridePair: ladderPair,
        });
      } else {
        const cas =
          profile.cascadeVerifyEnabled &&
          profile.maxTier !== "trivial" &&
          profile.maxTier !== "standard"
            ? checkStructuralCascade(t, res1, r1.label)
            : { triggered: false, verifyMs: 0 };
        if (cas.triggered) {
          cascadeCount++;
          taskPassed = res2.passed;
          if (!res1.passed && res2.passed) cascadeRecoveredCount++;
          taskLat += res1.latencyMs + cas.verifyMs + res2.latencyMs;
          taskCost +=
            costForResponse(config, r1.label, res1) +
            costForResponse(config, r2.label, res2);
        } else {
          r1Count++;
          taskPassed = res1.passed;
          taskLat += res1.latencyMs;
          taskCost += costForResponse(config, r1.label, res1);
        }
        calibrator?.recordLightOutcome({
          profileName,
          profile,
          boundary: "high",
          riskScore,
          failed: !res1.passed && (res2.passed || res3.passed),
          overridePair: ladderPair,
        });
      }

      if (taskPassed) passed++;
      if (res3.passed && !taskPassed) regret++;
      if (taskPassed && !res3.passed) bonus++;
      lats.push(taskLat);
      totalCost += taskCost;
      passMap.set(t.id, taskPassed);
    }

    if (calibrator) {
      for (const rec of calibrator.getSnapshot()) {
        traces.push({ section: sectionName, arm: label, record: rec });
      }
    }

    return {
      row: finalizeArm({
        label,
        passed,
        regret,
        bonus,
        selfCount,
        r1Count,
        r2Count,
        r3Count,
        cascadeCount,
        cascadeRecoveredCount,
        lats,
        totalCost,
      }),
      passMap,
    };
  };

  const buildThreeRungOracleArm = (): LadderArmRow => {
    let passed = 0;
    let r1Count = 0;
    let r2Count = 0;
    let r3Count = 0;
    let totalCost = 0;
    const lats: number[] = [];

    for (const t of pairedTasks) {
      const res1 = r1.responses.get(t.id)!;
      const res2 = r2.responses.get(t.id)!;
      const res3 = r3.responses.get(t.id)!;
      if (res1.passed) {
        passed++;
        r1Count++;
        lats.push(res1.latencyMs);
        totalCost += costForResponse(config, r1.label, res1);
      } else if (res2.passed) {
        passed++;
        r2Count++;
        lats.push(res2.latencyMs);
        totalCost += costForResponse(config, r2.label, res2);
      } else if (res3.passed) {
        passed++;
        r3Count++;
        lats.push(res3.latencyMs);
        totalCost += costForResponse(config, r3.label, res3);
      } else {
        r1Count++;
        lats.push(res1.latencyMs);
        totalCost += costForResponse(config, r1.label, res1);
      }
    }

    return finalizeArm({
      label: "3-Rung Oracle Ceiling",
      passed,
      regret: 0,
      bonus: Math.max(0, passed - topPassedTotal),
      selfCount: 0,
      r1Count,
      r2Count,
      r3Count,
      cascadeCount: 0,
      cascadeRecoveredCount: 0,
      lats,
      totalCost,
    });
  };

  const arms: LadderArmRow[] = [];
  const seenSingleLabels = new Set<string>();
  const addSingle = (spec: RungSpec, slot: "r1" | "r2" | "r3") => {
    if (seenSingleLabels.has(spec.label)) return;
    const row = buildSingleModelArm(spec, slot);
    if (row) {
      seenSingleLabels.add(spec.label);
      arms.push(row);
    }
  };
  addSingle(r1, "r1");
  addSingle(r2, "r2");
  for (const extra of extraSingleModels) {
    addSingle(extra, "r2");
  }
  addSingle(r3, "r3");

  for (const pair of extraTwoModelPairs) {
    const row = buildTwoModelCalibratedArm(pair.label, pair.light, pair.smart);
    if (row) arms.push(row);
  }

  arms.push(buildThreeRungOracleArm());
  const qRes = evaluateThreeRung("auto:quality", "3-Rung Static: auto:quality", false);
  const bRes = evaluateThreeRung("auto:balanced", "3-Rung Static: auto:balanced", false);
  const eRes = evaluateThreeRung("auto:eco", "3-Rung Static: auto:eco", false);
  const calRes = evaluateThreeRung(
    "auto:quality",
    "3-Rung AutoCalibrator (auto:calibrated)",
    true,
  );
  arms.push(qRes.row, bRes.row, eRes.row, calRes.row);

  const families: LadderFamilyRow[] = HARD_BENCHMARK_FAMILIES.map((fam) => {
    const allInFam = allTasks.filter((t) => t.family === fam);
    const doneInFam = pairedTasks.filter((t) => t.family === fam);
    const k = doneInFam.length;
    const pct = (cnt: number) => (k > 0 ? Number(((cnt / k) * 100).toFixed(1)) : 0);

    let p1 = 0;
    let p2 = 0;
    let p3 = 0;
    let po = 0;
    let pq = 0;
    let pb = 0;
    let pc = 0;
    let riskSum = 0;

    for (const t of doneInFam) {
      const a1 = r1.responses.get(t.id)!.passed;
      const a2 = r2.responses.get(t.id)!.passed;
      const a3 = r3.responses.get(t.id)!.passed;
      if (a1) p1++;
      if (a2) p2++;
      if (a3) p3++;
      if (a1 || a2 || a3) po++;
      if (qRes.passMap.get(t.id)) pq++;
      if (bRes.passMap.get(t.id)) pb++;
      if (calRes.passMap.get(t.id)) pc++;
      riskSum += decisions.get(t.id)!.rawDecision.riskScore ?? 0.5;
    }

    return {
      family: fam,
      completedPairs: k,
      totalTasks: allInFam.length,
      r1AccPct: pct(p1),
      r2AccPct: pct(p2),
      r3AccPct: pct(p3),
      oracleAccPct: pct(po),
      qualityAccPct: pct(pq),
      balancedAccPct: pct(pb),
      calibratedAccPct: pct(pc),
      avgRiskScore: k > 0 ? Number((riskSum / k).toFixed(3)) : 0,
    };
  });

  return { pairedTasks, arms, traces, families };
}

function renderArmTable(arms: LadderArmRow[], topLabel: string): string[] {
  const lines = [
    `| Arm / Profile | Accuracy | Retention vs \`${topLabel}\` | Regret | Bonus | Split (\`self / r1 / r2 / r3\`) | Mean / p50 Latency | Speedup | Cost USD (Savings) |`,
    `| --- | --- | --- | --- | --- | --- | --- | --- | --- |`,
  ];
  for (const a of arms) {
    lines.push(
      `| ${a.label} | **${a.passed}/${a.n} (${a.accuracyPct}%)** | ${a.topRetentionPct}% | ${a.regretCount} | ${a.bonusCount} | ${a.selfCount} / ${a.r1Count} / ${a.r2Count} / ${a.r3Count} (${a.cascadeCount} cas, ${a.cascadeRecoveredCount} rec) | ${a.meanLatencyMs}ms / ${a.p50LatencyMs}ms | **${a.speedupVsTop}x** | $${a.totalCostUsd.toFixed(6)} (${a.costSavingsVsTopPct}%) |`,
    );
  }
  return lines;
}

function renderFamilyTable(
  families: LadderFamilyRow[],
  r1Label: string,
  r2Label: string,
  r3Label: string,
): string[] {
  const lines = [
    `| Benchmark Family | Pairs | \`${r1Label}\` | \`${r2Label}\` | \`${r3Label}\` | 3-Rung Oracle | \`auto:quality\` | \`auto:balanced\` | \`auto:calibrated\` | Avg \`riskScore\` |`,
    `| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |`,
  ];
  for (const f of families) {
    lines.push(
      `| \`${f.family}\` | ${f.completedPairs}/${f.totalTasks} | ${f.r1AccPct}% | ${f.r2AccPct}% | **${f.r3AccPct}%** | ${f.oracleAccPct}% | ${f.qualityAccPct}% | ${f.balancedAccPct}% | **${f.calibratedAccPct}%** | ${f.avgRiskScore.toFixed(3)} |`,
    );
  }
  return lines;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const { config } = loadConfig(opts.configPath);
  const rawTasks = await fetchHardBenchTasks();
  const tasks = stratifyRoundRobin(rawTasks);

  const decisions = mergeDecisions([
    opts.effortDb,
    opts.neonDb,
    opts.flashDb,
    opts.hardDb,
  ]);
  const selfGrades = mergeSelfGrades([
    opts.effortDb,
    opts.neonDb,
    opts.flashDb,
    opts.hardDb,
  ]);

  const flashSources: Array<{ dbPath: string; role: "light" | "high" }> = [
    { dbPath: opts.flashDb, role: "light" },
    ...(opts.tier1Label === "gemini-3.8-flash"
      ? [{ dbPath: opts.hardDb, role: "light" as const }]
      : []),
  ];
  const flashMap = mergeLiveResponses(flashSources);
  const hLowMap = mergeLiveResponses([{ dbPath: opts.effortDb, role: "light" }]);
  const hMedMap = mergeLiveResponses([{ dbPath: opts.neonDb, role: "light" }]);
  const hXhighMap = mergeLiveResponses([
    { dbPath: opts.effortDb, role: "high" },
    { dbPath: opts.flashDb, role: "high" },
  ]);
  const neonHighMap = mergeLiveResponses([{ dbPath: opts.neonDb, role: "high" }]);

  const flashSpec: RungSpec = { label: opts.tier1Label, responses: flashMap };
  const hLowSpec: RungSpec = { label: "gemini-4-hydrogen@LOW", responses: hLowMap };
  const hMedSpec: RungSpec = { label: "gemini-4-hydrogen@MEDIUM", responses: hMedMap };
  const hXhighSpec: RungSpec = { label: "gemini-4-hydrogen@XHIGH", responses: hXhighMap };
  const neonHighSpec: RungSpec = { label: "gemini-4-neon@HIGH", responses: neonHighMap };

  const tier1Short = opts.tier1Label.replace(/^gemini-/, "");
  const sec1 = evaluateLadderSection({
    sectionName: `${tier1Short} -> hydrogen@MEDIUM -> neon@HIGH`,
    config,
    allTasks: tasks,
    decisions,
    selfGrades,
    r1: flashSpec,
    r2: hMedSpec,
    r3: neonHighSpec,
    extraSingleModels: [hLowSpec, hXhighSpec],
    extraTwoModelPairs: [
      {
        label: `2-Tier Calibrated: ${tier1Short} => hydrogen@XHIGH`,
        light: flashSpec,
        smart: hXhighSpec,
      },
      {
        label: "2-Tier Calibrated: hydrogen@LOW => hydrogen@XHIGH",
        light: hLowSpec,
        smart: hXhighSpec,
      },
      {
        label: "2-Tier Calibrated: hydrogen@MEDIUM => neon@HIGH",
        light: hMedSpec,
        smart: neonHighSpec,
      },
    ],
  });

  const sec2 = evaluateLadderSection({
    sectionName: "hydrogen@LOW -> hydrogen@MEDIUM -> neon@HIGH (ACP)",
    config,
    allTasks: tasks,
    decisions,
    selfGrades,
    r1: hLowSpec,
    r2: hMedSpec,
    r3: neonHighSpec,
    extraSingleModels: [hXhighSpec],
    extraTwoModelPairs: [
      {
        label: "2-Tier Calibrated: hydrogen@LOW => hydrogen@XHIGH",
        light: hLowSpec,
        smart: hXhighSpec,
      },
      {
        label: "2-Tier Calibrated: hydrogen@MEDIUM => neon@HIGH",
        light: hMedSpec,
        smart: neonHighSpec,
      },
      {
        label: "2-Tier Calibrated: hydrogen@LOW => neon@HIGH",
        light: hLowSpec,
        smart: neonHighSpec,
      },
    ],
  });

  const allTraces = [...sec1.traces, ...sec2.traces];
  const lines: string[] = [
    `# DecisionRouter v2 — Multi-Rung Ladder & AutoCalibrator Benchmark Report`,
    ``,
    `- **Generated:** ${new Date().toISOString()}`,
    `- **Dataset Scope:** ${tasks.length} real unsaturated tasks across 9 public benchmarks (\`BigCodeBench-Hard\`, \`AIME 2025\`, \`LiveBench Reasoning/Math/Data\`, \`SimpleQA Verified\`, \`IFEval\`, \`BFCL v4\`, \`MultiChallenge\`)`,
    `- **Cached Responses Available:** \`${opts.tier1Label}\` (${flashMap.size}/80), \`gemini-4-hydrogen@LOW\` (${hLowMap.size}/80), \`gemini-4-hydrogen@MEDIUM\` (${hMedMap.size}/80), \`gemini-4-hydrogen@XHIGH\` (${hXhighMap.size}/80), \`gemini-4-neon@HIGH\` (${neonHighMap.size}/80), \`gemini-decision-1\` (${decisions.size}/80)`,
    ``,
    `## 1. Mixed-Family 3-Rung Ladder: \`${opts.tier1Label}\` → \`gemini-4-hydrogen@MEDIUM\` → \`gemini-4-neon@HIGH\` (${sec1.pairedTasks.length}/${tasks.length} Paired Tasks)`,
    ``,
    ...(sec1.pairedTasks.length > 0
      ? renderArmTable(sec1.arms, neonHighSpec.label)
      : [`> No tasks yet have all 3 models (\`${opts.tier1Label}\`, \`hydrogen@MEDIUM\`, \`neon@HIGH\`).`]),
    ``,
    `## 2. Full ACP 3-Rung Ladder: \`gemini-4-hydrogen@LOW\` → \`gemini-4-hydrogen@MEDIUM\` → \`gemini-4-neon@HIGH\` (${sec2.pairedTasks.length}/${tasks.length} Paired Tasks)`,
    ``,
    ...(sec2.pairedTasks.length > 0
      ? renderArmTable(sec2.arms, neonHighSpec.label)
      : [`> No tasks yet have all 3 ACP models (\`hydrogen@LOW\`, \`hydrogen@MEDIUM\`, \`neon@HIGH\`).`]),
    ``,
    `## 3. Learned \`AutoCalibrator\` Threshold Traces`,
    ``,
    `| Section | Arm | Pair / Boundary Key | Prior | Final | Delta | Target Fail | EWMA Fail | Samples | Failures |`,
    `| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |`,
    ...allTraces.map((tr) => {
      const r = tr.record;
      const delta = (r.effectiveThreshold - r.priorThreshold).toFixed(4);
      const sign = Number(delta) > 0 ? `+${delta}` : delta;
      return `| ${tr.section} | ${tr.arm} | \`${r.pairKey}\` | ${r.priorThreshold.toFixed(4)} | **${r.effectiveThreshold.toFixed(4)}** | ${sign} | ${r.targetFailureRate.toFixed(3)} | ${r.ewmaFailureRate.toFixed(3)} | ${r.lightSamples} | ${r.lightFailures} |`;
    }),
    ``,
    `## 4. Per-Benchmark Breakdown — Mixed-Family 3-Rung Ladder (${sec1.pairedTasks.length}/${tasks.length})`,
    ``,
    ...renderFamilyTable(sec1.families, flashSpec.label, hMedSpec.label, neonHighSpec.label),
    ``,
  ];

  if (sec1.pairedTasks.length < sec2.pairedTasks.length) {
    lines.push(
      `## 5. Per-Benchmark Breakdown — Full ACP 3-Rung Ladder (${sec2.pairedTasks.length}/${tasks.length})`,
      ``,
      ...renderFamilyTable(sec2.families, hLowSpec.label, hMedSpec.label, neonHighSpec.label),
      ``,
    );
  }

  const outAbs = path.resolve(opts.reportPath);
  fs.writeFileSync(outAbs, lines.join("\n"), "utf8");
  console.log(
    `[Ladder] Wrote ${opts.reportPath} (sec1=${sec1.pairedTasks.length}/${tasks.length}, sec2=${sec2.pairedTasks.length}/${tasks.length})`,
  );
}

main().catch((err) => {
  console.error("[Ladder] Fatal error:", err);
  process.exit(1);
});
