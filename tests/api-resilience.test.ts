import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/loader.js";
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
});
