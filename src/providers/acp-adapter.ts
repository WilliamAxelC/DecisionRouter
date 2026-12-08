import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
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
  computeRetryDelayMs,
  isRetryableStatus,
  sleepAbortable,
  UpstreamError,
  type UpstreamAdapter,
  type UpstreamResult,
} from "./base.js";

export const DEFAULT_ACP_SANDBOX_DIR = path.join(os.tmpdir(), "dr-acp-sandbox");
const SECRET_ENV_KEY_RE =
  /(?:_API_KEY(?:_\d+)?$|^ROUTER_AUTH_TOKEN$|^GH_TOKEN$|^GITHUB_TOKEN$)/i;

function sanitizeAcpEnv(
  homeOverride?: string,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !SECRET_ENV_KEY_RE.test(k)) {
      clean[k] = v;
    }
  }
  if (homeOverride) {
    clean.HOME = homeOverride;
    if (platform === "win32" || "USERPROFILE" in clean) {
      clean.USERPROFILE = homeOverride;
    }
  }
  return clean;
}

/**
 * Merges per-agent environment variables into a sanitized ACP child environment cleanly:
 * - Preserves existing PATH/Path casing on Windows without duplicate PATH keys.
 * - Prepends `PATH` / `Path` / `PATH_PREPEND` overrides instead of clobbering system PATH.
 * - For `<installDir>/Scripts/<exe>` layouts (e.g., QwenPaw/CoPaw installs) or `qwenpaw`/`copaw` executables,
 *   prepends `Scripts` + parent install directory onto PATH and defaults `PYTHONNOUSERSITE=1`.
 */
export function mergeAcpEnv(
  baseEnv: NodeJS.ProcessEnv,
  extraEnv: Record<string, string> | undefined,
  command: string,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const sep = pathApi.delimiter;
  const merged: NodeJS.ProcessEnv = {};
  const existingPathEntries: string[] = [];
  let pathKey = platform === "win32" ? "Path" : "PATH";
  let sawPathKey = false;

  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (k.toUpperCase() === "PATH") {
      if (!sawPathKey) {
        pathKey = k;
        sawPathKey = true;
      }
      for (const seg of v.split(sep)) {
        if (seg.trim()) existingPathEntries.push(seg.trim());
      }
      continue;
    }
    merged[k] = v;
  }

  const autoPrepends: string[] = [];
  const trimmedCmd = command.trim();
  const cmdBase = pathApi.basename(trimmedCmd);
  const hasQwenPawEnv = Boolean(
    extraEnv &&
      ("QWENPAW_WORKING_DIR" in extraEnv || "QWENPAW_SECRET_DIR" in extraEnv),
  );
  const hasDirSep =
    trimmedCmd.includes("/") ||
    trimmedCmd.includes("\\") ||
    /^[A-Za-z]:[\\/]/.test(trimmedCmd);
  if (hasDirSep) {
    const cmdDir = pathApi.dirname(trimmedCmd);
    if (cmdDir && /(?:^|[/\\])Scripts$/i.test(cmdDir)) {
      autoPrepends.push(cmdDir);
      const installRoot = pathApi.dirname(cmdDir);
      if (installRoot && installRoot !== cmdDir) {
        autoPrepends.push(installRoot);
      }
    } else if (
      cmdDir &&
      /^python(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(cmdBase) &&
      hasQwenPawEnv
    ) {
      autoPrepends.push(pathApi.join(cmdDir, "Scripts"));
      autoPrepends.push(cmdDir);
    }
  }

  if (
    /^(?:qwenpaw|copaw)(?:\.(?:exe|cmd|bat))?$/i.test(cmdBase) ||
    hasQwenPawEnv
  ) {
    if (!("PYTHONNOUSERSITE" in merged)) {
      merged.PYTHONNOUSERSITE = "1";
    }
    if (!("PYTHONUNBUFFERED" in merged)) {
      merged.PYTHONUNBUFFERED = "1";
    }
  }

  const explicitPrepends: string[] = [];
  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (k.toUpperCase() === "PATH" || k.toUpperCase() === "PATH_PREPEND") {
        for (const seg of String(v).split(sep)) {
          if (seg.trim()) explicitPrepends.push(seg.trim());
        }
      } else {
        merged[k] = v;
      }
    }
  }

  const combinedPath: string[] = [];
  const seen = new Set<string>();
  for (const entry of [
    ...explicitPrepends,
    ...autoPrepends,
    ...existingPathEntries,
  ]) {
    const norm = platform === "win32" ? entry.toLowerCase() : entry;
    if (!seen.has(norm)) {
      seen.add(norm);
      combinedPath.push(entry);
    }
  }
  if (combinedPath.length > 0 || sawPathKey) {
    merged[pathKey] = combinedPath.join(sep);
  }

  return merged;
}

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
  pythonBootstrap?: string;
  envOverride?: NodeJS.ProcessEnv;
  extraEnv?: Record<string, string>;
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

export interface AcpProfileStatus {
  provider: string;
  profile: string;
  busy: boolean;
  warmPid: number | null;
  cooldownUntilMs: number | null;
  consecutiveErrors: number;
  quarantined: boolean;
  lastError?: string;
}

export interface AcpAdapterOptions {
  idleTimeoutMs?: number;
  maxBusyWaitMs?: number;
}

export class AcpError extends Error {
  readonly status: number;
  readonly retryAfterMs?: number;
  readonly scope: "process" | "session";

  constructor(
    status: number,
    message: string,
    retryAfterMs?: number,
    scope: "process" | "session" = "process",
  ) {
    super(message);
    this.name = "AcpError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.scope = scope;
  }
}

function isQwenPawCommand(
  command: string,
  extraEnv?: Record<string, string>,
): boolean {
  if (/qwenpaw|copaw/i.test(command)) return true;
  if (extraEnv) {
    for (const k of Object.keys(extraEnv)) {
      if (k.startsWith("QWENPAW_") || k.startsWith("COPAW_")) return true;
    }
  }
  return false;
}

function formatAcpRpcError(
  errObj: { message?: unknown; code?: unknown; data?: unknown },
  lastErrorText: string,
  stderrTail: string,
): { status: number; message: string } {
  const baseMsg = String(
    errObj.message ??
      (stderrTail.trim() || `ACP JSON-RPC error ${errObj.code ?? ""}`),
  );
  let dataStr = "";
  if (errObj.data !== undefined && errObj.data !== null) {
    if (typeof errObj.data === "string") {
      dataStr = errObj.data;
    } else if (typeof errObj.data === "object") {
      const rec = errObj.data as Record<string, unknown>;
      const parts = [rec.details, rec.message, rec.reason, rec.model_id]
        .filter((v) => v !== undefined && v !== null && String(v).trim() !== "")
        .map((v) => String(v));
      dataStr = parts.length > 0 ? parts.join(" | ") : JSON.stringify(rec);
    } else {
      dataStr = String(errObj.data);
    }
  }
  const chunks: string[] = [baseMsg];
  if (dataStr && !baseMsg.includes(dataStr)) {
    chunks.push(dataStr.slice(0, 280));
  }
  const errTail = lastErrorText.trim();
  if (errTail && !baseMsg.includes(errTail) && !dataStr.includes(errTail)) {
    chunks.push(errTail.slice(0, 280));
  }
  const message = chunks.join(" — ");
  const codeNum = Number(errObj.code);
  const status = codeNum === -32602 ? 400 : classifyAcpErrorStatus(message);
  return { status, message };
}

function extractMetaUsage(meta: unknown): {
  promptTokens: number;
  outputTokens: number;
  thinkingTokens: number;
} | null {
  if (!meta || typeof meta !== "object") return null;
  const usage = (meta as Record<string, unknown>).usage;
  if (!usage || typeof usage !== "object") return null;
  const u = usage as Record<string, unknown>;
  const promptTokens = Number(u.inputTokens ?? u.input_tokens ?? u.promptTokens ?? 0);
  const thinkingTokens = Number(u.thoughtTokens ?? u.thought_tokens ?? 0);
  const rawOut = Number(u.outputTokens ?? u.output_tokens ?? u.completionTokens ?? 0);
  const outputTokens = Math.max(0, rawOut - thinkingTokens);
  if (promptTokens === 0 && outputTokens === 0 && thinkingTokens === 0) {
    return null;
  }
  return { promptTokens, outputTokens, thinkingTokens };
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
 * Generic ACP agents (`appendSuffix = false`) keep the literal `model` name unmodified.
 */
export function resolveAcpModelId(
  model: string,
  thinkingLevel?: ThinkingLevel,
  appendSuffix = true,
): string {
  const trimmed = model.trim();
  if (!appendSuffix) return trimmed;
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

function getDefaultAcpBinDir(): string {
  return path.join(getDefaultBaseHome(), ".local", "bin");
}

function findExecutableInDir(
  dir: string,
  baseNames: string[],
  platform: NodeJS.Platform = process.platform,
  requireExecutable = false,
): string | null {
  for (const name of baseNames) {
    const full = path.join(dir, name);
    try {
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        if (requireExecutable && platform !== "win32") {
          fs.accessSync(full, fs.constants.X_OK);
        }
        return full;
      }
    } catch {
      // ignore unreadable or non-executable candidates
    }
  }
  return null;
}

export function findCommandOnPath(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const rawPath = env.PATH ?? env.Path ?? "";
  if (!rawPath) return null;
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const dirs = rawPath
    .split(pathApi.delimiter)
    .map((d) => d.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);
  const candidates =
    platform === "win32"
      ? /\.(?:exe|cmd|bat)$/i.test(name)
        ? [name]
        : [`${name}.exe`, `${name}.cmd`, `${name}.bat`, name]
      : [name];

  for (const dir of dirs) {
    const found = findExecutableInDir(dir, candidates, platform, true);
    if (found) return found;
  }
  return null;
}

/**
 * Resolves a profile name (e.g. `agy`, `agy2`) to an executable command and isolated `HOME`.
 * Uses `<binDir>/<profile>.bin` + `HOME=<baseHome>/.gemini/profiles/<profile>` when available
 * so wrapper scripts do not force-inject `--dangerously-skip-permissions`.
 */
export function resolveAcpBinary(
  profile: string,
  binDir?: string,
  homeDir = getDefaultBaseHome(),
  platform: NodeJS.Platform = process.platform,
): { command: string; env: NodeJS.ProcessEnv; profileName: string } {
  const isWin = platform === "win32";
  const pathApi = isWin ? path.win32 : path.posix;
  const hasExplicitBinDir = binDir !== undefined;
  const effectiveBinDir = binDir ?? getDefaultAcpBinDir();

  if (
    profile.includes("/") ||
    profile.includes("\\") ||
    /^[A-Za-z]:[\\/]/.test(profile) ||
    pathApi.isAbsolute(profile)
  ) {
    return {
      command: profile,
      env: sanitizeAcpEnv(undefined, platform),
      profileName: pathApi.basename(profile),
    };
  }

  if (
    !profile ||
    profile.includes("..") ||
    pathApi.basename(profile) !== profile
  ) {
    const safeName = pathApi.basename(profile || "agy");
    return {
      command: safeName,
      env: sanitizeAcpEnv(undefined, platform),
      profileName: safeName,
    };
  }

  const baseHome = normalizeBaseHome(homeDir);
  const profileHome = path.join(baseHome, ".gemini", "profiles", profile);
  const isolatedNames = [
    `${profile}.bin`,
    ...(isWin
      ? [
          `${profile}.bin.exe`,
          `${profile}.bin.cmd`,
          `${profile}.exe`,
          `${profile}.cmd`,
          `${profile}.bat`,
        ]
      : []),
  ];
  if (fs.existsSync(profileHome)) {
    const isolatedBin = findExecutableInDir(
      effectiveBinDir,
      isolatedNames,
      platform,
      false,
    );
    if (isolatedBin) {
      return {
        command: isolatedBin,
        env: sanitizeAcpEnv(profileHome, platform),
        profileName: profile,
      };
    }
  }

  const directNames = [
    profile,
    ...(isWin ? [`${profile}.exe`, `${profile}.cmd`, `${profile}.bat`] : []),
  ];
  const directBin = findExecutableInDir(effectiveBinDir, directNames, platform, false);
  if (directBin) {
    return {
      command: directBin,
      env: sanitizeAcpEnv(baseHome, platform),
      profileName: profile,
    };
  }

  if (!hasExplicitBinDir) {
    const onPath = findCommandOnPath(profile, process.env, platform);
    if (onPath) {
      return {
        command: onPath,
        env: sanitizeAcpEnv(undefined, platform),
        profileName: profile,
      };
    }
  }

  return {
    command: profile,
    env: sanitizeAcpEnv(undefined, platform),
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
    const isExplicitBanner =
      /^⚠/.test(trimmed) ||
      /^(?:error|warning|fatal|quota|rate limit|unauthorized|authentication|forbidden)\s*[:!\-]/i.test(
        trimmed,
      ) ||
      (trimmed.length < 200 &&
        !/\b(?:means|stands for|code|is an http|http status|explanation|example)\b/i.test(
          trimmed,
        ));
    if (!isExplicitBanner) {
      return null;
    }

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

export function killProcessTree(
  pid: number | undefined,
  platform: NodeJS.Platform = process.platform,
): void {
  if (!pid || pid <= 0) return;

  if (platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.on("error", () => {
        try {
          process.kill(pid);
        } catch {
          // already exited
        }
      });
      killer.on("exit", (code) => {
        if (code && code !== 0) {
          try {
            process.kill(pid);
          } catch {
            // already exited
          }
        }
      });
      killer.unref();
    } catch {
      try {
        process.kill(pid);
      } catch {
        // already exited
      }
    }
    return;
  }

  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      return;
    }
  }
  const forceTimer = setTimeout(() => {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already exited
      }
    }
  }, 1000);
  forceTimer.unref();
}

export interface ResolvedAcpSpawnSpec {
  command: string;
  args: string[];
  bypassedPipLauncher: boolean;
}

const DEFAULT_GDECLAW_BOOTSTRAP =
  `import importlib, importlib.util; ` +
  `importlib.util.find_spec("gdeclaw") and importlib.import_module("gdeclaw.integration.patch.secret_store_patch").apply()`;

/**
 * Resolves the effective OS process spawn command & arguments for ACP servers.
 * On Windows, pip console-script launchers (`...\Scripts\qwenpaw.exe` / `copaw.exe`)
 * detach a child process so stdio pipes see EOF immediately; bypass the launcher
 * by invoking the sibling `python.exe -u -c "..."`, prepending `pythonBootstrap`
 * (defaulting on `huawei` to the guarded `gdeclaw` secret-store patch) before `cli()`.
 */
export function resolveAcpSpawnSpec(
  command: string,
  args: string[],
  opts?: {
    platform?: NodeJS.Platform;
    env?: NodeJS.ProcessEnv;
    existsSync?: (p: string) => boolean;
    pythonBootstrap?: string;
  },
): ResolvedAcpSpawnSpec {
  const platform = opts?.platform ?? process.platform;
  const checkExists = opts?.existsSync ?? fs.existsSync;

  if (platform === "win32") {
    const trimmed = command.trim();
    const resolved =
      trimmed.includes("/") || trimmed.includes("\\")
        ? trimmed
        : findCommandOnPath(trimmed, opts?.env ?? process.env, "win32") ?? trimmed;
    const m = /^(.*)[\\/]Scripts[\\/](qwenpaw|copaw)\.exe$/i.exec(resolved);
    if (m) {
      const installDir = m[1];
      const pkg = m[2].toLowerCase();
      const candidates = [
        path.win32.join(installDir, "python.exe"),
        path.win32.join(installDir, "Scripts", "python.exe"),
      ];
      const rawBootstrap = (opts?.pythonBootstrap ?? DEFAULT_GDECLAW_BOOTSTRAP)
        .trim()
        .replace(/;+\s*$/, "");
      if (/[\r\n]/.test(rawBootstrap)) {
        throw new AcpError(400, "ACP pythonBootstrap must be a single-line Python expression");
      }
      const entryCode = rawBootstrap
        ? `${rawBootstrap}; from ${pkg}.cli.main import cli; cli()`
        : `from ${pkg}.cli.main import cli; cli()`;
      for (const candidate of candidates) {
        if (checkExists(candidate)) {
          return {
            command: candidate,
            args: ["-u", "-c", entryCode, ...args],
            bypassedPipLauncher: true,
          };
        }
      }
    }
  }

  return { command, args, bypassedPipLauncher: false };
}

export function spawnAcpProcess(
  command: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; pythonBootstrap?: string },
): ChildProcessWithoutNullStreams {
  const spec = resolveAcpSpawnSpec(command, args, {
    env: opts.env,
    pythonBootstrap: opts.pythonBootstrap,
  });
  const effCommand = spec.command;
  const effArgs = spec.args;
  const spawnEnv = spec.bypassedPipLauncher
    ? { PYTHONUNBUFFERED: "1", PYTHONNOUSERSITE: "1", ...opts.env }
    : opts.env;

  if (process.platform === "win32") {
    let needsShell = /\.(?:cmd|bat)$/i.test(effCommand);
    if (!needsShell && !effCommand.includes("/") && !effCommand.includes("\\")) {
      const resolvedPathCmd = findCommandOnPath(effCommand, spawnEnv, "win32");
      if (resolvedPathCmd && /\.(?:cmd|bat)$/i.test(resolvedPathCmd)) {
        needsShell = true;
      }
    }
    if (needsShell && /[&|<>^%!\r\n]/.test(effCommand)) {
      throw new AcpError(
        400,
        `Unsafe Windows shell characters in ACP command: ${effCommand}`,
      );
    }
    const spawnCmd =
      needsShell && /\s/.test(effCommand) && !effCommand.startsWith('"')
        ? `"${effCommand}"`
        : effCommand;
    const spawnArgs = needsShell
      ? effArgs.map((arg) => {
          if (/[\r\n]/.test(arg)) {
            throw new AcpError(
              400,
              `Unsafe newline in Windows shell ACP argument: ${arg}`,
            );
          }
          if (/\s/.test(arg) && !/^".*"$/.test(arg)) {
            return `"${arg.replace(/"/g, '\\"')}"`;
          }
          return arg;
        })
      : effArgs;
    return spawn(spawnCmd, spawnArgs, {
      cwd: opts.cwd,
      env: spawnEnv,
      detached: false,
      windowsHide: true,
      shell: needsShell,
      stdio: ["pipe", "pipe", "pipe"],
    });
  }

  return spawn(effCommand, effArgs, {
    cwd: opts.cwd,
    env: spawnEnv,
    detached: true,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
  });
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
  const env = mergeAcpEnv(opts.envOverride ?? resolved.env, opts.extraEnv, command);

  const t0 = performance.now();
  const child = spawnAcpProcess(command, args, {
    cwd,
    env,
    pythonBootstrap: opts.pythonBootstrap,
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
    let lastErrorText = "";
    let metaPromptTokens = 0;
    let metaOutputTokens = 0;
    let metaThinkingTokens = 0;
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
      killProcessTree(child.pid);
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

    child.on("close", (code, signal) => {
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
        const meta = (update._meta ?? update.field_meta) as
          | Record<string, unknown>
          | undefined;
        const metaUsage = extractMetaUsage(meta);
        if (metaUsage) {
          metaPromptTokens = metaUsage.promptTokens || metaPromptTokens;
          metaOutputTokens = metaUsage.outputTokens || metaOutputTokens;
          metaThinkingTokens = metaUsage.thinkingTokens || metaThinkingTokens;
        }
        const kind = update.sessionUpdate ?? update.session_update;
        const content = update.content as { text?: unknown } | undefined;
        const delta = typeof content?.text === "string" ? content.text : "";
        if (!delta) return;
        if (meta?.["qwenpaw.error"] === true) {
          lastErrorText += delta;
          return;
        }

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

      if (typeof msg.method === "string" && msg.id !== undefined) {
        send({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: `Unsupported client method: ${msg.method}` },
        });
        return;
      }

      if (msg.error && typeof msg.error === "object") {
        if (promptDoneResult && msg.id === 5) {
          finishSuccess(promptDoneResult);
          return;
        }
        const errObj = msg.error as { message?: unknown; code?: unknown; data?: unknown };
        const parsedErr = formatAcpRpcError(errObj, lastErrorText, stderrTail);
        fail(parsedErr.status, parsedErr.message);
        return;
      }

      if (msg.id === 1) {
        send({
          jsonrpc: "2.0",
          id: 2,
          method: "session/new",
          params: {
            cwd,
            mcpServers: [],
            ...(isQwenPawCommand(command, opts.extraEnv)
              ? { _meta: { "qwenpaw.ephemeral": true } }
              : {}),
          },
        });
      } else if (msg.id === 2) {
        const res = (msg.result ?? {}) as { sessionId?: unknown; session_id?: unknown };
        sessionId =
          typeof res.sessionId === "string"
            ? res.sessionId
            : typeof res.session_id === "string"
              ? res.session_id
              : "";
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
          stop_reason?: unknown;
          usage?: Record<string, unknown>;
        };
        const u = res.usage ?? {};
        const promptTokens =
          Number(u.inputTokens ?? u.input_tokens ?? 0) || metaPromptTokens;
        const thinkingTokens =
          Number(u.thoughtTokens ?? u.thought_tokens ?? 0) || metaThinkingTokens;
        const totalOut = Number(u.outputTokens ?? u.output_tokens ?? 0);
        // ACP usage.outputTokens includes thoughtTokens; subtract to avoid double counting.
        const outputTokens =
          totalOut > 0 ? Math.max(0, totalOut - thinkingTokens) : metaOutputTokens;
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
          stopReason: String(res.stopReason ?? res.stop_reason ?? "end_turn"),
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

export interface AcpProbeResult {
  ok: boolean;
  cancelled?: boolean;
  models: Array<{ modelId: string; name?: string }>;
  currentModelId?: string;
  agentInfo?: { name?: string; version?: string };
  bypassedPipLauncher?: boolean;
  error?: string;
  latencyMs: number;
}

/**
 * Extracts available models and optional currentModelId from an ACP `session/new` result,
 * handling both camelCase (TypeScript/Go/Node) and snake_case (`acp` Python SDK v0.12.2) schemas.
 */
export function extractAcpModelsFromSessionResult(result: unknown): {
  models: Array<{ modelId: string; name?: string }>;
  currentModelId?: string;
} {
  const res =
    result && typeof result === "object" && !Array.isArray(result)
      ? (result as Record<string, unknown>)
      : {};
  const modelsObj =
    res.models && typeof res.models === "object" && !Array.isArray(res.models)
      ? (res.models as Record<string, unknown>)
      : undefined;
  const rawCurrent =
    modelsObj?.currentModelId ??
    modelsObj?.current_model_id ??
    res.currentModelId ??
    res.current_model_id;
  const currentModelId =
    typeof rawCurrent === "string" && rawCurrent.trim()
      ? rawCurrent.trim()
      : undefined;

  const collected: Array<{ modelId: string; name?: string }> = [];
  const seenIds = new Set<string>();
  const pushModel = (modelId: unknown, name?: unknown) => {
    const idStr = String(modelId ?? "").trim();
    if (!idStr || seenIds.has(idStr)) return;
    seenIds.add(idStr);
    collected.push({
      modelId: idStr,
      ...(typeof name === "string" && name.trim() ? { name: name.trim() } : {}),
    });
  };

  for (const arr of [
    modelsObj?.availableModels,
    modelsObj?.available_models,
    res.availableModels,
    res.available_models,
  ]) {
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      if (!item || typeof item !== "object") continue;
      const m = item as Record<string, unknown>;
      pushModel(m.modelId ?? m.model_id ?? m.id ?? m.value, m.name);
    }
  }

  const cfgOpts = res.configOptions ?? res.config_options;
  if (Array.isArray(cfgOpts)) {
    for (const rawOpt of cfgOpts) {
      if (!rawOpt || typeof rawOpt !== "object") continue;
      const opt = rawOpt as Record<string, unknown>;
      if (opt.category === "model" || opt.id === "model") {
        const choices = opt.options;
        if (!Array.isArray(choices)) continue;
        for (const rawCh of choices) {
          if (!rawCh || typeof rawCh !== "object") continue;
          const ch = rawCh as Record<string, unknown>;
          pushModel(ch.value ?? ch.modelId ?? ch.model_id ?? ch.id, ch.name);
        }
      }
    }
  }

  if (collected.length === 0 && currentModelId) {
    pushModel(currentModelId);
  }

  return {
    models: collected,
    ...(currentModelId ? { currentModelId } : {}),
  };
}

/**
 * Probes any ACP-compatible CLI agent over JSON-RPC stdio (`initialize` -> `session/new`)
 * and extracts reported `availableModels` / `available_models` / `configOptions` safely with staged timeouts
 * and immediate `AbortSignal` cancellation + process-tree teardown.
 */
export async function probeAcpAgentModels(opts: {
  command: string;
  args: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  extraEnv?: Record<string, string>;
  pythonBootstrap?: string;
  timeoutMs?: number;
  initTimeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (stage: string) => void;
}): Promise<AcpProbeResult> {
  const t0 = performance.now();
  if (opts.signal?.aborted) {
    return {
      ok: false,
      cancelled: true,
      models: [],
      error: "Cancelled by user",
      latencyMs: 0,
    };
  }

  const cmd = opts.command.trim();
  if (!cmd) {
    return { ok: false, models: [], error: "Missing ACP command", latencyMs: 0 };
  }
  const cwd = opts.cwd ?? os.tmpdir();
  try {
    fs.mkdirSync(cwd, { recursive: true });
  } catch {
    // ignore mkdir error if tmpdir
  }

  const isNpx = /(?:^|[/\\])npx(?:\.cmd)?$/i.test(cmd);
  const isPythonAgent =
    /(?:^|[/\\])(?:qwenpaw|copaw)(?:\.(?:exe|cmd|bat))?$/i.test(cmd) ||
    (/(?:^|[/\\])python(?:\d+(?:\.\d+)*)?(?:\.exe)?$/i.test(cmd) &&
      opts.args.some((a) => /qwenpaw|copaw/i.test(a))) ||
    Boolean(
      opts.extraEnv &&
        ("QWENPAW_WORKING_DIR" in opts.extraEnv ||
          "QWENPAW_SECRET_DIR" in opts.extraEnv),
    );
  const timeoutMs =
    opts.timeoutMs ?? (isNpx ? 18_000 : isPythonAgent ? 20_000 : 10_000);
  const initTimeoutMs =
    opts.initTimeoutMs ?? (isNpx ? 12_000 : isPythonAgent ? 12_000 : 5_000);

  const childEnv = mergeAcpEnv(
    opts.env ?? sanitizeAcpEnv(undefined),
    opts.extraEnv,
    cmd,
  );
  const spawnSpec = resolveAcpSpawnSpec(cmd, opts.args, {
    env: childEnv,
    pythonBootstrap: opts.pythonBootstrap,
  });
  const bypassedPipLauncher = spawnSpec.bypassedPipLauncher;

  opts.onProgress?.("initialize");

  return await new Promise<AcpProbeResult>((resolve) => {
    let settled = false;
    let initialized = false;
    let agentInfo: { name?: string; version?: string } | undefined;
    let stderrTail = "";
    const child = spawnAcpProcess(cmd, opts.args, {
      cwd,
      env: childEnv,
      pythonBootstrap: opts.pythonBootstrap,
    });
    child.stdin.on("error", () => {
      // ignore EPIPE on abrupt close/cancel
    });

    const onAbort = () => {
      finish({
        ok: false,
        cancelled: true,
        models: [],
        ...(bypassedPipLauncher ? { bypassedPipLauncher } : {}),
        error: "Cancelled by user",
      });
    };

    const finish = (res: Omit<AcpProbeResult, "latencyMs">) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(initTimer);
      opts.signal?.removeEventListener("abort", onAbort);
      try {
        rl.close();
      } catch {
        // ignore
      }
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      killProcessTree(child.pid);
      resolve({
        ...res,
        latencyMs: Math.round(performance.now() - t0),
      });
    };

    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort();
        return;
      }
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    const initTimer = setTimeout(() => {
      if (initialized) return;
      finish({
        ok: false,
        models: [],
        ...(bypassedPipLauncher ? { bypassedPipLauncher } : {}),
        error: `Timed out waiting for ACP initialize (${initTimeoutMs}ms)${stderrTail ? ` (${stderrTail.trim().slice(-120)})` : ""}`,
      });
    }, initTimeoutMs);
    initTimer.unref();

    const timer = setTimeout(() => {
      finish({
        ok: false,
        models: [],
        ...(agentInfo ? { agentInfo } : {}),
        ...(bypassedPipLauncher ? { bypassedPipLauncher } : {}),
        error: `Timed out after ${timeoutMs}ms${stderrTail ? ` (${stderrTail.trim().slice(-120)})` : ""}`,
      });
    }, timeoutMs);
    timer.unref();

    child.stderr.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-600);
    });

    child.on("error", (err) => {
      finish({
        ok: false,
        models: [],
        ...(bypassedPipLauncher ? { bypassedPipLauncher } : {}),
        error: err.message,
      });
    });

    child.on("close", (code) => {
      finish({
        ok: false,
        models: [],
        ...(agentInfo ? { agentInfo } : {}),
        ...(bypassedPipLauncher ? { bypassedPipLauncher } : {}),
        error: stderrTail.trim() || `Exited with code ${code ?? "null"}`,
      });
    });

    const rl = readline.createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      if (settled || !line.trim()) return;
      try {
        const msg = JSON.parse(line) as {
          id?: number | string;
          method?: string;
          error?: { message?: unknown };
          result?: Record<string, unknown>;
        };

        // Unblock agents that send server->client JSON-RPC requests during handshake/session creation
        if (typeof msg.method === "string" && msg.id !== undefined) {
          if (!child.stdin.destroyed && child.stdin.writable) {
            if (msg.method === "session/request_permission") {
              child.stdin.write(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: { outcome: { outcome: "cancelled" } },
                }) + "\n",
              );
            } else {
              child.stdin.write(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: msg.id,
                  error: { code: -32601, message: "Unsupported during probe" },
                }) + "\n",
              );
            }
          }
          return;
        }

        if (msg.error) {
          finish({
            ok: false,
            models: [],
            ...(agentInfo ? { agentInfo } : {}),
            ...(bypassedPipLauncher ? { bypassedPipLauncher } : {}),
            error: String(msg.error.message ?? "ACP JSON-RPC error"),
          });
          return;
        }
        if (msg.id === 1) {
          initialized = true;
          clearTimeout(initTimer);
          const rawInfo = msg.result?.agentInfo ?? msg.result?.agent_info;
          if (rawInfo && typeof rawInfo === "object" && !Array.isArray(rawInfo)) {
            const ai = rawInfo as Record<string, unknown>;
            const name =
              typeof ai.name === "string" && ai.name.trim() ? ai.name.trim() : undefined;
            const version =
              typeof ai.version === "string" && ai.version.trim()
                ? ai.version.trim()
                : undefined;
            if (name || version) {
              agentInfo = { ...(name ? { name } : {}), ...(version ? { version } : {}) };
            }
          }
          opts.onProgress?.("session/new");
          child.stdin.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 2,
              method: "session/new",
              params: { cwd, mcpServers: [] },
            }) + "\n",
          );
        } else if (msg.id === 2) {
          const extracted = extractAcpModelsFromSessionResult(msg.result);
          finish({
            ok: true,
            models: extracted.models,
            ...(extracted.currentModelId ? { currentModelId: extracted.currentModelId } : {}),
            ...(agentInfo ? { agentInfo } : {}),
            ...(bypassedPipLauncher ? { bypassedPipLauncher } : {}),
          });
        }
      } catch {
        // ignore partial JSON or non-JSON stdout banner lines
      }
    });

    try {
      child.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: 1,
            clientCapabilities: {},
            clientInfo: { name: "decision-router-probe", version: "1" },
          },
        }) + "\n",
      );
    } catch (err) {
      finish({
        ok: false,
        models: [],
        ...(bypassedPipLauncher ? { bypassedPipLauncher } : {}),
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}

interface ActiveWorkerSession {
  modelId: string;
  prompt: string;
  cwd: string;
  dangerouslySkipPermissions: boolean;
  sessionNewId: number;
  setModelId: number;
  promptId: number;
  closeId?: number;
  sessionId: string;
  text: string;
  thinkingText: string;
  lastErrorText: string;
  metaPromptTokens: number;
  metaOutputTokens: number;
  metaThinkingTokens: number;
  t0: number;
  promptDoneResult?: AcpRunResult;
  onTextDelta?: (text: string) => void;
  onThoughtDelta?: (thinking: string) => void;
  timeoutTimer: ReturnType<typeof setTimeout>;
  closeTimer?: ReturnType<typeof setTimeout>;
  resolve: (res: AcpRunResult) => void;
  reject: (err: Error) => void;
  settled: boolean;
}

interface WorkerSpawnConfig {
  profile: string;
  cwd: string;
  binDir?: string;
  dangerouslySkipPermissions?: boolean;
  idleTimeoutMs: number;
  commandOverride?: string;
  argsOverride?: string[];
  pythonBootstrap?: string;
  envOverride?: NodeJS.ProcessEnv;
  extraEnv?: Record<string, string>;
}

class WarmAcpWorker {
  private child: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private stderrTail = "";
  private nextId = 1;
  private initialized = false;
  private dead = false;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private initWaiter:
    | { id: number; resolve: () => void; reject: (err: Error) => void }
    | null = null;
  private activeSession: ActiveWorkerSession | null = null;

  constructor(private readonly cfg: WorkerSpawnConfig) {}

  get pid(): number | null {
    return this.child && !this.dead && this.child.exitCode === null
      ? (this.child.pid ?? null)
      : null;
  }

  matchesConfig(
    cfg: Pick<
      WorkerSpawnConfig,
      | "cwd"
      | "binDir"
      | "dangerouslySkipPermissions"
      | "commandOverride"
      | "argsOverride"
      | "pythonBootstrap"
      | "extraEnv"
    >,
  ): boolean {
    return (
      this.cfg.cwd === cfg.cwd &&
      this.cfg.binDir === cfg.binDir &&
      Boolean(this.cfg.dangerouslySkipPermissions) ===
        Boolean(cfg.dangerouslySkipPermissions) &&
      this.cfg.commandOverride === cfg.commandOverride &&
      JSON.stringify(this.cfg.argsOverride ?? null) ===
        JSON.stringify(cfg.argsOverride ?? null) &&
      (this.cfg.pythonBootstrap ?? "") === (cfg.pythonBootstrap ?? "") &&
      JSON.stringify(this.cfg.extraEnv ?? {}) ===
        JSON.stringify(cfg.extraEnv ?? {})
    );
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    if (this.cfg.idleTimeoutMs <= 0) return;
    this.idleTimer = setTimeout(() => {
      this.shutdown();
    }, this.cfg.idleTimeoutMs);
    this.idleTimer.unref();
  }

  private send(msg: Record<string, unknown>): void {
    const stdin = this.child?.stdin;
    if (stdin && !stdin.destroyed && stdin.writable) {
      stdin.write(JSON.stringify(msg) + "\n");
    }
  }

  private settleSessionSuccess(sess: ActiveWorkerSession, result: AcpRunResult): void {
    if (sess.settled) return;
    sess.settled = true;
    clearTimeout(sess.timeoutTimer);
    if (sess.closeTimer) clearTimeout(sess.closeTimer);
    if (this.activeSession === sess) this.activeSession = null;
    if (!this.dead) this.armIdleTimer();
    sess.resolve(result);
  }

  private settleSessionFailure(
    sess: ActiveWorkerSession,
    status: number,
    message: string,
    retryAfterMs?: number,
    killProcess = true,
    scope: "process" | "session" = "process",
  ): void {
    if (sess.settled) return;
    sess.settled = true;
    clearTimeout(sess.timeoutTimer);
    if (sess.closeTimer) clearTimeout(sess.closeTimer);
    if (this.activeSession === sess) this.activeSession = null;
    if (killProcess) {
      this.shutdown();
    } else if (!this.dead) {
      this.armIdleTimer();
    }
    sess.reject(new AcpError(status, message, retryAfterMs, scope));
  }

  private async ensureReady(timeoutMs: number): Promise<void> {
    this.clearIdleTimer();
    if (this.child && !this.dead && this.child.exitCode === null && this.initialized) {
      return;
    }

    this.shutdown();
    this.dead = false;
    this.initialized = false;
    this.nextId = 1;
    this.stderrTail = "";

    fs.mkdirSync(this.cfg.cwd, { recursive: true });
    const resolved = resolveAcpBinary(this.cfg.profile, this.cfg.binDir);
    const command = this.cfg.commandOverride ?? resolved.command;
    const args = this.cfg.argsOverride ?? [
      "acp",
      "--include-default-customizations=false",
      "--disable-telemetry",
      ...(this.cfg.dangerouslySkipPermissions ? ["--dangerously-skip-permissions"] : []),
    ];
    const env = mergeAcpEnv(
      this.cfg.envOverride ?? resolved.env,
      this.cfg.extraEnv,
      command,
    );

    const child = spawnAcpProcess(command, args, {
      cwd: this.cfg.cwd,
      env,
      pythonBootstrap: this.cfg.pythonBootstrap,
    });
    this.child = child;
    const rl = readline.createInterface({ input: child.stdout });
    this.rl = rl;

    child.stderr.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString("utf8")).slice(-800);
    });

    child.on("error", (err) => {
      this.dead = true;
      const msg = `Failed to spawn ACP process (${command}): ${err.message}`;
      if (this.initWaiter) {
        const w = this.initWaiter;
        this.initWaiter = null;
        w.reject(new AcpError(500, msg));
      }
      if (this.activeSession) {
        this.settleSessionFailure(this.activeSession, 500, msg);
      }
    });

    child.on("close", (code, signal) => {
      this.dead = true;
      this.initialized = false;
      const detail =
        this.stderrTail.trim() || `exit code=${code ?? "null"} signal=${signal ?? "none"}`;
      if (this.initWaiter) {
        const w = this.initWaiter;
        this.initWaiter = null;
        w.reject(
          new AcpError(classifyAcpErrorStatus(detail), `ACP process exited unexpectedly: ${detail}`),
        );
      }
      const sess = this.activeSession;
      if (sess && !sess.settled) {
        if (sess.promptDoneResult) {
          this.settleSessionSuccess(sess, sess.promptDoneResult);
        } else {
          this.settleSessionFailure(
            sess,
            classifyAcpErrorStatus(detail),
            `ACP process exited unexpectedly: ${detail}`,
          );
        }
      }
    });

    rl.on("line", (line) => {
      if (!line.trim()) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return;
      }

      const sess = this.activeSession;
      if (msg.method === "session/update") {
        if (!sess || sess.settled) return;
        const params = msg.params as { update?: Record<string, unknown> } | undefined;
        const update = params?.update;
        if (!update) return;
        const meta = (update._meta ?? update.field_meta) as
          | Record<string, unknown>
          | undefined;
        const metaUsage = extractMetaUsage(meta);
        if (metaUsage) {
          sess.metaPromptTokens = metaUsage.promptTokens || sess.metaPromptTokens;
          sess.metaOutputTokens = metaUsage.outputTokens || sess.metaOutputTokens;
          sess.metaThinkingTokens = metaUsage.thinkingTokens || sess.metaThinkingTokens;
        }
        const kind = update.sessionUpdate ?? update.session_update;
        const content = update.content as { text?: unknown } | undefined;
        const delta = typeof content?.text === "string" ? content.text : "";
        if (!delta) return;
        if (meta?.["qwenpaw.error"] === true) {
          sess.lastErrorText += delta;
          return;
        }
        if (kind === "agent_message_chunk") {
          sess.text += delta;
          sess.onTextDelta?.(delta);
        } else if (kind === "agent_thought_chunk") {
          sess.thinkingText += delta;
          sess.onThoughtDelta?.(delta);
        }
        return;
      }

      if (msg.method === "session/request_permission" && msg.id !== undefined) {
        const allowId = sess?.dangerouslySkipPermissions
          ? pickAllowOptionId(msg.params)
          : undefined;
        this.send({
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

      if (typeof msg.method === "string" && msg.id !== undefined) {
        this.send({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: `Unsupported client method: ${msg.method}` },
        });
        return;
      }

      if (msg.error && typeof msg.error === "object") {
        if (sess && sess.promptDoneResult && msg.id === sess.closeId) {
          this.settleSessionSuccess(sess, sess.promptDoneResult);
          return;
        }
        const errObj = msg.error as { message?: unknown; code?: unknown; data?: unknown };
        const parsedErr = formatAcpRpcError(
          errObj,
          sess?.lastErrorText ?? "",
          this.stderrTail,
        );
        if (this.initWaiter && msg.id === this.initWaiter.id) {
          const w = this.initWaiter;
          this.initWaiter = null;
          this.shutdown();
          w.reject(new AcpError(parsedErr.status, parsedErr.message, undefined, "process"));
          return;
        }
        const isActiveSessionMsg =
          sess &&
          !sess.settled &&
          (msg.id === undefined ||
            msg.id === null ||
            msg.id === sess.sessionNewId ||
            msg.id === sess.setModelId ||
            msg.id === sess.promptId ||
            (sess.closeId !== undefined && msg.id === sess.closeId));
        if (isActiveSessionMsg) {
          const rawBaseMsg = String(errObj.message ?? "");
          if (
            msg.id === sess.setModelId &&
            (errObj.code === -32601 || /method not found|unsupported/i.test(rawBaseMsg))
          ) {
            this.send({
              jsonrpc: "2.0",
              id: sess.promptId,
              method: "session/prompt",
              params: {
                sessionId: sess.sessionId,
                prompt: [{ type: "text", text: sess.prompt }],
              },
            });
            return;
          }
          if (sess.sessionId) {
            this.send({
              jsonrpc: "2.0",
              id: this.nextId++,
              method: "session/close",
              params: { sessionId: sess.sessionId },
            });
          }
          this.settleSessionFailure(
            sess,
            parsedErr.status,
            parsedErr.message,
            undefined,
            false,
            "session",
          );
        }
        return;
      }

      if (this.initWaiter && msg.id === this.initWaiter.id) {
        this.initialized = true;
        const w = this.initWaiter;
        this.initWaiter = null;
        w.resolve();
        return;
      }

      if (!sess || sess.settled) return;

      if (msg.id === sess.sessionNewId) {
        const res = (msg.result ?? {}) as { sessionId?: unknown; session_id?: unknown };
        const sessionId =
          typeof res.sessionId === "string"
            ? res.sessionId
            : typeof res.session_id === "string"
              ? res.session_id
              : "";
        if (!sessionId) {
          this.settleSessionFailure(sess, 500, "ACP session/new returned missing sessionId");
          return;
        }
        sess.sessionId = sessionId;
        if (!sess.modelId || sess.modelId === "default") {
          this.send({
            jsonrpc: "2.0",
            id: sess.promptId,
            method: "session/prompt",
            params: {
              sessionId,
              prompt: [{ type: "text", text: sess.prompt }],
            },
          });
        } else {
          this.send({
            jsonrpc: "2.0",
            id: sess.setModelId,
            method: "session/set_model",
            params: { sessionId, modelId: sess.modelId },
          });
        }
      } else if (msg.id === sess.setModelId) {
        this.send({
          jsonrpc: "2.0",
          id: sess.promptId,
          method: "session/prompt",
          params: {
            sessionId: sess.sessionId,
            prompt: [{ type: "text", text: sess.prompt }],
          },
        });
      } else if (msg.id === sess.promptId) {
        const res = (msg.result ?? {}) as {
          stopReason?: unknown;
          stop_reason?: unknown;
          usage?: Record<string, unknown>;
        };
        const u = res.usage ?? {};
        const promptTokens =
          Number(u.inputTokens ?? u.input_tokens ?? 0) || sess.metaPromptTokens;
        const thinkingTokens =
          Number(u.thoughtTokens ?? u.thought_tokens ?? 0) || sess.metaThinkingTokens;
        const totalOut = Number(u.outputTokens ?? u.output_tokens ?? 0);
        // ACP usage.outputTokens includes thoughtTokens; subtract to avoid double counting.
        const outputTokens =
          totalOut > 0 ? Math.max(0, totalOut - thinkingTokens) : sess.metaOutputTokens;
        const bannerErr = detectAcpBannerError(sess.text, outputTokens, thinkingTokens);
        const closeId = this.nextId++;
        sess.closeId = closeId;
        this.send({
          jsonrpc: "2.0",
          id: closeId,
          method: "session/close",
          params: { sessionId: sess.sessionId },
        });

        if (bannerErr) {
          this.settleSessionFailure(
            sess,
            bannerErr.status,
            bannerErr.message,
            bannerErr.retryAfterMs,
            false,
            "session",
          );
          return;
        }

        sess.promptDoneResult = {
          text: sess.text.trim(),
          thinkingText: sess.thinkingText.trim(),
          stopReason: String(res.stopReason ?? res.stop_reason ?? "end_turn"),
          latencyMs: Number((performance.now() - sess.t0).toFixed(2)),
          promptTokens,
          outputTokens,
          thinkingTokens,
        };
        sess.closeTimer = setTimeout(() => {
          if (sess.promptDoneResult) {
            this.settleSessionSuccess(sess, sess.promptDoneResult);
          }
        }, 500);
        sess.closeTimer.unref();
      } else if (sess.closeId !== undefined && msg.id === sess.closeId && sess.promptDoneResult) {
        this.settleSessionSuccess(sess, sess.promptDoneResult);
      }
    });

    const initId = this.nextId++;
    await new Promise<void>((resolve, reject) => {
      const initTimer = setTimeout(() => {
        if (this.initWaiter) {
          this.initWaiter = null;
          this.shutdown();
          reject(new AcpError(504, `ACP initialize timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      this.initWaiter = {
        id: initId,
        resolve: () => {
          clearTimeout(initTimer);
          resolve();
        },
        reject: (err) => {
          clearTimeout(initTimer);
          reject(err);
        },
      };
      this.send({
        jsonrpc: "2.0",
        id: initId,
        method: "initialize",
        params: {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "decision-router", version: "1" },
        },
      });
    });
  }

  async runSession(opts: {
    modelId: string;
    prompt: string;
    timeoutMs: number;
    onTextDelta?: (text: string) => void;
    onThoughtDelta?: (thinking: string) => void;
  }): Promise<AcpRunResult> {
    if (this.activeSession) {
      throw new AcpError(503, `ACP profile ${this.cfg.profile} is already busy`);
    }

    const t0 = performance.now();
    await this.ensureReady(Math.min(Math.max(opts.timeoutMs, 30_000), 45_000));

    const sessionNewId = this.nextId++;
    const setModelId = this.nextId++;
    const promptId = this.nextId++;
    const isQwenPaw = isQwenPawCommand(
      this.cfg.commandOverride ?? this.cfg.profile,
      this.cfg.extraEnv,
    );

    return await new Promise<AcpRunResult>((resolve, reject) => {
      const timeoutTimer = setTimeout(() => {
        if (this.activeSession) {
          this.settleSessionFailure(
            this.activeSession,
            504,
            `ACP prompt timed out after ${opts.timeoutMs}ms`,
            undefined,
            true,
            "process",
          );
        }
      }, opts.timeoutMs);

      const sess: ActiveWorkerSession = {
        modelId: opts.modelId,
        prompt: opts.prompt,
        cwd: this.cfg.cwd,
        dangerouslySkipPermissions: Boolean(this.cfg.dangerouslySkipPermissions),
        sessionNewId,
        setModelId,
        promptId,
        sessionId: "",
        text: "",
        thinkingText: "",
        lastErrorText: "",
        metaPromptTokens: 0,
        metaOutputTokens: 0,
        metaThinkingTokens: 0,
        t0,
        onTextDelta: opts.onTextDelta,
        onThoughtDelta: opts.onThoughtDelta,
        timeoutTimer,
        resolve,
        reject,
        settled: false,
      };
      this.activeSession = sess;

      this.send({
        jsonrpc: "2.0",
        id: sessionNewId,
        method: "session/new",
        params: {
          cwd: this.cfg.cwd,
          mcpServers: [],
          ...(isQwenPaw ? { _meta: { "qwenpaw.ephemeral": true } } : {}),
        },
      });
    });
  }

  shutdown(): void {
    this.clearIdleTimer();
    this.dead = true;
    this.initialized = false;
    if (this.rl) {
      try {
        this.rl.close();
      } catch {
        // ignore
      }
      this.rl = null;
    }
    if (this.child) {
      try {
        this.child.stdin?.end();
      } catch {
        // ignore
      }
      killProcessTree(this.child.pid);
      this.child = null;
    }
  }
}

function isRetryableAcpFailure(status: number, retryAfterMs?: number): boolean {
  if (!isRetryableStatus(status)) return false;
  if (status === 429 && retryAfterMs !== undefined && retryAfterMs > 15_000) {
    return false;
  }
  return true;
}

interface ProfilePoolState {
  provider: string;
  profile: string;
  busy: boolean;
  cooldownUntilMs: number | null;
  consecutiveErrors: number;
  quarantined: boolean;
  lastError?: string;
  worker?: WarmAcpWorker;
}

export class AcpAdapter implements UpstreamAdapter {
  private readonly rrIndex = new Map<string, number>();
  private readonly profileStates = new Map<string, ProfilePoolState>();
  private readonly releaseWaiters: Array<() => void> = [];
  private readonly idleTimeoutMs: number;
  private readonly maxBusyWaitMs: number;

  constructor(opts?: AcpAdapterOptions) {
    this.idleTimeoutMs = opts?.idleTimeoutMs ?? 120_000;
    this.maxBusyWaitMs = opts?.maxBusyWaitMs ?? 30_000;
  }

  private getProfileState(providerName: string, profile: string): ProfilePoolState {
    const key = `${providerName}::${profile}`;
    let st = this.profileStates.get(key);
    if (!st) {
      st = {
        provider: providerName,
        profile,
        busy: false,
        cooldownUntilMs: null,
        consecutiveErrors: 0,
        quarantined: false,
      };
      this.profileStates.set(key, st);
    }
    if (st.cooldownUntilMs !== null && !st.quarantined && Date.now() >= st.cooldownUntilMs) {
      st.cooldownUntilMs = null;
    }
    return st;
  }

  private getProfilesForProvider(providerConfig: ProviderConfig): string[] {
    if (providerConfig.acpProfiles && providerConfig.acpProfiles.length > 0) {
      return providerConfig.acpProfiles;
    }
    if (providerConfig.acpCommand && providerConfig.acpCommand.trim()) {
      return [providerConfig.acpCommand.trim()];
    }
    return ["agy"];
  }

  private releaseProfile(st: ProfilePoolState): void {
    st.busy = false;
    const waiters = this.releaseWaiters.splice(0);
    for (const fn of waiters) fn();
  }

  private markProfileSuccess(st: ProfilePoolState): void {
    st.consecutiveErrors = 0;
    st.cooldownUntilMs = null;
    st.lastError = undefined;
  }

  private markProfileFailure(
    st: ProfilePoolState,
    status: number,
    message: string,
    retryAfterMs?: number,
  ): void {
    st.consecutiveErrors += 1;
    st.lastError = message.slice(0, 200);
    if (status === 401 || status === 403) {
      st.quarantined = true;
      st.cooldownUntilMs = Date.now() + 365 * 86_400_000;
      st.worker?.shutdown();
      return;
    }
    if (status === 429) {
      const delayMs =
        retryAfterMs && retryAfterMs > 0
          ? Math.max(60_000, Math.min(retryAfterMs, 12 * 3_600_000))
          : 60_000;
      st.cooldownUntilMs = Date.now() + delayMs;
      return;
    }
    const expMs = Math.min(
      120_000,
      15_000 * Math.pow(2, Math.min(st.consecutiveErrors - 1, 3)),
    );
    st.cooldownUntilMs = Date.now() + expMs;
  }

  resetProviderState(providerName?: string): void {
    for (const st of this.profileStates.values()) {
      if (providerName && st.provider !== providerName) continue;
      if (st.busy) continue;
      st.cooldownUntilMs = null;
      st.consecutiveErrors = 0;
      st.quarantined = false;
      st.lastError = undefined;
      if (st.worker) {
        st.worker.shutdown();
        st.worker = undefined;
      }
    }
  }

  /**
   * Clears short transient cooldowns (not 401/403 quarantines or >2m quota lockouts)
   * without shutting down warm healthy workers.
   */
  clearTransientCooldowns(providerName?: string): void {
    const nowMs = Date.now();
    for (const st of this.profileStates.values()) {
      if (providerName && st.provider !== providerName) continue;
      if (st.busy || st.quarantined) continue;
      if (st.cooldownUntilMs !== null && st.cooldownUntilMs - nowMs <= 120_000) {
        st.cooldownUntilMs = null;
      }
    }
  }

  private describeUnavailableProfiles(
    providerName: string,
    profiles: string[],
    attempted: Set<string>,
  ): string {
    const nowMs = Date.now();
    const details = profiles.map((p) => {
      const st = this.getProfileState(providerName, p);
      if (st.quarantined) {
        return `${p}: quarantined (auth error${st.lastError ? `: ${st.lastError}` : ""})`;
      }
      if (st.cooldownUntilMs !== null && st.cooldownUntilMs > nowMs) {
        const waitSec = Math.ceil((st.cooldownUntilMs - nowMs) / 1000);
        return `${p}: cooldown ${waitSec}s${st.lastError ? ` (lastError: ${st.lastError})` : ""}`;
      }
      if (st.busy) {
        return `${p}: busy`;
      }
      if (attempted.has(p)) {
        return `${p}: failed${st.lastError ? ` (${st.lastError})` : ""}`;
      }
      return `${p}: unavailable${st.lastError ? ` (${st.lastError})` : ""}`;
    });
    return `All ACP profiles unavailable for "${providerName}" (${details.join("; ")})`;
  }

  private async acquireProfile(
    providerName: string,
    providerConfig: ProviderConfig,
    attempted: Set<string>,
    timeoutMs: number,
  ): Promise<{ state: ProfilePoolState | null; allQuarantined: boolean }> {
    const profiles = this.getProfilesForProvider(providerConfig);
    const anyRecentError = profiles.some((p) => {
      const st = this.profileStates.get(`${providerName}::${p}`);
      return Boolean(st && st.consecutiveErrors > 0);
    });
    const singleBusyWaitCap = Math.min(timeoutMs, Math.max(this.maxBusyWaitMs, 60_000));
    const waitCapMs =
      profiles.length > 1 && anyRecentError
        ? Math.min(timeoutMs, this.maxBusyWaitMs, 10_000)
        : profiles.length === 1
          ? singleBusyWaitCap
          : Math.min(timeoutMs, this.maxBusyWaitMs);
    const deadline = Date.now() + waitCapMs;

    while (true) {
      const nowMs = Date.now();
      const states = profiles
        .filter((p) => !attempted.has(p))
        .map((p) => this.getProfileState(providerName, p));

      const allQuarantined =
        states.length > 0 && states.every((s) => s.quarantined);
      const nonCooled = states.filter(
        (s) => !s.quarantined && (s.cooldownUntilMs === null || s.cooldownUntilMs <= nowMs),
      );
      if (nonCooled.length === 0) {
        return { state: null, allQuarantined };
      }

      const startIdx = this.rrIndex.get(providerName) ?? 0;
      for (let offset = 0; offset < profiles.length; offset++) {
        const idx = (startIdx + offset) % profiles.length;
        const candidateName = profiles[idx];
        if (attempted.has(candidateName)) continue;
        const st = this.getProfileState(providerName, candidateName);
        if (
          !st.quarantined &&
          !st.busy &&
          (st.cooldownUntilMs === null || st.cooldownUntilMs <= nowMs)
        ) {
          st.busy = true;
          this.rrIndex.set(providerName, (idx + 1) % profiles.length);
          return { state: st, allQuarantined: false };
        }
      }

      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        return { state: null, allQuarantined: false };
      }

      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          const i = this.releaseWaiters.indexOf(wake);
          if (i !== -1) this.releaseWaiters.splice(i, 1);
          resolve();
        }, Math.min(remainingMs, 1000));
        const wake = () => {
          clearTimeout(timer);
          resolve();
        };
        this.releaseWaiters.push(wake);
      });
    }
  }

  private async runWithWorker(
    st: ProfilePoolState,
    providerConfig: ProviderConfig,
    opts: {
      modelId: string;
      prompt: string;
      timeoutMs: number;
      onTextDelta?: (text: string) => void;
      onThoughtDelta?: (thinking: string) => void;
    },
  ): Promise<AcpRunResult> {
    const cwd = providerConfig.acpCwd ?? DEFAULT_ACP_SANDBOX_DIR;
    const commandOverride =
      providerConfig.acpProfiles.length === 0 && providerConfig.acpCommand?.trim()
        ? providerConfig.acpCommand.trim()
        : undefined;
    const spawnCfg = {
      cwd,
      binDir: providerConfig.acpBinDir,
      dangerouslySkipPermissions: providerConfig.acpDangerouslySkipPermissions,
      commandOverride,
      argsOverride: providerConfig.acpArgs,
      pythonBootstrap: providerConfig.acpPythonBootstrap,
      extraEnv: providerConfig.acpEnv,
    };
    if (!st.worker || !st.worker.matchesConfig(spawnCfg)) {
      st.worker?.shutdown();
      st.worker = new WarmAcpWorker({
        profile: st.profile,
        ...spawnCfg,
        idleTimeoutMs: this.idleTimeoutMs,
      });
    }
    return await st.worker.runSession(opts);
  }

  getProfileStatus(): AcpProfileStatus[] {
    const nowMs = Date.now();
    return [...this.profileStates.values()]
      .map((st) => {
        const cooldown =
          st.cooldownUntilMs !== null && !st.quarantined && nowMs >= st.cooldownUntilMs
            ? null
            : st.cooldownUntilMs;
        if (cooldown === null && !st.quarantined) {
          st.cooldownUntilMs = null;
        }
        return {
          provider: st.provider,
          profile: st.profile,
          busy: st.busy,
          warmPid: st.worker?.pid ?? null,
          cooldownUntilMs: cooldown,
          consecutiveErrors: st.consecutiveErrors,
          quarantined: st.quarantined,
          ...(st.lastError ? { lastError: st.lastError } : {}),
        };
      })
      .sort((a, b) =>
        `${a.provider}::${a.profile}`.localeCompare(`${b.provider}::${b.profile}`),
      );
  }

  shutdown(): void {
    for (const st of this.profileStates.values()) {
      st.worker?.shutdown();
      st.busy = false;
    }
    this.profileStates.clear();
    const waiters = this.releaseWaiters.splice(0);
    for (const fn of waiters) fn();
  }

  async send(
    req: CanonicalRequest,
    providerName: string,
    providerConfig: ProviderConfig,
    model: string,
  ): Promise<UpstreamResult> {
    const profiles = this.getProfilesForProvider(providerConfig);
    const useThinkingSuffix =
      providerConfig.acpThinkingSuffix ?? !providerConfig.acpCommand;
    const modelId = resolveAcpModelId(
      model,
      req.thinkingLevel,
      useThinkingSuffix,
    );
    const prompt = formatCanonicalRequestAsAcpPrompt(req, {
      noTools: !providerConfig.acpDangerouslySkipPermissions,
    });
    const timeoutMs = providerConfig.timeoutMs || 300_000;

    if (!req.stream) {
      const attempted = new Set<string>();
      const attemptErrors: string[] = [];
      let lastStatus = 503;
      let lastMessage = "All ACP profiles unavailable";
      const maxRetries = Math.max(0, providerConfig.maxRetries ?? 2);
      const baseDelayMs = providerConfig.retryBaseDelayMs ?? 500;
      const totalBudgetMs = Math.max(200, timeoutMs);
      const startedAtMs = Date.now();
      let retryCount = 0;

      while (true) {
        const acq = await this.acquireProfile(
          providerName,
          providerConfig,
          attempted,
          timeoutMs,
        );
        if (!acq.state) {
          if (acq.allQuarantined && lastStatus === 503) lastStatus = 401;
          if (attemptErrors.length === 0) {
            lastMessage = this.describeUnavailableProfiles(providerName, profiles, attempted);
          }
          break;
        }

        const st = acq.state;
        attempted.add(st.profile);
        let retryDelayMs: number | null = null;
        try {
          const res = await this.runWithWorker(st, providerConfig, {
            modelId,
            prompt,
            timeoutMs: Math.max(200, totalBudgetMs - (Date.now() - startedAtMs)),
          });
          this.markProfileSuccess(st);
          return {
            kind: "response",
            response: buildCanonicalResponseFromAcp(res, req, model),
          };
        } catch (err) {
          const status = err instanceof AcpError ? err.status : 500;
          const retryAfterMs = err instanceof AcpError ? err.retryAfterMs : undefined;
          const scope = err instanceof AcpError ? err.scope : "process";
          const isMultiModelCommand = Boolean(
            providerConfig.acpCommand && providerConfig.acpProfiles.length === 0,
          );
          const message = err instanceof Error ? err.message : String(err);

          const canRetryInPlace =
            retryCount < maxRetries &&
            isRetryableAcpFailure(status, retryAfterMs) &&
            (profiles.length === 1 || (isMultiModelCommand && scope === "session"));
          if (canRetryInPlace) {
            const delayMs = computeRetryDelayMs({
              attempt: retryCount,
              baseDelayMs,
              retryAfterMs,
              remainingBudgetMs: totalBudgetMs - (Date.now() - startedAtMs),
            });
            if (delayMs !== null) {
              retryDelayMs = delayMs;
              lastStatus = status;
              lastMessage = message;
              retryCount += 1;
            }
          }

          if (retryDelayMs === null) {
            if (isMultiModelCommand && scope === "session") {
              throw new UpstreamError({
                status,
                retryable: isRetryableStatus(status),
                provider: providerName,
                model,
                message: `[${st.profile}] (${status}) ${message}`,
                ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
              });
            }

            this.markProfileFailure(st, status, message, retryAfterMs);
            lastStatus = status;
            lastMessage = message;
            attemptErrors.push(`[${st.profile}] (${status}) ${message}`);
            const canFailover =
              isRetryableStatus(status) || status === 401 || status === 403;
            if (!canFailover) {
              throw new UpstreamError({
                status,
                retryable: false,
                provider: providerName,
                model,
                message:
                  attemptErrors.length > 1
                    ? `All ACP profiles failed for "${providerName}": ${attemptErrors.join(" | ")}`
                    : attemptErrors[0],
                ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
              });
            }
          }
        } finally {
          this.releaseProfile(st);
        }

        if (retryDelayMs !== null) {
          attempted.delete(st.profile);
          await sleepAbortable(retryDelayMs);
          continue;
        }
        if (attempted.size >= profiles.length) {
          break;
        }
      }

      const finalMessage =
        attemptErrors.length > 1
          ? `All ACP profiles failed for "${providerName}": ${attemptErrors.join(" | ")}`
          : attemptErrors.length === 1
            ? attemptErrors[0]
            : lastMessage;

      throw new UpstreamError({
        status: lastStatus,
        retryable: isRetryableStatus(lastStatus),
        provider: providerName,
        model,
        message: finalMessage,
      });
    }

    const attempted = new Set<string>();
    const firstAcq = await this.acquireProfile(
      providerName,
      providerConfig,
      attempted,
      timeoutMs,
    );
    if (!firstAcq.state) {
      const status = firstAcq.allQuarantined ? 401 : 503;
      const detail = this.describeUnavailableProfiles(providerName, profiles, attempted);
      throw new UpstreamError({
        status,
        retryable: isRetryableStatus(status),
        provider: providerName,
        model,
        message: firstAcq.allQuarantined
          ? `All ACP profiles quarantined — ${detail}`
          : `All ACP profiles busy or in cooldown — ${detail}`,
      });
    }

    return {
      kind: "stream",
      stream: this.streamAcpWithFailover(
        firstAcq.state,
        attempted,
        providerName,
        providerConfig,
        req,
        model,
        modelId,
        prompt,
        timeoutMs,
      ),
    };
  }

  private async *streamAcpWithFailover(
    initialState: ProfilePoolState,
    attempted: Set<string>,
    providerName: string,
    providerConfig: ProviderConfig,
    req: CanonicalRequest,
    model: string,
    modelId: string,
    prompt: string,
    timeoutMs: number,
  ): AsyncIterable<CanonicalStreamEvent> {
    const profiles = this.getProfilesForProvider(providerConfig);
    const hasTools = Boolean(req.tools && req.tools.length > 0);
    const queue: CanonicalStreamEvent[] = [];
    let notify: (() => void) | null = null;
    let done = false;

    const push = (ev: CanonicalStreamEvent) => {
      queue.push(ev);
      if (notify) {
        const fn = notify;
        notify = null;
        fn();
      }
    };

    const runLoop = async () => {
      let currentState: ProfilePoolState | null = initialState;
      const attemptErrors: string[] = [];
      const maxRetries = Math.max(0, providerConfig.maxRetries ?? 2);
      const baseDelayMs = providerConfig.retryBaseDelayMs ?? 500;
      const totalBudgetMs = Math.max(200, timeoutMs);
      const startedAtMs = Date.now();
      let retryCount = 0;

      while (true) {
        if (!currentState) {
          if (attempted.size >= profiles.length) break;
          const nextAcq = await this.acquireProfile(
            providerName,
            providerConfig,
            attempted,
            timeoutMs,
          );
          if (!nextAcq.state) break;
          currentState = nextAcq.state;
        }

        const st = currentState;
        currentState = null;
        attempted.add(st.profile);

        let started = false;
        let emittedAnyChunk = false;
        let bufferedBannerCandidate = "";
        let retryDelayMs: number | null = null;

        const ensureStarted = () => {
          if (!started) {
            started = true;
            push({ type: "message_start", id: `acp_${Date.now()}`, model });
          }
        };

        const flushBufferedText = () => {
          if (bufferedBannerCandidate) {
            ensureStarted();
            emittedAnyChunk = true;
            push({ type: "text_delta", text: bufferedBannerCandidate });
            bufferedBannerCandidate = "";
          }
        };

        try {
          const res = await this.runWithWorker(st, providerConfig, {
            modelId,
            prompt,
            timeoutMs: Math.max(200, totalBudgetMs - (Date.now() - startedAtMs)),
            onThoughtDelta: (thinking) => {
              ensureStarted();
              emittedAnyChunk = true;
              push({ type: "thinking_delta", thinking, provider: "acp" });
            },
            onTextDelta: hasTools
              ? undefined
              : (text) => {
                  if (!emittedAnyChunk) {
                    const combined = bufferedBannerCandidate + text;
                    if (
                      combined.length < 400 &&
                      /^\s*(?:⚠|$)/.test(combined)
                    ) {
                      bufferedBannerCandidate = combined;
                      return;
                    }
                    bufferedBannerCandidate = "";
                    ensureStarted();
                    emittedAnyChunk = true;
                    push({ type: "text_delta", text: combined });
                    return;
                  }
                  ensureStarted();
                  emittedAnyChunk = true;
                  push({ type: "text_delta", text });
                },
          });

          this.markProfileSuccess(st);
          flushBufferedText();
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
          return;
        } catch (err) {
          const status = err instanceof AcpError ? err.status : 500;
          const retryAfterMs = err instanceof AcpError ? err.retryAfterMs : undefined;
          const scope = err instanceof AcpError ? err.scope : "process";
          const isMultiModelCommand = Boolean(
            providerConfig.acpCommand && providerConfig.acpProfiles.length === 0,
          );
          const message = err instanceof Error ? err.message : String(err);

          const canRetryInPlace =
            !emittedAnyChunk &&
            retryCount < maxRetries &&
            isRetryableAcpFailure(status, retryAfterMs) &&
            (profiles.length === 1 || (isMultiModelCommand && scope === "session"));
          if (canRetryInPlace) {
            const delayMs = computeRetryDelayMs({
              attempt: retryCount,
              baseDelayMs,
              retryAfterMs,
              remainingBudgetMs: totalBudgetMs - (Date.now() - startedAtMs),
            });
            if (delayMs !== null) {
              retryDelayMs = delayMs;
              retryCount += 1;
            }
          }

          if (retryDelayMs === null) {
            attemptErrors.push(`[${st.profile}] (${status}) ${message}`);
            if (!(isMultiModelCommand && scope === "session")) {
              this.markProfileFailure(st, status, message, retryAfterMs);
            }

            const canFailover =
              !emittedAnyChunk &&
              (isRetryableStatus(status) || status === 401 || status === 403);
            if (!canFailover || (isMultiModelCommand && scope === "session")) {
              push({ type: "error", message });
              return;
            }
          }
        } finally {
          this.releaseProfile(st);
        }

        if (retryDelayMs !== null) {
          attempted.delete(st.profile);
          await sleepAbortable(retryDelayMs);
          continue;
        }
        if (attempted.size >= profiles.length) {
          break;
        }
      }

      const finalMsg =
        attemptErrors.length > 1
          ? `All ACP profiles failed for "${providerName}": ${attemptErrors.join(" | ")}`
          : attemptErrors.length === 1
            ? attemptErrors[0]
            : this.describeUnavailableProfiles(providerName, profiles, attempted);
      push({ type: "error", message: finalMsg });
    };

    void runLoop().finally(() => {
      done = true;
      if (notify) {
        const fn = notify;
        notify = null;
        fn();
      }
    });

    while (!done || queue.length > 0) {
      if (queue.length > 0) {
        yield queue.shift()!;
      } else {
        await new Promise<void>((r) => {
          notify = r;
        });
      }
    }
  }
}
