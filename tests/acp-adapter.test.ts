import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { ResilientAcpPool } from "../bench/hard/acp-pool.js";
import { ProviderConfigSchema, RouterConfigSchema } from "../src/config/schema.js";
import {
  AcpAdapter,
  AcpError,
  DEFAULT_ACP_SANDBOX_DIR,
  detectAcpBannerError,
  extractAcpModelsFromSessionResult,
  formatCanonicalRequestAsAcpPrompt,
  mergeAcpEnv,
  parseAcpToolCallsFromText,
  probeAcpAgentModels,
  resolveAcpBinary,
  resolveAcpModelId,
  resolveAcpSpawnSpec,
  runAcpPrompt,
} from "../src/providers/acp-adapter.js";
import { getUpstreamAdapter } from "../src/providers/registry.js";
import { runCandidatePreflight } from "../src/router/preflight.js";
import type { CanonicalRequest, CanonicalStreamEvent } from "../src/types/ir.js";

const tempDirs: string[] = [];
const adaptersToShutdown: AcpAdapter[] = [];

function writeNodeWrapper(
  dir: string,
  baseName: string,
  scriptPath: string,
): string {
  if (process.platform === "win32") {
    const wrapperPath = path.join(dir, `${baseName}.cmd`);
    fs.writeFileSync(
      wrapperPath,
      `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`,
      "utf8",
    );
    return wrapperPath;
  }
  const wrapperPath = path.join(dir, baseName);
  fs.writeFileSync(
    wrapperPath,
    `#!/usr/bin/env bash\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)} "$@"\n`,
    { mode: 0o755 },
  );
  return wrapperPath;
}

function createWarmOrFailAcpScript(opts: {
  mode: "warm_ok" | "quota_banner";
  pidLogPath?: string;
}): {
  wrapperPath: string;
  cwd: string;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dr-acp-warm-"));
  tempDirs.push(dir);
  const scriptPath = path.join(dir, "warm-acp.cjs");

  const body = `
const fs = require("node:fs");
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let sessCounter = 0;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === "initialize") {
    ${opts.pidLogPath ? `fs.appendFileSync(${JSON.stringify(opts.pidLogPath)}, String(process.pid) + "\\n");` : ""}
    send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
  } else if (m.method === "session/new") {
    sessCounter += 1;
    send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "warm-sess-" + sessCounter } });
  } else if (m.method === "session/set_model") {
    send({ jsonrpc: "2.0", id: m.id, result: { modelId: m.params.modelId } });
  } else if (m.method === "session/prompt") {
    if (${JSON.stringify(opts.mode)} === "quota_banner") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: m.params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: "⚠ Individual quota reached. Resets in 2h10m.",
            },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        id: m.id,
        result: { stopReason: "end_turn", usage: { inputTokens: 20, outputTokens: 0, thoughtTokens: 0 } },
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: m.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "pid=" + process.pid + " call=" + sessCounter },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: m.id,
      result: { stopReason: "end_turn", usage: { inputTokens: 50, outputTokens: 15, thoughtTokens: 5 } },
    });
  } else if (m.method === "session/close") {
    send({ jsonrpc: "2.0", id: m.id, result: {} });
  }
});
`;
  fs.writeFileSync(scriptPath, body, "utf8");
  const wrapperPath = writeNodeWrapper(
    dir,
    opts.mode === "quota_banner" ? "quota-agy" : "warm-agy",
    scriptPath,
  );
  return { wrapperPath, cwd: dir };
}

function createFakeAcpScript(mode: "ok" | "capacity_error" | "quota_banner"): {
  scriptPath: string;
  cwd: string;
} {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dr-acp-test-"));
  tempDirs.push(dir);
  const scriptPath = path.join(dir, "fake-acp.cjs");

  const body = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let sawPermCancel = false;
rl.on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === "initialize") {
    send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
  } else if (m.method === "session/new") {
    send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "sess-123" } });
  } else if (m.method === "session/set_model") {
    send({ jsonrpc: "2.0", id: m.id, result: { modelId: m.params.modelId } });
  } else if (m.method === "session/prompt") {
    if (${JSON.stringify(mode)} === "capacity_error") {
      send({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "No capacity available for model" } });
      return;
    }
    if (${JSON.stringify(mode)} === "quota_banner") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-123",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 64h47m45s.",
            },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        id: m.id,
        result: {
          stopReason: "end_turn",
          usage: { inputTokens: 100, outputTokens: 0, thoughtTokens: 0 },
        },
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      id: 99,
      method: "session/request_permission",
      params: {
        sessionId: "sess-123",
        options: [{ optionId: "allow-once", kind: "allow_once" }],
      },
    });
  } else if (m.id === 99) {
    sawPermCancel = m.result?.outcome?.outcome === "cancelled";
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-123",
        update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "reasoning..." } },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "sess-123",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: sawPermCancel ? "42" : "PERM_NOT_CANCELLED" } },
      },
    });
    send({
      jsonrpc: "2.0",
      id: 4,
      result: {
        stopReason: "end_turn",
        usage: { inputTokens: 100, outputTokens: 150, thoughtTokens: 120 },
      },
    });
  } else if (m.method === "session/close") {
    send({ jsonrpc: "2.0", id: m.id, result: {} });
    process.exit(0);
  }
});
`;
  fs.writeFileSync(scriptPath, body, "utf8");
  return { scriptPath, cwd: dir };
}

afterEach(async () => {
  for (const ad of adaptersToShutdown.splice(0)) {
    ad.shutdown();
  }
  if (process.platform === "win32" && tempDirs.length > 0) {
    await new Promise((r) => setTimeout(r, 80));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.promises.rm(dir, {
      recursive: true,
      force: true,
      maxRetries: 25,
      retryDelay: 100,
    });
  }
});

describe("Antigravity ACP adapter and helpers", () => {
  it("maps ThinkingLevel onto ACP model suffixes idempotently", () => {
    expect(resolveAcpModelId("gemini-4-hydrogen", "MINIMAL")).toBe("gemini-4-hydrogen-low");
    expect(resolveAcpModelId("gemini-4-hydrogen", "LOW")).toBe("gemini-4-hydrogen-low");
    expect(resolveAcpModelId("gemini-4-hydrogen", "MEDIUM")).toBe("gemini-4-hydrogen-medium");
    expect(resolveAcpModelId("gemini-4-hydrogen", "HIGH")).toBe("gemini-4-hydrogen-high");
    expect(resolveAcpModelId("gemini-4-hydrogen", "XHIGH")).toBe("gemini-4-hydrogen-xhigh");
    expect(resolveAcpModelId("gemini-4-hydrogen-xhigh", "LOW")).toBe("gemini-4-hydrogen-xhigh");
    expect(resolveAcpModelId("gemini-4-hydrogen")).toBe("gemini-4-hydrogen");
  });

  it("formats single-turn, multi-turn, noTools, and tool-schema prompts cleanly", () => {
    const baseReq: CanonicalRequest = {
      protocol: "openai",
      requestedModel: "auto",
      messages: [{ role: "user", content: [{ type: "text", text: "Solve 2+2" }] }],
      stream: false,
      headers: {},
    };
    const noToolPrompt = formatCanonicalRequestAsAcpPrompt(baseReq, { noTools: true });
    expect(noToolPrompt).toContain("Solve 2+2");
    expect(noToolPrompt).toContain("Do NOT call any tools");

    const multiPrompt = formatCanonicalRequestAsAcpPrompt({
      ...baseReq,
      system: "Be brief.",
      messages: [
        { role: "user", content: [{ type: "text", text: "Hi" }] },
        { role: "assistant", content: [{ type: "text", text: "Hello!" }] },
        { role: "user", content: [{ type: "text", text: "What next?" }] },
      ],
    });
    expect(multiPrompt).toContain("System Instructions:\nBe brief.");
    expect(multiPrompt).toContain("[User]: Hi");
    expect(multiPrompt).toContain("[Assistant]: Hello!");
    expect(multiPrompt).toContain("Reply as the Assistant");

    const toolPrompt = formatCanonicalRequestAsAcpPrompt({
      ...baseReq,
      tools: [
        {
          name: "ChaDri__change_drink",
          description: "Change drink",
          inputSchema: { type: "object", properties: { size: { type: "string" } } },
        },
      ],
    });
    expect(toolPrompt).toContain("Available functions");
    expect(toolPrompt).toContain("ChaDri__change_drink");
  });

  it("parses raw JSON arrays, fenced JSON, single objects, and normalizes dot/double-underscore names", () => {
    const fromFenced = parseAcpToolCallsFromText(
      'Here is the call:\n```json\n[{"name": "ChaDri.change_drink", "arguments": {"size": "large"}}]\n```',
      ["ChaDri__change_drink"],
    );
    expect(fromFenced).toEqual([
      { name: "ChaDri__change_drink", arguments: { size: "large" } },
    ]);

    const fromSingle = parseAcpToolCallsFromText(
      '{"name":"get_weather","input":{"city":"Tokyo"}}',
      ["get_weather"],
    );
    expect(fromSingle).toEqual([{ name: "get_weather", arguments: { city: "Tokyo" } }]);
  });

  it("validates type: 'acp' in RouterConfigSchema and registers AcpAdapter", () => {
    const cfg = RouterConfigSchema.parse({
      providers: {
        antigravity_acp: {
          type: "acp",
          acpProfiles: ["agy", "agy2"],
          timeoutMs: 120_000,
          models: {
            "gemini-4-hydrogen": { contextWindow: 1048576, supportsTools: true },
          },
        },
      },
    });
    expect(cfg.providers.antigravity_acp.type).toBe("acp");
    expect(cfg.providers.antigravity_acp.acpProfiles).toEqual(["agy", "agy2"]);
    expect(getUpstreamAdapter("acp")).toBeInstanceOf(AcpAdapter);
  });

  it("runs full JSON-RPC handshake, cancels tool permissions, avoids thought-token double count, and maps 503", async () => {
    const { scriptPath, cwd } = createFakeAcpScript("ok");
    const deltas: string[] = [];
    const thoughts: string[] = [];

    const res = await runAcpPrompt({
      profile: "agy2",
      modelId: "gemini-4-hydrogen-xhigh",
      prompt: "Answer 42",
      timeoutMs: 10_000,
      cwd,
      commandOverride: process.execPath,
      argsOverride: [scriptPath],
      dangerouslySkipPermissions: false,
      onTextDelta: (t) => deltas.push(t),
      onThoughtDelta: (t) => thoughts.push(t),
    });

    expect(res.text).toBe("42");
    expect(res.thinkingText).toBe("reasoning...");
    expect(deltas).toEqual(["42"]);
    expect(thoughts).toEqual(["reasoning..."]);
    expect(res.promptTokens).toBe(100);
    expect(res.thinkingTokens).toBe(120);
    expect(res.outputTokens).toBe(30); // 150 total outputTokens - 120 thoughtTokens

    const errCase = createFakeAcpScript("capacity_error");
    await expect(
      runAcpPrompt({
        profile: "agy2",
        modelId: "gemini-4-hydrogen-xhigh",
        prompt: "Answer 42",
        timeoutMs: 10_000,
        cwd: errCase.cwd,
        commandOverride: process.execPath,
        argsOverride: [errCase.scriptPath],
      }),
    ).rejects.toMatchObject({ name: "AcpError", status: 503 } satisfies Partial<AcpError>);
  });

  it("streams and translates via AcpAdapter.send and manages profile concurrency in ResilientAcpPool", async () => {
    const { scriptPath, cwd } = createFakeAcpScript("ok");
    const adapter = new AcpAdapter();
    adaptersToShutdown.push(adapter);

    // Verify ResilientAcpPool concurrency bounds (1..4) and profile availability tracking
    const db = new DatabaseSync(":memory:");
    const pool = new ResilientAcpPool(db, ["agy", "agy2", "agy3", "agy5", "extra"], 4);
    expect(pool.maxConcurrency).toBe(4);
    const p1 = pool.getAvailableProfile();
    expect(p1.profile).toBe("agy");
    db.close();

    // Verify stream parsing through AcpAdapter using fake binary via acpBinDir/profile path
    const wrapper = writeNodeWrapper(cwd, "fake-agy", scriptPath);
    const providerCfg = ProviderConfigSchema.parse({
      type: "acp",
      acpProfiles: [wrapper],
      acpCwd: cwd,
      timeoutMs: 10_000,
    });
    const streamRes = await adapter.send(
      {
        protocol: "openai",
        requestedModel: "auto",
        messages: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
        thinkingLevel: "XHIGH",
        stream: true,
        headers: {},
      },
      "antigravity_acp",
      providerCfg,
      "gemini-4-hydrogen",
    );
    expect(streamRes.kind).toBe("stream");
    if (streamRes.kind === "stream") {
      const events: CanonicalStreamEvent[] = [];
      for await (const ev of streamRes.stream) {
        events.push(ev);
      }
      expect(events.some((e) => e.type === "thinking_delta")).toBe(true);
      expect(events.some((e) => e.type === "text_delta" && e.text === "42")).toBe(true);
      const deltaEv = events.find((e) => e.type === "message_delta");
      expect(deltaEv).toMatchObject({
        type: "message_delta",
        stopReason: "end_turn",
        usage: { inputTokens: 100, outputTokens: 150 },
      });
    }
  });

  it("detects inline ACP quota banners, normalizes nested profile HOME, and rejects quota-banner runs with 429", async () => {
    const expectedMs = (64 * 3600 + 47 * 60 + 45) * 1000;
    const detected = detectAcpBannerError(
      "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 64h47m45s.",
      0,
      0,
    );
    expect(detected).toMatchObject({
      status: 429,
      retryAfterMs: expectedMs,
    });
    expect(detectAcpBannerError("42", 12, 100)).toBeNull();

    const fakeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dr-acp-home-"));
    tempDirs.push(fakeRoot);
    const binDir = path.join(fakeRoot, "bin");
    const agy2Profile = path.join(fakeRoot, ".gemini", "profiles", "agy2");
    const agy4Profile = path.join(fakeRoot, ".gemini", "profiles", "agy4");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(agy2Profile, { recursive: true });
    fs.mkdirSync(agy4Profile, { recursive: true });
    fs.writeFileSync(path.join(binDir, "agy"), "");
    fs.writeFileSync(path.join(binDir, "agy2.bin"), "");

    const resolvedAgy = resolveAcpBinary("agy", binDir, agy4Profile);
    expect(resolvedAgy.command).toBe(path.join(binDir, "agy"));
    expect(resolvedAgy.env.HOME).toBe(fakeRoot);

    const resolvedAgy2 = resolveAcpBinary("agy2", binDir, agy4Profile);
    expect(resolvedAgy2.command).toBe(path.join(binDir, "agy2.bin"));
    expect(resolvedAgy2.env.HOME).toBe(agy2Profile);

    const quotaCase = createFakeAcpScript("quota_banner");
    await expect(
      runAcpPrompt({
        profile: "agy2",
        modelId: "gemini-4-hydrogen-xhigh",
        prompt: "Answer 42",
        timeoutMs: 10_000,
        cwd: quotaCase.cwd,
        commandOverride: process.execPath,
        argsOverride: [quotaCase.scriptPath],
      }),
    ).rejects.toMatchObject({
      name: "AcpError",
      status: 429,
      retryAfterMs: expectedMs,
    } satisfies Partial<AcpError>);
  });

  it("reuses warm ACP child processes across sequential calls, tracks 429 cooldowns, and fails over across profiles", async () => {
    const pidLogDir = fs.mkdtempSync(path.join(os.tmpdir(), "dr-acp-pids-"));
    tempDirs.push(pidLogDir);
    const pidLogPath = path.join(pidLogDir, "pids.txt");

    const warm = createWarmOrFailAcpScript({ mode: "warm_ok", pidLogPath });
    const quota = createWarmOrFailAcpScript({ mode: "quota_banner" });

    const adapter = new AcpAdapter({ idleTimeoutMs: 30_000, maxBusyWaitMs: 5_000 });
    adaptersToShutdown.push(adapter);

    const warmCfg = ProviderConfigSchema.parse({
      type: "acp",
      acpProfiles: [warm.wrapperPath],
      acpCwd: warm.cwd,
      timeoutMs: 10_000,
    });

    const r1 = await adapter.send(
      {
        protocol: "openai",
        requestedModel: "auto",
        messages: [{ role: "user", content: [{ type: "text", text: "One" }] }],
        stream: false,
        headers: {},
      },
      "warm_prov",
      warmCfg,
      "gemini-4-hydrogen",
    );
    const r2 = await adapter.send(
      {
        protocol: "openai",
        requestedModel: "auto",
        messages: [{ role: "user", content: [{ type: "text", text: "Two" }] }],
        stream: false,
        headers: {},
      },
      "warm_prov",
      warmCfg,
      "gemini-4-neon",
    );

    expect(r1.kind).toBe("response");
    expect(r2.kind).toBe("response");
    const initPids = fs.readFileSync(pidLogPath, "utf8").trim().split(/\r?\n/);
    expect(initPids).toHaveLength(1);
    if (r1.kind === "response" && r2.kind === "response") {
      expect(r1.response.content[0]).toEqual({
        type: "text",
        text: `pid=${initPids[0]} call=1`,
      });
      expect(r2.response.content[0]).toEqual({
        type: "text",
        text: `pid=${initPids[0]} call=2`,
      });
    }

    // Failover test: first profile returns 429 quota banner -> marks cooldown and fails over to second profile
    const failoverCfg = ProviderConfigSchema.parse({
      type: "acp",
      acpProfiles: [quota.wrapperPath, warm.wrapperPath],
      acpCwd: warm.cwd,
      timeoutMs: 10_000,
    });

    const failRes = await adapter.send(
      {
        protocol: "openai",
        requestedModel: "auto",
        messages: [{ role: "user", content: [{ type: "text", text: "Three" }] }],
        stream: false,
        headers: {},
      },
      "fail_prov",
      failoverCfg,
      "gemini-4-hydrogen",
    );
    expect(failRes.kind).toBe("response");
    if (failRes.kind === "response") {
      expect(failRes.response.content[0]).toEqual({
        type: "text",
        text: expect.stringContaining("call=1"),
      });
    }

    const statuses = adapter.getProfileStatus().filter((s) => s.provider === "fail_prov");
    const quotaStat = statuses.find((s) => s.profile === quota.wrapperPath);
    const warmStat = statuses.find((s) => s.profile === warm.wrapperPath);
    expect(quotaStat?.cooldownUntilMs).toBeGreaterThan(Date.now());
    expect(quotaStat?.consecutiveErrors).toBe(1);
    expect(warmStat?.warmPid).toBeTypeOf("number");
  });

  it("scrubs secret API and auth env vars from resolved ACP child environments", () => {
    const fakeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dr-acp-scrub-"));
    tempDirs.push(fakeRoot);
    const binDir = path.join(fakeRoot, "bin");
    const agy2Home = path.join(fakeRoot, ".gemini", "profiles", "agy2");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(agy2Home, { recursive: true });
    fs.writeFileSync(path.join(binDir, "agy2.bin"), "");

    const secretKeys = [
      "GEMINI_API_KEY",
      "GEMINI_API_KEY_2",
      "ANTHROPIC_API_KEY",
      "OPENAI_API_KEY",
      "ROUTER_AUTH_TOKEN",
      "GH_TOKEN",
    ] as const;
    const saved = new Map<string, string | undefined>();
    for (const k of secretKeys) {
      saved.set(k, process.env[k]);
      process.env[k] = `dummy-secret-${k}`;
    }

    try {
      const resolved = resolveAcpBinary("agy2", binDir, fakeRoot);
      expect(resolved.env.HOME).toBe(agy2Home);
      expect(resolved.env.PATH ?? resolved.env.Path).toBe(
        process.env.PATH ?? process.env.Path,
      );
      for (const k of secretKeys) {
        expect(resolved.env[k]).toBeUndefined();
      }
    } finally {
      for (const [k, v] of saved.entries()) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("supports Windows paths, .exe/.cmd/.bat shims, USERPROFILE isolation, and os.tmpdir() sandbox dir", () => {
    expect(DEFAULT_ACP_SANDBOX_DIR.startsWith(os.tmpdir())).toBe(true);

    const fakeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dr-acp-win-"));
    tempDirs.push(fakeRoot);
    const binDir = path.join(fakeRoot, "bin");
    const agy2Home = path.join(fakeRoot, ".gemini", "profiles", "agy2");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(agy2Home, { recursive: true });
    fs.writeFileSync(path.join(binDir, "agy.cmd"), "@echo off\r\n");
    fs.writeFileSync(path.join(binDir, "agy2.bin.exe"), "");

    const prevKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = "win-secret-leak-check";
    try {
      const directWin = resolveAcpBinary("agy", binDir, fakeRoot, "win32");
      expect(directWin.command).toBe(path.join(binDir, "agy.cmd"));
      expect(directWin.env.HOME).toBe(fakeRoot);
      expect(directWin.env.USERPROFILE).toBe(fakeRoot);
      expect(directWin.env.GEMINI_API_KEY).toBeUndefined();

      const isolatedWin = resolveAcpBinary("agy2", binDir, agy2Home, "win32");
      expect(isolatedWin.command).toBe(path.join(binDir, "agy2.bin.exe"));
      expect(isolatedWin.env.HOME).toBe(agy2Home);
      expect(isolatedWin.env.USERPROFILE).toBe(agy2Home);

      const explicitWin = resolveAcpBinary(
        "C:\\Tools\\Antigravity\\agy.cmd",
        binDir,
        fakeRoot,
        "win32",
      );
      expect(explicitWin.command).toBe("C:\\Tools\\Antigravity\\agy.cmd");
      expect(explicitWin.profileName).toBe("agy.cmd");

      const traversalWin = resolveAcpBinary(
        "..\\..\\evil.cmd",
        binDir,
        fakeRoot,
        "win32",
      );
      expect(traversalWin.command).toBe("..\\..\\evil.cmd");
      expect(traversalWin.profileName).toBe("evil.cmd");
    } finally {
      if (prevKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevKey;
    }
  });

  it("supports generic ACP command+args, skips thinking suffixes when acpThinkingSuffix=false, and probes available models", async () => {
    expect(resolveAcpModelId("claude-sonnet-4-6", "HIGH", false)).toBe(
      "claude-sonnet-4-6",
    );
    expect(resolveAcpModelId("claude-sonnet-4-6", "HIGH", true)).toBe(
      "claude-sonnet-4-6-high",
    );

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dr-generic-acp-"));
    tempDirs.push(dir);
    const setModelLogPath = path.join(dir, "set-model.log");
    const argFlagLogPath = path.join(dir, "args.log");
    const scriptPath = path.join(dir, "generic-acp.cjs");

    const scriptBody = `
const fs = require("node:fs");
const readline = require("node:readline");
fs.writeFileSync(${JSON.stringify(argFlagLogPath)}, JSON.stringify(process.argv.slice(2)), "utf8");
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === "initialize") {
    send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
  } else if (m.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: m.id,
      result: {
        sessionId: "generic-sess-1",
        models: {
          availableModels: [
            { modelId: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
            { modelId: "claude-opus-4-6", name: "Claude Opus 4.6" },
          ],
        },
      },
    });
  } else if (m.method === "session/set_model") {
    fs.appendFileSync(${JSON.stringify(setModelLogPath)}, String(m.params?.modelId ?? "") + "\\n");
    // Simulate ACP servers that omit session/set_model (-32601)
    send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } });
  } else if (m.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: m.params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "generic-acp-ok" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: m.id,
      result: { stopReason: "end_turn", usage: { inputTokens: 12, outputTokens: 8 } },
    });
  }
});
`;
    fs.writeFileSync(scriptPath, scriptBody, "utf8");

    const probe = await probeAcpAgentModels({
      command: process.execPath,
      args: [scriptPath, "--acp-mode"],
      cwd: dir,
      timeoutMs: 10_000,
    });
    expect(probe.ok).toBe(true);
    expect(probe.models).toEqual([
      { modelId: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" },
      { modelId: "claude-opus-4-6", name: "Claude Opus 4.6" },
    ]);

    const adapter = new AcpAdapter();
    adaptersToShutdown.push(adapter);
    const providerCfg = ProviderConfigSchema.parse({
      type: "acp",
      acpCommand: process.execPath,
      acpArgs: [scriptPath, "--custom-flag"],
      acpThinkingSuffix: false,
      acpCwd: dir,
      timeoutMs: 10_000,
    });

    const res = await adapter.send(
      {
        protocol: "openai",
        requestedModel: "auto",
        messages: [{ role: "user", content: [{ type: "text", text: "Ping" }] }],
        thinkingLevel: "HIGH",
        stream: false,
        headers: {},
      },
      "custom_acp",
      providerCfg,
      "claude-sonnet-4-6",
    );

    expect(res.kind).toBe("response");
    if (res.kind === "response") {
      expect(res.response.content.map((b) => b.text).join("")).toBe("generic-acp-ok");
    }
    expect(JSON.parse(fs.readFileSync(argFlagLogPath, "utf8"))).toEqual([
      "--custom-flag",
    ]);
    expect(fs.readFileSync(setModelLogPath, "utf8").trim()).toBe("claude-sonnet-4-6");
  });

  it("merges Windows Path/Scripts hermetic env, cancels slow probes via AbortSignal, handles init timeout, and parses configOptions models", async () => {
    // 1. Hermetic Windows Path merge (no duplicate PATH/Path keys, preserves System32, defaults PYTHONNOUSERSITE=1)
    const winEnv = mergeAcpEnv(
      { Path: "C:\\Windows\\System32;C:\\Windows", TEMP: "C:\\Temp" },
      { QWENPAW_WORKING_DIR: "C:\\Users\\demo\\.noccowork", PATH: "C:\\Extra\\Bin" },
      "D:\\Program Files\\NOC Cowork\\Scripts\\qwenpaw.exe",
      "win32",
    );
    expect(winEnv.PATH).toBeUndefined();
    expect(winEnv.Path?.split(";")).toEqual([
      "C:\\Extra\\Bin",
      "D:\\Program Files\\NOC Cowork\\Scripts",
      "D:\\Program Files\\NOC Cowork",
      "C:\\Windows\\System32",
      "C:\\Windows",
    ]);
    expect(winEnv.QWENPAW_WORKING_DIR).toBe("C:\\Users\\demo\\.noccowork");
    expect(winEnv.PYTHONNOUSERSITE).toBe("1");

    // 2. AbortSignal cancels hanging probe immediately (< 1s)
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dr-probe-cancel-"));
    tempDirs.push(dir);
    const hangScript = path.join(dir, "hang-acp.cjs");
    fs.writeFileSync(
      hangScript,
      `setInterval(() => {}, 10000);`,
      "utf8",
    );

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 80);
    const cancelledRes = await probeAcpAgentModels({
      command: process.execPath,
      args: [hangScript],
      cwd: dir,
      signal: ac.signal,
      timeoutMs: 15_000,
    });
    expect(cancelledRes.ok).toBe(false);
    expect(cancelledRes.cancelled).toBe(true);
    expect(cancelledRes.latencyMs).toBeLessThan(1500);

    // 3. Fast initialize timeout fails early without waiting for outer timeoutMs
    const initTimeoutRes = await probeAcpAgentModels({
      command: process.execPath,
      args: [hangScript],
      cwd: dir,
      initTimeoutMs: 120,
      timeoutMs: 10_000,
    });
    expect(initTimeoutRes.ok).toBe(false);
    expect(initTimeoutRes.error).toContain("ACP initialize");

    // 4. Handles server->client request_permission during handshake & parses configOptions model list
    const cfgScript = path.join(dir, "cfg-opt-acp.cjs");
    fs.writeFileSync(
      cfgScript,
      `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === "initialize") {
    send({ jsonrpc: "2.0", id: 99, method: "session/request_permission", params: {} });
    send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
  } else if (m.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: m.id,
      result: {
        sessionId: "cfg-sess-1",
        configOptions: [
          {
            id: "model",
            category: "model",
            options: [
              { value: "qwen3-max", name: "Qwen3 Max" },
              { value: "deepseek-r1" },
            ],
          },
        ],
      },
    });
  }
});
`,
      "utf8",
    );
    const cfgRes = await probeAcpAgentModels({
      command: process.execPath,
      args: [cfgScript],
      cwd: dir,
      timeoutMs: 5_000,
    });
    expect(cfgRes.ok).toBe(true);
    expect(cfgRes.models).toEqual([
      { modelId: "qwen3-max", name: "Qwen3 Max" },
      { modelId: "deepseek-r1" },
    ]);
  });

  it("bypasses Windows QwenPaw/CoPaw pip launchers via sibling python.exe and merges python env", () => {
    const baseArgs = ["acp", "--agent", "default"];

    const noc = resolveAcpSpawnSpec(
      "D:\\Program Files\\NOC Cowork\\Scripts\\qwenpaw.exe",
      baseArgs,
      {
        platform: "win32",
        existsSync: (p) => p === "D:\\Program Files\\NOC Cowork\\python.exe",
      },
    );
    const expectedQwenBootstrap =
      'import importlib, importlib.util; importlib.util.find_spec("gdeclaw") and importlib.import_module("gdeclaw.integration.patch.secret_store_patch").apply(); from qwenpaw.cli.main import cli; cli()';
    expect(noc).toEqual({
      command: "D:\\Program Files\\NOC Cowork\\python.exe",
      args: [
        "-u",
        "-c",
        expectedQwenBootstrap,
        "acp",
        "--agent",
        "default",
      ],
      bypassedPipLauncher: true,
    });

    const gde = resolveAcpSpawnSpec(
      "D:\\Program Files\\GDEClaw\\Scripts\\qwenpaw.exe",
      baseArgs,
      {
        platform: "win32",
        existsSync: (p) => p === "D:\\Program Files\\GDEClaw\\python.exe",
      },
    );
    expect(gde.command).toBe("D:\\Program Files\\GDEClaw\\python.exe");
    expect(gde.args[2]).toBe(expectedQwenBootstrap);
    expect(gde.bypassedPipLauncher).toBe(true);

    const qwenWithBootstrap = resolveAcpSpawnSpec(
      "C:\\Tools\\QwenPaw\\Scripts\\qwenpaw.exe",
      baseArgs,
      {
        platform: "win32",
        existsSync: (p) => p === "C:\\Tools\\QwenPaw\\python.exe",
        pythonBootstrap: "import custom_hook; custom_hook.apply()",
      },
    );
    expect(qwenWithBootstrap.args[2]).toBe(
      "import custom_hook; custom_hook.apply(); from qwenpaw.cli.main import cli; cli()",
    );

    const csio = resolveAcpSpawnSpec(
      "D:\\Program Files\\CSIO_CoDev_Studio\\Scripts\\qwenpaw.exe",
      baseArgs,
      {
        platform: "win32",
        existsSync: (p) => p === "D:\\Program Files\\CSIO_CoDev_Studio\\Scripts\\python.exe",
      },
    );
    expect(csio.command).toBe("D:\\Program Files\\CSIO_CoDev_Studio\\Scripts\\python.exe");
    expect(csio.bypassedPipLauncher).toBe(true);

    const copaw = resolveAcpSpawnSpec(
      "D:\\Tools\\CoPaw\\Scripts\\copaw.exe",
      baseArgs,
      {
        platform: "win32",
        existsSync: (p) => p === "D:\\Tools\\CoPaw\\python.exe",
      },
    );
    expect(copaw.args[2]).toBe(
      'import importlib, importlib.util; importlib.util.find_spec("gdeclaw") and importlib.import_module("gdeclaw.integration.patch.secret_store_patch").apply(); from copaw.cli.main import cli; cli()',
    );
    expect(copaw.bypassedPipLauncher).toBe(true);

    // Unchanged on POSIX or when sibling python.exe does not exist
    const posix = resolveAcpSpawnSpec(
      "D:\\Program Files\\NOC Cowork\\Scripts\\qwenpaw.exe",
      baseArgs,
      { platform: "linux", existsSync: () => true },
    );
    expect(posix.bypassedPipLauncher).toBe(false);
    expect(posix.command).toBe("D:\\Program Files\\NOC Cowork\\Scripts\\qwenpaw.exe");

    const noPython = resolveAcpSpawnSpec(
      "D:\\Program Files\\NOC Cowork\\Scripts\\qwenpaw.exe",
      baseArgs,
      { platform: "win32", existsSync: () => false },
    );
    expect(noPython.bypassedPipLauncher).toBe(false);

    // Bypassed python.exe + QWENPAW_* env still gets Scripts, root dir, PYTHONNOUSERSITE & PYTHONUNBUFFERED
    const pyEnv = mergeAcpEnv(
      { Path: "C:\\Windows\\System32" },
      {
        QWENPAW_WORKING_DIR: "C:\\Users\\demo\\.noccowork",
        QWENPAW_SECRET_DIR: "C:\\Users\\demo\\.noccowork.secret",
      },
      "D:\\Program Files\\NOC Cowork\\python.exe",
      "win32",
    );
    expect(pyEnv.Path?.split(";")).toEqual([
      "D:\\Program Files\\NOC Cowork\\Scripts",
      "D:\\Program Files\\NOC Cowork",
      "C:\\Windows\\System32",
    ]);
    expect(pyEnv.PYTHONNOUSERSITE).toBe("1");
    expect(pyEnv.PYTHONUNBUFFERED).toBe("1");
  });

  it("parses snake_case acp v0.12.2 models, agent_info, bare 0-model fast exit, and executes snake_case ACP sessions", async () => {
    // 1. Unit assertions for snake_case extractAcpModelsFromSessionResult
    expect(
      extractAcpModelsFromSessionResult({
        models: {
          available_models: [
            { model_id: "runtime-openai:Qwen3.5", name: "Qwen3.5" },
            { model_id: "dashscope:qwen3-max" },
          ],
          current_model_id: "runtime-openai:Qwen3.5",
        },
      }),
    ).toEqual({
      currentModelId: "runtime-openai:Qwen3.5",
      models: [
        { modelId: "runtime-openai:Qwen3.5", name: "Qwen3.5" },
        { modelId: "dashscope:qwen3-max" },
      ],
    });

    expect(
      extractAcpModelsFromSessionResult({
        models: {
          available_models: [],
          current_model_id: "openai:gpt-5.2",
        },
        config_options: [
          {
            id: "model",
            options: [{ model_id: "openai:gpt-5.2", name: "GPT-5.2" }],
          },
        ],
      }),
    ).toEqual({
      currentModelId: "openai:gpt-5.2",
      models: [{ modelId: "openai:gpt-5.2", name: "GPT-5.2" }],
    });

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dr-qwenpaw-snake-"));
    tempDirs.push(dir);

    // 2. Live probe against snake_case acp v0.12.2 server with available_models + runtime
    const qwenScript = path.join(dir, "mock-qwenpaw-acp.cjs");
    fs.writeFileSync(
      qwenScript,
      `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: m.id,
      result: {
        protocol_version: 1,
        agent_info: { name: "qwenpaw", version: "2.2.1" },
      },
    });
  } else if (m.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: m.id,
      result: {
        session_id: "qp-sess-1",
        models: {
          available_models: [
            { model_id: "runtime-openai:Qwen3.5", name: "Qwen3.5" },
          ],
          current_model_id: "runtime-openai:Qwen3.5",
        },
      },
    });
  } else if (m.method === "session/set_model") {
    send({ jsonrpc: "2.0", id: m.id, result: {} });
  } else if (m.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        session_id: m.params.sessionId,
        update: {
          session_update: "agent_thought_chunk",
          content: { type: "text", text: "reasoning..." },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        session_id: m.params.sessionId,
        update: {
          session_update: "agent_message_chunk",
          content: { type: "text", text: "qwenpaw-snake-ok" },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      id: m.id,
      result: {
        stop_reason: "end_turn",
        usage: { input_tokens: 15, output_tokens: 12, thought_tokens: 4 },
      },
    });
  }
});
`,
      "utf8",
    );

    const probe = await probeAcpAgentModels({
      command: process.execPath,
      args: [qwenScript],
      cwd: dir,
      timeoutMs: 5_000,
    });
    expect(probe.ok).toBe(true);
    expect(probe.agentInfo).toEqual({
      name: "qwenpaw",
      version: "2.2.1",
    });
    expect(probe.currentModelId).toBe("runtime-openai:Qwen3.5");
    expect(probe.models).toEqual([
      { modelId: "runtime-openai:Qwen3.5", name: "Qwen3.5" },
    ]);

    const adapter = new AcpAdapter();
    adaptersToShutdown.push(adapter);
    const cfg = ProviderConfigSchema.parse({
      type: "acp",
      acpCommand: process.execPath,
      acpArgs: [qwenScript],
      acpThinkingSuffix: false,
      acpCwd: dir,
      timeoutMs: 5_000,
    });
    const runRes = await adapter.send(
      {
        protocol: "openai",
        requestedModel: "auto",
        messages: [{ role: "user", content: [{ type: "text", text: "Hi" }] }],
        stream: false,
        headers: {},
      },
      "qwenpaw_agent",
      cfg,
      "runtime-openai:Qwen3.5",
    );
    expect(runRes.kind).toBe("response");
    if (runRes.kind === "response") {
      expect(runRes.response.content.find((b) => b.type === "thinking")?.thinking).toBe("reasoning...");
      expect(runRes.response.content.find((b) => b.type === "text")?.text).toBe("qwenpaw-snake-ok");
      expect(runRes.response.usage.inputTokens).toBe(15);
      expect(runRes.response.usage.outputTokens).toBe(12);
    }

    // 3. Bare QwenPaw server (0 available_models) that exits right after writing session/new stdout
    const bareScript = path.join(dir, "mock-qwenpaw-bare.cjs");
    fs.writeFileSync(
      bareScript,
      `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: m.id,
      result: {
        protocol_version: 1,
        agent_info: { name: "qwenpaw", version: "2.2.1" },
      },
    });
  } else if (m.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: m.id,
      result: {
        session_id: "bare-sess-1",
        models: { available_models: [], current_model_id: null },
      },
    });
    setImmediate(() => process.exit(0));
  }
});
`,
      "utf8",
    );

    const bareProbe = await probeAcpAgentModels({
      command: process.execPath,
      args: [bareScript],
      cwd: dir,
      timeoutMs: 5_000,
    });
    expect(bareProbe.ok).toBe(true);
    expect(bareProbe.agentInfo).toEqual({
      name: "qwenpaw",
      version: "2.2.1",
    });
    expect(bareProbe.models).toEqual([]);
  });

  it("includes per-profile failure details instead of bare unavailable errors and clears cooldown on resetProviderState", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dr-acp-diag-"));
    tempDirs.push(dir);
    const flagFile = path.join(dir, "healthy.flag");
    const mockScript = path.join(dir, "mock-flaky-acp.cjs");
    fs.writeFileSync(
      mockScript,
      `
const fs = require("node:fs");
const readline = require("node:readline");
const flagFile = process.argv[2];
if (!fs.existsSync(flagFile)) {
  process.stderr.write("unauthorized 401: missing api token\\n");
  process.exit(1);
}
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === "initialize") {
    send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
  } else if (m.method === "session/new") {
    send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "ok-sess" } });
  } else if (m.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "ok-sess",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "recovered-ok" } },
      },
    });
    send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
  }
});
`,
      "utf8",
    );

    const adapter = new AcpAdapter();
    adaptersToShutdown.push(adapter);
    const cfg = ProviderConfigSchema.parse({
      type: "acp",
      acpCommand: process.execPath,
      acpArgs: [mockScript, flagFile],
      acpThinkingSuffix: false,
      acpCwd: dir,
      timeoutMs: 5_000,
    });
    const req = {
      protocol: "openai" as const,
      requestedModel: "auto",
      messages: [{ role: "user" as const, content: [{ type: "text" as const, text: "ping" }] }],
      stream: false,
      headers: {},
    };

    // 1. First failure returns concrete underlying stderr reason
    await expect(adapter.send(req, "test-acp", cfg, "default")).rejects.toThrow(
      /unauthorized 401/i,
    );

    // 2. Second failure while quarantined explains quarantined profile + lastError (never bare "All ACP profiles unavailable")
    let secondErr = "";
    try {
      await adapter.send(req, "test-acp", cfg, "default");
    } catch (err) {
      secondErr = err instanceof Error ? err.message : String(err);
    }
    expect(secondErr).toContain('All ACP profiles unavailable for "test-acp"');
    expect(secondErr).toContain("quarantined");
    expect(secondErr).toContain("unauthorized 401");

    // 3. After fixing credentials/flag and resetting provider state, adapter retries live and succeeds
    fs.writeFileSync(flagFile, "ok", "utf8");
    adapter.resetProviderState("test-acp");
    const recovered = await adapter.send(req, "test-acp", cfg, "default");
    expect(recovered.kind).toBe("response");
    if (recovered.kind === "response") {
      expect(
        recovered.response.content.find((b) => b.type === "text")?.text,
      ).toBe("recovered-ok");
    }
  });

  it("serializes single-profile ACP preflight, isolates session errors without 365-day quarantine, and handles QwenPaw error/usage/close RPC semantics", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dr-qwenpaw-proto-"));
    tempDirs.push(dir);
    const traceFile = path.join(dir, "trace.jsonl");
    const script = path.join(dir, "mock-qwenpaw-proto.cjs");
    fs.writeFileSync(
      script,
      `
const fs = require("node:fs");
const readline = require("node:readline");
const traceFile = process.argv[2];
const record = (obj) => fs.appendFileSync(traceFile, JSON.stringify(obj) + "\\n");
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let currentModel = "good-a";
let clientRpcAck = false;
let pendingPromptId = null;

rl.on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.id === 901 && m.error) {
    clientRpcAck = true;
    record({ clientRpcErrCode: m.error.code });
    if (pendingPromptId !== null) {
      const pid = pendingPromptId;
      pendingPromptId = null;
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            _meta: { usage: { inputTokens: 11, outputTokens: 7 } },
            content: { type: "text", text: "" },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "OK" },
          },
        },
      });
      send({ jsonrpc: "2.0", id: pid, result: { stopReason: "end_turn" } });
    }
    return;
  }

  if (m.method === "initialize") {
    record({ pid: process.pid, method: "initialize" });
    setTimeout(() => send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } }), 60);
  } else if (m.method === "session/new") {
    record({ method: "session/new", meta: m.params && m.params._meta });
    send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "sess-1" } });
  } else if (m.method === "session/set_model") {
    currentModel = m.params.modelId;
    if (currentModel === "bad-params") {
      send({
        jsonrpc: "2.0",
        id: m.id,
        error: { code: -32602, message: "Invalid params", data: { model_id: "bad-params" } },
      });
    } else {
      send({ jsonrpc: "2.0", id: m.id, result: {} });
    }
  } else if (m.method === "session/prompt") {
    if (currentModel === "bad-401") {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            _meta: { "qwenpaw.error": true },
            content: { type: "text", text: "Error: Unauthorized upstream channel" },
          },
        },
      });
      send({
        jsonrpc: "2.0",
        id: m.id,
        error: {
          code: -32603,
          message: "Internal error",
          data: { details: "HTTP 401 channel unauthorized", model_id: "bad-401" },
        },
      });
      return;
    }
    pendingPromptId = m.id;
    clientRpcAck = false;
    send({
      jsonrpc: "2.0",
      id: 901,
      method: "fs/read_text_file",
      params: { path: "README.md" },
    });
  } else if (m.method === "session/close") {
    send({
      jsonrpc: "2.0",
      id: m.id,
      error: { code: -32601, message: "Method not found: session/close" },
    });
  }
});
`,
      "utf8",
    );

    const routerCfg = RouterConfigSchema.parse({
      providers: {
        qwenpaw: {
          type: "acp",
          acpCommand: process.execPath,
          acpArgs: [script, traceFile],
          acpThinkingSuffix: false,
          acpCwd: dir,
          acpEnv: { QWENPAW_WORKING_DIR: dir },
          timeoutMs: 5_000,
          models: {
            "good-a": {},
            "good-b": {},
            "bad-401": {},
            "bad-params": {},
          },
        },
      },
      tiers: {
        trivial: [{ provider: "qwenpaw", model: "good-a" }],
        standard: [{ provider: "qwenpaw", model: "good-b" }],
        complex: [{ provider: "qwenpaw", model: "good-b" }],
        frontier: [{ provider: "qwenpaw", model: "good-b" }],
      },
    });

    // 1. Concurrent preflight with concurrency: 2 serializes single-profile ACP probes (2/2 OK, no "busy")
    const preflight = await runCandidatePreflight({
      config: routerCfg,
      candidates: [
        { provider: "qwenpaw", model: "good-a" },
        { provider: "qwenpaw", model: "good-b" },
      ],
      concurrency: 2,
    });
    expect(preflight.checked).toBe(2);
    expect(preflight.reachable).toBe(2);
    expect(preflight.allUnreachable).toBe(false);

    // 2. Session-level 401 & -32602 errors include error.data + qwenpaw.error text,
    //    do NOT quarantine good-a, and capture _meta.usage + tolerate session/close -32601
    const adapter = new AcpAdapter();
    adaptersToShutdown.push(adapter);
    const baseReq = {
      protocol: "openai" as const,
      requestedModel: "auto",
      messages: [{ role: "user" as const, content: [{ type: "text" as const, text: "hi" }] }],
      stream: false,
      headers: {},
    };
    const provCfg = routerCfg.providers.qwenpaw;

    await expect(adapter.send(baseReq, "qwenpaw", provCfg, "bad-401")).rejects.toThrow(
      /HTTP 401 channel unauthorized.*Unauthorized upstream channel/,
    );
    await expect(
      adapter.send(baseReq, "qwenpaw", provCfg, "bad-params"),
    ).rejects.toMatchObject({ status: 400 });

    const okAfterErr = await adapter.send(baseReq, "qwenpaw", provCfg, "good-a");
    expect(okAfterErr.kind).toBe("response");
    if (okAfterErr.kind === "response") {
      expect(okAfterErr.response.content.find((b) => b.type === "text")?.text).toBe("OK");
      expect(okAfterErr.response.usage.inputTokens).toBe(11);
      expect(okAfterErr.response.usage.outputTokens).toBe(7);
    }

    // 3. Streaming qwenpaw.error must NOT leak as text_delta (only error event emitted)
    const streamRes = await adapter.send(
      { ...baseReq, stream: true },
      "qwenpaw",
      provCfg,
      "bad-401",
    );
    expect(streamRes.kind).toBe("stream");
    if (streamRes.kind === "stream") {
      const events: CanonicalStreamEvent[] = [];
      for await (const ev of streamRes.stream) {
        events.push(ev);
      }
      expect(events.filter((e) => e.type === "text_delta")).toHaveLength(0);
      expect(events.some((e) => e.type === "error")).toBe(true);
    }

    // Verify qwenpaw.ephemeral meta and -32601 reply on server->client request + tight detectAcpBannerError
    const traceLines = fs
      .readFileSync(traceFile, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(
      traceLines.some(
        (t) =>
          t.method === "session/new" &&
          (t.meta as Record<string, unknown> | undefined)?.["qwenpaw.ephemeral"] === true,
      ),
    ).toBe(true);
    expect(traceLines.some((t) => t.clientRpcErrCode === -32601)).toBe(true);
    expect(detectAcpBannerError("HTTP 401 means Authentication required.", 0, 0)).toBeNull();
  });

  it("executes guarded gdeclaw secret-store patch before cli() in python subprocess and retries transient ACP 503 errors", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dr-gdeclaw-retry-"));
    tempDirs.push(dir);

    // 1. Verify default -c bootstrap string in live python3 (both without and with gdeclaw package)
    const spec = resolveAcpSpawnSpec(
      "D:\\Program Files\\NOC Cowork\\Scripts\\qwenpaw.exe",
      ["acp", "--agent", "default"],
      {
        platform: "win32",
        existsSync: (p) => p === "D:\\Program Files\\NOC Cowork\\python.exe",
      },
    );
    const bootstrapCode = spec.args[2];
    const pyPlain = path.join(dir, "py-plain");
    fs.mkdirSync(path.join(pyPlain, "qwenpaw", "cli"), { recursive: true });
    fs.writeFileSync(path.join(pyPlain, "qwenpaw", "__init__.py"), "", "utf8");
    fs.writeFileSync(path.join(pyPlain, "qwenpaw", "cli", "__init__.py"), "", "utf8");
    fs.writeFileSync(
      path.join(pyPlain, "qwenpaw", "cli", "main.py"),
      'import os, sys\ndef cli():\n    print("PATCHED=" + os.environ.get("GDECLAW_APPLIED", "0") + " ARGS=" + ",".join(sys.argv[1:]))\n',
      "utf8",
    );

    const pyWithPatch = path.join(dir, "py-gdeclaw");
    fs.mkdirSync(path.join(pyWithPatch, "gdeclaw", "integration", "patch"), { recursive: true });
    fs.writeFileSync(path.join(pyWithPatch, "gdeclaw", "__init__.py"), "", "utf8");
    fs.writeFileSync(path.join(pyWithPatch, "gdeclaw", "integration", "__init__.py"), "", "utf8");
    fs.writeFileSync(path.join(pyWithPatch, "gdeclaw", "integration", "patch", "__init__.py"), "", "utf8");
    fs.writeFileSync(
      path.join(pyWithPatch, "gdeclaw", "integration", "patch", "secret_store_patch.py"),
      'import os\ndef apply():\n    os.environ["GDECLAW_APPLIED"] = "1"\n',
      "utf8",
    );

    const pyBin = process.platform === "win32" ? "python" : "python3";
    const plainRes = spawnSync(pyBin, ["-u", "-c", bootstrapCode, "acp", "--agent", "default"], {
      env: { ...process.env, PYTHONPATH: pyPlain },
      encoding: "utf8",
    });
    expect(plainRes.status).toBe(0);
    expect(plainRes.stdout.trim()).toBe("PATCHED=0 ARGS=acp,--agent,default");

    const patchedRes = spawnSync(pyBin, ["-u", "-c", bootstrapCode, "acp", "--agent", "default"], {
      env: {
        ...process.env,
        PYTHONPATH: `${pyWithPatch}${path.delimiter}${pyPlain}`,
      },
      encoding: "utf8",
    });
    expect(patchedRes.status).toBe(0);
    expect(patchedRes.stdout.trim()).toBe("PATCHED=1 ARGS=acp,--agent,default");

    // 2. Single-command AcpAdapter retries transient 503 session errors and transient process crashes,
    //    succeeding on attempt 3 while failing immediately on 401 without retries
    const countFile = path.join(dir, "acp-attempts.json");
    fs.writeFileSync(countFile, JSON.stringify({ session: 0, crash: 0, auth: 0 }), "utf8");
    const retryScript = path.join(dir, "mock-acp-retry.cjs");
    fs.writeFileSync(
      retryScript,
      `
const fs = require("node:fs");
const readline = require("node:readline");
const countFile = process.argv[2];
const modeArg = process.argv[3];
const bump = (k) => {
  const cur = JSON.parse(fs.readFileSync(countFile, "utf8"));
  cur[k] = (cur[k] || 0) + 1;
  fs.writeFileSync(countFile, JSON.stringify(cur), "utf8");
  return cur[k];
};
if (modeArg === "crash-twice") {
  const n = bump("crash");
  if (n < 3) {
    process.stderr.write("503 service temporarily unavailable\\n");
    process.exit(1);
  }
}
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let modelId = "m";
rl.on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === "initialize") {
    send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
  } else if (m.method === "session/new") {
    send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s1" } });
  } else if (m.method === "session/set_model") {
    modelId = m.params.modelId;
    send({ jsonrpc: "2.0", id: m.id, result: {} });
  } else if (m.method === "session/prompt") {
    if (modelId === "auth-fail") {
      bump("auth");
      send({
        jsonrpc: "2.0",
        id: m.id,
        error: { code: -32603, message: "Internal error", data: { details: "HTTP 401 Invalid token" } },
      });
      return;
    }
    if (modelId === "session-flaky") {
      const n = bump("session");
      if (n < 3) {
        send({
          jsonrpc: "2.0",
          id: m.id,
          error: { code: -32603, message: "Internal error", data: { details: "HTTP 503 channel busy" } },
        });
        return;
      }
    }
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: "s1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "acp-retry-ok" } },
      },
    });
    send({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
  }
});
`,
      "utf8",
    );

    const adapter = new AcpAdapter();
    adaptersToShutdown.push(adapter);
    const baseReq: CanonicalRequest = {
      protocol: "openai",
      requestedModel: "auto",
      messages: [{ role: "user", content: [{ type: "text", text: "ping" }] }],
      stream: false,
      headers: {},
    };

    const sessionCfg = ProviderConfigSchema.parse({
      type: "acp",
      acpCommand: process.execPath,
      acpArgs: [retryScript, countFile, "steady"],
      acpThinkingSuffix: false,
      acpCwd: dir,
      timeoutMs: 8_000,
      maxRetries: 2,
      retryBaseDelayMs: 100,
    });
    const sessionOk = await adapter.send(baseReq, "acp-sess-retry", sessionCfg, "session-flaky");
    expect(sessionOk.kind).toBe("response");
    if (sessionOk.kind === "response") {
      expect(sessionOk.response.content[0]).toEqual({ type: "text", text: "acp-retry-ok" });
    }
    await expect(
      adapter.send(baseReq, "acp-sess-retry", sessionCfg, "auth-fail"),
    ).rejects.toThrow(/401/);

    const crashCfg = ProviderConfigSchema.parse({
      type: "acp",
      acpCommand: process.execPath,
      acpArgs: [retryScript, countFile, "crash-twice"],
      acpThinkingSuffix: false,
      acpCwd: dir,
      timeoutMs: 8_000,
      maxRetries: 2,
      retryBaseDelayMs: 100,
    });
    const crashOk = await adapter.send(baseReq, "acp-crash-retry", crashCfg, "m");
    expect(crashOk.kind).toBe("response");
    if (crashOk.kind === "response") {
      expect(crashOk.response.content[0]).toEqual({ type: "text", text: "acp-retry-ok" });
    }

    const counts = JSON.parse(fs.readFileSync(countFile, "utf8")) as Record<string, number>;
    expect(counts.session).toBe(3);
    expect(counts.crash).toBe(3);
    expect(counts.auth).toBe(1);
  });
});
