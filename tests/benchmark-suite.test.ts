import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RouterConfigSchema } from "../src/config/schema.js";
import { parseOpenAIRequest } from "../src/protocols/openai.js";
import { DecisionEngine } from "../src/router/engine.js";
import {
  BENCHMARK_TASKS,
  HARD_BENCHMARK_TASKS,
  formatBenchmarkMarkdown,
  formatBenchmarkReport,
  runBenchmarkSuite,
  saveBenchmarkReportFiles,
  selectBenchmarkTasks,
  type BenchmarkProgressEvent,
} from "../src/router/benchmark-suite.js";
import { buildModelExecutionLanes } from "../src/router/lane-scheduler.js";

const serversToClose: http.Server[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    serversToClose.splice(0).map(
      (s) => new Promise<void>((resolve) => s.close(() => resolve())),
    ),
  );
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  }
});

async function startMockOpenAIServer(opts?: {
  delayMs?: number;
}): Promise<string> {
  const byPrompt = new Map(BENCHMARK_TASKS.map((t) => [t.prompt, t]));
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      if (opts?.delayMs) {
        await new Promise((r) => setTimeout(r, opts.delayMs));
      }
      let body: { model?: string; messages?: Array<{ content?: string }> } = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        res.writeHead(400);
        res.end("bad json");
        return;
      }
      const model = String(body.model ?? "");
      const prompt = String(body.messages?.[body.messages.length - 1]?.content ?? "");
      const task = byPrompt.get(prompt);

      let answer = "WRONG";
      if (task) {
        if (model === "smart-model") {
          answer = task.expectedHint;
        } else if (
          model === "mid-model" &&
          task.band !== "frontier"
        ) {
          answer = task.expectedHint;
        } else if (
          model === "light-model" &&
          (task.band === "trivial" || task.band === "standard")
        ) {
          answer = task.expectedHint;
        }
      }

      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "mock-chat",
          object: "chat.completion",
          model,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: answer },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 40, completion_tokens: 12, total_tokens: 52 },
        }),
      );
    });
  });
  serversToClose.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as { port: number };
  return `http://127.0.0.1:${addr.port}/v1`;
}

describe("Stratified DecisionRouter Benchmark Suite", () => {
  it("selects stratified fast (8), balanced (16), and complete (32) tasks and validates graders", () => {
    expect(BENCHMARK_TASKS).toHaveLength(32);
    for (const task of BENCHMARK_TASKS) {
      expect(task.grade(task.expectedHint)).toBe(true);
    }

    const fast = selectBenchmarkTasks("fast");
    const balanced = selectBenchmarkTasks("balanced");
    const complete = selectBenchmarkTasks("complete");

    expect(fast).toHaveLength(8);
    expect(balanced).toHaveLength(16);
    expect(complete).toHaveLength(32);

    for (const band of ["trivial", "standard", "complex", "frontier"] as const) {
      expect(fast.filter((t) => t.band === band)).toHaveLength(2);
      expect(balanced.filter((t) => t.band === band)).toHaveLength(4);
      expect(complete.filter((t) => t.band === band)).toHaveLength(8);
    }
  });

  it("runs routing-only, router-only, and ab-compare modes with progress, reports, and file persistence", async () => {
    const baseUrl = await startMockOpenAIServer();
    const cfg = RouterConfigSchema.parse({
      providers: {
        mock: {
          type: "openai",
          baseUrl,
          apiKey: "test-key",
          models: {
            "light-model": { inputPer1M: 0.1, outputPer1M: 0.4 },
            "mid-model": { inputPer1M: 1.0, outputPer1M: 3.0 },
            "smart-model": { inputPer1M: 10.0, outputPer1M: 30.0 },
          },
        },
      },
      tiers: {
        trivial: [{ provider: "mock", model: "light-model" }],
        standard: [{ provider: "mock", model: "light-model" }],
        complex: [{ provider: "mock", model: "mid-model" }],
        frontier: [{ provider: "mock", model: "smart-model" }],
      },
    });

    // 1. routing-only (fast = 8 tasks)
    const routingEvents: BenchmarkProgressEvent[] = [];
    const routingReport = await runBenchmarkSuite({
      config: cfg,
      preset: "fast",
      mode: "routing-only",
      useClassifier: false,
      concurrency: 4,
      onProgress: (ev) => routingEvents.push(ev),
    });
    expect(routingReport.cancelled).toBe(false);
    expect(routingReport.taskCount).toBe(8);
    expect(routingReport.routingAudit).toBeDefined();
    expect(routingReport.routingAudit!.total).toBe(8);
    expect(routingEvents.at(-1)).toMatchObject({
      phase: "summarize",
      completed: 8,
      total: 8,
    });

    // 2. router-only (fast = 8 tasks, includes routingAudit even on fast preset)
    const routerOnly = await runBenchmarkSuite({
      config: cfg,
      preset: "fast",
      mode: "router-only",
      useClassifier: false,
      concurrency: 4,
    });
    expect(routerOnly.arms.decisionRouter).toBeDefined();
    expect(routerOnly.arms.decisionRouter!.completed).toBe(8);
    expect(routerOnly.routingAudit).toBeDefined();

    // 3. ab-compare (balanced = 16 tasks * 4 arms [Router + Light + Medium + Smart] = 64 units)
    const abEvents: BenchmarkProgressEvent[] = [];
    const abReport = await runBenchmarkSuite({
      config: cfg,
      preset: "balanced",
      mode: "ab-compare",
      useClassifier: false,
      concurrency: 4,
      onProgress: (ev) => abEvents.push(ev),
    });
    expect(abReport.cancelled).toBe(false);
    expect(abReport.taskCount).toBe(16);
    expect(abReport.arms.decisionRouter?.completed).toBe(16);
    expect(abReport.arms.decisionRouter?.p50LatencyMs).toBeGreaterThanOrEqual(0);
    expect(abReport.arms.decisionRouter?.p50CostPerTaskUsd).toBeGreaterThan(0);
    expect(abReport.arms.decisionRouter?.byBand.trivial.p50LatencyMs).toBeGreaterThanOrEqual(0);
    expect(abReport.arms.decisionRouter?.byBand.frontier.p50CostUsd).toBeGreaterThan(0);
    expect(abReport.arms.lightOnly?.accuracyPct).toBe(50);
    expect(abReport.arms.mediumOnly?.accuracyPct).toBe(75);
    expect(abReport.arms.smartOnly?.accuracyPct).toBe(100);
    expect(abReport.comparisons).toBeDefined();
    expect(abReport.comparisons!.vsLight).toBeDefined();
    expect(abReport.comparisons!.vsMedium).toBeDefined();
    expect(abReport.comparisons!.vsSmart).toBeDefined();
    expect(abReport.comparisons!.accuracyRetentionVsSmartPct).toBeGreaterThan(0);
    expect(abReport.theoreticalRouter?.oracle).toBeDefined();
    expect(abReport.theoreticalRouter?.oracle?.accuracyPct).toBe(100);
    expect(abReport.theoreticalRouter?.oracle?.totalCostUsd).toBeLessThan(
      abReport.arms.smartOnly!.estimatedCostUsd,
    );
    expect(abReport.theoreticalRouter?.idealTier).toBeDefined();
    expect(abReport.theoreticalRouter?.decisionOverhead.classifierProvider).toBe("heuristic");
    expect(abEvents.at(-1)).toMatchObject({
      phase: "summarize",
      completed: 64,
      total: 64,
    });

    const txt = formatBenchmarkReport(abReport);
    expect(txt).toContain("DecisionRouter Benchmark (balanced | ab-compare | 16 tasks)");
    expect(txt).toContain("Execution Arms:");
    expect(txt).toContain("vs Medium");
    expect(txt).toContain("Theoretical Router & Overhead:");

    const md = formatBenchmarkMarkdown(abReport);
    expect(md).toContain("# DecisionRouter Benchmark Report");
    expect(md).toContain("## Execution Arms");
    expect(md).toContain("## Per-Band Breakdown");
    expect(md).toContain("## Theoretical Router & Decision Overhead");
    expect(md).toContain("Tier Confusion Matrix");

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dr-bench-suite-"));
    tempDirs.push(dir);
    const saved = saveBenchmarkReportFiles(abReport, dir);
    expect(fs.existsSync(saved.markdownPath)).toBe(true);
    expect(fs.existsSync(saved.jsonPath)).toBe(true);
    expect(JSON.parse(fs.readFileSync(saved.jsonPath, "utf8")).runId).toBe(abReport.runId);
  });

  it("runs model-compare head-to-head across multiple models with leaderboard, pairwise matrix, medians, and oracle", async () => {
    const baseUrl = await startMockOpenAIServer();
    const cfg = RouterConfigSchema.parse({
      providers: {
        mock: {
          type: "openai",
          baseUrl,
          apiKey: "test-key",
          models: {
            "light-model": { inputPer1M: 0.1, outputPer1M: 0.4 },
            "mid-model": { inputPer1M: 1.0, outputPer1M: 3.0 },
            "smart-model": { inputPer1M: 10.0, outputPer1M: 30.0 },
          },
        },
      },
      tiers: {
        trivial: [{ provider: "mock", model: "light-model" }],
        standard: [{ provider: "mock", model: "mid-model" }],
        complex: [{ provider: "mock", model: "mid-model" }],
        frontier: [{ provider: "mock", model: "smart-model" }],
      },
    });

    const h2hEvents: BenchmarkProgressEvent[] = [];
    const h2h = await runBenchmarkSuite({
      config: cfg,
      preset: "balanced",
      mode: "model-compare",
      compareModels: [
        { provider: "mock", model: "light-model" },
        { provider: "mock", model: "mid-model" },
        { provider: "mock", model: "smart-model" },
      ],
      concurrency: 3,
      skipPreflight: true,
      onProgress: (ev) => h2hEvents.push(ev),
    });

    expect(h2h.cancelled).toBe(false);
    expect(h2h.arms.models).toHaveLength(3);
    for (const m of h2h.arms.models!) {
      expect(m.p50LatencyMs).toBeGreaterThanOrEqual(0);
      expect(m.p50CostPerTaskUsd).toBeGreaterThan(0);
      expect(m.byBand.trivial.p50LatencyMs).toBeGreaterThanOrEqual(0);
      expect(m.byBand.frontier.p50CostUsd).toBeGreaterThan(0);
      expect(m.effectiveAccuracyPct).toBe(m.accuracyPct);
    }

    expect(h2h.headToHead).toBeDefined();
    expect(h2h.headToHead!.modelsCompared).toBe(3);
    expect(h2h.headToHead!.leaderboard).toHaveLength(3);
    expect(h2h.headToHead!.leaderboard[0].modelKey).toBe("mock/smart-model");
    expect(h2h.headToHead!.leaderboard[0].accuracyPct).toBe(100);
    expect(h2h.headToHead!.leaderboard[0].badges).toContain("Best Accuracy");
    const lightRow = h2h.headToHead!.leaderboard.find((r) => r.modelKey === "mock/light-model")!;
    expect(lightRow.accuracyPct).toBe(50);
    expect(lightRow.badges).toContain("Cheapest");

    expect(h2h.headToHead!.pairwise).toHaveLength(3);
    const smartVsLight = h2h.headToHead!.pairwise.find(
      (p) => p.modelA === "mock/smart-model" && p.modelB === "mock/light-model",
    )!;
    expect(smartVsLight.sharedValid).toBe(16);
    expect(smartVsLight.aWins).toBe(8);
    expect(smartVsLight.bWins).toBe(0);
    expect(smartVsLight.bothPass).toBe(8);

    expect(h2h.theoreticalRouter?.oracle?.accuracyPct).toBe(100);
    const smartArm = h2h.arms.models!.find((m) => m.modelKey === "mock/smart-model")!;
    expect(h2h.theoreticalRouter!.oracle!.totalCostUsd).toBeLessThan(smartArm.estimatedCostUsd);

    expect(h2hEvents.at(-1)).toMatchObject({
      phase: "summarize",
      completed: 48,
      total: 48,
    });

    const txt = formatBenchmarkReport(h2h);
    expect(txt).toContain("Head-to-Head Leaderboard (3 models):");
    expect(txt).toContain("Pairwise Head-to-Head:");

    const md = formatBenchmarkMarkdown(h2h);
    expect(md).toContain("## Head-to-Head Leaderboard");
    expect(md).toContain("### Pairwise Model Comparison");
  });

  it("supports AbortSignal cancellation mid-run without hanging", async () => {
    const baseUrl = await startMockOpenAIServer({ delayMs: 25 });
    const cfg = RouterConfigSchema.parse({
      providers: {
        mock: {
          type: "openai",
          baseUrl,
          apiKey: "test-key",
          models: {
            "light-model": {},
            "smart-model": {},
          },
        },
      },
      tiers: {
        trivial: [{ provider: "mock", model: "light-model" }],
        standard: [{ provider: "mock", model: "light-model" }],
        complex: [{ provider: "mock", model: "smart-model" }],
        frontier: [{ provider: "mock", model: "smart-model" }],
      },
    });

    const ac = new AbortController();
    const report = await runBenchmarkSuite({
      config: cfg,
      preset: "complete",
      mode: "router-only",
      useClassifier: false,
      concurrency: 1,
      signal: ac.signal,
      onProgress: (ev) => {
        if (ev.completed >= 2) ac.abort();
      },
    });
    expect(report.cancelled).toBe(true);
    expect(report.arms.decisionRouter?.completed ?? 0).toBeLessThan(32);
  });

  it("aborts immediately in preflight when all upstream models are unreachable without running tasks", async () => {
    const deadCfg = RouterConfigSchema.parse({
      providers: {
        dead: {
          type: "openai",
          baseUrl: "http://127.0.0.1:1/v1",
          apiKey: "test-key",
          timeoutMs: 250,
          models: {
            "light-model": {},
            "smart-model": {},
          },
        },
      },
      tiers: {
        trivial: [{ provider: "dead", model: "light-model" }],
        standard: [{ provider: "dead", model: "light-model" }],
        complex: [{ provider: "dead", model: "smart-model" }],
        frontier: [{ provider: "dead", model: "smart-model" }],
      },
    });

    const events: BenchmarkProgressEvent[] = [];
    const report = await runBenchmarkSuite({
      config: deadCfg,
      preset: "fast",
      mode: "ab-compare",
      useClassifier: false,
      concurrency: 2,
      onProgress: (ev) => events.push(ev),
    });

    expect(report.cancelled).toBe(true);
    expect(report.infraAbort).toBe(true);
    expect(report.abortedReason).toContain("Preflight failed");
    expect(report.preflight).toBeDefined();
    expect(report.preflight!.allUnreachable).toBe(true);
    expect(report.preflight!.reachable).toBe(0);
    expect(report.arms.decisionRouter).toBeUndefined();
    expect(report.arms.lightOnly).toBeUndefined();
    expect(report.arms.smartOnly).toBeUndefined();
    expect(report.failures.length).toBe(report.preflight!.checked);
    expect(report.failures.every((f) => f.kind === "infra")).toBe(true);
    expect(events.some((e) => e.phase === "preflight")).toBe(true);

    const txt = formatBenchmarkReport(report);
    const md = formatBenchmarkMarkdown(report);
    expect(txt).toContain("Preflight Health Check");
    expect(txt).toContain("FAIL");
    expect(md).toContain("## Preflight Health Check");
  });

  it("classifies infra errors separately from task failures, guards degenerate comparisons, and preserves real classifier audit when upstream execution fails", async () => {
    // Mock OpenAI-compatible classifier server so useClassifier=true records non-zero latency and real source
    const clfServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", async () => {
        await new Promise((r) => setTimeout(r, 5));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "clf-1",
            object: "chat.completion",
            model: "mock-clf",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: JSON.stringify({
                    tier: "complex",
                    confidence: 0.9,
                    reason: "mock-classifier-ok",
                  }),
                },
                finish_reason: "stop",
              },
            ],
          }),
        );
      });
    });
    serversToClose.push(clfServer);
    await new Promise<void>((resolve) =>
      clfServer.listen(0, "127.0.0.1", () => resolve()),
    );
    const clfPort = (clfServer.address() as { port: number }).port;

    const cfg = RouterConfigSchema.parse({
      decisionModel: {
        provider: "openai",
        baseUrl: `http://127.0.0.1:${clfPort}/v1`,
        apiKeys: ["clf-key"],
        models: [{ id: "mock-clf", rpm: 1000, rpd: 10000 }],
      },
      providers: {
        dead: {
          type: "openai",
          baseUrl: "http://127.0.0.1:1/v1",
          apiKey: "test-key",
          timeoutMs: 200,
          models: {
            "light-model": {},
            "smart-model": {},
          },
        },
      },
      tiers: {
        trivial: [{ provider: "dead", model: "light-model" }],
        standard: [{ provider: "dead", model: "light-model" }],
        complex: [{ provider: "dead", model: "smart-model" }],
        frontier: [{ provider: "dead", model: "smart-model" }],
      },
    });

    const report = await runBenchmarkSuite({
      config: cfg,
      preset: "fast",
      mode: "ab-compare",
      useClassifier: true,
      skipPreflight: true,
      concurrency: 4,
    });

    expect(report.infraAbort).toBe(true);
    expect(report.abortedReason).toContain("infrastructure errors");
    const dr = report.arms.decisionRouter!;
    expect(dr.completed).toBe(8);
    expect(dr.validTasks).toBe(0);
    expect(dr.infraErrors).toBe(8);
    expect(dr.taskFailures).toBe(0);
    expect(dr.accuracyPct).toBeNull();

    expect(report.comparisons).toBeDefined();
    expect(report.comparisons!.valid).toBe(false);
    expect(report.comparisons!.accuracyDeltaVsLightPct).toBeNull();
    expect(report.comparisons!.accuracyRetentionVsSmartPct).toBeNull();
    expect(report.comparisons!.speedupVsSmart).toBeNull();
    expect(report.comparisons!.costSavingsVsSmartPct).toBeNull();

    // Routing audit still recorded non-zero classifier decision timing even though upstream execution failed
    expect(report.routingAudit).toBeDefined();
    expect(report.routingAudit!.avgDecisionMs).toBeGreaterThan(0);
    expect(
      (report.routingAudit!.sourceCounts.gemini ?? 0) +
        (report.routingAudit!.sourceCounts.decision_cache ?? 0),
    ).toBeGreaterThan(0);

    const txt = formatBenchmarkReport(report);
    const md = formatBenchmarkMarkdown(report);
    expect(txt).toContain("n/a (no valid runs)");
    expect(txt).toContain("Infrastructure Errors");
    expect(md).toContain("n/a (no valid runs)");
    expect(md).toContain("## Infrastructure Errors");
  });

  it("recovers from transient 503/429 errors during preflight, benchmark arms, and single-candidate DecisionEngine execution instead of skipping", async () => {
    const byPrompt = new Map(BENCHMARK_TASKS.map((t) => [t.prompt, t]));
    const hitsByPromptModel = new Map<string, number>();

    const flakyServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          model?: string;
          messages?: Array<{ content?: string }>;
        };
        const model = String(body.model ?? "");
        const prompt = String(body.messages?.[body.messages.length - 1]?.content ?? "");
        const hitKey = `${model}::${prompt}`;
        const n = (hitsByPromptModel.get(hitKey) ?? 0) + 1;
        hitsByPromptModel.set(hitKey, n);

        // Fail first attempt of every call (preflight and every task across all arms!) with 503 or 429
        if (n === 1) {
          if (model === "light-model") {
            res.writeHead(429, { "content-type": "application/json", "retry-after": "0" });
            res.end(JSON.stringify({ error: { message: "transient 429" } }));
          } else {
            res.writeHead(503, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: "transient 503" } }));
          }
          return;
        }

        const task = byPrompt.get(prompt);
        const content = task
          ? model === "smart-model" || task.band === "trivial" || task.band === "standard"
            ? task.expectedHint
            : "WRONG"
          : "OK";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "mock-ok",
            model,
            choices: [
              { index: 0, message: { role: "assistant", content }, finish_reason: "stop" },
            ],
            usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 },
          }),
        );
      });
    });
    serversToClose.push(flakyServer);
    await new Promise<void>((resolve) => flakyServer.listen(0, "127.0.0.1", () => resolve()));
    const baseUrl = `http://127.0.0.1:${(flakyServer.address() as { port: number }).port}/v1`;

    const cfg = RouterConfigSchema.parse({
      providers: {
        flaky: {
          type: "openai",
          baseUrl,
          apiKey: "test-key",
          timeoutMs: 5_000,
          maxRetries: 2,
          retryBaseDelayMs: 50,
          models: {
            "light-model": { inputPer1M: 0.1, outputPer1M: 0.4 },
            "smart-model": { inputPer1M: 5.0, outputPer1M: 15.0 },
          },
        },
      },
      tiers: {
        trivial: [{ provider: "flaky", model: "light-model" }],
        standard: [{ provider: "flaky", model: "light-model" }],
        complex: [{ provider: "flaky", model: "smart-model" }],
        frontier: [{ provider: "flaky", model: "smart-model" }],
      },
    });

    // 1. Single-candidate DecisionEngine.execute recovers via adapter retry
    const engine = new DecisionEngine(cfg);
    const singleRes = await engine.execute(
      parseOpenAIRequest({
        model: "auto",
        messages: [{ role: "user", content: "What is 2 + 2?" }],
      }),
    );
    expect(singleRes.result.kind).toBe("response");

    // 2. Full benchmark suite (fast = 8 tasks, ab-compare) recovers from 503/429 in preflight and all 3 arms
    const report = await runBenchmarkSuite({
      config: cfg,
      preset: "fast",
      mode: "ab-compare",
      useClassifier: false,
      concurrency: 4,
    });
    expect(report.infraAbort).toBeUndefined();
    expect(report.preflight?.reachable).toBe(2);
    expect(report.preflight?.allUnreachable).toBe(false);
    expect(report.arms.decisionRouter?.validTasks).toBe(8);
    expect(report.arms.decisionRouter?.infraErrors).toBe(0);
    expect(report.arms.decisionRouter?.accuracyPct).toBeGreaterThanOrEqual(50);
    expect(report.arms.lightOnly?.validTasks).toBe(8);
    expect(report.arms.lightOnly?.infraErrors).toBe(0);
    expect(report.arms.smartOnly?.validTasks).toBe(8);
    expect(report.arms.smartOnly?.infraErrors).toBe(0);
    expect(report.arms.smartOnly?.accuracyPct).toBe(100);
  });

  it("retries sustained infra failures via deferred end-of-arm recovery passes and excludes permanent failures via matched-task comparisons", async () => {
    const byPrompt = new Map(BENCHMARK_TASKS.map((t) => [t.prompt, t]));
    const fastTasks = selectBenchmarkTasks("fast");

    // 1. Burst outage: fails ALL initial + in-place retries for specific tasks until after the main pass,
    //    then recovers cleanly during the deferred end-of-arm recovery pass
    let burstCalls = 0;
    const burstFailPrompts = new Set([fastTasks[0].prompt, fastTasks[3].prompt]);
    let burstRecovered = false;
    const burstServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        burstCalls += 1;
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          model?: string;
          messages?: Array<{ content?: string }>;
        };
        const model = String(body.model ?? "");
        const prompt = String(body.messages?.[body.messages.length - 1]?.content ?? "");
        const task = byPrompt.get(prompt);

        // Fail every initial + in-place retry for burstFailPrompts until enough calls have elapsed to trigger recovery
        if (task && burstFailPrompts.has(prompt) && !burstRecovered) {
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "sustained burst 503" } }));
          return;
        }

        const content = task ? task.expectedHint : "OK";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: `burst-${burstCalls}`,
            model,
            choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
            usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 },
          }),
        );
      });
    });
    serversToClose.push(burstServer);
    await new Promise<void>((resolve) => burstServer.listen(0, "127.0.0.1", () => resolve()));
    const burstUrl = `http://127.0.0.1:${(burstServer.address() as { port: number }).port}/v1`;

    const burstCfg = RouterConfigSchema.parse({
      providers: {
        burst: {
          type: "openai",
          baseUrl: burstUrl,
          apiKey: "k",
          timeoutMs: 5_000,
          maxRetries: 1,
          retryBaseDelayMs: 30,
          models: {
            "light-model": { inputPer1M: 0.1, outputPer1M: 0.4 },
            "smart-model": { inputPer1M: 5.0, outputPer1M: 15.0 },
          },
        },
      },
      tiers: {
        trivial: [{ provider: "burst", model: "light-model" }],
        standard: [{ provider: "burst", model: "light-model" }],
        complex: [{ provider: "burst", model: "smart-model" }],
        frontier: [{ provider: "burst", model: "smart-model" }],
      },
    });

    const retryEvents: BenchmarkProgressEvent[] = [];
    const burstReport = await runBenchmarkSuite({
      config: burstCfg,
      preset: "fast",
      mode: "ab-compare",
      useClassifier: false,
      skipPreflight: true,
      maxRecoveryPasses: 2,
      recoveryDelayMs: 60,
      concurrency: 4,
      onProgress: (ev) => {
        if (ev.retrying) retryEvents.push(ev);
        // Flip server healthy right as the main pass finishes its 8th task for an arm
        if (!ev.retrying && ev.completed > 0 && ev.completed % 8 === 0) {
          burstRecovered = true;
        }
      },
    });
    expect(retryEvents.length).toBeGreaterThan(0);
    expect(burstReport.arms.decisionRouter?.validTasks).toBe(8);
    expect(burstReport.arms.decisionRouter?.infraErrors).toBe(0);
    expect((burstReport.arms.decisionRouter?.retries ?? 0)).toBeGreaterThan(0);
    expect(burstReport.arms.lightOnly?.validTasks).toBe(8);
    expect(burstReport.arms.smartOnly?.validTasks).toBe(8);

    // 2. Partial permanent quota exhaustion on Light + transient 401 hiccup recovery + 403 candidate failover:
    //    - Light fails permanently on complex/frontier tasks (403 token quota is not enough -> 401 Invalid token),
    //      passes on trivial/standard (and recovers 1 transient 401 hiccup)
    //    - Smart succeeds on all 8 tasks (with Router getting complex/frontier right and trivial/standard mixed or full)
    //    - Comparisons compute accuracyDeltaVsLightPct ONLY on the 4 matched valid tasks!
    const hardBandPrompts = new Set(
      fastTasks.filter((t) => t.band === "complex" || t.band === "frontier").map((t) => t.prompt),
    );
    const std01Prompt = fastTasks.find((t) => t.band === "standard")!.prompt;
    let std01Hits = 0;

    const mixedUrl = await new Promise<string>((resolve) => {
      const s = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
            model?: string;
            messages?: Array<{ content?: string }>;
          };
          const model = String(body.model ?? "");
          const prompt = String(body.messages?.[body.messages.length - 1]?.content ?? "");
          const task = byPrompt.get(prompt);

          if (model === "light-model" && task) {
            if (hardBandPrompts.has(prompt)) {
              const isFirstHard = prompt === fastTasks.find((t) => hardBandPrompts.has(t.prompt))?.prompt;
              if (isFirstHard) {
                res.writeHead(403, { "content-type": "application/json" });
                res.end(
                  JSON.stringify({
                    error: { type: "new_api_error", message: "token quota is not enough" },
                  }),
                );
              } else {
                res.writeHead(401, { "content-type": "application/json" });
                res.end(
                  JSON.stringify({
                    error: { type: "new_api_error", message: "Invalid token" },
                  }),
                );
              }
              return;
            }
            if (prompt === std01Prompt) {
              std01Hits += 1;
              if (std01Hits === 1) {
                res.writeHead(401, { "content-type": "application/json" });
                res.end(JSON.stringify({ error: { message: "transient 401 gateway glitch" } }));
                return;
              }
            }
          }

          // Smart gets all right; DecisionRouter intentionally answers wrongly on 1 hard task to prove matched-task comparison avoids skew!
          const content =
            model === "smart-router-mid" && hardBandPrompts.has(prompt)
              ? "WRONG"
              : task
                ? task.expectedHint
                : "OK";
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: "mixed",
              model,
              choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
              usage: { prompt_tokens: 25, completion_tokens: 8, total_tokens: 33 },
            }),
          );
        });
      });
      serversToClose.push(s);
      s.listen(0, "127.0.0.1", () =>
        resolve(`http://127.0.0.1:${(s.address() as { port: number }).port}/v1`),
      );
    });

    const mixedCfg = RouterConfigSchema.parse({
      providers: {
        mixed: {
          type: "openai",
          baseUrl: mixedUrl,
          apiKey: "k",
          timeoutMs: 5_000,
          maxRetries: 1,
          retryBaseDelayMs: 30,
          models: {
            "light-model": { inputPer1M: 0.1, outputPer1M: 0.4 },
            "smart-router-mid": { inputPer1M: 1.0, outputPer1M: 3.0 },
            "smart-model": { inputPer1M: 5.0, outputPer1M: 15.0 },
          },
        },
      },
      tiers: {
        trivial: [{ provider: "mixed", model: "light-model" }],
        standard: [{ provider: "mixed", model: "light-model" }],
        complex: [{ provider: "mixed", model: "smart-router-mid" }],
        frontier: [{ provider: "mixed", model: "smart-router-mid" }],
      },
    });

    // Override frontier baseline smartCand resolution via frontier tier or verify failover + matched comparison
    const mixedReport = await runBenchmarkSuite({
      config: mixedCfg,
      preset: "fast",
      mode: "ab-compare",
      useClassifier: false,
      skipPreflight: true,
      maxRecoveryPasses: 2,
      recoveryDelayMs: 40,
      concurrency: 2,
    });
    // Light failed permanently on the 4 complex/frontier tasks, recovered the transient 401 on standard -> 4/4 valid (100%)
    expect(mixedReport.arms.lightOnly?.validTasks).toBe(4);
    expect(mixedReport.arms.lightOnly?.infraErrors).toBe(4);
    expect(mixedReport.arms.lightOnly?.accuracyPct).toBe(100);
    // Router got 4/4 on trivial/standard and 0/3 (plus 1 infra on light-model) on complex/frontier,
    // BUT on the 4 shared valid tasks (trivial/standard) vs Light, delta MUST be 0% (no infra-skewed -42.9%!)
    expect(mixedReport.arms.decisionRouter?.accuracyPct).toBeLessThan(80);
    expect(mixedReport.comparisons?.matchedTasksVsLight).toBe(4);
    expect(mixedReport.comparisons?.accuracyDeltaVsLightPct).toBe(0);
    expect(mixedReport.comparisons?.note).toContain("4/8 shared valid tasks");
    expect(formatBenchmarkReport(mixedReport)).toContain("Note: Matched comparison:");
    expect(formatBenchmarkMarkdown(mixedReport)).toContain("Retries");

    // 3. DecisionEngine.execute fails over across candidates on 403 token quota error
    const failoverCfg = RouterConfigSchema.parse({
      providers: {
        depleted: {
          type: "openai",
          baseUrl: mixedUrl,
          apiKey: "k",
          timeoutMs: 5_000,
          models: { "light-model": {} },
        },
        healthy: {
          type: "openai",
          baseUrl: mixedUrl,
          apiKey: "k",
          timeoutMs: 5_000,
          models: { "smart-model": {} },
        },
      },
      tiers: {
        trivial: [
          { provider: "depleted", model: "light-model" },
          { provider: "healthy", model: "smart-model" },
        ],
        standard: [
          { provider: "depleted", model: "light-model" },
          { provider: "healthy", model: "smart-model" },
        ],
        complex: [
          { provider: "depleted", model: "light-model" },
          { provider: "healthy", model: "smart-model" },
        ],
        frontier: [
          { provider: "depleted", model: "light-model" },
          { provider: "healthy", model: "smart-model" },
        ],
      },
    });
    const failoverEngine = new DecisionEngine(failoverCfg);
    const failoverRes = await failoverEngine.execute(
      parseOpenAIRequest({
        model: "auto",
        messages: [{ role: "user", content: fastTasks.find((t) => hardBandPrompts.has(t.prompt))!.prompt }],
      }),
    );
    expect(failoverRes.decision.selectedProvider).toBe("healthy");
    expect(failoverRes.decision.failovers).toBe(1);
  });

  it("partitions models into ACP/provider-safe parallel execution lanes via buildModelExecutionLanes", () => {
    const cfg = RouterConfigSchema.parse({
      providers: {
        httpA: { type: "openai", baseUrl: "http://127.0.0.1:1/v1", apiKey: "a", models: {} },
        httpB: { type: "openai", baseUrl: "http://127.0.0.1:2/v1", apiKey: "b", models: {} },
        httpC: { type: "openai", baseUrl: "http://127.0.0.1:3/v1", apiKey: "c", models: {} },
        acpSingle: { type: "acp", acpAgent: "qwenpaw", acpProfiles: ["p1"], models: {} },
        acpDual: { type: "acp", acpAgent: "kimi", acpProfiles: ["p1", "p2"], models: {} },
      },
      tiers: {
        trivial: [{ provider: "httpA", model: "m1" }],
        standard: [{ provider: "httpB", model: "m2" }],
        complex: [{ provider: "httpC", model: "m3" }],
        frontier: [{ provider: "httpC", model: "m3" }],
      },
    });

    // 1. 3 distinct HTTP providers -> 3 parallel lanes, each perItemConcurrency = concurrency
    const distinctHttp = buildModelExecutionLanes(
      cfg,
      [
        { provider: "httpA", model: "m1" },
        { provider: "httpB", model: "m2" },
        { provider: "httpC", model: "m3" },
      ],
      (c) => c.provider,
      { concurrency: 3 },
    );
    expect(distinctHttp).toHaveLength(3);
    expect(distinctHttp.every((l) => l.items.length === 1 && l.items[0].perItemConcurrency === 3)).toBe(true);

    // 2. 3 models sharing 1 HTTP provider (concurrency=2) -> 3 parallel lanes, perItemConcurrency=1
    const sharedHttp = buildModelExecutionLanes(
      cfg,
      [
        { provider: "httpA", model: "m1" },
        { provider: "httpA", model: "m2" },
        { provider: "httpA", model: "m3" },
      ],
      (c) => c.provider,
      { concurrency: 2 },
    );
    expect(sharedHttp).toHaveLength(3);
    expect(sharedHttp.every((l) => l.items.length === 1 && l.items[0].perItemConcurrency === 1)).toBe(true);

    // 3. 3 models sharing 1 single-profile ACP provider -> collapsed to 1 sequential lane
    const singleAcp = buildModelExecutionLanes(
      cfg,
      [
        { provider: "acpSingle", model: "m1" },
        { provider: "acpSingle", model: "m2" },
        { provider: "acpSingle", model: "m3" },
      ],
      (c) => c.provider,
      { concurrency: 4 },
    );
    expect(singleAcp).toHaveLength(1);
    expect(singleAcp[0].items).toHaveLength(3);
    expect(singleAcp[0].items.every((x) => x.perItemConcurrency === 1)).toBe(true);

    // 4. Mixed: 2 models on single-profile ACP + 1 model on HTTP -> 2 lanes
    const mixed = buildModelExecutionLanes(
      cfg,
      [
        { provider: "acpSingle", model: "m1" },
        { provider: "acpSingle", model: "m2" },
        { provider: "httpA", model: "m3" },
      ],
      (c) => c.provider,
      { concurrency: 2 },
    );
    expect(mixed).toHaveLength(2);
    expect(mixed[0].items).toHaveLength(2);
    expect(mixed[1].items).toHaveLength(1);

    // 5. Multi-profile ACP (acpProfiles=2) with 3 models -> 2 lanes, perItemConcurrency=1 (<=2 in-flight)
    const dualAcp = buildModelExecutionLanes(
      cfg,
      [
        { provider: "acpDual", model: "m1" },
        { provider: "acpDual", model: "m2" },
        { provider: "acpDual", model: "m3" },
      ],
      (c) => c.provider,
      { concurrency: 4 },
    );
    expect(dualAcp).toHaveLength(2);
    expect(dualAcp.flatMap((l) => l.items)).toHaveLength(3);
    expect(dualAcp.every((l) => l.items.every((x) => x.perItemConcurrency === 1))).toBe(true);

    // 6. parallelModels: false -> 1 serial lane
    const serial = buildModelExecutionLanes(
      cfg,
      [
        { provider: "httpA", model: "m1" },
        { provider: "httpB", model: "m2" },
        { provider: "httpC", model: "m3" },
      ],
      (c) => c.provider,
      { concurrency: 2, parallelModels: false },
    );
    expect(serial).toHaveLength(1);
    expect(serial[0].items).toHaveLength(3);
  });

  it("runs ab-compare baselines and model-compare in parallel across 3 tier models while preserving accuracy and order", async () => {
    const byPrompt = new Map(BENCHMARK_TASKS.map((t) => [t.prompt, t]));
    let trackPhase: "ignore" | "baselines" | "model-compare" = "ignore";
    const inFlightModels = new Set<string>();
    let maxConcurrentBaselineModels = 0;
    let maxConcurrentCompareModels = 0;

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          model?: string;
          messages?: Array<{ content?: string }>;
        };
        const model = String(body.model ?? "");
        const prompt = String(body.messages?.[body.messages.length - 1]?.content ?? "");
        const task = byPrompt.get(prompt);

        if (trackPhase !== "ignore") {
          inFlightModels.add(model);
          if (trackPhase === "baselines" && inFlightModels.size > maxConcurrentBaselineModels) {
            maxConcurrentBaselineModels = inFlightModels.size;
          }
          if (trackPhase === "model-compare" && inFlightModels.size > maxConcurrentCompareModels) {
            maxConcurrentCompareModels = inFlightModels.size;
          }
        }

        // Make light-model slower in model-compare to prove output order still matches input order
        const delayMs =
          trackPhase === "model-compare" && model === "light-model" ? 55 : 35;

        setTimeout(() => {
          inFlightModels.delete(model);
          let answer = "WRONG";
          if (task) {
            if (model === "smart-model") answer = task.expectedHint;
            else if (model === "mid-model" && task.band !== "frontier") answer = task.expectedHint;
            else if (model === "light-model" && (task.band === "trivial" || task.band === "standard")) {
              answer = task.expectedHint;
            }
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: "par-bench",
              model,
              choices: [{ index: 0, message: { role: "assistant", content: answer }, finish_reason: "stop" }],
              usage: { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 },
            }),
          );
        }, delayMs);
      });
    });
    serversToClose.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;

    const cfg = RouterConfigSchema.parse({
      providers: {
        provLight: {
          type: "openai",
          baseUrl,
          apiKey: "k1",
          models: { "light-model": { inputPer1M: 0.1, outputPer1M: 0.4 } },
        },
        provMid: {
          type: "openai",
          baseUrl,
          apiKey: "k2",
          models: { "mid-model": { inputPer1M: 1.0, outputPer1M: 3.0 } },
        },
        provSmart: {
          type: "openai",
          baseUrl,
          apiKey: "k3",
          models: { "smart-model": { inputPer1M: 10.0, outputPer1M: 30.0 } },
        },
      },
      tiers: {
        trivial: [{ provider: "provLight", model: "light-model" }],
        standard: [{ provider: "provMid", model: "mid-model" }],
        complex: [{ provider: "provMid", model: "mid-model" }],
        frontier: [{ provider: "provSmart", model: "smart-model" }],
      },
    });

    // 1. ab-compare: baselines (Light + Medium + Smart) execute concurrently in phase="baselines"
    const abPhases = new Set<string>();
    const abReport = await runBenchmarkSuite({
      config: cfg,
      preset: "fast",
      mode: "ab-compare",
      useClassifier: false,
      skipPreflight: true,
      concurrency: 2,
      onProgress: (ev) => {
        abPhases.add(ev.phase);
        if (ev.phase === "baselines") trackPhase = "baselines";
      },
    });
    expect(abPhases.has("baselines")).toBe(true);
    expect(maxConcurrentBaselineModels).toBe(3);
    expect(abReport.runMeta?.parallelLanes).toBe(3);
    expect(abReport.runMeta?.parallelModels).toBe(true);
    expect(abReport.arms.lightOnly?.accuracyPct).toBe(50);
    expect(abReport.arms.mediumOnly?.accuracyPct).toBe(75);
    expect(abReport.arms.smartOnly?.accuracyPct).toBe(100);
    expect(abReport.comparisons?.vsLight?.matchedTasks).toBe(8);
    expect(abReport.comparisons?.vsMedium?.matchedTasks).toBe(8);
    expect(abReport.comparisons?.vsSmart?.matchedTasks).toBe(8);

    // 2. model-compare: all 3 tier models run concurrently and preserve exact input order
    inFlightModels.clear();
    trackPhase = "model-compare";
    const h2hReport = await runBenchmarkSuite({
      config: cfg,
      preset: "fast",
      mode: "model-compare",
      compareModels: [
        { provider: "provLight", model: "light-model" },
        { provider: "provMid", model: "mid-model" },
        { provider: "provSmart", model: "smart-model" },
      ],
      skipPreflight: true,
      concurrency: 2,
    });
    expect(maxConcurrentCompareModels).toBe(3);
    expect(h2hReport.runMeta?.parallelLanes).toBe(3);
    expect(h2hReport.arms.models?.map((m) => m.modelKey)).toEqual([
      "provLight/light-model",
      "provMid/mid-model",
      "provSmart/smart-model",
    ]);
    expect(formatBenchmarkMarkdown(h2hReport)).toContain("3 parallel model lanes");
  });

  it("reports local decision-model latency and theoretical Gemini API latency projection in benchmark reports", async () => {
    const upstreamUrl = await startMockOpenAIServer({ delayMs: 25 });
    let clfDelayMs = 180;
    const clfServer = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: "mock-clf",
              model: "local-qwen-clf",
              choices: [
                {
                  index: 0,
                  message: {
                    role: "assistant",
                    content: JSON.stringify({
                      tier: "standard",
                      confidence: 0.9,
                      reason: "mock local classifier",
                    }),
                  },
                  finish_reason: "stop",
                },
              ],
              usage: { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 },
            }),
          );
        }, clfDelayMs);
      });
    });
    serversToClose.push(clfServer);
    await new Promise<void>((resolve) => clfServer.listen(0, "127.0.0.1", () => resolve()));
    const clfUrl = `http://127.0.0.1:${(clfServer.address() as { port: number }).port}/v1`;

    const cfg = RouterConfigSchema.parse({
      decisionModel: {
        provider: "openai",
        baseUrl: clfUrl,
        timeoutMs: 2_000,
        cacheTtlSec: 0,
        models: [{ id: "local-qwen-clf", rpm: 1000, rpd: 10000 }],
      },
      providers: {
        mock: {
          type: "openai",
          baseUrl: upstreamUrl,
          apiKey: "k",
          models: {
            "light-model": { inputPer1M: 0.1, outputPer1M: 0.4 },
            "mid-model": { inputPer1M: 1.0, outputPer1M: 3.0 },
            "smart-model": { inputPer1M: 10.0, outputPer1M: 30.0 },
          },
        },
      },
      tiers: {
        trivial: [{ provider: "mock", model: "light-model" }],
        standard: [{ provider: "mock", model: "mid-model" }],
        complex: [{ provider: "mock", model: "mid-model" }],
        frontier: [{ provider: "mock", model: "smart-model" }],
      },
    });

    // Case 1: Slower local classifier (180ms vs 60ms Gemini ref) in router-only mode
    const slowReport = await runBenchmarkSuite({
      config: cfg,
      preset: "fast",
      mode: "router-only",
      useClassifier: true,
      skipPreflight: true,
      concurrency: 4,
      geminiReferenceDecisionMs: 60,
    });

    const slowOverhead = slowReport.theoreticalRouter?.decisionOverhead;
    expect(slowOverhead).toBeDefined();
    expect(slowOverhead?.endpointKind).toBe("local");
    expect(slowOverhead?.classifiedCalls).toBe(8);
    expect(slowOverhead?.classifiedP50Ms).toBeGreaterThanOrEqual(150);
    expect(slowOverhead?.decisionLatencySharePct).toBeGreaterThan(0);

    const slowProj = slowOverhead?.geminiApiProjection;
    expect(slowProj).toBeDefined();
    expect(slowProj?.referenceLatencyMs).toBe(60);
    expect(slowProj?.decisionDeltaP50Ms).toBeGreaterThan(0);
    expect(slowProj?.decisionSpeedupP50).toBeGreaterThan(2);
    expect(slowProj?.endToEndP50SavedMs).toBeGreaterThan(0);
    expect(slowProj?.endToEndP50ImprovementPct).toBeGreaterThan(0);
    expect(slowProj?.projectedTotalTimeSavedMs).toBeGreaterThan(0);

    const txt = formatBenchmarkReport(slowReport);
    const md = formatBenchmarkMarkdown(slowReport);
    expect(txt).toContain("[local]");
    expect(txt).toContain("Theoretical Gemini API Comparison");
    expect(md).toContain("[local]");
    expect(md).toContain("Theoretical Gemini API Comparison");

    // Case 2: Faster local classifier (15ms vs 420ms Gemini ref) in routing-only mode
    clfDelayMs = 15;
    const fastRoutingReport = await runBenchmarkSuite({
      config: cfg,
      preset: "fast",
      mode: "routing-only",
      useClassifier: true,
      concurrency: 4,
      geminiReferenceDecisionMs: 420,
    });

    const fastOverhead = fastRoutingReport.theoreticalRouter?.decisionOverhead;
    expect(fastOverhead?.endpointKind).toBe("local");
    expect(fastOverhead?.classifiedCalls).toBe(8);
    expect(fastOverhead?.geminiApiProjection).toBeDefined();
    expect(fastOverhead?.geminiApiProjection?.decisionDeltaP50Ms).toBeLessThan(0);
    expect(fastOverhead?.geminiApiProjection?.note).toContain("already");
  });

  it("strips ACP ⟦ ... ⟧ annotations, sets tier-aware max_tokens (2048/4096), and defaults decisionModel to gemini-decision-1", async () => {
    const defaultCfg = RouterConfigSchema.parse({});
    expect(defaultCfg.decisionModel.timeoutMs).toBe(4000);
    expect(defaultCfg.decisionModel.models[0]).toMatchObject({
      id: "gemini-decision-1",
      api: "decisions",
    });
    expect(defaultCfg.decisionModel.models[1]?.id).toBe("gemini-3.5-flash-lite");

    const seenMaxTokens: Array<{ prompt: string; maxTokens: number }> = [];
    const byPrompt = new Map(BENCHMARK_TASKS.map((t) => [t.prompt, t]));
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          model?: string;
          max_tokens?: number;
          messages?: Array<{ content?: string }>;
        };
        const prompt = String(body.messages?.[body.messages.length - 1]?.content ?? "");
        const task = byPrompt.get(prompt);
        seenMaxTokens.push({ prompt, maxTokens: Number(body.max_tokens ?? 0) });
        const content = task
          ? `${task.expectedHint} ⟦ task summary with extra number 999 and {"truncated":`
          : "OK";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "acp-annot",
            model: body.model ?? "m",
            choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
            usage: { prompt_tokens: 20, completion_tokens: 10 },
          }),
        );
      });
    });
    serversToClose.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;

    const cfg = RouterConfigSchema.parse({
      providers: {
        mock: { type: "openai", baseUrl, apiKey: "k", models: { m: {} } },
      },
      tiers: {
        trivial: [{ provider: "mock", model: "m" }],
        standard: [{ provider: "mock", model: "m" }],
        complex: [{ provider: "mock", model: "m" }],
        frontier: [{ provider: "mock", model: "m" }],
      },
    });

    const report = await runBenchmarkSuite({
      config: cfg,
      preset: "fast",
      mode: "router-only",
      useClassifier: false,
      skipPreflight: true,
      concurrency: 4,
    });
    expect(report.arms.decisionRouter?.accuracyPct).toBe(100);

    const fastTasks = selectBenchmarkTasks("fast");
    for (const t of fastTasks) {
      const rec = seenMaxTokens.find((s) => s.prompt === t.prompt);
      const expectedMax = t.band === "complex" || t.band === "frontier" ? 4096 : 2048;
      expect(rec?.maxTokens).toBe(expectedMax);
    }
  });

  it("provides the 'hard' 16-task preset with verified graders and avoids penalizing frontier -> specialist as under-routed", async () => {
    expect(HARD_BENCHMARK_TASKS).toHaveLength(8);
    expect(HARD_BENCHMARK_TASKS.filter((t) => t.band === "complex")).toHaveLength(4);
    expect(HARD_BENCHMARK_TASKS.filter((t) => t.band === "frontier")).toHaveLength(4);
    for (const t of HARD_BENCHMARK_TASKS) {
      expect(t.grade(t.expectedHint)).toBe(true);
      const wrong = String(Number(t.expectedHint) + 1);
      expect(t.grade(wrong)).toBe(false);
    }

    const hardSelected = selectBenchmarkTasks("hard");
    expect(hardSelected).toHaveLength(16);
    for (const band of ["trivial", "standard", "complex", "frontier"] as const) {
      expect(hardSelected.filter((t) => t.band === band)).toHaveLength(4);
    }
    const hardIds = new Set(hardSelected.map((t) => t.id));
    for (const t of HARD_BENCHMARK_TASKS) {
      expect(hardIds.has(t.id)).toBe(true);
    }

    // Classifier routing all high-risk coding/math tasks to a frontier-grade coding specialist must NOT count as under-routed
    const clfServer = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          answers: {
            error_risk: { noul: 0.9, type: "noul" },
            needs_reasoning: { noul: 0.9, type: "noul" },
            difficulty: { score: 3.8, type: "score" },
            domain: { choice: "coding", confidence: 0.95, type: "choice" },
          },
        }),
      );
    });
    serversToClose.push(clfServer);
    await new Promise<void>((resolve) => clfServer.listen(0, "127.0.0.1", () => resolve()));
    const clfUrl = `http://127.0.0.1:${(clfServer.address() as { port: number }).port}/v1beta`;

    const cfg = RouterConfigSchema.parse({
      decisionModel: {
        provider: "gemini",
        baseUrl: clfUrl,
        apiKeys: ["k"],
        timeoutMs: 2_000,
        cacheTtlSec: 0,
        models: [{ id: "gemini-decision-1", api: "decisions", rpm: 200, rpd: 10000 }],
      },
      providers: {
        mock: { type: "openai", baseUrl: "http://127.0.0.1:1/v1", apiKey: "k", models: {} },
      },
      tiers: {
        trivial: [{ provider: "mock", model: "light" }],
        standard: [{ provider: "mock", model: "mid" }],
        complex: [{ provider: "mock", model: "mid" }],
        frontier: [{ provider: "mock", model: "smart" }],
        specialists: {
          coding: [{ provider: "mock", model: "frontier-coder" }],
        },
      },
    });

    const auditReport = await runBenchmarkSuite({
      config: cfg,
      preset: "hard",
      mode: "routing-only",
      useClassifier: true,
      concurrency: 4,
    });
    expect(auditReport.taskCount).toBe(16);
    expect(auditReport.routingAudit?.underRouted).toBe(0);
    expect(auditReport.routingAudit?.confusionMatrix.frontier.specialist).toBe(4);
    expect(auditReport.routingAudit?.confusionMatrix.complex.specialist).toBe(4);
  });
});
