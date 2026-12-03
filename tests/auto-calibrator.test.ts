import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { RouterConfigSchema } from "../src/config/schema.js";
import { parseOpenAIRequest } from "../src/protocols/openai.js";
import {
  AutoCalibrator,
  computeColdStartPrior,
} from "../src/router/auto-calibrator.js";
import { DecisionEngine } from "../src/router/engine.js";
import { createApp } from "../src/server.js";
import { DecisionStore } from "../src/storage/db.js";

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
});
