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
  formatCanonicalRequestAsAcpPrompt,
  parseAcpToolCallsFromText,
  resolveAcpModelId,
  runAcpPrompt,
} from "../src/providers/acp-adapter.js";
import { getUpstreamAdapter } from "../src/providers/registry.js";
import type { CanonicalRequest, CanonicalStreamEvent } from "../src/types/ir.js";

const tempDirs: string[] = [];

function createFakeAcpScript(mode: "ok" | "capacity_error"): {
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

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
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

    // Verify ResilientAcpPool concurrency bounds (1..4) and profile availability tracking
    const db = new DatabaseSync(":memory:");
    const pool = new ResilientAcpPool(db, ["agy", "agy2", "agy3", "agy5", "extra"], 4);
    expect(pool.maxConcurrency).toBe(4);
    const p1 = pool.getAvailableProfile();
    expect(p1.profile).toBe("agy");
    db.close();

    // Verify stream parsing through AcpAdapter using fake binary via acpBinDir/profile path
    const wrapper = path.join(cwd, "fake-agy");
    fs.writeFileSync(
      wrapper,
      `#!/usr/bin/env bash\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)} "$@"\n`,
      { mode: 0o755 },
    );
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
});
