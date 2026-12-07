#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadConfig } from "../../src/config/loader.js";
import type { RouterConfig } from "../../src/config/schema.js";
import { verifyResponseStructurally } from "../../src/router/cascade.js";
import type { ClassifierDecision } from "../../src/router/gemini-classifier.js";
import type { CanonicalResponse, ThinkingLevel } from "../../src/types/ir.js";
import { ResilientAcpPool } from "./acp-pool.js";
import { fetchHardBenchTasks } from "./fetch.js";
import { gradeHardTaskResponse, type DecisionNoulJudgeFn } from "./graders.js";
import {
  buildHardBenchmarkReportData,
  renderHardBenchmarkReport,
  type HardBenchmarkReportData,
} from "./report.js";
import {
  buildCanonicalRequestForTask,
  type LiveGenerationOutput,
  ResilientGeminiPool,
} from "./resilient-client.js";
import type {
  CascadeCheckRecord,
  DecisionProbeCache,
  HardBenchTask,
  HardBenchToolCall,
  LiveModelResponse,
  SelfGradeRecord,
} from "./types.js";

interface CliOpts {
  configPath?: string;
  refresh: boolean;
  statusOnly: boolean;
  regrade: boolean;
  maxHours: number;
  notify: boolean;
  dbPath: string;
  reportPath: string;
  backend: "gemini" | "acp";
  acpProfiles: string[];
  acpConcurrency: number;
  lightModel?: string;
  lightThinking?: ThinkingLevel;
  highModel?: string;
  highThinking?: ThinkingLevel;
  seedDecisionsDb?: string;
  seedLightFrom?: string;
  seedHighFrom?: string;
}

function parseThinkingLevelArg(raw: string | undefined): ThinkingLevel | undefined {
  if (!raw) return undefined;
  const up = raw.trim().toUpperCase();
  if (
    up === "MINIMAL" ||
    up === "LOW" ||
    up === "MEDIUM" ||
    up === "HIGH" ||
    up === "XHIGH"
  ) {
    return up;
  }
  return undefined;
}

function parseCliArgs(argv: string[]): CliOpts {
  let configPath: string | undefined;
  let refresh = false;
  let statusOnly = false;
  let regrade = false;
  let maxHours = 72;
  let notify = false;
  let dbPath = "data/benchmarks/hard-suite/hard-bench.db";
  let reportPath = "HARD_BENCHMARK_REPORT.md";
  let backend: "gemini" | "acp" = "gemini";
  let acpProfiles = ["agy", "agy2", "agy3", "agy5"];
  let acpConcurrency = 4;
  let lightModel: string | undefined;
  let lightThinking: ThinkingLevel | undefined;
  let highModel: string | undefined;
  let highThinking: ThinkingLevel | undefined;
  let seedDecisionsDb: string | undefined;
  let seedLightFrom: string | undefined;
  let seedHighFrom: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--config" && argv[i + 1]) configPath = argv[++i];
    else if (a === "--refresh") refresh = true;
    else if (a === "--status") statusOnly = true;
    else if (a === "--regrade") regrade = true;
    else if (a === "--notify") notify = true;
    else if (a === "--max-hours" && argv[i + 1]) {
      maxHours = Math.max(0.01, Number(argv[++i]) || 72);
    } else if (a === "--db" && argv[i + 1]) {
      dbPath = argv[++i];
    } else if (a === "--report" && argv[i + 1]) {
      reportPath = argv[++i];
    } else if (a === "--backend" && argv[i + 1]) {
      const b = argv[++i].trim().toLowerCase();
      backend = b === "acp" ? "acp" : "gemini";
    } else if (a === "--acp-profiles" && argv[i + 1]) {
      const parsed = argv[++i]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (parsed.length > 0) acpProfiles = parsed;
    } else if (a === "--acp-concurrency" && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n)) acpConcurrency = Math.max(1, Math.min(4, Math.floor(n)));
    } else if (a === "--light-model" && argv[i + 1]) {
      lightModel = argv[++i];
    } else if (a === "--light-thinking" && argv[i + 1]) {
      lightThinking = parseThinkingLevelArg(argv[++i]);
    } else if (a === "--high-model" && argv[i + 1]) {
      highModel = argv[++i];
    } else if (a === "--high-thinking" && argv[i + 1]) {
      highThinking = parseThinkingLevelArg(argv[++i]);
    } else if (a === "--seed-decisions" && argv[i + 1]) {
      seedDecisionsDb = argv[++i];
    } else if (a === "--seed-light-from" && argv[i + 1]) {
      seedLightFrom = argv[++i];
    } else if (a === "--seed-high-from" && argv[i + 1]) {
      seedHighFrom = argv[++i];
    }
  }
  return {
    configPath,
    refresh,
    statusOnly,
    regrade,
    maxHours,
    notify,
    dbPath,
    reportPath,
    backend,
    acpProfiles,
    acpConcurrency,
    lightModel,
    lightThinking,
    highModel,
    highThinking,
    seedDecisionsDb,
    seedLightFrom,
    seedHighFrom,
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

function seedDecisionsFromDb(targetDb: DatabaseSync, seedPath?: string): number {
  if (!seedPath) return 0;
  const abs = path.resolve(seedPath);
  if (!fs.existsSync(abs)) return 0;
  const srcDb = new DatabaseSync(abs, { readOnly: true });
  try {
    const rows = srcDb
      .prepare(`SELECT task_id, classification_json, latency_ms, updated_at_ms FROM decision_cache`)
      .all() as Array<Record<string, unknown>>;
    const stmt = targetDb.prepare(
      `INSERT OR IGNORE INTO decision_cache (task_id, classification_json, latency_ms, updated_at_ms) VALUES (?, ?, ?, ?)`,
    );
    let copied = 0;
    for (const r of rows) {
      const info = stmt.run(
        String(r.task_id),
        String(r.classification_json),
        Number(r.latency_ms),
        Number(r.updated_at_ms),
      );
      if (Number(info.changes ?? 0) > 0) copied++;
    }
    return copied;
  } catch {
    return 0;
  } finally {
    srcDb.close();
  }
}

function seedResponsesFromDb(
  targetDb: DatabaseSync,
  targetRole: "light" | "high",
  spec?: string,
): number {
  if (!spec) return 0;
  const match = spec.match(/^(.*?):(light|high)$/i);
  const srcPath = match ? match[1] : spec;
  const srcRole = match ? match[2].toLowerCase() : targetRole;
  const abs = path.resolve(srcPath);
  if (!fs.existsSync(abs)) return 0;

  const srcDb = new DatabaseSync(abs, { readOnly: true });
  try {
    const rows = srcDb
      .prepare(
        `SELECT task_id, model_name, response_json, latency_ms, prompt_tokens, output_tokens, thinking_tokens, passed, grade_detail, updated_at_ms
         FROM live_responses WHERE model_role = ?`,
      )
      .all(srcRole) as Array<Record<string, unknown>>;
    const stmt = targetDb.prepare(
      `INSERT OR IGNORE INTO live_responses (
        task_id, model_role, model_name, response_json, latency_ms,
        prompt_tokens, output_tokens, thinking_tokens, passed, grade_detail, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    let copied = 0;
    for (const r of rows) {
      const info = stmt.run(
        String(r.task_id),
        targetRole,
        String(r.model_name),
        String(r.response_json),
        Number(r.latency_ms),
        Number(r.prompt_tokens),
        Number(r.output_tokens),
        Number(r.thinking_tokens),
        Number(r.passed),
        String(r.grade_detail),
        Number(r.updated_at_ms),
      );
      if (Number(info.changes ?? 0) > 0) copied++;
    }
    return copied;
  } catch {
    return 0;
  } finally {
    srcDb.close();
  }
}

function initHardBenchSchema(db: DatabaseSync): void {
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS live_responses (
      task_id TEXT NOT NULL,
      model_role TEXT NOT NULL,
      model_name TEXT NOT NULL,
      response_json TEXT NOT NULL,
      latency_ms REAL NOT NULL,
      prompt_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      thinking_tokens INTEGER NOT NULL DEFAULT 0,
      passed INTEGER NOT NULL,
      grade_detail TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY (task_id, model_role)
    );
    CREATE TABLE IF NOT EXISTS decision_cache (
      task_id TEXT PRIMARY KEY,
      classification_json TEXT NOT NULL,
      latency_ms REAL NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS self_grades (
      task_id TEXT NOT NULL,
      profile TEXT NOT NULL,
      answer_text TEXT NOT NULL,
      passed INTEGER NOT NULL,
      grade_detail TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      PRIMARY KEY (task_id, profile)
    );
    CREATE TABLE IF NOT EXISTS cascade_checks (
      task_id TEXT PRIMARY KEY,
      structural_triggered INTEGER NOT NULL,
      decision_triggered INTEGER NOT NULL,
      reason TEXT NOT NULL,
      verify_ms REAL NOT NULL,
      updated_at_ms INTEGER NOT NULL
    );
  `);
}

function loadCachedState(db: DatabaseSync): {
  decisions: Map<string, DecisionProbeCache>;
  lightResponses: Map<string, LiveModelResponse>;
  highResponses: Map<string, LiveModelResponse>;
  selfGrades: Map<string, SelfGradeRecord>;
  cascadeChecks: Map<string, CascadeCheckRecord>;
} {
  const decisions = new Map<string, DecisionProbeCache>();
  for (const r of db.prepare(`SELECT * FROM decision_cache`).all() as Array<Record<string, unknown>>) {
    const taskId = String(r.task_id);
    decisions.set(taskId, {
      taskId,
      rawDecision: JSON.parse(String(r.classification_json)) as ClassifierDecision,
      latencyMs: Number(r.latency_ms),
      updatedAtMs: Number(r.updated_at_ms),
    });
  }

  const lightResponses = new Map<string, LiveModelResponse>();
  const highResponses = new Map<string, LiveModelResponse>();
  for (const r of db.prepare(`SELECT * FROM live_responses`).all() as Array<Record<string, unknown>>) {
    const payload = JSON.parse(String(r.response_json)) as {
      text: string;
      thinkingText?: string;
      toolCalls?: HardBenchToolCall[];
      finishReason?: string;
      httpStatus?: number;
    };
    const role = String(r.model_role) === "high" ? "high" : "light";
    const entry: LiveModelResponse = {
      taskId: String(r.task_id),
      modelRole: role,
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
    };
    if (role === "high") highResponses.set(entry.taskId, entry);
    else lightResponses.set(entry.taskId, entry);
  }

  const selfGrades = new Map<string, SelfGradeRecord>();
  for (const r of db.prepare(`SELECT * FROM self_grades`).all() as Array<Record<string, unknown>>) {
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
    selfGrades.set(`${taskId}:${profile}`, rec);
    if (!selfGrades.has(taskId)) selfGrades.set(taskId, rec);
  }

  const cascadeChecks = new Map<string, CascadeCheckRecord>();
  for (const r of db.prepare(`SELECT * FROM cascade_checks`).all() as Array<Record<string, unknown>>) {
    const taskId = String(r.task_id);
    cascadeChecks.set(taskId, {
      taskId,
      structuralTriggered: Number(r.structural_triggered) === 1,
      decisionTriggered: Number(r.decision_triggered) === 1,
      reason: String(r.reason),
      verifyMs: Number(r.verify_ms),
      updatedAtMs: Number(r.updated_at_ms),
    });
  }

  return { decisions, lightResponses, highResponses, selfGrades, cascadeChecks };
}

function getTargetModels(
  config: RouterConfig,
  opts?: CliOpts,
): {
  decisionModel: string;
  lightModel: string;
  lightThinking?: ThinkingLevel;
  highModel: string;
  highThinking?: ThinkingLevel;
  lightLabel: string;
  highLabel: string;
} {
  const decisionModel =
    config.decisionModel.models[0]?.id ?? "gemini-decision-1";
  const lightCand =
    config.tiers.standard.find((c) => c.provider === "gemini") ??
    config.tiers.trivial.find((c) => c.provider === "gemini");
  const highCand =
    config.tiers.frontier.find((c) => c.provider === "gemini") ??
    config.tiers.complex.find((c) => c.provider === "gemini");

  const lightModel = opts?.lightModel ?? lightCand?.model ?? "gemini-3.8-flash";
  const lightThinking = opts?.lightThinking ?? lightCand?.thinkingLevel;
  const highModel = opts?.highModel ?? highCand?.model ?? "gemini-4-hydrogen";
  const highThinking = opts?.highThinking ?? highCand?.thinkingLevel;

  const lightLabel = `${lightModel}${lightThinking ? `@${lightThinking}` : ""}`;
  const highLabel = `${highModel}${highThinking ? `@${highThinking}` : ""}`;
  return {
    decisionModel,
    lightModel,
    lightThinking,
    highModel,
    highThinking,
    lightLabel,
    highLabel,
  };
}

function flushReportFiles(
  db: DatabaseSync,
  pool: ResilientGeminiPool,
  config: RouterConfig,
  tasks: HardBenchTask[],
  reportPath: string,
  opts?: CliOpts,
): HardBenchmarkReportData {
  const { decisions, lightResponses, highResponses, selfGrades, cascadeChecks } =
    loadCachedState(db);
  const { decisionModel, lightLabel, highLabel } = getTargetModels(config, opts);
  const backendLabel =
    opts?.backend === "acp"
      ? `acp (${opts.acpProfiles.join(",")}, concurrency=${opts.acpConcurrency})`
      : undefined;
  const reportData = buildHardBenchmarkReportData({
    config,
    tasks,
    decisions,
    lightResponses,
    highResponses,
    selfGrades,
    cascadeChecks,
    apiTelemetry: pool.getApiTelemetrySummary(),
    lightModel: lightLabel,
    highModel: highLabel,
    decisionModel,
    backend: backendLabel,
  });

  const absReport = path.resolve(reportPath);
  fs.writeFileSync(absReport, renderHardBenchmarkReport(reportData), "utf8");

  const defaultDbAbs = path.resolve("data/benchmarks/hard-suite/hard-bench.db");
  const progressPath =
    opts?.dbPath && path.resolve(opts.dbPath) !== defaultDbAbs
      ? path.resolve(`${opts.dbPath.replace(/\.db$/i, "")}.progress.json`)
      : path.resolve("data/benchmarks/hard-suite/progress.json");
  fs.mkdirSync(path.dirname(progressPath), { recursive: true });
  fs.writeFileSync(progressPath, JSON.stringify(reportData, null, 2), "utf8");
  return reportData;
}

function sendWorkerPing(reportData: HardBenchmarkReportData, status: "done" | "blocked", detail: string): void {
  const baseHome = os.homedir().replace(/[/\\]\.gemini[/\\]profiles[/\\][^/\\]+[/\\]?$/, "");
  const script =
    process.env.WORKER_PING_SCRIPT ||
    path.join(baseHome, ".agents", "skills", "worker-ping", "scripts", "worker_ping.py");
  if (!fs.existsSync(script)) return;
  const qArm = reportData.arms.find((a) => a.label.includes("auto:quality"));
  const hArm = reportData.arms.find((a) => a.label.startsWith("Smart-Only"));
  const lArm = reportData.arms.find((a) => a.label.startsWith("Light-Only"));
  const summary =
    `Completed ${reportData.pairedCompleted}/${reportData.totalTasks} live unsaturated benchmark tasks across 9 families. ` +
    (hArm && lArm && qArm
      ? `${reportData.lightModel}=${lArm.accuracyPct}%, ${reportData.highModel}=${hArm.accuracyPct}%, DecisionRouter(auto:quality)=${qArm.accuracyPct}% (regret=${qArm.regretCount}, speedup=${qArm.speedupVsHydrogen}x, saved=${qArm.costSavingsVsHydrogenPct}%). `
      : "") +
    detail;
  try {
    execFileSync(
      process.platform === "win32" ? "python" : "python3",
      [
        script,
        "--status",
        status,
        "--task",
        "Hard Real-World Live Benchmark Suite",
        "--summary",
        summary,
        "--verify",
        `HARD_BENCHMARK_REPORT.md generated (${reportData.pairedCompleted}/${reportData.totalTasks} paired live runs)`,
      ],
      { stdio: "inherit", timeout: 15_000 },
    );
  } catch (err) {
    console.warn(`[HardBench] worker_ping warning: ${String(err)}`);
  }
}

async function main(): Promise<void> {
  const opts = parseCliArgs(process.argv.slice(2));
  const { config } = loadConfig(opts.configPath);
  const {
    decisionModel,
    lightModel,
    lightThinking,
    highModel,
    highThinking,
    lightLabel,
    highLabel,
  } = getTargetModels(config, opts);

  console.log(
    `[HardBench] Mode: Light=${lightLabel} vs Smart=${highLabel} (Classifier=${decisionModel}, Backend=${opts.backend === "acp" ? `acp[${opts.acpProfiles.join(",")}]x${opts.acpConcurrency}` : "gemini"})`,
  );
  const rawTasks = await fetchHardBenchTasks({ refresh: opts.refresh });
  const tasks = stratifyRoundRobin(rawTasks);
  console.log(
    `[HardBench] Loaded ${tasks.length} real tasks interleaved round-robin across 9 families.`,
  );

  fs.mkdirSync(path.dirname(path.resolve(opts.dbPath)), { recursive: true });
  const db = new DatabaseSync(opts.dbPath);
  initHardBenchSchema(db);
  const seeded = seedDecisionsFromDb(db, opts.seedDecisionsDb);
  if (seeded > 0) {
    console.log(
      `[HardBench] Seeded ${seeded} cached decision-1 classifications from ${opts.seedDecisionsDb}`,
    );
  }
  const seededLight = seedResponsesFromDb(db, "light", opts.seedLightFrom);
  if (seededLight > 0) {
    console.log(
      `[HardBench] Seeded ${seededLight} cached light responses from ${opts.seedLightFrom}`,
    );
  }
  const seededHigh = seedResponsesFromDb(db, "high", opts.seedHighFrom);
  if (seededHigh > 0) {
    console.log(
      `[HardBench] Seeded ${seededHigh} cached high responses from ${opts.seedHighFrom}`,
    );
  }
  const pool = new ResilientGeminiPool(db, config);

  let stopRequested = false;
  const handleSig = () => {
    if (!stopRequested) {
      stopRequested = true;
      console.log(`\n[HardBench] Shutdown signal received; flushing report safely...`);
    }
  };
  process.on("SIGINT", handleSig);
  process.on("SIGTERM", handleSig);

  const printStatusSummary = (data: HardBenchmarkReportData): void => {
    console.log(
      `[HardBench Status] decision=${data.decisionCompleted}/${data.totalTasks} light=${data.lightCompleted}/${data.totalTasks} high=${data.highCompleted}/${data.totalTasks} paired=${data.pairedCompleted}/${data.totalTasks}`,
    );
    for (const a of data.arms) {
      if (a.n > 0) {
        console.log(
          `  - ${a.label}: ${a.passed}/${a.n} (${a.accuracyPct}%) | mean=${a.meanLatencyMs}ms | speedup=${a.speedupVsHydrogen}x | saved=${a.costSavingsVsHydrogenPct}%`,
        );
      }
    }
  };

  if (opts.statusOnly) {
    printStatusSummary(flushReportFiles(db, pool, config, tasks, opts.reportPath, opts));
    db.close();
    return;
  }

  if (opts.regrade) {
    const taskById = new Map(tasks.map((t) => [t.id, t]));
    const rows = db
      .prepare(`SELECT task_id, model_role, response_json, passed, grade_detail FROM live_responses`)
      .all() as Array<Record<string, unknown>>;
    const updateStmt = db.prepare(
      `UPDATE live_responses SET passed = ?, grade_detail = ? WHERE task_id = ? AND model_role = ?`,
    );
    let regraded = 0;
    let flipped = 0;
    for (const r of rows) {
      const taskId = String(r.task_id);
      const role = String(r.model_role);
      const task = taskById.get(taskId);
      if (!task || task.grader.kind === "simpleqa" || task.grader.kind === "multichallenge") {
        continue;
      }
      const payload = JSON.parse(String(r.response_json)) as {
        text?: string;
        toolCalls?: HardBenchToolCall[];
      };
      const prevPassed = Number(r.passed) === 1;
      const prevDetail = String(r.grade_detail);
      const g = await gradeHardTaskResponse(task, payload.text ?? "", payload.toolCalls ?? []);
      regraded++;
      if (g.passed !== prevPassed || g.detail !== prevDetail) {
        updateStmt.run(g.passed ? 1 : 0, g.detail, taskId, role);
        if (g.passed !== prevPassed) {
          flipped++;
          console.log(
            `[HardBench Regrade] ${taskId} (${role}) ${prevPassed ? "PASS" : "FAIL"} -> ${g.passed ? "PASS" : "FAIL"}: ${g.detail}`,
          );
        }
      }
    }
    console.log(`[HardBench Regrade] Re-graded ${regraded} deterministic rows (${flipped} flipped).`);
    printStatusSummary(flushReportFiles(db, pool, config, tasks, opts.reportPath, opts));
    db.close();
    return;
  }

  const judgeFn: DecisionNoulJudgeFn = async (input, instruction) => {
    return await pool.callDecisionNoulJudge(input, instruction);
  };

  const persistAndLogGeneration = async (params: {
    task: HardBenchTask;
    role: "light" | "high";
    thinkingLevel?: ThinkingLevel;
    label: string;
    sourceTag: string;
    output: LiveGenerationOutput;
  }): Promise<void> => {
    const graded = await gradeHardTaskResponse(
      params.task,
      params.output.text,
      params.output.toolCalls,
      judgeFn,
    );
    db.prepare(
      `INSERT OR REPLACE INTO live_responses (
        task_id, model_role, model_name, response_json, latency_ms,
        prompt_tokens, output_tokens, thinking_tokens, passed, grade_detail, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      params.task.id,
      params.role,
      params.label,
      JSON.stringify({
        text: params.output.text,
        thinkingText: params.output.thinkingText,
        toolCalls: params.output.toolCalls,
        finishReason: params.output.finishReason,
        httpStatus: params.output.httpStatus,
      }),
      params.output.latencyMs,
      params.output.promptTokens,
      params.output.outputTokens,
      params.output.thinkingTokens,
      graded.passed ? 1 : 0,
      graded.detail,
      Date.now(),
    );
    console.log(
      `[${params.role}${params.thinkingLevel ? `:${params.thinkingLevel}` : ""}|${params.sourceTag}] ${params.task.id} ${graded.passed ? "PASS" : "FAIL"} (${params.output.latencyMs}ms, fin=${params.output.finishReason}, out=${params.output.outputTokens}, think=${params.output.thinkingTokens}) ${graded.detail.slice(0, 70)}`,
    );
  };

  const syncSelfAndCascadeChecks = async (
    state: ReturnType<typeof loadCachedState>,
  ): Promise<void> => {
    for (const t of tasks) {
      const probe = state.decisions.get(t.id);
      if (probe?.rawDecision.directAnswer && !state.selfGrades.has(`${t.id}:auto:quality`)) {
        const g = await gradeHardTaskResponse(
          t,
          probe.rawDecision.directAnswer,
          [],
          judgeFn,
        );
        db.prepare(
          `INSERT OR REPLACE INTO self_grades (task_id, profile, answer_text, passed, grade_detail, updated_at_ms) VALUES (?, 'auto:quality', ?, ?, ?, ?)`,
        ).run(
          t.id,
          probe.rawDecision.directAnswer,
          g.passed ? 1 : 0,
          g.detail,
          Date.now(),
        );
      }
      const light = state.lightResponses.get(t.id);
      if (light && !state.cascadeChecks.has(t.id)) {
        const casReq = buildCanonicalRequestForTask(t, "auto:quality", false);
        const casRes: CanonicalResponse = {
          id: t.id,
          model: lightModel,
          stopReason: light.finishReason === "MAX_TOKENS" ? "max_tokens" : "end_turn",
          content: [
            ...(light.text ? [{ type: "text" as const, text: light.text }] : []),
            ...(light.toolCalls ?? []).map((tc, i) => ({
              type: "tool_use" as const,
              id: `tc_${i}`,
              name: tc.name,
              input: tc.arguments,
            })),
          ],
          usage: {
            inputTokens: light.promptTokens,
            outputTokens: light.outputTokens,
          },
        };
        const tCas0 = performance.now();
        const struct = verifyResponseStructurally(casReq, casRes);
        const verifyMs = Number((performance.now() - tCas0).toFixed(2));
        db.prepare(
          `INSERT OR REPLACE INTO cascade_checks (task_id, structural_triggered, decision_triggered, reason, verify_ms, updated_at_ms) VALUES (?, ?, 0, ?, ?, ?)`,
        ).run(
          t.id,
          struct.ok ? 0 : 1,
          struct.ok ? "structural_ok" : (struct.reason ?? "structural_fail"),
          verifyMs,
          Date.now(),
        );
      }
    }
  };

  const deadlineMs = Date.now() + opts.maxHours * 3_600_000;
  let completedSinceFlush = 0;
  let lastWaitLogMs = 0;

  if (opts.backend === "acp") {
    const acpPool = new ResilientAcpPool(db, opts.acpProfiles, opts.acpConcurrency);
    const inFlight = new Set<string>();
    const activePromises = new Set<Promise<void>>();

    while (!stopRequested) {
      const nowMs = Date.now();
      if (nowMs >= deadlineMs) {
        console.log(`[HardBench] Reached --max-hours=${opts.maxHours}; saving report and exiting.`);
        break;
      }

      const state = loadCachedState(db);
      await syncSelfAndCascadeChecks(state);

      const pendingDecision = tasks.filter((t) => !state.decisions.has(t.id));
      const pendingLight = tasks.filter((t) => !state.lightResponses.has(t.id));
      const pendingHigh = tasks.filter((t) => !state.highResponses.has(t.id));

      if (
        pendingDecision.length === 0 &&
        pendingLight.length === 0 &&
        pendingHigh.length === 0 &&
        activePromises.size === 0
      ) {
        console.log(`[HardBench] All ${tasks.length} tasks completed across Decision, Light, and Smart!`);
        break;
      }

      if (pendingDecision.length > 0) {
        const decReady = pool.getNextReadyAtMs(decisionModel, nowMs);
        if (decReady.readyAtMs <= nowMs && !decReady.allQuarantined) {
          const t = pendingDecision[0];
          const res = await pool.callDecisionMultiProbe(t);
          if (res.ok) {
            db.prepare(
              `INSERT OR REPLACE INTO decision_cache (task_id, classification_json, latency_ms, updated_at_ms) VALUES (?, ?, ?, ?)`,
            ).run(t.id, JSON.stringify(res.decision), res.latencyMs, Date.now());
            console.log(`[decision] ${t.id} key#${res.keyIdx + 1} (${res.latencyMs}ms) -> ${res.decision.reason}`);
            completedSinceFlush++;
          } else {
            console.warn(
              `[decision] ${t.id} key#${res.keyIdx + 1} HTTP ${res.status} -> ${res.transition.eventType}`,
            );
          }
          continue;
        }
      }

      while (!stopRequested && activePromises.size < acpPool.maxConcurrency) {
        const avail = acpPool.getAvailableProfile(Date.now());
        if (avail.allQuarantined || !avail.profile) break;

        const availLight = pendingLight.filter((t) => !inFlight.has(`light:${t.id}`));
        const availHigh = pendingHigh.filter((t) => !inFlight.has(`high:${t.id}`));
        if (availLight.length === 0 && availHigh.length === 0) break;

        const inFlightLight = [...inFlight].filter((k) => k.startsWith("light:")).length;
        const inFlightHigh = [...inFlight].filter((k) => k.startsWith("high:")).length;
        const lightTotal = state.lightResponses.size + inFlightLight;
        const highTotal = state.highResponses.size + inFlightHigh;

        const role: "light" | "high" =
          availLight.length > 0 && (availHigh.length === 0 || lightTotal <= highTotal)
            ? "light"
            : "high";
        const task = role === "light" ? availLight[0] : availHigh[0];
        const model = role === "light" ? lightModel : highModel;
        const thinkingLevel = role === "light" ? lightThinking : highThinking;
        const label = role === "light" ? lightLabel : highLabel;
        const flightKey = `${role}:${task.id}`;
        inFlight.add(flightKey);

        const callPromise = acpPool.callGenerateContent(
          model,
          task,
          300_000,
          thinkingLevel,
          avail.profile,
        );

        let worker!: Promise<void>;
        worker = (async () => {
          try {
            const res = await callPromise;
            if (res.ok) {
              await persistAndLogGeneration({
                task,
                role,
                thinkingLevel,
                label,
                sourceTag: `acp:${res.profile}`,
                output: res.output,
              });
              completedSinceFlush++;
              if (completedSinceFlush >= 5) {
                completedSinceFlush = 0;
                flushReportFiles(db, pool, config, tasks, opts.reportPath, opts);
              }
            } else {
              console.warn(
                `[${role}|acp:${res.profile}] ${task.id} status=${res.status} (wait ${Math.round(res.delayMs / 1000)}s): ${res.errorMessage.slice(0, 120)}`,
              );
            }
          } finally {
            inFlight.delete(flightKey);
            activePromises.delete(worker);
          }
        })();
        activePromises.add(worker);
      }

      if (activePromises.size > 0) {
        await Promise.race([
          ...activePromises,
          new Promise<void>((r) => setTimeout(r, 5000)),
        ]);
      } else {
        const avail = acpPool.getAvailableProfile(Date.now());
        if (avail.allQuarantined && (pendingLight.length > 0 || pendingHigh.length > 0)) {
          console.error(`[HardBench] All ACP profiles quarantined due to auth failures; stopping.`);
          if (opts.notify) {
            const finalData = flushReportFiles(db, pool, config, tasks, opts.reportPath, opts);
            sendWorkerPing(finalData, "blocked", "All Antigravity ACP profiles quarantined (auth required).");
          }
          break;
        }
        const waitMs = Math.max(100, Math.min(avail.nextReadyAtMs - Date.now(), deadlineMs - Date.now()));
        if (Date.now() - lastWaitLogMs >= 20_000 || waitMs >= 10_000) {
          lastWaitLogMs = Date.now();
          console.log(
            `[HardBench] progress dec=${state.decisions.size}/${tasks.length} light=${state.lightResponses.size}/${tasks.length} high=${state.highResponses.size}/${tasks.length} | ACP backoff ${Math.ceil(waitMs / 1000)}s`,
          );
        }
        await new Promise((r) => setTimeout(r, Math.min(waitMs, 5000)));
      }
    }

    if (activePromises.size > 0) {
      await Promise.allSettled(activePromises);
    }
  } else {
    while (!stopRequested) {
      const nowMs = Date.now();
      if (nowMs >= deadlineMs) {
        console.log(`[HardBench] Reached --max-hours=${opts.maxHours}; saving report and exiting.`);
        break;
      }

      const state = loadCachedState(db);
      const pendingDecision = tasks.filter((t) => !state.decisions.has(t.id));
      const pendingLight = tasks.filter((t) => !state.lightResponses.has(t.id));
      const pendingHigh = tasks.filter((t) => !state.highResponses.has(t.id));

      await syncSelfAndCascadeChecks(state);

      if (
        pendingDecision.length === 0 &&
        pendingLight.length === 0 &&
        pendingHigh.length === 0
      ) {
        console.log(`[HardBench] All ${tasks.length} tasks completed across Decision, Light, and Smart!`);
        break;
      }

      type BucketWork = {
        kind: "decision" | "light" | "high";
        model: string;
        thinkingLevel?: ThinkingLevel;
        label: string;
        task: HardBenchTask;
        readyAtMs: number;
        allQuarantined: boolean;
      };

      const candidateBuckets: BucketWork[] = [];
      if (pendingDecision.length > 0) {
        const r = pool.getNextReadyAtMs(decisionModel, nowMs);
        candidateBuckets.push({
          kind: "decision",
          model: decisionModel,
          label: decisionModel,
          task: pendingDecision[0],
          readyAtMs: r.readyAtMs,
          allQuarantined: r.allQuarantined,
        });
      }
      if (pendingLight.length > 0) {
        const r = pool.getNextReadyAtMs(lightModel, nowMs);
        candidateBuckets.push({
          kind: "light",
          model: lightModel,
          thinkingLevel: lightThinking,
          label: lightLabel,
          task: pendingLight[0],
          readyAtMs: r.readyAtMs,
          allQuarantined: r.allQuarantined,
        });
      }
      if (pendingHigh.length > 0) {
        const r = pool.getNextReadyAtMs(highModel, nowMs);
        candidateBuckets.push({
          kind: "high",
          model: highModel,
          thinkingLevel: highThinking,
          label: highLabel,
          task: pendingHigh[0],
          readyAtMs: r.readyAtMs,
          allQuarantined: r.allQuarantined,
        });
      }

      if (candidateBuckets.every((b) => b.allQuarantined)) {
        console.error(`[HardBench] All keys permanently quarantined across remaining buckets; stopping.`);
        if (opts.notify) {
          const finalData = flushReportFiles(db, pool, config, tasks, opts.reportPath, opts);
          sendWorkerPing(finalData, "blocked", "All Gemini keys quarantined (401/403).");
        }
        break;
      }

      // Non-head-of-line-blocking: pick earliest ready bucket; when multiple are ready now,
      // finish decision probes first, then keep light & high advancing 1:1 so paired metrics grow steadily.
      const completedCountMap = {
        decision: state.decisions.size,
        light: state.lightResponses.size,
        high: state.highResponses.size,
      };
      candidateBuckets.sort((a, b) => {
        const aReady = a.readyAtMs <= nowMs;
        const bReady = b.readyAtMs <= nowMs;
        if (aReady && bReady) {
          if (a.kind === "decision" && b.kind !== "decision") return -1;
          if (b.kind === "decision" && a.kind !== "decision") return 1;
          return completedCountMap[a.kind] - completedCountMap[b.kind];
        }
        return a.readyAtMs - b.readyAtMs;
      });
      const chosen = candidateBuckets[0];

      if (chosen.readyAtMs > nowMs) {
        const waitMs = Math.min(chosen.readyAtMs - nowMs, deadlineMs - nowMs);
        if (nowMs - lastWaitLogMs >= 20_000 || waitMs >= 10_000) {
          lastWaitLogMs = nowMs;
          console.log(
            `[HardBench] progress dec=${state.decisions.size}/${tasks.length} light=${state.lightResponses.size}/${tasks.length} high=${state.highResponses.size}/${tasks.length} | backing off cleanly for ${Math.ceil(waitMs / 1000)}s (next=${chosen.label})`,
          );
        }
        await new Promise((r) => setTimeout(r, Math.max(100, Math.min(waitMs, 5000))));
        continue;
      }

      if (chosen.kind === "decision") {
        const res = await pool.callDecisionMultiProbe(chosen.task);
        if (res.ok) {
          db.prepare(
            `INSERT OR REPLACE INTO decision_cache (task_id, classification_json, latency_ms, updated_at_ms) VALUES (?, ?, ?, ?)`,
          ).run(
            chosen.task.id,
            JSON.stringify(res.decision),
            res.latencyMs,
            Date.now(),
          );
          console.log(
            `[decision] ${chosen.task.id} key#${res.keyIdx + 1} (${res.latencyMs}ms) -> ${res.decision.reason}`,
          );
          completedSinceFlush++;
        } else {
          console.warn(
            `[decision] ${chosen.task.id} key#${res.keyIdx + 1} HTTP ${res.status} -> ${res.transition.eventType} (${Math.round(res.transition.delayMs / 1000)}s cooldown)`,
          );
        }
      } else {
        const res = await pool.callGenerateContent(
          chosen.model,
          chosen.task,
          300_000,
          chosen.thinkingLevel,
        );
        if (res.ok) {
          await persistAndLogGeneration({
            task: chosen.task,
            role: chosen.kind,
            thinkingLevel: chosen.thinkingLevel,
            label: chosen.label,
            sourceTag: `key#${res.keyIdx + 1}`,
            output: res.output,
          });
          completedSinceFlush++;
        } else {
          console.warn(
            `[${chosen.kind}] ${chosen.task.id} key#${res.keyIdx + 1} HTTP ${res.status} -> ${res.transition.eventType} (wait ${Math.round(res.transition.delayMs / 1000)}s): ${res.errorMessage.slice(0, 100)}`,
          );
        }
      }

      if (completedSinceFlush >= 5) {
        completedSinceFlush = 0;
        flushReportFiles(db, pool, config, tasks, opts.reportPath, opts);
      }
    }
  }

  const finalData = flushReportFiles(db, pool, config, tasks, opts.reportPath, opts);
  if (
    opts.notify &&
    !stopRequested &&
    finalData.pairedCompleted >= finalData.totalTasks
  ) {
    sendWorkerPing(finalData, "done", "All 9 hard real-world benchmarks finished live.");
  }
  db.close();
}

const isEntrypoint =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);

if (isEntrypoint) {
  main().catch((err) => {
    console.error("[HardBench] Fatal error:", err);
    process.exit(1);
  });
}
