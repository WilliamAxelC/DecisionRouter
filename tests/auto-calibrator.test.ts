import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { RouterConfigSchema } from "../src/config/schema.js";
import { parseOpenAIRequest } from "../src/protocols/openai.js";
import {
  AutoCalibrator,
  computeColdStartPrior,
  estimateModelStrength,
} from "../src/router/auto-calibrator.js";
import {
  CALIBRATION_PROBES,
  extractFinalInteger,
  formatActiveCalibrationReport,
  parseJsonValue,
  runActiveCalibration,
  stripAcpAnnotations,
} from "../src/router/calibration-suite.js";
import { DecisionEngine } from "../src/router/engine.js";
import { createApp } from "../src/server.js";
import { DecisionStore } from "../src/storage/db.js";
import { formatCalibrationMarkdown } from "../src/utils/report-export.js";

const serversToClose: http.Server[] = [];
const storesToClose: DecisionStore[] = [];

afterEach(async () => {
  await Promise.all(
    serversToClose.splice(0).map(
      (s) => new Promise<void>((resolve) => s.close(() => resolve())),
    ),
  );
  for (const st of storesToClose.splice(0)) {
    st.close();
  }
});

async function startHttpServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
): Promise<string> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => handler(req, Buffer.concat(chunks).toString("utf8"), res));
  });
  serversToClose.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address() as { port: number };
  return `http://127.0.0.1:${addr.port}`;
}

describe("AutoCalibrator cold-start priors, online updates, and engine integration", () => {
  it("computes capability-gap cold-start priors for effort pairs, disparate pairs, and unknown models", () => {
    const cfg = RouterConfigSchema.parse({
      providers: {
        gemini: {
          type: "gemini",
          baseUrl: "https://example.invalid",
          models: {
            "gemini-3.8-flash": { contextWindow: 1_000_000, outputPer1M: 2.5 },
            "gemini-4-hydrogen": { contextWindow: 1_000_000, outputPer1M: 15.0 },
          },
        },
        openai: { type: "openai", baseUrl: "https://example.invalid", models: {} },
      },
    });
    const profile = cfg.profiles.auto;

    const flashVsHydrogen = computeColdStartPrior(
      cfg,
      profile,
      { provider: "gemini", model: "gemini-3.8-flash" },
      { provider: "gemini", model: "gemini-4-hydrogen" },
    );
    const lowVsXhigh = computeColdStartPrior(
      cfg,
      profile,
      { provider: "gemini", model: "gemini-4-hydrogen", thinkingLevel: "LOW" },
      { provider: "gemini", model: "gemini-4-hydrogen", thinkingLevel: "XHIGH" },
    );
    const unknownPair = computeColdStartPrior(
      cfg,
      profile,
      { provider: "openai", model: "gpt-light" },
      { provider: "openai", model: "gpt-smart" },
    );

    expect(lowVsXhigh.priorThreshold).toBeGreaterThan(0.42);
    expect(lowVsXhigh.priorThreshold).toBeGreaterThan(flashVsHydrogen.priorThreshold);
    expect(flashVsHydrogen.priorThreshold).toBeGreaterThanOrEqual(0.32);
    expect(unknownPair.priorThreshold).toBe(0.32);
  });

  it("isolates model pairs, tightens on failures, relaxes only near boundary, and persists via SQLite", () => {
    const store = new DecisionStore(":memory:");
    storesToClose.push(store);

    const cfg1 = RouterConfigSchema.parse({
      providers: {
        gemini: { type: "gemini", baseUrl: "https://example.invalid", models: {} },
      },
      tiers: {
        standard: [{ provider: "gemini", model: "gemini-4-hydrogen", thinkingLevel: "LOW" }],
        complex: [{ provider: "gemini", model: "gemini-4-hydrogen", thinkingLevel: "XHIGH" }],
      },
    });

    const cal1 = new AutoCalibrator(cfg1, store);
    const profile = cfg1.profiles.auto;
    const init = cal1.getEffectiveThresholds("auto", profile);
    const startThreshold = init.highRiskThreshold;
    expect(startThreshold).toBeGreaterThan(0.42);

    // Trivial risk=0.05 passes far below the boundary must NOT inflate the threshold
    cal1.recordLightOutcome({
      profileName: "auto",
      profile,
      riskScore: 0.05,
      failed: false,
    });
    expect(cal1.getEffectiveThresholds("auto", profile).highRiskThreshold).toBe(startThreshold);

    // Boundary pass near effectiveThreshold gently nudges upward without exceeding maxThreshold
    cal1.recordLightOutcome({
      profileName: "auto",
      profile,
      riskScore: startThreshold - 0.05,
      failed: false,
    });
    const afterPass = cal1.getEffectiveThresholds("auto", profile).highRiskThreshold;
    expect(afterPass).toBeGreaterThan(startThreshold);
    expect(afterPass).toBeLessThanOrEqual(profile.autoCalibrateMaxThreshold);

    // Light failure pulls effectiveThreshold down sharply
    const afterFail = cal1.recordLightOutcome({
      profileName: "auto",
      profile,
      riskScore: afterPass - 0.15,
      failed: true,
    })!.effectiveThreshold;
    expect(afterFail).toBeLessThan(afterPass);

    // Reloading from SQLite preserves learned threshold for same pair
    const calReloaded = new AutoCalibrator(cfg1, store);
    expect(calReloaded.getEffectiveThresholds("auto", profile).highRiskThreshold).toBe(afterFail);

    // Swapping models starts an isolated calibration state with zero cross-pair bleed
    const cfg2 = RouterConfigSchema.parse({
      providers: {
        gemini: { type: "gemini", baseUrl: "https://example.invalid", models: {} },
      },
      tiers: {
        standard: [{ provider: "gemini", model: "gemini-3.8-flash" }],
        complex: [{ provider: "gemini", model: "gemini-4-hydrogen" }],
      },
    });
    const calSwapped = new AutoCalibrator(cfg2, store);
    const swappedInit = calSwapped.getEffectiveThresholds("auto", cfg2.profiles.auto);
    expect(swappedInit.state.pairKey).toContain("gemini/gemini-3.8-flash=>gemini/gemini-4-hydrogen");
    expect(swappedInit.state.lightSamples).toBe(0);
    expect(swappedInit.highRiskThreshold).not.toBe(afterFail);
  });

  it("wires cascade failures, user pushback, X-Router-Risk-Threshold header, and /_router/api/status", async () => {
    let userCorrectingProb = 0.05;
    let riskOverride = 0.25;
    let breakLightJson = true;

    const classifierUrl = await startHttpServer((_req, _bodyStr, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          answers: {
            error_risk: { noul: riskOverride, type: "noul" },
            needs_reasoning: { noul: riskOverride, type: "noul" },
            difficulty: { score: riskOverride * 4, type: "score" },
            user_is_correcting: { noul: userCorrectingProb, type: "noul" },
          },
        }),
      );
    });

    const upstreamUrl = await startHttpServer((_req, bodyStr, res) => {
      const body = JSON.parse(bodyStr) as { model?: string };
      const content =
        body.model === "gpt-light" && breakLightJson
          ? "{broken_json"
          : '{"ok":true}';
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "cmpl_cal",
          model: body.model,
          choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
          usage: { prompt_tokens: 20, completion_tokens: 10 },
        }),
      );
    });

    const store = new DecisionStore(":memory:");
    storesToClose.push(store);

    const config = RouterConfigSchema.parse({
      decisionModel: {
        baseUrl: classifierUrl,
        timeoutMs: 2000,
        cacheTtlSec: 0,
        apiKeys: ["key-1"],
        models: [{ id: "gemini-decision-1", api: "decisions", rpm: 200, rpd: 10000 }],
      },
      providers: {
        openai: { type: "openai", baseUrl: upstreamUrl, apiKey: "oa", models: {} },
      },
      tiers: {
        trivial: [{ provider: "openai", model: "gpt-light" }],
        standard: [{ provider: "openai", model: "gpt-light" }],
        complex: [{ provider: "openai", model: "gpt-smart" }],
        frontier: [{ provider: "openai", model: "gpt-smart" }],
      },
    });

    const engine = new DecisionEngine(config, store);
    const app = createApp({ config, engine, store });

    const initialT = engine.calibrator.getEffectiveThresholds("auto", config.profiles.auto).highRiskThreshold;
    expect(initialT).toBe(0.32);

    // 1. Non-streaming light failure triggers cascade retry and tightens effective threshold
    const res1 = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "auto",
        response_format: { type: "json_object" },
        messages: [{ role: "user", content: "Return valid JSON object." }],
      }),
    });
    expect(res1.status).toBe(200);
    expect(res1.headers.get("X-Router-Cascade-Retried")).toBe("true");
    expect(Number(res1.headers.get("X-Router-Risk-Threshold"))).toBe(initialT);

    const afterCascadeT = engine.calibrator.getEffectiveThresholds("auto", config.profiles.auto).highRiskThreshold;
    expect(afterCascadeT).toBeLessThan(initialT);

    // 2. Light turn completes structurally, then follow-up user pushback tightens threshold further
    breakLightJson = false;
    const planLight = await engine.execute(
      parseOpenAIRequest(
        {
          model: "auto",
          messages: [{ role: "user", content: "Summarize status." }],
        },
        { "x-router-session": "sess-pushback" },
      ),
    );
    expect(planLight.decision.tier).toBe("standard");
    const beforePushbackT = engine.calibrator.getEffectiveThresholds("auto", config.profiles.auto).highRiskThreshold;

    userCorrectingProb = 0.9;
    const pushbackPlan = await engine.decide(
      parseOpenAIRequest(
        {
          model: "auto",
          messages: [
            { role: "user", content: "Summarize status." },
            { role: "assistant", content: '{"ok":true}' },
            { role: "user", content: "Wait, that missed the key detail, re-check it." },
          ],
        },
        { "x-router-session": "sess-pushback" },
      ),
    );
    expect(pushbackPlan.decision.escalated).toBe(true);
    const afterPushbackT = engine.calibrator.getEffectiveThresholds("auto", config.profiles.auto).highRiskThreshold;
    expect(afterPushbackT).toBeLessThan(beforePushbackT);

    // 3. Status API exposes persisted calibration snapshot
    const statusRes = await app.request("/_router/api/status");
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as {
      calibration: Array<{ pairKey: string; effectiveThreshold: number; lightFailures: number }>;
    };
    expect(statusJson.calibration.length).toBeGreaterThanOrEqual(1);
    expect(statusJson.calibration[0].lightFailures).toBeGreaterThanOrEqual(2);
    expect(store.loadCalibrationStates()[0].effectiveThreshold).toBe(afterPushbackT);
  });

  it("calibrates 3-tier ladders across high and frontier boundaries without creating extra records on 2-tier configs", async () => {
    // 2-tier config must not create @standard or @frontier calibration records
    const store2 = new DecisionStore(":memory:");
    storesToClose.push(store2);
    const cfg2Tier = RouterConfigSchema.parse({
      providers: {
        gemini: { type: "gemini", baseUrl: "https://example.invalid", models: {} },
      },
      tiers: {
        trivial: [{ provider: "gemini", model: "gemini-3.8-flash" }],
        standard: [{ provider: "gemini", model: "gemini-3.8-flash" }],
        complex: [{ provider: "gemini", model: "gemini-4-hydrogen", thinkingLevel: "HIGH" }],
        frontier: [{ provider: "gemini", model: "gemini-4-hydrogen", thinkingLevel: "HIGH" }],
      },
    });
    const cal2 = new AutoCalibrator(cfg2Tier, store2);
    const t2 = cal2.getEffectiveThresholds("auto", cfg2Tier.profiles.auto);
    expect(t2.standardState).toBeUndefined();
    expect(t2.frontierState).toBeUndefined();
    expect(store2.loadCalibrationStates().map((s) => s.pairKey)).toEqual([
      "auto::gemini/gemini-3.8-flash=>gemini/gemini-4-hydrogen@HIGH",
    ]);

    // 3-tier config: trivial=standard=flash, complex=hydrogen@MEDIUM, frontier=neon@HIGH
    let userCorrectingProb = 0.05;
    let riskOverride = 0.55;
    let breakMidJson = true;

    const classifierUrl = await startHttpServer((_req, _bodyStr, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          answers: {
            error_risk: { noul: riskOverride, type: "noul" },
            needs_reasoning: { noul: riskOverride, type: "noul" },
            difficulty: { score: riskOverride * 4, type: "score" },
            user_is_correcting: { noul: userCorrectingProb, type: "noul" },
          },
        }),
      );
    });

    const upstreamUrl = await startHttpServer((_req, bodyStr, res) => {
      const body = JSON.parse(bodyStr) as { model?: string };
      const content =
        body.model === "gemini-4-hydrogen" && breakMidJson
          ? "{broken_mid_json"
          : '{"ok":true}';
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "cmpl_ladder",
          model: body.model,
          choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
          usage: { prompt_tokens: 20, completion_tokens: 10 },
        }),
      );
    });

    const store3 = new DecisionStore(":memory:");
    storesToClose.push(store3);

    const config3 = RouterConfigSchema.parse({
      decisionModel: {
        baseUrl: classifierUrl,
        timeoutMs: 2000,
        cacheTtlSec: 0,
        apiKeys: ["key-1"],
        models: [{ id: "gemini-decision-1", api: "decisions", rpm: 200, rpd: 10000 }],
      },
      providers: {
        openai: {
          type: "openai",
          baseUrl: upstreamUrl,
          apiKey: "oa",
          models: {
            "gemini-3.8-flash": { contextWindow: 1_000_000, outputPer1M: 2.5 },
            "gemini-4-hydrogen": { contextWindow: 1_000_000, outputPer1M: 15.0 },
            "gemini-4-neon": { contextWindow: 1_000_000, outputPer1M: 40.0 },
          },
        },
      },
      tiers: {
        trivial: [{ provider: "openai", model: "gemini-3.8-flash" }],
        standard: [{ provider: "openai", model: "gemini-3.8-flash" }],
        complex: [{ provider: "openai", model: "gemini-4-hydrogen", thinkingLevel: "MEDIUM" }],
        frontier: [{ provider: "openai", model: "gemini-4-neon", thinkingLevel: "HIGH" }],
      },
    });

    const engine = new DecisionEngine(config3, store3);
    const app = createApp({ config: config3, engine, store: store3 });

    const init = engine.calibrator.getEffectiveThresholds("auto", config3.profiles.auto);
    expect(init.standardState).toBeUndefined();
    expect(init.frontierState).toBeDefined();
    expect(init.frontierRiskThreshold).toBe(config3.profiles.auto.frontierRiskThreshold);
    expect(init.frontierRiskThreshold).toBeGreaterThanOrEqual(init.highRiskThreshold + 0.08);
    const initHigh = init.highRiskThreshold;
    const initFrontier = init.frontierRiskThreshold;

    // 1. Complex tier (hydrogen@MEDIUM) fails structural JSON check -> cascades to frontier & tightens frontierRiskThreshold only
    const res1 = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "auto",
        response_format: { type: "json_object" },
        messages: [{ role: "user", content: "Return valid JSON for complex task." }],
      }),
    });
    expect(res1.status).toBe(200);
    expect(res1.headers.get("X-Router-Cascade-Retried")).toBe("true");
    expect(res1.headers.get("X-Router-Tier")).toBe("frontier");
    expect(res1.headers.get("X-Router-Model")).toBe("openai/gemini-4-neon");
    expect(Number(res1.headers.get("X-Router-Frontier-Threshold"))).toBe(initFrontier);

    const afterMidCascade = engine.calibrator.getEffectiveThresholds("auto", config3.profiles.auto);
    expect(afterMidCascade.highRiskThreshold).toBe(initHigh);
    expect(afterMidCascade.frontierRiskThreshold).toBeLessThan(initFrontier);
    expect(afterMidCascade.frontierRiskThreshold).toBeGreaterThanOrEqual(
      afterMidCascade.highRiskThreshold + 0.08,
    );

    // 2. Clean complex turn followed by user pushback tightens frontierRiskThreshold further without touching highRiskThreshold
    breakMidJson = false;
    const midTurn = await engine.execute(
      parseOpenAIRequest(
        {
          model: "auto",
          messages: [{ role: "user", content: "Analyze distributed lock race condition." }],
        },
        { "x-router-session": "sess-mid-pushback" },
      ),
    );
    expect(midTurn.decision.tier).toBe("complex");
    const beforePushbackFrontier = engine.calibrator.getEffectiveThresholds(
      "auto",
      config3.profiles.auto,
    ).frontierRiskThreshold;

    userCorrectingProb = 0.92;
    const pushbackPlan = await engine.decide(
      parseOpenAIRequest(
        {
          model: "auto",
          messages: [
            { role: "user", content: "Analyze distributed lock race condition." },
            { role: "assistant", content: '{"ok":true}' },
            { role: "user", content: "No, that misses lease expiration edge cases." },
          ],
        },
        { "x-router-session": "sess-mid-pushback" },
      ),
    );
    expect(pushbackPlan.decision.escalated).toBe(true);
    expect(pushbackPlan.decision.tier).toBe("frontier");

    const afterPushback = engine.calibrator.getEffectiveThresholds("auto", config3.profiles.auto);
    expect(afterPushback.highRiskThreshold).toBe(initHigh);
    expect(afterPushback.frontierRiskThreshold).toBeLessThan(beforePushbackFrontier);
    expect(afterPushback.frontierRiskThreshold).toBeGreaterThanOrEqual(
      afterPushback.highRiskThreshold + 0.08,
    );

    const savedKeys = store3.loadCalibrationStates().map((s) => s.pairKey);
    expect(savedKeys).toContain(
      "auto::openai/gemini-3.8-flash=>openai/gemini-4-hydrogen@MEDIUM",
    );
    expect(savedKeys).toContain(
      "auto@frontier::openai/gemini-4-hydrogen@MEDIUM=>openai/gemini-4-neon@HIGH",
    );
  });

  it("estimates open-weight/MoE/cross-vendor strengths, avoids flash/pricing traps, and shifts priors bidirectionally", () => {
    const cfg = RouterConfigSchema.parse({
      providers: {
        ollama: {
          type: "openai",
          baseUrl: "http://127.0.0.1:11434/v1",
          models: {
            "qwen3.5:3b": { inputPer1M: 0, outputPer1M: 0 },
            "qwen3.5 9b": { inputPer1M: 0, outputPer1M: 0 },
            "deepseek-r1-distill-qwen-7b": {},
            "qwen3-30b-a3b": {},
            "qwen3-235b-a22b": {},
            "mixtral-8x7b": {},
            "custom-tiny": { capabilityScore: 0.25 },
            "custom-huge": { capabilityScore: 0.96 },
          },
        },
        openrouter: {
          type: "openai",
          baseUrl: "https://openrouter.ai/api/v1",
          models: {
            "qwen 3.8": { outputPer1M: 1.2 },
            "qwen/qwen-3.8": { outputPer1M: 1.2 },
          },
        },
        deepseek: {
          type: "openai",
          baseUrl: "https://api.deepseek.com/v1",
          models: {
            // Cheaper $/1M than some commercial models, yet high capability
            "deepseek v4 flash": { outputPer1M: 0.5 },
            "deepseek-v4-flash": { outputPer1M: 0.5 },
          },
        },
      },
    });
    const profile = cfg.profiles.auto;

    const qwen9b = estimateModelStrength(cfg, {
      provider: "ollama",
      model: "qwen3.5 9b",
    });
    const qwen38 = estimateModelStrength(cfg, {
      provider: "openrouter",
      model: "qwen 3.8",
    });
    const dsV4Flash = estimateModelStrength(cfg, {
      provider: "deepseek",
      model: "deepseek v4 flash",
    });
    const distill7b = estimateModelStrength(cfg, {
      provider: "ollama",
      model: "deepseek-r1-distill-qwen-7b",
    });
    const moe30bA3b = estimateModelStrength(cfg, {
      provider: "ollama",
      model: "qwen3-30b-a3b",
    });
    const moe235b = estimateModelStrength(cfg, {
      provider: "ollama",
      model: "qwen3-235b-a22b",
    });
    const mixtral = estimateModelStrength(cfg, {
      provider: "ollama",
      model: "mixtral-8x7b",
    });

    expect(qwen9b.source).toBe("params");
    expect(qwen38.known).toBe(true);
    expect(dsV4Flash.known).toBe(true);
    expect(distill7b.source).toBe("params");
    expect(moe30bA3b.source).toBe("params");
    expect(moe235b.source).toBe("params");
    expect(mixtral.source).toBe("params");

    // Monotonic strength ordering for qwen3.5 9b < qwen 3.8 < deepseek v4 flash
    expect(qwen9b.strength).toBeLessThan(qwen38.strength);
    expect(qwen38.strength).toBeLessThan(dsV4Flash.strength);
    expect(moe30bA3b.strength).toBeLessThan(moe235b.strength);
    expect(distill7b.strength).toBeLessThan(mixtral.strength);

    // Explicit capabilityScore overrides work cleanly
    const customTiny = estimateModelStrength(cfg, {
      provider: "ollama",
      model: "custom-tiny",
    });
    const customHuge = estimateModelStrength(cfg, {
      provider: "ollama",
      model: "custom-huge",
    });
    expect(customTiny.source).toBe("explicit");
    expect(customHuge.source).toBe("explicit");
    expect(customHuge.strength).toBeGreaterThan(customTiny.strength);

    // Cross-provider qwen3.5 9b => qwen 3.8 => deepseek v4 flash priors
    const mediumVsHigh = computeColdStartPrior(
      cfg,
      profile,
      { provider: "openrouter", model: "qwen 3.8" },
      { provider: "deepseek", model: "deepseek v4 flash" },
    );
    expect(mediumVsHigh.estimatedRatio).toBeGreaterThan(0.65);
    expect(mediumVsHigh.priorThreshold).toBeGreaterThan(profile.highRiskThreshold);

    // Wide gap (3b vs deepseek v4 flash) shifts prior DOWNWARD cleanly below baseThreshold
    const tinyVsDeepseek = computeColdStartPrior(
      cfg,
      profile,
      { provider: "ollama", model: "qwen3.5:3b" },
      { provider: "deepseek", model: "deepseek-v4-flash" },
    );
    expect(tinyVsDeepseek.estimatedRatio).toBeLessThan(0.45);
    expect(tinyVsDeepseek.priorThreshold).toBeLessThan(profile.highRiskThreshold);
    expect(tinyVsDeepseek.priorThreshold).toBeGreaterThanOrEqual(
      profile.autoCalibrateMinThreshold,
    );

    // Inversion guard: if light appears stronger than smart, fall back safely to neutral 0.5
    const inverted = computeColdStartPrior(
      cfg,
      profile,
      { provider: "deepseek", model: "deepseek-v4-flash" },
      { provider: "ollama", model: "qwen3.5 9b" },
    );
    expect(inverted.estimatedRatio).toBe(0.5);
    expect(inverted.priorThreshold).toBe(profile.highRiskThreshold);
  });

  it("handles Layout B (low=trivial, medium=standard, high=complex) standard cascade, bounds, warm-up convergence, and reset", async () => {
    const calledModels: string[] = [];
    const classifierUrl = await startHttpServer((_req, _bodyStr, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          answers: {
            error_risk: { noul: 0.08, type: "noul" },
            needs_reasoning: { noul: 0.08, type: "noul" },
            difficulty: { score: 0.4, type: "score" },
            user_is_correcting: { noul: 0.02, type: "noul" },
          },
        }),
      );
    });

    const upstreamUrl = await startHttpServer((_req, bodyStr, res) => {
      const body = JSON.parse(bodyStr) as { model?: string };
      calledModels.push(body.model ?? "");
      const content =
        body.model === "qwen3.5:9b" ? "{invalid_json" : '{"ok":true}';
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "cmpl_layout_b",
          model: body.model,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 15, completion_tokens: 8 },
        }),
      );
    });

    const store = new DecisionStore(":memory:");
    storesToClose.push(store);

    const config = RouterConfigSchema.parse({
      decisionModel: {
        baseUrl: classifierUrl,
        timeoutMs: 2000,
        cacheTtlSec: 0,
        apiKeys: ["key-1"],
        models: [
          { id: "gemini-decision-1", api: "decisions", rpm: 200, rpd: 10000 },
        ],
      },
      providers: {
        ollama: { type: "openai", baseUrl: upstreamUrl, apiKey: "ol", models: {} },
        openrouter: {
          type: "openai",
          baseUrl: upstreamUrl,
          apiKey: "or",
          models: {},
        },
        deepseek: { type: "openai", baseUrl: upstreamUrl, apiKey: "ds", models: {} },
      },
      tiers: {
        trivial: [{ provider: "ollama", model: "qwen3.5:9b" }],
        standard: [{ provider: "openrouter", model: "qwen-3.8" }],
        complex: [{ provider: "deepseek", model: "deepseek-v4-flash" }],
        frontier: [{ provider: "deepseek", model: "deepseek-v4-flash" }],
      },
    });

    const engine = new DecisionEngine(config, store);
    const app = createApp({ config, engine, store });
    const profile = config.profiles.auto;

    const init = engine.calibrator.getEffectiveThresholds("auto", profile);
    expect(init.standardState).toBeDefined();
    expect(init.frontierState).toBeUndefined();
    expect(init.standardRiskThreshold).toBeLessThan(init.highRiskThreshold);

    // 1. Trivial JSON failure cascades to standard (qwen-3.8), NOT skipping medium to deepseek
    const res = await app.request("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "auto",
        response_format: { type: "json_object" },
        messages: [{ role: "user", content: "Return valid JSON object." }],
      }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("X-Router-Cascade-Retried")).toBe("true");
    expect(res.headers.get("X-Router-Tier")).toBe("standard");
    expect(res.headers.get("X-Router-Model")).toBe("openrouter/qwen-3.8");
    expect(Number(res.headers.get("X-Router-Standard-Threshold"))).toBe(
      init.standardRiskThreshold,
    );
    expect(calledModels).toEqual(["qwen3.5:9b", "qwen-3.8"]);

    // 2. Standard boundary max never collides with highRiskThreshold even when high drops to 0.22
    const tightened = engine.calibrator.calibrateBoundaryFromSamples({
      profileName: "auto",
      profile,
      boundary: "high",
      samples: [
        { riskScore: 0.16, lightPassed: true, smartPassed: true },
        { riskScore: 0.28, lightPassed: false, smartPassed: true },
        { riskScore: 0.45, lightPassed: false, smartPassed: true },
      ],
    });
    expect(tightened!.effectiveThreshold).toBe(0.22);
    const lowCapCheck = engine.calibrator.getEffectiveThresholds("auto", profile);
    expect(lowCapCheck.standardRiskThreshold).toBeLessThanOrEqual(0.16);

    // 3. Failure comfortably above effectiveThreshold does NOT pull threshold down
    const beforeHighRiskFail = engine.calibrator.getEffectiveThresholds(
      "auto",
      profile,
    ).highRiskThreshold;
    engine.calibrator.recordLightOutcome({
      profileName: "auto",
      profile,
      boundary: "high",
      riskScore: beforeHighRiskFail + 0.25,
      failed: true,
    });
    expect(
      engine.calibrator.getEffectiveThresholds("auto", profile).highRiskThreshold,
    ).toBe(beforeHighRiskFail);

    // 4. Warm-up convergence lifts an under-estimated boundary quickly on clean passes,
    // while reset() clears SQLite and memory back to fresh priors
    engine.calibrator.reset("auto");
    expect(store.loadCalibrationStates()).toHaveLength(0);

    const startH = engine.calibrator.getEffectiveThresholds(
      "auto",
      profile,
    ).highRiskThreshold;
    for (let i = 0; i < 15; i++) {
      const cur = engine.calibrator.getEffectiveThresholds(
        "auto",
        profile,
      ).highRiskThreshold;
      engine.calibrator.recordLightOutcome({
        profileName: "auto",
        profile,
        boundary: "high",
        riskScore: Math.max(0, cur - 0.05),
        failed: false,
      });
    }
    const warmedH = engine.calibrator.getEffectiveThresholds(
      "auto",
      profile,
    ).highRiskThreshold;
    expect(warmedH - startH).toBeGreaterThan(0.18);
  });

  it("validates CALIBRATION_PROBES graders and runs end-to-end active calibration on low/medium/high open-weight+DeepSeek stacks", async () => {
    // 1. Every built-in probe passes on its expectedHint and fails on bogus output
    for (const probe of CALIBRATION_PROBES) {
      expect(probe.grade(probe.expectedHint)).toBe(true);
      expect(probe.grade("completely wrong output 999999")).toBe(false);
    }

    // 2. Mock servers simulating:
    //    - qwen3.5:9b passes trivial (<= 0.18), fails standard+
    //    - qwen-3.8 passes trivial+standard+first complex (<= 0.61), fails harder complex/frontier
    //    - deepseek-v4-flash passes all 20 probes
    const probeByPromptPrefix = (promptText: string) =>
      CALIBRATION_PROBES.find((p) => promptText.includes(p.prompt.slice(0, 28)));

    const upstreamUrl = await startHttpServer((_req, bodyStr, res) => {
      const body = JSON.parse(bodyStr) as {
        model?: string;
        messages?: Array<{ role: string; content: string }>;
      };
      const promptText = body.messages?.[body.messages.length - 1]?.content ?? "";
      const probe = probeByPromptPrefix(promptText);
      const model = body.model ?? "";
      let shouldPass = false;
      if (probe) {
        if (model === "qwen3.5:9b") {
          shouldPass = probe.fallbackRiskScore <= 0.18;
        } else if (model === "qwen-3.8") {
          shouldPass = probe.fallbackRiskScore <= 0.61;
        } else if (model === "deepseek-v4-flash") {
          shouldPass = true;
        }
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "cmpl_active",
          model,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: shouldPass && probe ? probe.expectedHint : "wrong 999999",
              },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 30, completion_tokens: 8 },
        }),
      );
    });

    // Layout A: trivial=standard=qwen3.5:9b, complex=qwen-3.8, frontier=deepseek-v4-flash
    const storeA = new DecisionStore(":memory:");
    storesToClose.push(storeA);
    const configA = RouterConfigSchema.parse({
      providers: {
        ollama: { type: "openai", baseUrl: upstreamUrl, apiKey: "ol", models: {} },
        openrouter: {
          type: "openai",
          baseUrl: upstreamUrl,
          apiKey: "or",
          models: {},
        },
        deepseek: { type: "openai", baseUrl: upstreamUrl, apiKey: "ds", models: {} },
      },
      tiers: {
        trivial: [{ provider: "ollama", model: "qwen3.5:9b" }],
        standard: [{ provider: "ollama", model: "qwen3.5:9b" }],
        complex: [{ provider: "openrouter", model: "qwen-3.8" }],
        frontier: [{ provider: "deepseek", model: "deepseek-v4-flash" }],
      },
    });

    // Dry run must NOT persist to SQLite
    const dryReport = await runActiveCalibration({
      config: configA,
      store: storeA,
      concurrency: 4,
      useClassifier: false,
      dryRun: true,
    });
    expect(dryReport.dryRun).toBe(true);
    expect(dryReport.probesEvaluated).toBe(CALIBRATION_PROBES.length);
    expect(storeA.loadCalibrationStates()).toHaveLength(0);

    // Live run solves true empirical high (~0.21) and frontier (~0.64) and persists to SQLite
    const reportA = await runActiveCalibration({
      config: configA,
      store: storeA,
      concurrency: 4,
      useClassifier: false,
    });
    const profA = reportA.profiles[0];
    expect(profA.after.highRiskThreshold).toBeCloseTo(0.21, 2);
    expect(profA.after.frontierRiskThreshold).toBeCloseTo(0.64, 2);
    expect(formatActiveCalibrationReport(reportA)).toContain("ollama/qwen3.5:9b");

    const reloadedA = new AutoCalibrator(configA, storeA);
    const reloadedThreshA = reloadedA.getEffectiveThresholds(
      "auto",
      configA.profiles.auto,
    );
    expect(reloadedThreshA.highRiskThreshold).toBe(profA.after.highRiskThreshold);
    expect(reloadedThreshA.frontierRiskThreshold).toBe(
      profA.after.frontierRiskThreshold,
    );

    // Layout B: trivial=qwen3.5:9b, standard=qwen-3.8, complex=frontier=deepseek-v4-flash
    const storeB = new DecisionStore(":memory:");
    storesToClose.push(storeB);
    const configB = RouterConfigSchema.parse({
      providers: {
        ollama: { type: "openai", baseUrl: upstreamUrl, apiKey: "ol", models: {} },
        openrouter: {
          type: "openai",
          baseUrl: upstreamUrl,
          apiKey: "or",
          models: {},
        },
        deepseek: { type: "openai", baseUrl: upstreamUrl, apiKey: "ds", models: {} },
      },
      tiers: {
        trivial: [{ provider: "ollama", model: "qwen3.5:9b" }],
        standard: [{ provider: "openrouter", model: "qwen-3.8" }],
        complex: [{ provider: "deepseek", model: "deepseek-v4-flash" }],
        frontier: [{ provider: "deepseek", model: "deepseek-v4-flash" }],
      },
    });

    const reportB = await runActiveCalibration({
      config: configB,
      store: storeB,
      concurrency: 4,
      useClassifier: false,
    });
    const profB = reportB.profiles[0];
    expect(profB.after.standardRiskThreshold).toBeCloseTo(0.21, 2);
    expect(profB.after.highRiskThreshold).toBeCloseTo(0.64, 2);
    expect(profB.after.standardRiskThreshold!).toBeLessThan(
      profB.after.highRiskThreshold,
    );

    // Extreme boundary cases on calibrateBoundaryFromSamples + unreachable upstream guard
    const extremecal = new AutoCalibrator(configA);
    const allFail = extremecal.calibrateBoundaryFromSamples({
      profileName: "auto",
      profile: configA.profiles.auto,
      boundary: "high",
      samples: CALIBRATION_PROBES.map((p) => ({
        riskScore: p.fallbackRiskScore,
        lightPassed: false,
        smartPassed: true,
      })),
    });
    expect(allFail!.effectiveThreshold).toBe(
      configA.profiles.auto.autoCalibrateMinThreshold,
    );

    const allPass = extremecal.calibrateBoundaryFromSamples({
      profileName: "auto",
      profile: configA.profiles.auto,
      boundary: "high",
      samples: CALIBRATION_PROBES.map((p) => ({
        riskScore: p.fallbackRiskScore,
        lightPassed: true,
        smartPassed: true,
      })),
    });
    expect(allPass!.effectiveThreshold).toBe(
      configA.profiles.auto.autoCalibrateMaxThreshold,
    );

    // Unreachable upstream keeps existing DB state instead of corrupting thresholds
    const deadConfig = RouterConfigSchema.parse({
      providers: {
        ollama: {
          type: "openai",
          baseUrl: "http://127.0.0.1:1/v1",
          timeoutMs: 200,
          models: {},
        },
        openrouter: {
          type: "openai",
          baseUrl: upstreamUrl,
          apiKey: "or",
          models: {},
        },
      },
      tiers: {
        trivial: [{ provider: "ollama", model: "qwen3.5:9b" }],
        standard: [{ provider: "ollama", model: "qwen3.5:9b" }],
        complex: [{ provider: "openrouter", model: "qwen-3.8" }],
        frontier: [{ provider: "openrouter", model: "qwen-3.8" }],
      },
    });
    const deadStore = new DecisionStore(":memory:");
    storesToClose.push(deadStore);
    const deadReport = await runActiveCalibration({
      config: deadConfig,
      store: deadStore,
      concurrency: 4,
      useClassifier: false,
    });
    expect(deadReport.profiles[0].skippedBoundaries).toHaveLength(1);
    expect(deadReport.profiles[0].skippedBoundaries[0].reason).toContain(
      "Upstream unreachable",
    );
    expect(deadReport.profiles[0].after.highRiskThreshold).toBe(
      deadReport.profiles[0].before.highRiskThreshold,
    );

    // When ALL candidates are unreachable, preflight aborts before 20-probe loops while preserving prior thresholds
    const allDeadConfig = RouterConfigSchema.parse({
      providers: {
        deadA: {
          type: "openai",
          baseUrl: "http://127.0.0.1:1/v1",
          timeoutMs: 200,
          models: {},
        },
        deadB: {
          type: "openai",
          baseUrl: "http://127.0.0.1:2/v1",
          timeoutMs: 200,
          models: {},
        },
      },
      tiers: {
        trivial: [{ provider: "deadA", model: "light" }],
        standard: [{ provider: "deadA", model: "light" }],
        complex: [{ provider: "deadB", model: "smart" }],
        frontier: [{ provider: "deadB", model: "smart" }],
      },
    });
    const allDeadStore = new DecisionStore(":memory:");
    storesToClose.push(allDeadStore);
    const allDeadReport = await runActiveCalibration({
      config: allDeadConfig,
      store: allDeadStore,
      concurrency: 4,
      useClassifier: false,
    });
    expect(allDeadReport.preflight?.allUnreachable).toBe(true);
    expect(allDeadReport.abortedReason).toContain("Preflight failed");
    expect(allDeadReport.models).toHaveLength(2);
    expect(
      allDeadReport.models.every(
        (m) => m.total === 0 && m.preflightFailed === true && m.accuracyPct === null,
      ),
    ).toBe(true);
    expect(allDeadReport.profiles[0].after.highRiskThreshold).toBe(
      allDeadReport.profiles[0].before.highRiskThreshold,
    );
    expect(allDeadReport.profiles[0].skippedBoundaries[0].reason).toContain(
      "Upstream unreachable",
    );
    const calTxt = formatActiveCalibrationReport(allDeadReport);
    const calMd = formatCalibrationMarkdown(allDeadReport);
    expect(calTxt).toContain("INFRA ABORT");
    expect(calTxt).toContain("n/a");
    expect(calMd).toContain("Preflight Health Check");
    expect(calMd).toContain("n/a");

    // Mid-run AbortSignal cancels calibration without overwriting persisted thresholds
    const seededHigh = reloadedA.getEffectiveThresholds("auto", configA.profiles.auto).highRiskThreshold;
    const ac = new AbortController();
    const progressEvents: Array<{ phase: string; completed: number; total: number; band?: string; passed?: boolean; latencyMs?: number }> = [];
    const cancelledReport = await runActiveCalibration({
      config: configA,
      store: storeA,
      concurrency: 1,
      useClassifier: false,
      signal: ac.signal,
      onProgress: (ev) => {
        progressEvents.push(ev);
        if (ev.phase === "probe" && ev.completed >= 3) {
          ac.abort();
        }
      },
    });
    expect(cancelledReport.cancelled).toBe(true);
    expect(cancelledReport.profiles).toHaveLength(0);
    const probeProgress = progressEvents.filter((e) => e.phase === "probe");
    expect(probeProgress.length).toBeGreaterThanOrEqual(3);
    expect(probeProgress[0].band).toBeDefined();
    expect(typeof probeProgress[0].passed).toBe("boolean");
    expect(typeof probeProgress[0].latencyMs).toBe("number");
    expect(formatActiveCalibrationReport(cancelledReport)).toContain("[CANCELLED");
    expect(
      new AutoCalibrator(configA, storeA).getEffectiveThresholds("auto", configA.profiles.auto).highRiskThreshold,
    ).toBe(seededHigh);

    // Deferred recovery pass heals probes that fail all initial/in-place retries during a burst outage
    let calBurstHealed = false;
    const burstCalUrl = await startHttpServer((_req, bodyStr, res) => {
      const body = JSON.parse(bodyStr) as { model?: string; messages?: Array<{ content?: string }> };
      const prompt = String(body.messages?.[body.messages.length - 1]?.content ?? "");
      const probe = CALIBRATION_PROBES.find((p) => p.prompt === prompt);
      if (probe && (probe.id === "triv-01" || probe.id === "cpx-01") && !calBurstHealed) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "transient burst 503" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "cal-burst",
          model: body.model ?? "m",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: probe ? probe.expectedHint : "OK" },
              finish_reason: "stop",
            },
          ],
        }),
      );
    });
    const burstCalCfg = RouterConfigSchema.parse({
      providers: {
        p: {
          type: "openai",
          baseUrl: burstCalUrl,
          apiKey: "k",
          timeoutMs: 5_000,
          maxRetries: 1,
          retryBaseDelayMs: 30,
          models: { light: {}, smart: {} },
        },
      },
      tiers: {
        trivial: [{ provider: "p", model: "light" }],
        standard: [{ provider: "p", model: "light" }],
        complex: [{ provider: "p", model: "smart" }],
        frontier: [{ provider: "p", model: "smart" }],
      },
    });
    const burstCalStore = new DecisionStore(":memory:");
    storesToClose.push(burstCalStore);
    const calRetries: Array<{ probeId?: string; retrying?: boolean }> = [];
    const burstCalReport = await runActiveCalibration({
      config: burstCalCfg,
      store: burstCalStore,
      concurrency: 4,
      useClassifier: false,
      skipPreflight: true,
      maxRecoveryPasses: 2,
      recoveryDelayMs: 50,
      onProgress: (ev) => {
        if (ev.retrying) calRetries.push(ev);
        if (ev.phase === "probe" && !ev.retrying && ev.completed >= CALIBRATION_PROBES.length * 2) {
          calBurstHealed = true;
        }
      },
    });
    expect(calRetries.length).toBeGreaterThan(0);
    expect(burstCalReport.models.every((m) => m.errors === 0 && m.total === CALIBRATION_PROBES.length)).toBe(true);
  });

  it("calibrates 3 tiers of models in parallel across provider lanes and supports parallelModels=false", async () => {
    const activeModels = new Set<string>();
    let maxConcurrentModels = 0;

    const parallelUrl = await startHttpServer((_req, bodyStr, res) => {
      const body = JSON.parse(bodyStr) as {
        model?: string;
        messages?: Array<{ content?: string }>;
      };
      const model = body.model ?? "unknown";
      const prompt = String(body.messages?.[body.messages.length - 1]?.content ?? "");
      const probe = CALIBRATION_PROBES.find((p) => p.prompt === prompt);

      activeModels.add(model);
      if (activeModels.size > maxConcurrentModels) {
        maxConcurrentModels = activeModels.size;
      }

      setTimeout(() => {
        activeModels.delete(model);
        let shouldPass = false;
        if (probe) {
          if (model === "light") shouldPass = probe.fallbackRiskScore <= 0.18;
          else if (model === "mid") shouldPass = probe.fallbackRiskScore <= 0.61;
          else if (model === "smart") shouldPass = true;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "cal-parallel",
            model,
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: shouldPass && probe ? probe.expectedHint : "wrong 999999",
                },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 20, completion_tokens: 5 },
          }),
        );
      }, 35);
    });

    const parallelCfg = RouterConfigSchema.parse({
      providers: {
        ollama: { type: "openai", baseUrl: parallelUrl, apiKey: "k1", models: {} },
        openrouter: { type: "openai", baseUrl: parallelUrl, apiKey: "k2", models: {} },
        deepseek: { type: "openai", baseUrl: parallelUrl, apiKey: "k3", models: {} },
      },
      tiers: {
        trivial: [{ provider: "ollama", model: "light" }],
        standard: [{ provider: "ollama", model: "light" }],
        complex: [{ provider: "openrouter", model: "mid" }],
        frontier: [{ provider: "deepseek", model: "smart" }],
      },
    });

    const parStore = new DecisionStore(":memory:");
    storesToClose.push(parStore);
    const parReport = await runActiveCalibration({
      config: parallelCfg,
      store: parStore,
      concurrency: 2,
      useClassifier: false,
      skipPreflight: true,
    });
    expect(parReport.parallelLanes).toBe(3);
    expect(maxConcurrentModels).toBe(3);
    expect(parReport.profiles[0].after.highRiskThreshold).toBeCloseTo(0.21, 2);
    expect(parReport.profiles[0].after.frontierRiskThreshold).toBeCloseTo(0.64, 2);

    // Sequential opt-out (parallelModels: false)
    activeModels.clear();
    maxConcurrentModels = 0;
    const seqStore = new DecisionStore(":memory:");
    storesToClose.push(seqStore);
    const seqReport = await runActiveCalibration({
      config: parallelCfg,
      store: seqStore,
      concurrency: 1,
      parallelModels: false,
      useClassifier: false,
      skipPreflight: true,
    });
    expect(seqReport.parallelLanes).toBe(1);
    expect(maxConcurrentModels).toBe(1);
  });

  it("reports local decision-model latency and theoretical Gemini API projection during active calibration", async () => {
    const clfUrl = await startHttpServer((_req, _bodyStr, res) => {
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "cal-clf",
            model: "local-clf",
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
            usage: { prompt_tokens: 50, completion_tokens: 15 },
          }),
        );
      }, 120);
    });

    const upstreamUrl = await startHttpServer((_req, bodyStr, res) => {
      const body = JSON.parse(bodyStr) as {
        model?: string;
        messages?: Array<{ content?: string }>;
      };
      const prompt = String(body.messages?.[body.messages.length - 1]?.content ?? "");
      const probe = CALIBRATION_PROBES.find((p) => p.prompt === prompt);
      const model = body.model ?? "light";
      const shouldPass =
        model === "smart" || (probe ? probe.fallbackRiskScore <= 0.35 : true);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "cal-up",
          model,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: shouldPass && probe ? probe.expectedHint : "wrong 999999",
              },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 5 },
        }),
      );
    });

    const cfg = RouterConfigSchema.parse({
      decisionModel: {
        provider: "openai",
        baseUrl: clfUrl,
        timeoutMs: 2_000,
        cacheTtlSec: 0,
        models: [{ id: "local-clf", rpm: 1000, rpd: 10000 }],
      },
      providers: {
        p: { type: "openai", baseUrl: upstreamUrl, apiKey: "k", models: {} },
      },
      tiers: {
        trivial: [{ provider: "p", model: "light" }],
        standard: [{ provider: "p", model: "light" }],
        complex: [{ provider: "p", model: "smart" }],
        frontier: [{ provider: "p", model: "smart" }],
      },
    });

    const store = new DecisionStore(":memory:");
    storesToClose.push(store);
    const report = await runActiveCalibration({
      config: cfg,
      store,
      concurrency: 4,
      useClassifier: true,
      skipPreflight: true,
      geminiReferenceDecisionMs: 40,
    });

    expect(report.usedClassifier).toBe(true);
    expect(report.classifierLatency).toBeDefined();
    expect(report.classifierLatency?.endpointKind).toBe("local");
    expect(report.classifierLatency?.calls).toBe(CALIBRATION_PROBES.length);
    expect(report.classifierLatency?.p50Ms).toBeGreaterThanOrEqual(100);
    expect(report.classifierLatency?.geminiApiProjection).toBeDefined();
    expect(report.classifierLatency?.geminiApiProjection?.decisionDeltaP50Ms).toBeGreaterThan(0);

    const txt = formatActiveCalibrationReport(report);
    const md = formatCalibrationMarkdown(report);
    expect(txt).toContain("Decision Model Latency");
    expect(txt).toContain("Theoretical Gemini API Comparison");
    expect(md).toContain("## Decision Model Latency");
    expect(md).toContain("Theoretical Gemini API Comparison");
  });

  it("strips complete and truncated ⟦ ... ⟧ ACP annotations before integer and JSON grading", () => {
    expect(
      stripAcpAnnotations(
        "8 ⟦ 计数题 n∈1..200 且 n≡1(mod 7) 且不被 2,3,5 整除｜完成：答案 8，即 1, 29, 43, 71, 113, 127, 16",
      ),
    ).toBe("8");
    expect(
      extractFinalInteger(
        "8 ⟦ 计数题 n∈1..200 且 n≡1(mod 7) 且不被 2,3,5 整除｜完成：答案 8，即 1, 29, 43, 71, 113, 127, 16",
      ),
    ).toBe(8);
    expect(
      parseJsonValue(
        '{"host": "router.local", "port": 4000} ⟦ URL host port 提取｜完成：返回 {"host":"router.',
      ),
    ).toEqual({ host: "router.local", port: 4000 });
    expect(stripAcpAnnotations("FINAL: ok ⟦ done ⟧")).toBe("FINAL: ok");
  });
});
