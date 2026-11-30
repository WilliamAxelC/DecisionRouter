import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import type { ProviderConfig } from "../config/schema.js";
import type {
  CanonicalContentBlock,
  CanonicalMessage,
  CanonicalRequest,
  CanonicalResponse,
  CanonicalStopReason,
  CanonicalStreamEvent,
  ThinkingLevel,
} from "../types/ir.js";
import {
  isRetryableStatus,
  UpstreamError,
  type UpstreamAdapter,
  type UpstreamResult,
} from "./base.js";

const DEFAULT_ACP_SANDBOX_DIR = "/tmp/dr-acp-sandbox";
const DEFAULT_ACP_BIN_DIR = "/home/agent/.local/bin";

export interface ParsedAcpToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

export interface AcpRunOptions {
  profile: string;
  modelId: string;
  prompt: string;
  timeoutMs: number;
  cwd?: string;
  binDir?: string;
  dangerouslySkipPermissions?: boolean;
  commandOverride?: string;
  argsOverride?: string[];
  envOverride?: NodeJS.ProcessEnv;
  onTextDelta?: (text: string) => void;
  onThoughtDelta?: (thinking: string) => void;
}

export interface AcpRunResult {
  text: string;
  thinkingText: string;
  stopReason: string;
  latencyMs: number;
  promptTokens: number;
  outputTokens: number;
  thinkingTokens: number;
}

export class AcpError extends Error {
  readonly status: number;
  readonly retryAfterMs?: number;

  constructor(status: number, message: string, retryAfterMs?: number) {
    super(message);
    this.name = "AcpError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

const THINKING_SUFFIX_MAP: Record<ThinkingLevel, string> = {
  MINIMAL: "low",
  LOW: "low",
  MEDIUM: "medium",
  HIGH: "high",
  XHIGH: "xhigh",
};

/**
 * Maps a base model name and optional DecisionRouter ThinkingLevel into an Antigravity ACP modelId.
 */
export function resolveAcpModelId(
  model: string,
  thinkingLevel?: ThinkingLevel,
): string {
  const trimmed = model.trim();
  if (/-(?:minimal|low|medium|high|xhigh)$/i.test(trimmed)) {
    return trimmed;
  }
  if (!thinkingLevel) return trimmed;
  return `${trimmed}-${THINKING_SUFFIX_MAP[thinkingLevel]}`;
}

function normalizeBaseHome(rawHome: string): string {
  return rawHome.replace(/[/\\]\.gemini[/\\]profiles[/\\][^/\\]+[/\\]?$/, "");
}

function getDefaultBaseHome(): string {
  let raw = "";
  try {
    raw = os.userInfo().homedir;
  } catch {
    raw = "";
  }
  return normalizeBaseHome(raw || os.homedir());
}

/**
 * Resolves a profile name (e.g. `agy`, `agy2`) to an executable command and isolated `HOME`.
 * Uses `<binDir>/<profile>.bin` + `HOME=<baseHome>/.gemini/profiles/<profile>` when available
 * so wrapper scripts do not force-inject `--dangerously-skip-permissions`.
 */
export function resolveAcpBinary(
  profile: string,
  binDir = DEFAULT_ACP_BIN_DIR,
  homeDir = getDefaultBaseHome(),
): { command: string; env: NodeJS.ProcessEnv; profileName: string } {
  if (profile.includes("/")) {
    return {
      command: profile,
      env: { ...process.env },
      profileName: path.basename(profile),
    };
  }

  const baseHome = normalizeBaseHome(homeDir);
  const profileBin = path.join(binDir, `${profile}.bin`);
  const profileHome = path.join(baseHome, ".gemini", "profiles", profile);
  if (fs.existsSync(profileBin) && fs.existsSync(profileHome)) {
    return {
      command: profileBin,
      env: { ...process.env, HOME: profileHome },
      profileName: profile,
    };
  }

  const directBin = path.join(binDir, profile);
  if (fs.existsSync(directBin)) {
    return {
      command: directBin,
      env: { ...process.env, HOME: baseHome },
      profileName: profile,
    };
  }

  return {
    command: profile,
    env: { ...process.env },
    profileName: profile,
  };
}

function messageContentToText(msg: CanonicalMessage): string {
  const parts: string[] = [];
  for (const b of msg.content) {
    if (b.type === "text" && b.text) {
      parts.push(b.text);
    } else if (b.type === "tool_use") {
      parts.push(`[Tool Call ${b.name}: ${JSON.stringify(b.input ?? {})}]`);
    } else if (b.type === "tool_result") {
      parts.push(
        `[Tool Result ${b.toolName ?? b.toolUseId}: ${b.content}]`,
      );
    }
  }
  return parts.join("\n").trim();
}

/**
 * Formats a CanonicalRequest into a self-contained prompt string for ACP `session/prompt`.
 */
export function formatCanonicalRequestAsAcpPrompt(
  req: CanonicalRequest,
  opts?: { noTools?: boolean },
): string {
  const sections: string[] = [];

  const systemText =
    req.system?.trim() ||
    req.systemBlocks
      ?.map((b) => b.text)
      .join("\n")
      .trim();
  if (systemText) {
    sections.push(`System Instructions:\n${systemText}`);
  }

  if (req.messages.length === 1 && req.messages[0].role === "user") {
    sections.push(messageContentToText(req.messages[0]));
  } else if (req.messages.length > 0) {
    const transcript = req.messages
      .map((m) => {
        const label =
          m.role === "assistant" ? "Assistant" : m.role === "tool" ? "Tool" : "User";
        return `[${label}]: ${messageContentToText(m)}`;
      })
      .join("\n\n");
    sections.push(
      `Conversation transcript:\n${transcript}\n\nReply as the Assistant to the final User message.`,
    );
  }

  if (req.tools && req.tools.length > 0) {
    const toolDefs = req.tools.map((t) => ({
      name: t.name,
      ...(t.description ? { description: t.description } : {}),
      parameters: t.inputSchema,
    }));
    sections.push(
      [
        "Available functions (do NOT invoke local/CLI tools; output ONLY a JSON array of function call objects [{\"name\": \"<tool_name>\", \"arguments\": {...}}] matching the schemas below):",
        JSON.stringify(toolDefs, null, 2),
      ].join("\n"),
    );
  } else if (opts?.noTools) {
    sections.push(
      "IMPORTANT: Do NOT call any tools, do NOT execute commands, and do NOT search the web. Answer directly in text only.",
    );
  }

  return sections.filter(Boolean).join("\n\n");
}

function normalizeToolCallEntry(
  raw: unknown,
  allowedMap?: Map<string, string>,
): ParsedAcpToolCall | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const rawName = typeof obj.name === "string" ? obj.name.trim() : "";
  if (!rawName) return null;

  const argsCandidate = obj.arguments ?? obj.input ?? obj.parameters ?? {};
  let args: Record<string, unknown> = {};
  if (typeof argsCandidate === "string") {
    try {
      const parsed = JSON.parse(argsCandidate);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        args = parsed as Record<string, unknown>;
      }
    } catch {
      args = {};
    }
  } else if (
    argsCandidate &&
    typeof argsCandidate === "object" &&
    !Array.isArray(argsCandidate)
  ) {
    args = argsCandidate as Record<string, unknown>;
  }

  const normalizedKey = rawName.replace(/__/g, ".").trim();
  const canonicalName = allowedMap?.get(normalizedKey) ?? rawName;
  return { name: canonicalName, arguments: args };
}

/**
 * Extracts structured function calls from JSON / fenced JSON emitted by an ACP model response.
 */
export function parseAcpToolCallsFromText(
  text: string,
  allowedToolNames?: string[],
): ParsedAcpToolCall[] {
  const trimmed = text.trim();
  if (!trimmed) return [];

  let allowedMap: Map<string, string> | undefined;
  if (allowedToolNames && allowedToolNames.length > 0) {
    allowedMap = new Map<string, string>();
    for (const n of allowedToolNames) {
      allowedMap.set(n.replace(/__/g, ".").trim(), n);
    }
  }

  const candidates: string[] = [];
  for (const m of trimmed.matchAll(/```(?:json)?\s*\r?\n?([\s\S]*?)```/gi)) {
    candidates.push(m[1].trim());
  }
  candidates.push(trimmed);

  const arrStart = trimmed.indexOf("[");
  const arrEnd = trimmed.lastIndexOf("]");
  if (arrStart !== -1 && arrEnd > arrStart) {
    candidates.push(trimmed.slice(arrStart, arrEnd + 1));
  }
  const objStart = trimmed.indexOf("{");
  const objEnd = trimmed.lastIndexOf("}");
  if (objStart !== -1 && objEnd > objStart) {
    candidates.push(trimmed.slice(objStart, objEnd + 1));
  }

  for (const cand of candidates) {
    if (!cand) continue;
    try {
      const parsed = JSON.parse(cand) as unknown;
      const items = Array.isArray(parsed)
        ? parsed
        : parsed &&
            typeof parsed === "object" &&
            Array.isArray((parsed as Record<string, unknown>).tool_calls)
          ? ((parsed as Record<string, unknown>).tool_calls as unknown[])
          : [parsed];
      const calls: ParsedAcpToolCall[] = [];
      for (const item of items) {
        const entry = normalizeToolCallEntry(item, allowedMap);
        if (entry) calls.push(entry);
      }
      if (calls.length > 0) return calls;
    } catch {
      // try next candidate slice
    }
  }

  return [];
}

function classifyAcpErrorStatus(message: string): number {
  if (/401|403|unauthenticated|unauthorized|not logged in|login required|authentication|invalid api key|permission_denied/i.test(message)) {
    return 401;
  }
  if (/429|rate limit|quota|resource_exhausted|too many requests/i.test(message)) {
    return 429;
  }
  if (/503|no capacity|capacity|unavailable|overloaded|high demand/i.test(message)) {
    return 503;
  }
  return 500;
}

/**
 * Detects quota, capacity, auth, or empty banners returned inline as ACP `agent_message_chunk`
 * text with `stopReason: "end_turn"` rather than JSON-RPC errors.
 */
export function detectAcpBannerError(
  text: string,
  outputTokens: number,
  thinkingTokens: number,
): { status: number; message: string; retryAfterMs?: number } | null {
  const trimmed = text.trim();
  if (!trimmed && outputTokens === 0 && thinkingTokens === 0) {
    return { status: 503, message: "ACP returned empty response with 0 tokens" };
  }

  if (
    trimmed.length < 400 &&
    ((outputTokens === 0 && thinkingTokens === 0) || /^⚠/.test(trimmed))
  ) {
    if (
      /(?:individual quota reached|quota exceeded|rate limit(?:ed)?|usage limit reached|too many requests|out of quota|model capacity exhausted|no capacity available)/i.test(
        trimmed,
      )
    ) {
      let retryAfterMs: number | undefined;
      const resetMatch = trimmed.match(
        /resets?\s+in\s+(?:(\d+)d)?\s*(?:(\d+)h)?\s*(?:(\d+)m)?\s*(?:(\d+)s)?/i,
      );
      if (resetMatch) {
        const days = Number(resetMatch[1] ?? 0);
        const hours = Number(resetMatch[2] ?? 0);
        const mins = Number(resetMatch[3] ?? 0);
        const secs = Number(resetMatch[4] ?? 0);
        const totalMs = (days * 86_400 + hours * 3_600 + mins * 60 + secs) * 1000;
        if (totalMs > 0) retryAfterMs = totalMs;
      }
      return {
        status: /capacity/i.test(trimmed) ? 503 : 429,
        message: trimmed.slice(0, 240),
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    }

    if (
      /(?:please log in|not logged in|authentication required|unauthorized|session expired)/i.test(
        trimmed,
      )
    ) {
      return {
        status: 401,
        message: trimmed.slice(0, 240),
      };
    }
  }

  return null;
}

function pickAllowOptionId(params: unknown): string | undefined {
  if (!params || typeof params !== "object") return undefined;
  const options = (params as { options?: unknown }).options;
  if (!Array.isArray(options)) return undefined;
  for (const raw of options) {
    if (!raw || typeof raw !== "object") continue;
    const opt = raw as { optionId?: unknown; kind?: unknown; id?: unknown };
    const kind = String(opt.kind ?? "").toLowerCase();
    const optionId = String(opt.optionId ?? opt.id ?? "");
    if (kind.includes("allow") && optionId) {
      return optionId;
    }
  }
  return undefined;
}

function killProcessGroup(pid: number | undefined): void {
  if (!pid || pid <= 0) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    return;
  }
  const forceTimer = setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // already exited
    }
  }, 1000);
  forceTimer.unref();
}

/**
 * Spawns one Antigravity ACP stdio JSON-RPC session, runs one prompt, closes the session,
 * and tears down the child process group.
 */
export async function runAcpPrompt(opts: AcpRunOptions): Promise<AcpRunResult> {
  const cwd = opts.cwd ?? DEFAULT_ACP_SANDBOX_DIR;
  fs.mkdirSync(cwd, { recursive: true });

  const resolved = resolveAcpBinary(opts.profile, opts.binDir);
  const command = opts.commandOverride ?? resolved.command;
  const args = opts.argsOverride ?? [
    "acp",
    "--include-default-customizations=false",
    "--disable-telemetry",
    ...(opts.dangerouslySkipPermissions ? ["--dangerously-skip-permissions"] : []),
  ];
  const env = opts.envOverride ?? resolved.env;

  const t0 = performance.now();
  const child = spawn(command, args, {
    cwd,
    env,
    detached: true,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const rl = readline.createInterface({ input: child.stdout });
  let stderrTail = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-800);
  });

  const send = (msg: Record<string, unknown>): void => {
    if (!child.stdin.destroyed && child.stdin.writable) {
      child.stdin.write(JSON.stringify(msg) + "\n");
    }
  };

  return await new Promise<AcpRunResult>((resolve, reject) => {
    let settled = false;
    let sessionId = "";
    let text = "";
    let thinkingText = "";
    let closeTimer: ReturnType<typeof setTimeout> | undefined;
    let promptDoneResult: AcpRunResult | undefined;

    const cleanup = () => {
      clearTimeout(timeoutTimer);
      if (closeTimer) clearTimeout(closeTimer);
      rl.close();
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      killProcessGroup(child.pid);
    };

    const fail = (status: number, message: string, retryAfterMs?: number) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new AcpError(status, message, retryAfterMs));
    };

    const finishSuccess = (result: AcpRunResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const timeoutTimer = setTimeout(() => {
      fail(504, `ACP prompt timed out after ${opts.timeoutMs}ms`);
    }, opts.timeoutMs);

    child.on("error", (err) => {
      fail(500, `Failed to spawn ACP process (${command}): ${err.message}`);
    });

    child.on("exit", (code, signal) => {
      if (settled) return;
      if (promptDoneResult) {
        finishSuccess(promptDoneResult);
        return;
      }
      const detail = stderrTail.trim() || `exit code=${code ?? "null"} signal=${signal ?? "none"}`;
      fail(classifyAcpErrorStatus(detail), `ACP process exited unexpectedly: ${detail}`);
    });

    rl.on("line", (line) => {
      if (settled || !line.trim()) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }

      if (msg.method === "session/update") {
        const params = msg.params as { update?: Record<string, unknown> } | undefined;
        const update = params?.update;
        if (!update) return;
        const kind = update.sessionUpdate;
        const content = update.content as { text?: unknown } | undefined;
        const delta = typeof content?.text === "string" ? content.text : "";
        if (!delta) return;

        if (kind === "agent_message_chunk") {
          text += delta;
          opts.onTextDelta?.(delta);
        } else if (kind === "agent_thought_chunk") {
          thinkingText += delta;
          opts.onThoughtDelta?.(delta);
        }
        return;
      }

      if (msg.method === "session/request_permission" && msg.id !== undefined) {
        const allowId = opts.dangerouslySkipPermissions
          ? pickAllowOptionId(msg.params)
          : undefined;
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            outcome: allowId
              ? { outcome: "selected", optionId: allowId }
              : { outcome: "cancelled" },
          },
        });
        return;
      }

      if (msg.error && typeof msg.error === "object") {
        const errObj = msg.error as { message?: unknown; code?: unknown };
        const msgText = String(
          errObj.message ?? stderrTail.trim() ?? `ACP JSON-RPC error ${errObj.code ?? ""}`,
        );
        fail(classifyAcpErrorStatus(msgText), msgText);
        return;
      }

      if (msg.id === 1) {
        send({
          jsonrpc: "2.0",
          id: 2,
          method: "session/new",
          params: { cwd, mcpServers: [] },
        });
      } else if (msg.id === 2) {
        const res = (msg.result ?? {}) as { sessionId?: unknown };
        sessionId = typeof res.sessionId === "string" ? res.sessionId : "";
        if (!sessionId) {
          fail(500, "ACP session/new returned missing sessionId");
          return;
        }
        send({
          jsonrpc: "2.0",
          id: 3,
          method: "session/set_model",
          params: { sessionId, modelId: opts.modelId },
        });
      } else if (msg.id === 3) {
        send({
          jsonrpc: "2.0",
          id: 4,
          method: "session/prompt",
          params: {
            sessionId,
            prompt: [{ type: "text", text: opts.prompt }],
          },
        });
      } else if (msg.id === 4) {
        const res = (msg.result ?? {}) as {
          stopReason?: unknown;
          usage?: Record<string, unknown>;
        };
        const u = res.usage ?? {};
        const promptTokens = Number(u.inputTokens ?? 0);
        const thinkingTokens = Number(u.thoughtTokens ?? 0);
        const totalOut = Number(u.outputTokens ?? 0);
        // ACP usage.outputTokens includes thoughtTokens; subtract to avoid double counting.
        const outputTokens = Math.max(0, totalOut - thinkingTokens);
        const bannerErr = detectAcpBannerError(text, outputTokens, thinkingTokens);
        if (bannerErr) {
          send({
            jsonrpc: "2.0",
            id: 5,
            method: "session/close",
            params: { sessionId },
          });
          fail(bannerErr.status, bannerErr.message, bannerErr.retryAfterMs);
          return;
        }
        promptDoneResult = {
          text: text.trim(),
          thinkingText: thinkingText.trim(),
          stopReason: String(res.stopReason ?? "end_turn"),
          latencyMs: Number((performance.now() - t0).toFixed(2)),
          promptTokens,
          outputTokens,
          thinkingTokens,
        };
        send({
          jsonrpc: "2.0",
          id: 5,
          method: "session/close",
          params: { sessionId },
        });
        closeTimer = setTimeout(() => {
          if (promptDoneResult) finishSuccess(promptDoneResult);
        }, 500);
        closeTimer.unref();
      } else if (msg.id === 5 && promptDoneResult) {
        finishSuccess(promptDoneResult);
      }
    });

    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "decision-router", version: "1" },
      },
    });
  });
}

function mapAcpStopReason(
  stopReason: string,
  hasToolCalls: boolean,
): CanonicalStopReason {
  if (hasToolCalls) return "tool_use";
  if (/max_tokens/i.test(stopReason)) return "max_tokens";
  if (/stop_sequence/i.test(stopReason)) return "stop_sequence";
  return "end_turn";
}

function buildCanonicalResponseFromAcp(
  result: AcpRunResult,
  req: CanonicalRequest,
  model: string,
): CanonicalResponse {
  const content: CanonicalContentBlock[] = [];
  if (result.thinkingText) {
    content.push({
      type: "thinking",
      thinking: result.thinkingText,
      provider: "acp",
    });
  }

  let hasToolCalls = false;
  if (req.tools && req.tools.length > 0) {
    const parsedCalls = parseAcpToolCallsFromText(
      result.text,
      req.tools.map((t) => t.name),
    );
    if (parsedCalls.length > 0) {
      hasToolCalls = true;
      parsedCalls.forEach((tc, i) => {
        content.push({
          type: "tool_use",
          id: `acp_tc_${Date.now()}_${i}`,
          name: tc.name,
          input: tc.arguments,
        });
      });
    }
  }

  if (!hasToolCalls && result.text) {
    content.push({ type: "text", text: result.text });
  }

  return {
    id: `acp_${Date.now()}`,
    model,
    content,
    stopReason: mapAcpStopReason(result.stopReason, hasToolCalls),
    usage: {
      inputTokens: result.promptTokens,
      outputTokens: result.outputTokens + result.thinkingTokens,
    },
  };
}

export class AcpAdapter implements UpstreamAdapter {
  private readonly rrIndex = new Map<string, number>();

  private selectProfile(
    providerName: string,
    providerConfig: ProviderConfig,
  ): string {
    const profiles =
      providerConfig.acpProfiles && providerConfig.acpProfiles.length > 0
        ? providerConfig.acpProfiles
        : ["agy"];
    const idx = (this.rrIndex.get(providerName) ?? 0) % profiles.length;
    this.rrIndex.set(providerName, idx + 1);
    return profiles[idx];
  }

  async send(
    req: CanonicalRequest,
    providerName: string,
    providerConfig: ProviderConfig,
    model: string,
  ): Promise<UpstreamResult> {
    const profile = this.selectProfile(providerName, providerConfig);
    const modelId = resolveAcpModelId(model, req.thinkingLevel);
    const prompt = formatCanonicalRequestAsAcpPrompt(req, {
      noTools: !providerConfig.acpDangerouslySkipPermissions,
    });

    const runOptsBase: Omit<AcpRunOptions, "onTextDelta" | "onThoughtDelta"> = {
      profile,
      modelId,
      prompt,
      timeoutMs: providerConfig.timeoutMs || 300_000,
      cwd: providerConfig.acpCwd,
      binDir: providerConfig.acpBinDir,
      dangerouslySkipPermissions: providerConfig.acpDangerouslySkipPermissions,
    };

    if (!req.stream) {
      try {
        const res = await runAcpPrompt(runOptsBase);
        return {
          kind: "response",
          response: buildCanonicalResponseFromAcp(res, req, model),
        };
      } catch (err) {
        const status = err instanceof AcpError ? err.status : 500;
        const message = err instanceof Error ? err.message : String(err);
        throw new UpstreamError({
          status,
          retryable: isRetryableStatus(status),
          provider: providerName,
          model,
          message,
        });
      }
    }

    return {
      kind: "stream",
      stream: this.streamAcp(runOptsBase, req, model),
    };
  }

  private async *streamAcp(
    runOptsBase: Omit<AcpRunOptions, "onTextDelta" | "onThoughtDelta">,
    req: CanonicalRequest,
    model: string,
  ): AsyncIterable<CanonicalStreamEvent> {
    const queue: CanonicalStreamEvent[] = [];
    let notify: (() => void) | null = null;
    let done = false;
    let started = false;

    const push = (ev: CanonicalStreamEvent) => {
      queue.push(ev);
      if (notify) {
        const fn = notify;
        notify = null;
        fn();
      }
    };

    const ensureStarted = () => {
      if (!started) {
        started = true;
        push({ type: "message_start", id: `acp_${Date.now()}`, model });
      }
    };

    const hasTools = Boolean(req.tools && req.tools.length > 0);
    void runAcpPrompt({
      ...runOptsBase,
      onThoughtDelta: (thinking) => {
        ensureStarted();
        push({ type: "thinking_delta", thinking, provider: "acp" });
      },
      onTextDelta: hasTools
        ? undefined
        : (text) => {
            ensureStarted();
            push({ type: "text_delta", text });
          },
    })
      .then((res) => {
        ensureStarted();
        let hasToolCalls = false;
        if (hasTools && req.tools) {
          const parsedCalls = parseAcpToolCallsFromText(
            res.text,
            req.tools.map((t) => t.name),
          );
          if (parsedCalls.length > 0) {
            hasToolCalls = true;
            parsedCalls.forEach((tc, i) => {
              push({
                type: "tool_use_start",
                index: i,
                id: `acp_tc_${Date.now()}_${i}`,
                name: tc.name,
              });
              push({
                type: "tool_use_delta",
                index: i,
                partialJson: JSON.stringify(tc.arguments),
              });
              push({ type: "tool_use_stop", index: i });
            });
          } else if (res.text) {
            push({ type: "text_delta", text: res.text });
          }
        }
        push({
          type: "message_delta",
          stopReason: mapAcpStopReason(res.stopReason, hasToolCalls),
          usage: {
            inputTokens: res.promptTokens,
            outputTokens: res.outputTokens + res.thinkingTokens,
          },
        });
        push({ type: "message_stop" });
      })
      .catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        push({ type: "error", message });
      })
      .finally(() => {
        done = true;
        if (notify) {
          const fn = notify;
          notify = null;
          fn();
        }
      });

    while (!done || queue.length > 0) {
      if (queue.length > 0) {
        const ev = queue.shift()!;
        yield ev;
      } else {
        await new Promise<void>((r) => {
          notify = r;
        });
      }
    }
  }
}
