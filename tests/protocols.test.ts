import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { RouterConfigSchema } from "../src/config/schema.js";
import {
  formatAnthropicResponse,
  formatAnthropicStream,
  parseAnthropicRequest,
} from "../src/protocols/anthropic.js";
import {
  formatOpenAIResponse,
  formatOpenAIStream,
  parseOpenAIRequest,
} from "../src/protocols/openai.js";
import { parseSseStream } from "../src/protocols/sse.js";
import {
  AnthropicAdapter,
  toAnthropicRequestBody,
} from "../src/providers/anthropic-adapter.js";
import { joinUrl } from "../src/providers/base.js";
import {
  fromGeminiResponse,
  toGeminiRequestBody,
} from "../src/providers/gemini-adapter.js";
import {
  fromOpenAIResponse,
  OpenAIAdapter,
  toOpenAIRequestBody,
} from "../src/providers/openai-adapter.js";
import type { CanonicalStreamEvent } from "../src/types/ir.js";

const serversToClose: http.Server[] = [];

afterEach(async () => {
  await Promise.all(
    serversToClose.splice(0).map(
      (s) => new Promise<void>((resolve) => s.close(() => resolve())),
    ),
  );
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

describe("Cross-protocol translation", () => {
  it("translates OpenAI request -> Canonical -> Anthropic & Gemini with tool_use/tool_result mapping", () => {
    const req = parseOpenAIRequest({
      model: "auto",
      messages: [
        { role: "system", content: "You are concise." },
        { role: "user", content: "Check status of file a.ts" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_123",
              type: "function",
              function: {
                name: "read_file",
                arguments: JSON.stringify({ path: "a.ts" }),
              },
            },
          ],
        },
        {
          role: "tool",
          tool_call_id: "call_123",
          content: "export const x = 1;",
        },
      ],
      tools: [
        {
          type: "function",
          function: {
            name: "read_file",
            description: "Reads a file",
            parameters: {
              type: "object",
              properties: { path: { type: "string" } },
              required: ["path"],
            },
          },
        },
      ],
      stream: false,
    });

    expect(req.system).toBe("You are concise.");
    expect(req.tools).toHaveLength(1);

    const anthropicBody = toAnthropicRequestBody(req, "claude-sonnet-4-6");
    expect(anthropicBody.system).toBe("You are concise.");
    const aMsgs = anthropicBody.messages as Array<{ role: string; content: Array<{ type: string }> }>;
    expect(aMsgs[1].role).toBe("assistant");
    expect(aMsgs[1].content[0].type).toBe("tool_use");
    expect(aMsgs[2].role).toBe("user");
    expect(aMsgs[2].content[0].type).toBe("tool_result");

    const geminiBody = toGeminiRequestBody(req);
    const gContents = geminiBody.contents as Array<{
      role: string;
      parts: Array<Record<string, unknown>>;
    }>;
    expect(gContents[1].role).toBe("model");
    expect((gContents[1].parts[0].functionCall as { name: string }).name).toBe("read_file");
    expect(
      (gContents[2].parts[0].functionResponse as { name: string }).name,
    ).toBe("read_file");
  });

  it("preserves Anthropic thinking blocks & signatures only for Anthropic upstreams, stripping them for OpenAI/Gemini", () => {
    const req = parseAnthropicRequest({
      model: "auto",
      max_tokens: 1024,
      messages: [
        { role: "user", content: "Solve this" },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "internal thought", signature: "sig_abc" },
            { type: "text", text: "Answer is 42." },
          ],
        },
        { role: "user", content: "Explain why" },
      ],
    });

    const anthropicBody = toAnthropicRequestBody(req, "claude-sonnet-4-6");
    const assistantAnthropic = (
      anthropicBody.messages as Array<{ content: Array<{ type: string; signature?: string }> }>
    )[1];
    expect(assistantAnthropic.content[0]).toEqual({
      type: "thinking",
      thinking: "internal thought",
      signature: "sig_abc",
    });

    const openaiBody = toOpenAIRequestBody(req, "gpt-4.1");
    const assistantOpenAI = (
      openaiBody.messages as Array<{ role: string; content: string }>
    )[1];
    expect(assistantOpenAI.content).toBe("Answer is 42.");

    const geminiBody = toGeminiRequestBody(req);
    const assistantGemini = (
      geminiBody.contents as Array<{ parts: Array<{ text?: string }> }>
    )[1];
    expect(assistantGemini.parts).toEqual([{ text: "Answer is 42." }]);
  });

  it("parses multimodal images across OpenAI data URLs and Anthropic base64", () => {
    const req = parseOpenAIRequest({
      model: "auto",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Describe image" },
            {
              type: "image_url",
              image_url: { url: "data:image/jpeg;base64,QUJD" },
            },
          ],
        },
      ],
    });
    const geminiBody = toGeminiRequestBody(req);
    const parts = (
      geminiBody.contents as Array<{ parts: Array<Record<string, unknown>> }>
    )[0].parts;
    expect(parts[1]).toEqual({
      inlineData: { mimeType: "image/jpeg", data: "QUJD" },
    });

    const anthropicBody = toAnthropicRequestBody(req, "claude-sonnet-4-6");
    const aParts = (
      anthropicBody.messages as Array<{ content: Array<Record<string, unknown>> }>
    )[0].content;
    expect(aParts[1]).toEqual({
      type: "image",
      source: { type: "base64", media_type: "image/jpeg", data: "QUJD" },
    });
  });

  it("formats Gemini functionCall response to OpenAI & Anthropic formats", () => {
    const canonical = fromGeminiResponse(
      {
        responseId: "resp_1",
        candidates: [
          {
            finishReason: "STOP",
            content: {
              parts: [
                { text: "Let me inspect that." },
                { functionCall: { name: "grep", args: { query: "TODO" } } },
              ],
            },
          },
        ],
        usageMetadata: {
          promptTokenCount: 120,
          candidatesTokenCount: 30,
          cachedContentTokenCount: 40,
        },
      },
      "gemini-2.5-flash",
    );

    expect(canonical.stopReason).toBe("tool_use");
    const oa = formatOpenAIResponse(canonical, "gemini/gemini-2.5-flash");
    const oaMsg = (oa.choices as Array<{ message: Record<string, unknown>; finish_reason: string }>)[0];
    expect(oaMsg.finish_reason).toBe("tool_calls");
    expect((oaMsg.message.tool_calls as Array<unknown>)).toHaveLength(1);

    const ant = formatAnthropicResponse(canonical, "gemini/gemini-2.5-flash");
    expect(ant.stop_reason).toBe("tool_use");
    expect((ant.usage as { cache_read_input_tokens: number }).cache_read_input_tokens).toBe(40);
  });

  it("separates Gemini thought=true parts into thinking blocks instead of user-facing text", () => {
    const canonical = fromGeminiResponse(
      {
        responseId: "gem_thought_1",
        candidates: [
          {
            finishReason: "STOP",
            content: {
              parts: [
                { thought: true, text: "Internal reasoning chain..." },
                { text: "FINAL: 130" },
              ],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 15 },
      },
      "gemini-4-hydrogen",
    );

    expect(canonical.content).toEqual([
      { type: "thinking", thinking: "Internal reasoning chain...", provider: "gemini" },
      { type: "text", text: "FINAL: 130" },
    ]);

    const oa = formatOpenAIResponse(canonical, "gemini/gemini-4-hydrogen");
    const oaMsg = (oa.choices as Array<{ message: { content: string } }>)[0].message;
    expect(oaMsg.content).toBe("FINAL: 130");
  });

  it("sanitizes messy MCP JSON Schemas for Gemini and preserves Anthropic cache_control system blocks", () => {
    const mcpReq = parseOpenAIRequest({
      model: "auto",
      messages: [{ role: "user", content: "Search issues" }],
      tools: [
        {
          type: "function",
          function: {
            name: "mcp_search",
            parameters: {
              $schema: "http://json-schema.org/draft-07/schema#",
              type: "object",
              additionalProperties: false,
              properties: {
                query: { type: "string", default: "all" },
                assignee: { anyOf: [{ type: "string" }, { type: "null" }] },
                meta: { type: "object", properties: {} },
              },
              required: ["query"],
            },
          },
        },
      ],
    });

    const gemBody = toGeminiRequestBody(mcpReq);
    const gemStr = JSON.stringify(gemBody.tools);
    expect(gemStr).not.toContain("$schema");
    expect(gemStr).not.toContain("additionalProperties");
    expect(gemStr).not.toContain("anyOf");
    expect(gemStr).toContain('"nullable":true');

    const antReq = parseAnthropicRequest({
      model: "auto",
      max_tokens: 512,
      system: [
        {
          type: "text",
          text: "Large cached repository context",
          cache_control: { type: "ephemeral" },
        },
      ],
      messages: [{ role: "user", content: "Hi" }],
    });
    const antBody = toAnthropicRequestBody(antReq, "claude-sonnet-4-6");
    expect(Array.isArray(antBody.system)).toBe(true);
    expect(JSON.stringify(antBody.system)).toContain('"cache_control":{"type":"ephemeral"}');
  });

  it("emits Gemini generationConfig.thinkingConfig.thinkingLevel when configured", () => {
    const req = parseOpenAIRequest({
      model: "auto",
      messages: [{ role: "user", content: "Solve carefully." }],
    });
    req.thinkingLevel = "XHIGH";
    const gemBody = toGeminiRequestBody(req);
    expect(
      (gemBody.generationConfig as { thinkingConfig?: { thinkingLevel?: string } })
        ?.thinkingConfig,
    ).toEqual({ thinkingLevel: "XHIGH" });
  });

  it("emits valid Anthropic SSE lifecycle and OpenAI SSE chunks from CanonicalStreamEvents", async () => {
    async function* mockEvents(): AsyncGenerator<CanonicalStreamEvent> {
      yield { type: "message_start", id: "msg_1", model: "test", inputTokens: 100 };
      yield { type: "thinking_delta", thinking: "hmm", provider: "anthropic" };
      yield { type: "text_delta", text: "Hello " };
      yield { type: "tool_use_start", index: 0, id: "call_1", name: "echo" };
      yield { type: "tool_use_delta", index: 0, partialJson: '{"x":1}' };
      yield { type: "tool_use_stop", index: 0 };
      yield {
        type: "message_delta",
        stopReason: "tool_use",
        usage: { inputTokens: 100, outputTokens: 25 },
      };
      yield { type: "message_stop" };
    }

    const antStream = formatAnthropicStream(mockEvents(), "anthropic/claude-sonnet-4-6");
    const antEvents: string[] = [];
    for await (const frame of parseSseStream(antStream)) {
      antEvents.push(frame.event ?? "");
    }
    expect(antEvents).toEqual([
      "message_start",
      "content_block_start", // thinking idx 0
      "content_block_delta", // thinking_delta
      "content_block_stop",  // thinking stop
      "content_block_start", // text idx 1
      "content_block_delta", // text_delta
      "content_block_stop",  // text stop
      "content_block_start", // tool_use idx 2
      "content_block_delta", // input_json_delta
      "content_block_stop",  // tool_use stop
      "message_delta",
      "message_stop",
    ]);

    const oaStream = formatOpenAIStream(mockEvents(), "openai/gpt-4.1");
    const oaPayloads: string[] = [];
    for await (const frame of parseSseStream(oaStream)) {
      oaPayloads.push(frame.data);
    }
    expect(oaPayloads[oaPayloads.length - 1]).toBe("[DONE]");
    expect(oaPayloads.some((d) => d.includes('"finish_reason":"tool_calls"'))).toBe(true);
  });

  it("supports Azure queryParams, reasoning_effort/max_completion_tokens, reasoning_content, extraBody, and multi-key failover", async () => {
    expect(
      joinUrl(
        "https://res.openai.azure.com/openai/deployments/gpt4?foo=bar",
        "/chat/completions",
        { "api-version": "2024-10-21" },
      ),
    ).toBe(
      "https://res.openai.azure.com/openai/deployments/gpt4/chat/completions?foo=bar&api-version=2024-10-21",
    );

    const req = parseOpenAIRequest({
      model: "auto",
      max_tokens: 512,
      stream: true,
      messages: [{ role: "user", content: "Reason step by step" }],
    });
    req.thinkingLevel = "HIGH";

    const legacyCfg = RouterConfigSchema.parse({
      providers: {
        custom: {
          type: "openai",
          baseUrl: "http://127.0.0.1:8000/v1",
          includeStreamUsage: false,
          supportsReasoningEffort: true,
          extraBody: { enable_thinking: true },
        },
      },
    }).providers.custom;

    const o3Body = toOpenAIRequestBody(req, "o4-mini", legacyCfg);
    expect(o3Body.max_completion_tokens).toBe(512);
    expect(o3Body.max_tokens).toBeUndefined();
    expect(o3Body.reasoning_effort).toBe("high");
    expect(o3Body.stream_options).toBeUndefined();
    expect(o3Body.enable_thinking).toBe(true);

    // Non-streaming reasoning_content (DeepSeek/OpenRouter/vLLM) maps cleanly to thinking block
    const dsCanonical = fromOpenAIResponse(
      {
        id: "ds_1",
        model: "deepseek-reasoner",
        choices: [
          {
            finish_reason: "stop",
            message: {
              role: "assistant",
              reasoning_content: "checking modular inverse...",
              content: "67",
            },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 20 },
      },
      "deepseek-reasoner",
    );
    expect(dsCanonical.content).toEqual([
      { type: "thinking", thinking: "checking modular inverse...", provider: "openai" },
      { type: "text", text: "67" },
    ]);

    // Multi-key failover + custom Azure authHeader + queryParams
    const seenOpenAI: Array<{ url: string; auth?: string; apiKey?: string }> = [];
    const oaUrl = await startHttpServer((httpReq, _bodyStr, res) => {
      seenOpenAI.push({
        url: httpReq.url ?? "",
        auth: httpReq.headers["authorization"] as string | undefined,
        apiKey: httpReq.headers["api-key"] as string | undefined,
      });
      if (httpReq.headers["api-key"] === "key-bad") {
        res.writeHead(429, { "content-type": "application/json" });
        res.end('{"error":"rate_limited"}');
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "az_1",
          model: "gpt-4.1",
          choices: [{ finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
          usage: { prompt_tokens: 5, completion_tokens: 1 },
        }),
      );
    });

    const oaAdapter = new OpenAIAdapter();
    const azureCfg = RouterConfigSchema.parse({
      providers: {
        azure: {
          type: "openai",
          baseUrl: oaUrl,
          apiKeys: ["key-bad", "key-good"],
          authHeader: "api-key",
          authPrefix: "",
          queryParams: { "api-version": "2024-10-21" },
        },
      },
    }).providers.azure;

    const oaRes = await oaAdapter.send(
      parseOpenAIRequest({ model: "auto", messages: [{ role: "user", content: "hi" }] }),
      "azure",
      azureCfg,
      "gpt-4.1",
    );
    expect(oaRes.kind).toBe("response");
    expect(seenOpenAI).toHaveLength(2);
    expect(seenOpenAI[1].url).toBe("/chat/completions?api-version=2024-10-21");
    expect(seenOpenAI[1].apiKey).toBe("key-good");
    expect(seenOpenAI[1].auth).toBeUndefined();

    // Anthropic multi-key failover + custom Bearer authHeader + extraBody
    const seenAnt: Array<{ auth?: string; bodyExtra?: unknown }> = [];
    const antUrl = await startHttpServer((httpReq, bodyStr, res) => {
      const parsed = JSON.parse(bodyStr) as Record<string, unknown>;
      seenAnt.push({
        auth: httpReq.headers["authorization"] as string | undefined,
        bodyExtra: parsed.metadata,
      });
      if (httpReq.headers["authorization"] === "Bearer ant-1") {
        res.writeHead(429, { "content-type": "application/json" });
        res.end('{"error":"quota"}');
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "msg_ok",
          model: "claude-sonnet-4-6",
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 5, output_tokens: 1 },
        }),
      );
    });

    const antAdapter = new AnthropicAdapter();
    const antProxyCfg = RouterConfigSchema.parse({
      providers: {
        ant_proxy: {
          type: "anthropic",
          baseUrl: antUrl,
          apiKeys: ["ant-1", "ant-2"],
          authHeader: "authorization",
          extraBody: { metadata: { user_id: "u1" } },
        },
      },
    }).providers.ant_proxy;

    const antRes = await antAdapter.send(
      parseOpenAIRequest({ model: "auto", messages: [{ role: "user", content: "hi" }] }),
      "ant_proxy",
      antProxyCfg,
      "claude-sonnet-4-6",
    );
    expect(antRes.kind).toBe("response");
    expect(seenAnt).toHaveLength(2);
    expect(seenAnt[1].auth).toBe("Bearer ant-2");
    expect(seenAnt[1].bodyExtra).toEqual({ user_id: "u1" });
  });
});
