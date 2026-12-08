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
  formatBenchmarkMarkdown,
  formatBenchmarkReport,
  runBenchmarkSuite,
  saveBenchmarkReportFiles,
  selectBenchmarkTasks,
  type BenchmarkProgressEvent,
} from "../src/router/benchmark-suite.js";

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

    // 3. ab-compare (balanced = 16 tasks * 3 arms = 48 units)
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
    expect(abReport.arms.lightOnly?.accuracyPct).toBe(50);
    expect(abReport.arms.smartOnly?.accuracyPct).toBe(100);
    expect(abReport.comparisons).toBeDefined();
    expect(abReport.comparisons!.accuracyRetentionVsSmartPct).toBeGreaterThan(0);
    expect(abEvents.at(-1)).toMatchObject({
      phase: "summarize",
      completed: 48,
      total: 48,
    });

    const txt = formatBenchmarkReport(abReport);
    expect(txt).toContain("DecisionRouter Benchmark (balanced | ab-compare | 16 tasks)");
    expect(txt).toContain("Execution Arms:");
    expect(txt).toContain("Comparisons:");

    const md = formatBenchmarkMarkdown(abReport);
    expect(md).toContain("# DecisionRouter Benchmark Report");
    expect(md).toContain("## Execution Arms");

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dr-bench-suite-"));
    tempDirs.push(dir);
    const saved = saveBenchmarkReportFiles(abReport, dir);
    expect(fs.existsSync(saved.markdownPath)).toBe(true);
    expect(fs.existsSync(saved.jsonPath)).toBe(true);
    expect(JSON.parse(fs.readFileSync(saved.jsonPath, "utf8")).runId).toBe(abReport.runId);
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
});
