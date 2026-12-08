import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig, resolveModelPricing } from "../src/config/loader.js";
import { ProviderConfigSchema, RouterConfigSchema } from "../src/config/schema.js";
import { AnthropicAdapter } from "../src/providers/anthropic-adapter.js";
import {
  fetchWithProviderKeys,
  mergeHeadersCaseInsensitive,
  parseRetryAfterMs,
  resetProviderRateLimiters,
  UpstreamError,
} from "../src/providers/base.js";
import { GeminiAdapter } from "../src/providers/gemini-adapter.js";
import { OpenAIAdapter } from "../src/providers/openai-adapter.js";
import { GeminiDecisionClassifier } from "../src/router/gemini-classifier.js";
import { extractFeatures } from "../src/router/features.js";
import { runCandidatePreflight } from "../src/router/preflight.js";
import type { CanonicalRequest } from "../src/types/ir.js";

const serversToClose: http.Server[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  resetProviderRateLimiters();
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

async function startMockServer(
  handler: (
    req: http.IncomingMessage,
    bodyText: string,
    res: http.ServerResponse,
  ) => void,
): Promise<string> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => handler(req, Buffer.concat(chunks).toString("utf8"), res));
  });
  serversToClose.push(server);
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const addr = server.address() as { port: number };
  return `http://127.0.0.1:${addr.port}`;
}

const SAMPLE_REQ: CanonicalRequest = {
  protocol: "openai",
  requestedModel: "auto",
  messages: [{ role: "user", content: [{ type: "text", text: "Reply OK" }] }],
  stream: false,
  headers: {},
};

describe("API resilience, safe JSON parsing, 429 pacing, classifier errors, and empty env backfill", () => {
  it("converts HTML 200 gateways and HTTP 200 inline JSON errors to UpstreamError across OpenAI/Anthropic/Gemini and fails preflight", async () => {
    const htmlBase = await startMockServer((_req, _body, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><html><body>Enterprise SSO Gate</body></html>");
    });

    const inlineErrBase = await startMockServer((_req, _body, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "bad token or channel" } }));
    });

    const oa = new OpenAIAdapter();
    const ant = new AnthropicAdapter();
    const gem = new GeminiAdapter();

    const htmlOpenAiCfg = ProviderConfigSchema.parse({
      type: "openai",
      baseUrl: htmlBase,
      apiKey: "k",
      models: { m1: {} },
    });
    const htmlAnthCfg = ProviderConfigSchema.parse({
      type: "anthropic",
      baseUrl: htmlBase,
      apiKey: "k",
      models: { m1: {} },
    });
    const htmlGemCfg = ProviderConfigSchema.parse({
      type: "gemini",
      baseUrl: htmlBase,
      apiKey: "k",
      models: { m1: {} },
    });

    await expect(
      oa.send(SAMPLE_REQ, "gw-html", htmlOpenAiCfg, "m1"),
    ).rejects.toMatchObject({ name: "UpstreamError", status: 502 });
    await expect(
      ant.send(SAMPLE_REQ, "ant-html", htmlAnthCfg, "m1"),
    ).rejects.toMatchObject({ name: "UpstreamError", status: 502 });
    await expect(
      gem.send(SAMPLE_REQ, "gem-html", htmlGemCfg, "m1"),
    ).rejects.toMatchObject({ name: "UpstreamError", status: 502 });

    const errOpenAiCfg = ProviderConfigSchema.parse({
      type: "openai",
      baseUrl: inlineErrBase,
      apiKey: "k",
      models: { m1: {} },
    });
    const errAnthCfg = ProviderConfigSchema.parse({
      type: "anthropic",
      baseUrl: inlineErrBase,
      apiKey: "k",
      models: { m1: {} },
    });

    await expect(
      oa.send(SAMPLE_REQ, "gw-inline", errOpenAiCfg, "m1"),
    ).rejects.toThrow(/bad token or channel/);
    await expect(
      ant.send(SAMPLE_REQ, "ant-inline", errAnthCfg, "m1"),
    ).rejects.toThrow(/bad token or channel/);

    const preflightCfg = RouterConfigSchema.parse({
      providers: {
        "gw-inline": {
          type: "openai",
          baseUrl: inlineErrBase,
          apiKey: "k",
          models: { m1: {} },
        },
      },
      tiers: {
        trivial: [{ provider: "gw-inline", model: "m1" }],
        standard: [{ provider: "gw-inline", model: "m1" }],
        complex: [{ provider: "gw-inline", model: "m1" }],
        frontier: [{ provider: "gw-inline", model: "m1" }],
      },
    });
    const preflight = await runCandidatePreflight({
      config: preflightCfg,
      candidates: [{ provider: "gw-inline", model: "m1" }],
    });
    expect(preflight.allUnreachable).toBe(true);
    expect(preflight.results[0].ok).toBe(false);
    expect(preflight.results[0].error).toContain("bad token or channel");
  });

  it("retries 429 with Retry-After, enforces RPM pacing, deduplicates headers, and drops stream_options on HTTP 400 fallback", async () => {
    expect(parseRetryAfterMs("2", "")).toBe(2000);
    expect(
      parseRetryAfterMs(null, "You have reached maximum 20 requests in 1 minutes"),
    ).toBe(3000);

    const merged = mergeHeadersCaseInsensitive(
      { Authorization: "Bearer old", "X-Custom": "1" },
      { authorization: "Bearer new" },
    );
    expect(Object.keys(merged)).toEqual(["X-Custom", "authorization"]);
    expect(merged.authorization).toBe("Bearer new");

    let hits = 0;
    let sawHeaderCount = 0;
    const base429 = await startMockServer((req, _body, res) => {
      hits += 1;
      sawHeaderCount = req.rawHeaders.filter(
        (h) => h.toLowerCase() === "authorization",
      ).length;
      if (hits === 1) {
        res.writeHead(429, { "content-type": "application/json", "retry-after": "0" });
        res.end(JSON.stringify({ error: { message: "slow down" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "ok",
          model: "m1",
          choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
        }),
      );
    });

    const cfg = ProviderConfigSchema.parse({
      type: "openai",
      baseUrl: `${base429}/v1`,
      apiKey: "secret-key",
      headers: { Authorization: "Bearer stale-override" },
      rateLimitPerMin: 1200,
      timeoutMs: 5_000,
      models: { m1: {} },
    });

    const res = await fetchWithProviderKeys({
      url: `${base429}/v1/chat/completions`,
      body: { model: "m1", messages: [] },
      providerName: "p429",
      providerConfig: cfg,
      model: "m1",
      defaultAuthHeader: "authorization",
    });
    expect(res.ok).toBe(true);
    expect(hits).toBe(2);
    expect(sawHeaderCount).toBe(1);

    // stream_options HTTP 400 fallback
    let sawBodies: Array<Record<string, unknown>> = [];
    const baseStreamOpt = await startMockServer((_req, bodyText, res) => {
      const parsed = JSON.parse(bodyText) as Record<string, unknown>;
      sawBodies.push(parsed);
      if (parsed.stream_options) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "unknown field stream_options" } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end('data: {"choices":[{"delta":{"content":"hi"},"index":0}]}\n\ndata: [DONE]\n\n');
    });
    const oa = new OpenAIAdapter();
    const streamRes = await oa.send(
      { ...SAMPLE_REQ, stream: true },
      "oa-stream",
      ProviderConfigSchema.parse({
        type: "openai",
        baseUrl: baseStreamOpt,
        apiKey: "k",
        models: { m1: {} },
      }),
      "m1",
    );
    expect(streamRes.kind).toBe("stream");
    expect(sawBodies).toHaveLength(2);
    expect(sawBodies[0].stream_options).toBeDefined();
    expect(sawBodies[1].stream_options).toBeUndefined();
  });

  it("records GeminiDecisionClassifier lastError, passes queryParams/authHeader, and backfills empty process.env in loadConfig", async () => {
    let sawQuery = "";
    let sawCustomAuth = "";
    let shouldFail = true;
    const clfServer = await startMockServer((req, _body, res) => {
      sawQuery = req.url ?? "";
      sawCustomAuth = String(req.headers["x-custom-auth"] ?? "");
      if (shouldFail) {
        res.writeHead(502, { "content-type": "text/plain" });
        res.end("upstream gateway down");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          content: [
            {
              type: "text",
              text: JSON.stringify({ tier: "standard", confidence: 0.9, reason: "ok" }),
            },
          ],
        }),
      );
    });

    const classifier = new GeminiDecisionClassifier();
    const dmCfg = RouterConfigSchema.parse({
      decisionModel: {
        provider: "anthropic",
        baseUrl: clfServer,
        authHeader: "x-custom-auth",
        authPrefix: "Tok ",
        queryParams: { "api-version": "2025-01" },
        apiKeys: ["clf-secret"],
        models: [{ id: "clf-m", rpm: 600, rpd: 10000 }],
        timeoutMs: 2_000,
      },
    }).decisionModel;
    const features = extractFeatures(SAMPLE_REQ, 1800);

    const first = await classifier.classify(features, "auto", dmCfg);
    expect(first).toBeNull();
    expect(sawQuery).toContain("api-version=2025-01");
    expect(sawCustomAuth).toBe("Tok clf-secret");
    expect(classifier.getLastError()?.message).toContain("HTTP 502");

    shouldFail = false;
    const dmCfgRecover = {
      ...dmCfg,
      models: [{ id: "clf-m2", rpm: 600, rpd: 10000 }],
    };
    const second = await classifier.classify(features, "auto", dmCfgRecover);
    expect(second?.tier).toBe("standard");
    expect(classifier.getLastError()).toBeNull();

    // Empty shell env var (FOO="") must not block sibling .env backfill in loadConfig()
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dr-empty-env-"));
    tempDirs.push(dir);
    const keyName = "DR_EMPTY_ENV_BACKFILL_992";
    process.env[keyName] = "";
    fs.writeFileSync(path.join(dir, ".env"), `${keyName}=restored-from-dotenv\n`, "utf8");
    const cfgPath = path.join(dir, "config.yaml");
    fs.writeFileSync(
      cfgPath,
      [
        "providers:",
        "  testp:",
        "    type: openai",
        "    baseUrl: https://example.com/v1",
        `    apiKey: "\${${keyName}:-}"`,
        "    models:",
        "      m1: {}",
      ].join("\n"),
      "utf8",
    );
    try {
      const loaded = loadConfig(cfgPath);
      expect(loaded.config.providers.testp.apiKey).toBe("restored-from-dotenv");
    } finally {
      delete process.env[keyName];
    }
  });

  it("retries 503, 502, socket drops, inline 503 JSON, and single-key Gemini 429/503 across OpenAI/Anthropic/Gemini/ACP preflight while failing fast on 401", async () => {
    // 1. OpenAIAdapter: 503 -> socket drop -> OK (3 attempts), inline 200 error -> OK, 401 -> 1 hit only
    let oaTransientHits = 0;
    const oaTransientUrl = await startMockServer((_req, _body, res) => {
      oaTransientHits += 1;
      if (oaTransientHits === 1) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "overloaded" } }));
        return;
      }
      if (oaTransientHits === 2) {
        res.socket?.destroy();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "oa-ok",
          model: "m1",
          choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
        }),
      );
    });

    let oaInlineHits = 0;
    const oaInlineUrl = await startMockServer((_req, _body, res) => {
      oaInlineHits += 1;
      if (oaInlineHits === 1) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: 503, message: "no available channel" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "oa-inline-ok",
          model: "m1",
          choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
        }),
      );
    });

    let oa401Hits = 0;
    const oa401Url = await startMockServer((_req, _body, res) => {
      oa401Hits += 1;
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "invalid api key" } }));
    });

    const oa = new OpenAIAdapter();
    const oaRes = await oa.send(
      SAMPLE_REQ,
      "oa-retry",
      ProviderConfigSchema.parse({
        type: "openai",
        baseUrl: oaTransientUrl,
        apiKey: "k",
        timeoutMs: 5_000,
        maxRetries: 2,
        retryBaseDelayMs: 50,
        models: { m1: {} },
      }),
      "m1",
    );
    expect(oaRes.kind).toBe("response");
    expect(oaTransientHits).toBe(3);

    const oaInlineRes = await oa.send(
      SAMPLE_REQ,
      "oa-inline-retry",
      ProviderConfigSchema.parse({
        type: "openai",
        baseUrl: oaInlineUrl,
        apiKey: "k",
        timeoutMs: 5_000,
        maxRetries: 2,
        retryBaseDelayMs: 50,
        models: { m1: {} },
      }),
      "m1",
    );
    expect(oaInlineRes.kind).toBe("response");
    expect(oaInlineHits).toBe(2);

    await expect(
      oa.send(
        SAMPLE_REQ,
        "oa-401",
        ProviderConfigSchema.parse({
          type: "openai",
          baseUrl: oa401Url,
          apiKey: "bad",
          timeoutMs: 5_000,
          maxRetries: 2,
          retryBaseDelayMs: 50,
          models: { m1: {} },
        }),
        "m1",
      ),
    ).rejects.toMatchObject({ status: 401 });
    expect(oa401Hits).toBe(1);

    // 2. AnthropicAdapter: 503 -> OK
    let antHits = 0;
    const antUrl = await startMockServer((_req, _body, res) => {
      antHits += 1;
      if (antHits === 1) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "overloaded" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "msg_1",
          model: "m1",
          content: [{ type: "text", text: "OK" }],
          stop_reason: "end_turn",
        }),
      );
    });
    const ant = new AnthropicAdapter();
    const antRes = await ant.send(
      SAMPLE_REQ,
      "ant-retry",
      ProviderConfigSchema.parse({
        type: "anthropic",
        baseUrl: antUrl,
        apiKey: "k",
        timeoutMs: 5_000,
        maxRetries: 2,
        retryBaseDelayMs: 50,
        models: { m1: {} },
      }),
      "m1",
    );
    expect(antRes.kind).toBe("response");
    expect(antHits).toBe(2);

    // 3. Single-key GeminiAdapter: 429 -> 503 -> OK
    let gemHits = 0;
    const gemUrl = await startMockServer((_req, _body, res) => {
      gemHits += 1;
      if (gemHits === 1) {
        res.writeHead(429, { "content-type": "application/json", "retry-after": "0" });
        res.end(JSON.stringify({ error: { message: "rate limited" } }));
        return;
      }
      if (gemHits === 2) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "unavailable" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          responseId: "gem-ok",
          candidates: [{ finishReason: "STOP", content: { parts: [{ text: "OK" }] } }],
        }),
      );
    });
    const gem = new GeminiAdapter();
    const gemRes = await gem.send(
      SAMPLE_REQ,
      "gem-retry",
      ProviderConfigSchema.parse({
        type: "gemini",
        baseUrl: gemUrl,
        apiKey: "single-k",
        timeoutMs: 5_000,
        maxRetries: 2,
        retryBaseDelayMs: 50,
        models: { m1: {} },
      }),
      "m1",
    );
    expect(gemRes.kind).toBe("response");
    expect(gemHits).toBe(3);

    // 4. runCandidatePreflight retries transient 503 / empty-body 502 on BOTH HTTP and ACP models
    let pfApiHits = 0;
    const pfApiUrl = await startMockServer((_req, _body, res) => {
      pfApiHits += 1;
      if (pfApiHits === 1) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "warm up 503" } }));
        return;
      }
      if (pfApiHits === 2) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "empty",
            model: "m1",
            choices: [{ index: 0, message: { role: "assistant", content: "" }, finish_reason: "stop" }],
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "ok",
          model: "m1",
          choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
        }),
      );
    });

    const acpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dr-pf-acp-"));
    tempDirs.push(acpDir);
    const acpCounter = path.join(acpDir, "count.txt");
    fs.writeFileSync(acpCounter, "0", "utf8");
    const pfAcpScript = path.join(acpDir, "pf-acp.cjs");
    fs.writeFileSync(
      pfAcpScript,
      `
const fs = require("node:fs");
const readline = require("node:readline");
const counterPath = process.argv[2];
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === "initialize") {
    send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
  } else if (m.method === "session/new") {
    send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "pf-s1" } });
  } else if (m.method === "session/set_model") {
    send({ jsonrpc: "2.0", id: m.id, result: {} });
  } else if (m.method === "session/prompt") {
    const n = Number(fs.readFileSync(counterPath, "utf8")) + 1;
    fs.writeFileSync(counterPath, String(n), "utf8");
    if (n === 1) {
      send({
        jsonrpc: "2.0",
        id: m.id,
        error: { code: -32603, message: "Internal error", data: { details: "HTTP 503 transient" } },
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "pf-s1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OK" } },
      },
    });
    send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
  }
});
`,
      "utf8",
    );

    const pfCfg = RouterConfigSchema.parse({
      providers: {
        "api-flaky": {
          type: "openai",
          baseUrl: pfApiUrl,
          apiKey: "k",
          timeoutMs: 5_000,
          maxRetries: 2,
          retryBaseDelayMs: 50,
          models: { m1: {} },
        },
        "acp-flaky": {
          type: "acp",
          acpCommand: process.execPath,
          acpArgs: [pfAcpScript, acpCounter],
          acpThinkingSuffix: false,
          acpCwd: acpDir,
          timeoutMs: 5_000,
          maxRetries: 2,
          retryBaseDelayMs: 50,
          models: { "m-acp": {} },
        },
      },
    });

    const preflight = await runCandidatePreflight({
      config: pfCfg,
      candidates: [
        { provider: "api-flaky", model: "m1" },
        { provider: "acp-flaky", model: "m-acp" },
      ],
      concurrency: 2,
    });
    expect(preflight.reachable).toBe(2);
    expect(preflight.allUnreachable).toBe(false);
    expect(preflight.results.find((r) => r.provider === "api-flaky")?.attempts).toBe(3);
    expect(preflight.results.find((r) => r.provider === "acp-flaky")?.attempts).toBe(2);
  });

  it("cools down classifier buckets after timeout/network errors and resolves case-insensitive/namespaced pricing", async () => {
    // 1. Slow/hanging OpenAI-compat classifier times out once and enters transient cooldown
    let hits = 0;
    const slowUrl = await new Promise<string>((resolve) => {
      const s = http.createServer((_req, res) => {
        hits += 1;
        setTimeout(() => {
          if (!res.writableEnded) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end("{}");
          }
        }, 600);
      });
      serversToClose.push(s);
      s.listen(0, "127.0.0.1", () =>
        resolve(`http://127.0.0.1:${(s.address() as { port: number }).port}/v1`),
      );
    });

    const classifier = new GeminiDecisionClassifier();
    const dmCfg = RouterConfigSchema.parse({
      decisionModel: {
        provider: "openai",
        baseUrl: slowUrl,
        apiKeys: ["clf-timeout-key"],
        models: [{ id: "clf-timeout-m", rpm: 600, rpd: 10000 }],
        timeoutMs: 120,
      },
    }).decisionModel;
    const features = extractFeatures(SAMPLE_REQ, 1800);

    const t0 = performance.now();
    const r1 = await classifier.classify(features, "auto", dmCfg);
    const firstMs = performance.now() - t0;
    expect(r1).toBeNull();
    expect(hits).toBe(1);
    expect(firstMs).toBeGreaterThanOrEqual(90);

    // Second immediate call must skip via cooldown without hitting server or burning timeoutMs again
    const t1 = performance.now();
    const r2 = await classifier.classify(features, "auto", dmCfg);
    const secondMs = performance.now() - t1;
    expect(r2).toBeNull();
    expect(hits).toBe(1);
    expect(secondMs).toBeLessThan(80);
    expect(classifier.getLastError()?.message).toContain("clf-timeout-m");

    // 2. Pricing provenance + case-insensitive / namespace-prefix stripping
    const priceCfg = RouterConfigSchema.parse({
      providers: {
        gw: {
          type: "openai",
          baseUrl: "https://example.com/v1",
          apiKey: "k",
          models: {
            "gw:DeepSeek-V4-Flash-vip": {},
            "gw:Qwen3.8": {},
            "custom-priced": { inputPer1M: 0.5, outputPer1M: 2.0 },
            "mystery-model": {},
          },
        },
        "free-tier": {
          type: "openai",
          baseUrl: "https://example.com/v1",
          apiKey: "k",
          models: { "qwen4-35b-a3b": {} },
        },
        ollama: {
          type: "openai",
          baseUrl: "http://127.0.0.1:11434/v1",
          models: { "llama3.3:70b": {} },
        },
      },
    });

    expect(resolveModelPricing(priceCfg, "gw", "gw:DeepSeek-V4-Flash-vip")).toMatchObject({
      source: "builtin",
      pricing: { inputPer1M: 0.14, outputPer1M: 0.5 },
    });
    expect(resolveModelPricing(priceCfg, "gw", "gw:Qwen3.8")).toMatchObject({
      source: "builtin",
      pricing: { inputPer1M: 0.4, outputPer1M: 1.2 },
    });
    expect(resolveModelPricing(priceCfg, "free-tier", "qwen4-35b-a3b")).toMatchObject({
      source: "builtin",
      pricing: { inputPer1M: 0.2, outputPer1M: 0.6 },
    });
    expect(resolveModelPricing(priceCfg, "gw", "custom-priced")).toMatchObject({
      source: "configured",
      pricing: { inputPer1M: 0.5, outputPer1M: 2.0 },
    });
    expect(resolveModelPricing(priceCfg, "ollama", "llama3.3:70b")).toMatchObject({
      source: "local_free",
      pricing: { inputPer1M: 0, outputPer1M: 0 },
    });
    expect(resolveModelPricing(priceCfg, "gw", "mystery-model")).toMatchObject({
      source: "fallback_default",
      pricing: { inputPer1M: 1.0, outputPer1M: 4.0 },
    });
  });
});
