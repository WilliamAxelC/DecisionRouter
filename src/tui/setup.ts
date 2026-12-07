import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { config as loadDotenv } from "dotenv";
import YAML from "yaml";
import { loadConfig } from "../config/loader.js";
import { RouterConfigSchema, type RouterConfig } from "../config/schema.js";
import {
  extractAcpModelsFromSessionResult,
  killProcessTree,
  resolveAcpBinary,
  spawnAcpProcess,
} from "../providers/acp-adapter.js";
import {
  AutoCalibrator,
  formatCandidateKey,
} from "../router/auto-calibrator.js";
import type { CandidateRef, ThinkingLevel } from "../types/ir.js";

export type SetupPreset =
  | "hybrid-3tier"
  | "local-cloud"
  | "multi-api"
  | "acp-3tier"
  | "gemini-free"
  | "custom";

export type ClassifierSetupMode =
  | "gemini-decisions"
  | "gemini-flash"
  | "heuristic-only";

export interface CatalogModelSpec {
  id: string;
  tierHint: "low" | "medium" | "high" | "coding";
  contextWindow?: number;
  supportsVision?: boolean;
  supportsTools?: boolean;
  inputPer1M?: number;
  cachedInputPer1M?: number;
  outputPer1M?: number;
}

export interface ProviderCatalogEntry {
  id: string;
  label: string;
  type: "openai" | "anthropic" | "gemini" | "acp";
  baseUrl: string;
  envKeyName?: string;
  needsApiKey: boolean;
  defaultHeaders?: Record<string, string>;
  authHeader?: string;
  authPrefix?: string;
  queryParams?: Record<string, string>;
  defaultModels: CatalogModelSpec[];
}

export const PROVIDER_CATALOG: ProviderCatalogEntry[] = [
  {
    id: "gemini",
    label: "Google AI Studio (Gemini Free / Paid API)",
    type: "gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    envKeyName: "GEMINI_API_KEY",
    needsApiKey: true,
    defaultModels: [
      { id: "gemini-3.5-flash-lite", tierHint: "low", contextWindow: 1_048_576, supportsVision: true, inputPer1M: 0.1, cachedInputPer1M: 0.025, outputPer1M: 0.4 },
      { id: "gemini-3-flash-preview", tierHint: "medium", contextWindow: 1_048_576, supportsVision: true, inputPer1M: 0.3, cachedInputPer1M: 0.075, outputPer1M: 2.5 },
      { id: "gemma-4-26b-a4b-it", tierHint: "medium", contextWindow: 262_144, supportsVision: true, inputPer1M: 0.1, cachedInputPer1M: 0.025, outputPer1M: 0.3 },
      { id: "gemini-3.8-flash", tierHint: "medium", contextWindow: 1_048_576, supportsVision: true, inputPer1M: 0.3, cachedInputPer1M: 0.075, outputPer1M: 2.5 },
      { id: "gemini-4-hydrogen", tierHint: "high", contextWindow: 1_048_576, supportsVision: true, inputPer1M: 3.0, cachedInputPer1M: 0.75, outputPer1M: 15.0 },
      { id: "gemini-4-neon", tierHint: "high", contextWindow: 1_048_576, supportsVision: true, inputPer1M: 10.0, cachedInputPer1M: 2.5, outputPer1M: 40.0 },
    ],
  },
  {
    id: "acp",
    label: "Antigravity ACP Local Sessions (agy..agy5)",
    type: "acp",
    baseUrl: "",
    needsApiKey: false,
    defaultModels: [
      { id: "gemini-4-hydrogen", tierHint: "medium", contextWindow: 1_048_576, supportsVision: true, inputPer1M: 3.0, cachedInputPer1M: 0.75, outputPer1M: 15.0 },
      { id: "gemini-4-neon", tierHint: "high", contextWindow: 1_048_576, supportsVision: true, inputPer1M: 10.0, cachedInputPer1M: 2.5, outputPer1M: 40.0 },
      { id: "claude-opus-5-5", tierHint: "coding", contextWindow: 200_000, supportsVision: true, inputPer1M: 15.0, cachedInputPer1M: 1.5, outputPer1M: 75.0 },
      { id: "claude-sonnet-5-5", tierHint: "coding", contextWindow: 200_000, supportsVision: true, inputPer1M: 3.0, cachedInputPer1M: 0.3, outputPer1M: 15.0 },
    ],
  },
  {
    id: "ollama",
    label: "Ollama (Local OpenAI-Compatible Server)",
    type: "openai",
    baseUrl: "http://127.0.0.1:11434/v1",
    needsApiKey: false,
    defaultModels: [
      { id: "qwen3.5:9b", tierHint: "low", contextWindow: 131_072, inputPer1M: 0, cachedInputPer1M: 0, outputPer1M: 0 },
      { id: "qwen3:8b", tierHint: "low", contextWindow: 131_072, inputPer1M: 0, cachedInputPer1M: 0, outputPer1M: 0 },
      { id: "qwen3-coder:30b", tierHint: "coding", contextWindow: 131_072, inputPer1M: 0, cachedInputPer1M: 0, outputPer1M: 0 },
    ],
  },
  {
    id: "lmstudio",
    label: "LM Studio / Local OpenAI Server (localhost:1234)",
    type: "openai",
    baseUrl: "http://127.0.0.1:1234/v1",
    needsApiKey: false,
    defaultModels: [
      { id: "qwen3.5-9b", tierHint: "low", contextWindow: 131_072, inputPer1M: 0, cachedInputPer1M: 0, outputPer1M: 0 },
      { id: "qwen2.5-coder-14b", tierHint: "coding", contextWindow: 131_072, inputPer1M: 0, cachedInputPer1M: 0, outputPer1M: 0 },
    ],
  },
  {
    id: "huawei-ascend",
    label: "Huawei Ascend API (models.ascend.huawei.com)",
    type: "openai",
    baseUrl: "http://models.ascend.huawei.com/v1",
    envKeyName: "HUAWEI_ASCEND_API_KEY",
    needsApiKey: true,
    defaultModels: [
      { id: "qwen4-35b-a3b", tierHint: "low", contextWindow: 131_072, inputPer1M: 0, cachedInputPer1M: 0, outputPer1M: 0 },
      { id: "qwen3.8-flash-next", tierHint: "medium", contextWindow: 131_072, inputPer1M: 0, cachedInputPer1M: 0, outputPer1M: 0 },
      { id: "deepseek-v4.1-flash", tierHint: "high", contextWindow: 131_072, inputPer1M: 0, cachedInputPer1M: 0, outputPer1M: 0 },
      { id: "glm-5.3-flash", tierHint: "medium", contextWindow: 131_072, inputPer1M: 0, cachedInputPer1M: 0, outputPer1M: 0 },
    ],
  },
  {
    id: "deepseek",
    label: "DeepSeek API (V4 Flash / Chat / Reasoner)",
    type: "openai",
    baseUrl: "https://api.deepseek.com/v1",
    envKeyName: "DEEPSEEK_API_KEY",
    needsApiKey: true,
    defaultModels: [
      { id: "deepseek-v4-flash", tierHint: "high", contextWindow: 131_072, inputPer1M: 0.14, cachedInputPer1M: 0.035, outputPer1M: 0.5 },
      { id: "deepseek-chat", tierHint: "medium", contextWindow: 131_072, inputPer1M: 0.27, cachedInputPer1M: 0.07, outputPer1M: 1.1 },
      { id: "deepseek-reasoner", tierHint: "high", contextWindow: 131_072, inputPer1M: 0.55, cachedInputPer1M: 0.14, outputPer1M: 2.19 },
    ],
  },
  {
    id: "openrouter",
    label: "OpenRouter (Multi-Vendor Aggregator)",
    type: "openai",
    baseUrl: "https://openrouter.ai/api/v1",
    envKeyName: "OPENROUTER_API_KEY",
    needsApiKey: true,
    defaultHeaders: {
      "HTTP-Referer": "https://github.com/WilliamAxelC/DecisionRouter",
      "X-Title": "DecisionRouter",
    },
    defaultModels: [
      { id: "qwen/qwen-3.8", tierHint: "medium", contextWindow: 131_072, inputPer1M: 0.4, cachedInputPer1M: 0.1, outputPer1M: 1.2 },
      { id: "deepseek/deepseek-v4-flash", tierHint: "high", contextWindow: 131_072, inputPer1M: 0.14, cachedInputPer1M: 0.035, outputPer1M: 0.5 },
      { id: "anthropic/claude-sonnet-4-6", tierHint: "coding", contextWindow: 200_000, supportsVision: true, inputPer1M: 3.0, cachedInputPer1M: 0.3, outputPer1M: 15.0 },
    ],
  },
  {
    id: "openai",
    label: "OpenAI (GPT-4.1 / o4-mini / GPT-5)",
    type: "openai",
    baseUrl: "https://api.openai.com/v1",
    envKeyName: "OPENAI_API_KEY",
    needsApiKey: true,
    defaultModels: [
      { id: "gpt-4.1-mini", tierHint: "low", contextWindow: 1_047_576, supportsVision: true, inputPer1M: 0.4, cachedInputPer1M: 0.1, outputPer1M: 1.6 },
      { id: "gpt-4.1", tierHint: "medium", contextWindow: 1_047_576, supportsVision: true, inputPer1M: 2.0, cachedInputPer1M: 0.5, outputPer1M: 8.0 },
      { id: "o4-mini", tierHint: "high", contextWindow: 200_000, supportsVision: true, inputPer1M: 1.1, cachedInputPer1M: 0.275, outputPer1M: 4.4 },
    ],
  },
  {
    id: "anthropic",
    label: "Anthropic (Claude Haiku / Sonnet / Opus)",
    type: "anthropic",
    baseUrl: "https://api.anthropic.com/v1",
    envKeyName: "ANTHROPIC_API_KEY",
    needsApiKey: true,
    defaultModels: [
      { id: "claude-haiku-4-5", tierHint: "low", contextWindow: 200_000, supportsVision: true, inputPer1M: 1.0, cachedInputPer1M: 0.1, outputPer1M: 5.0 },
      { id: "claude-sonnet-4-6", tierHint: "coding", contextWindow: 200_000, supportsVision: true, inputPer1M: 3.0, cachedInputPer1M: 0.3, outputPer1M: 15.0 },
      { id: "claude-opus-4-6", tierHint: "high", contextWindow: 200_000, supportsVision: true, inputPer1M: 15.0, cachedInputPer1M: 1.5, outputPer1M: 75.0 },
    ],
  },
  {
    id: "groq",
    label: "Groq (Ultra-Fast Llama / Qwen Inference)",
    type: "openai",
    baseUrl: "https://api.groq.com/openai/v1",
    envKeyName: "GROQ_API_KEY",
    needsApiKey: true,
    defaultModels: [
      { id: "llama-3.1-8b-instant", tierHint: "low", contextWindow: 131_072, inputPer1M: 0.05, outputPer1M: 0.08 },
      { id: "qwen/qwen3-32b", tierHint: "medium", contextWindow: 131_072, inputPer1M: 0.29, outputPer1M: 0.59 },
      { id: "llama-3.3-70b-versatile", tierHint: "medium", contextWindow: 131_072, inputPer1M: 0.59, outputPer1M: 0.79 },
    ],
  },
  {
    id: "together",
    label: "Together AI (Open-Weight Hosting)",
    type: "openai",
    baseUrl: "https://api.together.xyz/v1",
    envKeyName: "TOGETHER_API_KEY",
    needsApiKey: true,
    defaultModels: [
      { id: "Qwen/Qwen3-32B", tierHint: "medium", contextWindow: 131_072, inputPer1M: 0.4, outputPer1M: 0.8 },
      { id: "deepseek-ai/DeepSeek-V3", tierHint: "high", contextWindow: 131_072, inputPer1M: 0.8, outputPer1M: 1.6 },
    ],
  },
  {
    id: "dashscope",
    label: "Alibaba DashScope (Qwen API)",
    type: "openai",
    baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
    envKeyName: "DASHSCOPE_API_KEY",
    needsApiKey: true,
    defaultModels: [
      { id: "qwen-turbo", tierHint: "low", contextWindow: 131_072, inputPer1M: 0.1, outputPer1M: 0.3 },
      { id: "qwen-3.8", tierHint: "medium", contextWindow: 131_072, inputPer1M: 0.4, outputPer1M: 1.2 },
      { id: "qwen-max", tierHint: "high", contextWindow: 131_072, inputPer1M: 1.6, outputPer1M: 6.4 },
    ],
  },
  {
    id: "xai",
    label: "xAI (Grok API)",
    type: "openai",
    baseUrl: "https://api.x.ai/v1",
    envKeyName: "XAI_API_KEY",
    needsApiKey: true,
    defaultModels: [
      { id: "grok-3-mini", tierHint: "medium", contextWindow: 131_072, inputPer1M: 0.3, outputPer1M: 0.5 },
      { id: "grok-3", tierHint: "high", contextWindow: 131_072, inputPer1M: 3.0, outputPer1M: 15.0 },
    ],
  },
  {
    id: "mistral",
    label: "Mistral AI (Small / Large / Codestral)",
    type: "openai",
    baseUrl: "https://api.mistral.ai/v1",
    envKeyName: "MISTRAL_API_KEY",
    needsApiKey: true,
    defaultModels: [
      { id: "mistral-small-latest", tierHint: "low", contextWindow: 128_000, inputPer1M: 0.1, outputPer1M: 0.3 },
      { id: "codestral-latest", tierHint: "coding", contextWindow: 256_000, inputPer1M: 0.3, outputPer1M: 0.9 },
      { id: "mistral-large-latest", tierHint: "high", contextWindow: 128_000, inputPer1M: 2.0, outputPer1M: 6.0 },
    ],
  },
  {
    id: "azure",
    label: "Azure OpenAI (api-key header + api-version query)",
    type: "openai",
    baseUrl: "https://YOUR-RESOURCE.openai.azure.com/openai/deployments/YOUR-DEPLOYMENT",
    envKeyName: "AZURE_OPENAI_API_KEY",
    needsApiKey: true,
    authHeader: "api-key",
    authPrefix: "",
    queryParams: { "api-version": "2024-10-21" },
    defaultModels: [
      { id: "gpt-4.1-mini", tierHint: "low", contextWindow: 1_047_576, supportsVision: true, inputPer1M: 0.4, outputPer1M: 1.6 },
      { id: "gpt-4.1", tierHint: "high", contextWindow: 1_047_576, supportsVision: true, inputPer1M: 2.0, outputPer1M: 8.0 },
    ],
  },
];

export interface DiscoveredEnvKeys {
  geminiKeyCount: number;
  geminiKeyNames: string[];
  hasAnthropic: boolean;
  hasOpenAI: boolean;
  providers: Record<string, { configured: boolean; keyNames: string[] }>;
}

export interface DiscoveredAcpProfile {
  profile: string;
  command: string;
  available: boolean;
}

export interface AcpModelEntry {
  modelId: string;
  name?: string;
}

export interface GeminiModelProbe {
  model: string;
  status: number | null;
  ok: boolean;
  latencyMs: number;
  detail?: string;
}

export interface EnvDiscoveryResult {
  envKeys: DiscoveredEnvKeys;
  acpProfiles: DiscoveredAcpProfile[];
  acpAvailableModels: AcpModelEntry[];
  geminiModelProbes: GeminiModelProbe[];
  ollamaModels: string[];
  lmStudioModels: string[];
}

export interface CustomProviderWizardSpec {
  id: string;
  type: "openai" | "anthropic" | "gemini";
  baseUrl: string;
  apiKeyEnvVar?: string;
  authHeader?: string;
  authPrefix?: string;
  queryParams?: Record<string, string>;
  headers?: Record<string, string>;
  models: string[];
}

export interface SetupWizardAnswers {
  preset: SetupPreset;
  acpProfiles: string[];
  defaultProfile: "auto" | "auto:quality" | "auto:balanced" | "auto:eco";
  autoCalibrate: boolean;
  cascadeVerifyEnabled: boolean;
  allowSelfAnswer: boolean;
  host: string;
  port: number;
  includeCodingSpecialist: boolean;
  codingSpecialistCandidate?: CandidateRef;
  customTiers?: {
    tier1: CandidateRef;
    tier2: CandidateRef;
    tier3: CandidateRef;
  };
  enabledProviders?: string[];
  customProviders?: CustomProviderWizardSpec[];
  tierLayout?: "3tier-a" | "3tier-b";
  classifierMode?: ClassifierSetupMode;
  authToken?: string;
  detectedProviders?: string[];
  geminiKeyNames?: string[];
  hasAnthropic?: boolean;
  hasOpenAI?: boolean;
}

export interface RunSetupTuiOptions {
  configPath?: string;
  nonInteractive?: boolean;
  preset?: SetupPreset;
  probeLive?: boolean;
  binDir?: string;
  homeDir?: string;
  env?: Record<string, string | undefined>;
}

export interface RunSetupTuiResult {
  cancelled: boolean;
  preset: SetupPreset;
  config?: RouterConfig;
  writtenPath?: string;
  backupPath?: string;
}

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  cyan: "\x1b[36m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  red: "\x1b[31m",
  magenta: "\x1b[35m",
  hideCursor: "\x1b[?25l",
  showCursor: "\x1b[?25h",
};

const DEFAULT_ACP_PROFILES = ["agy", "agy2", "agy3", "agy4", "agy5"];

function c(color: string, text: string): string {
  return process.stdout.isTTY ? `${color}${text}${ANSI.reset}` : text;
}

function detectEnvKeys(env: Record<string, string | undefined>): DiscoveredEnvKeys {
  const entries = Object.entries(env);
  const findByRegex = (re: RegExp): string[] =>
    entries
      .filter(([k, v]) => re.test(k) && Boolean(v?.trim()))
      .map(([k]) => k);

  const sortIndexedKeys = (keys: string[], baseUpper: string) =>
    [...keys].sort((a, b) => {
      if (a.toUpperCase() === baseUpper) return -1;
      if (b.toUpperCase() === baseUpper) return 1;
      return a.localeCompare(b, undefined, { numeric: true });
    });

  const providers: Record<string, { configured: boolean; keyNames: string[] }> =
    {};
  for (const entry of PROVIDER_CATALOG) {
    if (!entry.envKeyName) continue;
    const escaped = entry.envKeyName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const matched = sortIndexedKeys(
      findByRegex(new RegExp(`^${escaped}(?:_\\d+)?$`, "i")),
      entry.envKeyName.toUpperCase(),
    );
    providers[entry.id] = {
      configured: matched.length > 0,
      keyNames: matched,
    };
  }

  const geminiKeyNames = providers.gemini?.keyNames ?? [];
  return {
    geminiKeyCount: geminiKeyNames.length,
    geminiKeyNames,
    hasAnthropic: providers.anthropic?.configured ?? false,
    hasOpenAI: providers.openai?.configured ?? false,
    providers,
  };
}

async function probeLocalModels(
  url: string,
  extractIds: (json: unknown) => string[],
): Promise<string[]> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(800) });
    if (!res.ok) return [];
    const json = (await res.json()) as unknown;
    return extractIds(json).filter(Boolean);
  } catch {
    return [];
  }
}

async function probeAcpAvailableModels(
  firstProfile: DiscoveredAcpProfile,
  binDir?: string,
  homeDir?: string,
): Promise<AcpModelEntry[]> {
  const resolved = resolveAcpBinary(firstProfile.profile, binDir, homeDir);
  return await new Promise<AcpModelEntry[]>((resolve) => {
    let settled = false;
    const child = spawnAcpProcess(
      resolved.command,
      ["acp", "--include-default-customizations=false", "--disable-telemetry"],
      {
        cwd: os.tmpdir(),
        env: resolved.env,
      },
    );

    const finish = (models: AcpModelEntry[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      killProcessTree(child.pid);
      resolve(models);
    };

    const timer = setTimeout(() => finish([]), 5000);
    timer.unref();

    child.on("error", () => finish([]));

    let buf = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line) as {
            id?: number;
            result?: Record<string, unknown>;
          };
          if (msg.id === 1) {
            child.stdin.write(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 2,
                method: "session/new",
                params: { cwd: os.tmpdir(), mcpServers: [] },
              }) + "\n",
            );
          } else if (msg.id === 2) {
            finish(extractAcpModelsFromSessionResult(msg.result).models);
          }
        } catch {
          // ignore partial JSON lines
        }
      }
    });

    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "decision-router-setup", version: "1" },
        },
      }) + "\n",
    );
  });
}

async function probeGeminiModels(apiKey: string): Promise<GeminiModelProbe[]> {
  const baseUrl = "https://generativelanguage.googleapis.com/v1beta";
  const textModels = [
    "gemini-3.5-flash-lite",
    "gemini-3-flash-preview",
    "gemma-4-26b-a4b-it",
    "gemini-3.8-flash",
  ];

  const decisionProbe = (async (): Promise<GeminiModelProbe> => {
    const t0 = performance.now();
    try {
      const res = await fetch(`${baseUrl}/decisions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify({
          model: "models/gemini-decision-1",
          input: "Reply OK",
          questions: {
            ping: { type: "noul", instructions: "Is this a trivial healthcheck ping?" },
          },
        }),
        signal: AbortSignal.timeout(4000),
      });
      return {
        model: "gemini-decision-1",
        status: res.status,
        ok: res.ok,
        latencyMs: Math.round(performance.now() - t0),
      };
    } catch (err) {
      return {
        model: "gemini-decision-1",
        status: null,
        ok: false,
        latencyMs: Math.round(performance.now() - t0),
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  })();

  const textProbes = textModels.map(async (model): Promise<GeminiModelProbe> => {
    const t0 = performance.now();
    try {
      const res = await fetch(`${baseUrl}/models/${model}:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify({
          contents: [{ role: "user", parts: [{ text: "Reply OK" }] }],
          generationConfig: { maxOutputTokens: 8 },
        }),
        signal: AbortSignal.timeout(4000),
      });
      return {
        model,
        status: res.status,
        ok: res.ok,
        latencyMs: Math.round(performance.now() - t0),
      };
    } catch (err) {
      return {
        model,
        status: null,
        ok: false,
        latencyMs: Math.round(performance.now() - t0),
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  });

  return await Promise.all([decisionProbe, ...textProbes]);
}

/**
 * Discovers API keys (names only), local Antigravity ACP profiles, and optionally probes
 * live Gemini API + ACP model availability.
 */
export async function discoverEnvironment(opts?: {
  probeLive?: boolean;
  probeLocal?: boolean;
  binDir?: string;
  homeDir?: string;
  env?: Record<string, string | undefined>;
  acpProfilesToCheck?: string[];
}): Promise<EnvDiscoveryResult> {
  if (!opts?.env) {
    loadDotenv({ quiet: true } as Parameters<typeof loadDotenv>[0]);
  }
  const env = opts?.env ?? process.env;
  const envKeys = detectEnvKeys(env);

  const profilesToCheck = opts?.acpProfilesToCheck ?? DEFAULT_ACP_PROFILES;
  const acpProfiles: DiscoveredAcpProfile[] = profilesToCheck.map((profile) => {
    const resolved = resolveAcpBinary(profile, opts?.binDir, opts?.homeDir);
    const available =
      path.isAbsolute(resolved.command) && fs.existsSync(resolved.command);
    return {
      profile,
      command: resolved.command,
      available,
    };
  });

  const shouldProbeLive = opts?.probeLive !== false;
  const shouldProbeLocal = opts?.probeLocal ?? shouldProbeLive;
  let acpAvailableModels: AcpModelEntry[] = [];
  let geminiModelProbes: GeminiModelProbe[] = [];
  let ollamaModels: string[] = [];
  let lmStudioModels: string[] = [];

  if (shouldProbeLive || shouldProbeLocal) {
    const firstAvailableAcp = acpProfiles.find((p) => p.available);
    const firstGeminiKey =
      envKeys.geminiKeyNames.length > 0 ? env[envKeys.geminiKeyNames[0]] : undefined;

    const [acpModels, geminiProbes, ollamaFound, lmStudioFound] =
      await Promise.all([
        shouldProbeLive && firstAvailableAcp
          ? probeAcpAvailableModels(firstAvailableAcp, opts?.binDir, opts?.homeDir)
          : Promise.resolve([]),
        shouldProbeLive && firstGeminiKey
          ? probeGeminiModels(firstGeminiKey)
          : Promise.resolve([]),
        shouldProbeLocal
          ? probeLocalModels("http://127.0.0.1:11434/api/tags", (json) => {
              const list = (json as { models?: Array<{ name?: unknown }> })?.models;
              return Array.isArray(list) ? list.map((m) => String(m.name ?? "")) : [];
            })
          : Promise.resolve([]),
        shouldProbeLocal
          ? probeLocalModels("http://127.0.0.1:1234/v1/models", (json) => {
              const list = (json as { data?: Array<{ id?: unknown }> })?.data;
              return Array.isArray(list) ? list.map((m) => String(m.id ?? "")) : [];
            })
          : Promise.resolve([]),
      ]);
    acpAvailableModels = acpModels;
    geminiModelProbes = geminiProbes;
    ollamaModels = ollamaFound;
    lmStudioModels = lmStudioFound;
  }

  return {
    envKeys,
    acpProfiles,
    acpAvailableModels,
    geminiModelProbes,
    ollamaModels,
    lmStudioModels,
  };
}

function buildApiKeyPlaceholders(geminiKeyNames?: string[]): string[] {
  const names =
    geminiKeyNames && geminiKeyNames.length > 0
      ? geminiKeyNames
      : ["GEMINI_API_KEY", "GEMINI_API_KEY_2", "GEMINI_API_KEY_3", "GEMINI_API_KEY_4"];
  return names.map((name) => `\${${name}:-}`);
}

function catalogEntryToProviderConfig(
  entry: ProviderCatalogEntry,
  answers: SetupWizardAnswers,
): Record<string, unknown> {
  const acpProfiles =
    answers.acpProfiles.length > 0 ? answers.acpProfiles : ["agy"];
  const models: Record<string, Record<string, unknown>> = {};
  for (const m of entry.defaultModels) {
    models[m.id] = {
      contextWindow: m.contextWindow ?? 128_000,
      supportsVision: m.supportsVision ?? false,
      supportsTools: m.supportsTools ?? true,
      ...(m.inputPer1M !== undefined ? { inputPer1M: m.inputPer1M } : {}),
      ...(m.cachedInputPer1M !== undefined
        ? { cachedInputPer1M: m.cachedInputPer1M }
        : {}),
      ...(m.outputPer1M !== undefined ? { outputPer1M: m.outputPer1M } : {}),
    };
  }

  if (entry.type === "acp") {
    return {
      type: "acp",
      acpProfiles,
      timeoutMs: 300_000,
      acpDangerouslySkipPermissions: false,
      models,
    };
  }

  const keyPlaceholders =
    entry.id === "gemini"
      ? buildApiKeyPlaceholders(answers.geminiKeyNames)
      : entry.envKeyName
        ? [`\${${entry.envKeyName}:-}`]
        : [];

  return {
    type: entry.type,
    baseUrl: entry.baseUrl,
    ...(keyPlaceholders.length > 0 ? { apiKey: keyPlaceholders[0] } : {}),
    ...(entry.id === "gemini" ? { apiKeys: keyPlaceholders } : {}),
    ...(entry.authHeader ? { authHeader: entry.authHeader } : {}),
    ...(entry.authPrefix !== undefined ? { authPrefix: entry.authPrefix } : {}),
    ...(entry.queryParams ? { queryParams: entry.queryParams } : {}),
    ...(entry.defaultHeaders ? { headers: entry.defaultHeaders } : {}),
    timeoutMs: entry.id === "gemini" ? 90_000 : 60_000,
    models,
  };
}

function usesProvider(
  provider: string,
  answers: SetupWizardAnswers,
): boolean {
  if (answers.enabledProviders?.includes(provider)) {
    return true;
  }
  if (answers.preset === "hybrid-3tier") {
    return provider === "gemini" || provider === "acp";
  }
  if (answers.preset === "acp-3tier") {
    return provider === "acp";
  }
  if (answers.preset === "gemini-free") {
    return provider === "gemini";
  }
  if (answers.preset === "local-cloud") {
    return (
      provider === "ollama" ||
      provider === "openrouter" ||
      provider === "deepseek"
    );
  }
  if (answers.preset === "multi-api") {
    return Boolean(answers.detectedProviders?.includes(provider));
  }
  const cands = [
    answers.customTiers?.tier1,
    answers.customTiers?.tier2,
    answers.customTiers?.tier3,
    answers.includeCodingSpecialist ? answers.codingSpecialistCandidate : undefined,
  ].filter((x): x is CandidateRef => Boolean(x));
  return cands.some((cRef) => cRef.provider === provider);
}

/**
 * Builds a schema-validated `RouterConfig` and formatted YAML string from wizard answers.
 */
export function buildConfigFromWizardAnswers(answers: SetupWizardAnswers): {
  config: RouterConfig;
  yaml: string;
} {
  const keyPlaceholders = buildApiKeyPlaceholders(answers.geminiKeyNames);
  const providers: Record<string, Record<string, unknown>> = {};

  if (answers.preset !== "acp-3tier") {
    const geminiEntry = PROVIDER_CATALOG.find((e) => e.id === "gemini")!;
    if (
      answers.preset === "hybrid-3tier" ||
      answers.preset === "gemini-free" ||
      usesProvider("gemini", answers) ||
      !answers.enabledProviders
    ) {
      providers.gemini = catalogEntryToProviderConfig(geminiEntry, answers);
    }
  }

  for (const entry of PROVIDER_CATALOG) {
    if (entry.id === "gemini") continue;
    const legacySelected =
      (entry.id === "anthropic" && Boolean(answers.hasAnthropic)) ||
      (entry.id === "openai" && Boolean(answers.hasOpenAI));
    if (usesProvider(entry.id, answers) || legacySelected) {
      providers[entry.id] = catalogEntryToProviderConfig(entry, answers);
    }
  }

  if (answers.preset === "multi-api" && Object.keys(providers).length === 0) {
    for (const id of ["gemini", "openai", "anthropic", "deepseek"]) {
      const entry = PROVIDER_CATALOG.find((e) => e.id === id);
      if (entry) providers[id] = catalogEntryToProviderConfig(entry, answers);
    }
  }

  for (const cp of answers.customProviders ?? []) {
    const modelMap: Record<string, Record<string, unknown>> = {};
    for (const m of cp.models) {
      if (m.trim()) {
        modelMap[m.trim()] = {
          contextWindow: 128_000,
          supportsTools: true,
        };
      }
    }
    providers[cp.id] = {
      type: cp.type,
      baseUrl: cp.baseUrl,
      apiKey: cp.apiKeyEnvVar ? `\${${cp.apiKeyEnvVar}:-}` : "",
      ...(cp.authHeader ? { authHeader: cp.authHeader } : {}),
      ...(cp.authPrefix !== undefined ? { authPrefix: cp.authPrefix } : {}),
      ...(cp.queryParams && Object.keys(cp.queryParams).length > 0
        ? { queryParams: cp.queryParams }
        : {}),
      ...(cp.headers && Object.keys(cp.headers).length > 0
        ? { headers: cp.headers }
        : {}),
      timeoutMs: 60_000,
      models: modelMap,
    };
  }

  // Ensure any candidate referenced in customTiers exists under its provider map
  for (const cRef of [
    answers.customTiers?.tier1,
    answers.customTiers?.tier2,
    answers.customTiers?.tier3,
    answers.codingSpecialistCandidate,
  ]) {
    if (!cRef) continue;
    const pObj = providers[cRef.provider];
    if (pObj && pObj.models && typeof pObj.models === "object") {
      const modelsObj = pObj.models as Record<string, unknown>;
      if (!modelsObj[cRef.model]) {
        modelsObj[cRef.model] = { contextWindow: 128_000, supportsTools: true };
      }
    }
  }

  let tiers: RouterConfig["tiers"];
  if (answers.preset === "hybrid-3tier") {
    tiers = {
      trivial: [
        { provider: "gemini", model: "gemini-3.5-flash-lite" },
        { provider: "gemini", model: "gemini-3-flash-preview" },
        { provider: "acp", model: "gemini-4-hydrogen", thinkingLevel: "LOW" },
      ],
      standard: [
        { provider: "gemini", model: "gemini-3.5-flash-lite" },
        { provider: "gemini", model: "gemini-3-flash-preview" },
        { provider: "acp", model: "gemini-4-hydrogen", thinkingLevel: "LOW" },
      ],
      complex: [
        { provider: "acp", model: "gemini-4-hydrogen", thinkingLevel: "LOW" },
        { provider: "acp", model: "gemini-4-hydrogen", thinkingLevel: "MEDIUM" },
      ],
      frontier: [
        { provider: "acp", model: "gemini-4-neon", thinkingLevel: "HIGH" },
        { provider: "acp", model: "claude-opus-5-5", thinkingLevel: "HIGH" },
      ],
      specialists: {
        vision: [
          { provider: "gemini", model: "gemini-3-flash-preview" },
          { provider: "acp", model: "gemini-4-hydrogen", thinkingLevel: "LOW" },
        ],
        long_context: [
          { provider: "acp", model: "gemini-4-hydrogen", thinkingLevel: "LOW" },
        ],
        coding: answers.includeCodingSpecialist
          ? [
              answers.codingSpecialistCandidate ?? {
                provider: "acp",
                model: "claude-opus-5-5",
                thinkingLevel: "HIGH",
              },
              { provider: "acp", model: "claude-sonnet-5-5", thinkingLevel: "MEDIUM" },
              { provider: "acp", model: "gemini-4-neon", thinkingLevel: "HIGH" },
            ]
          : [],
        reasoning: [
          { provider: "acp", model: "gemini-4-neon", thinkingLevel: "HIGH" },
        ],
      },
    };
  } else if (answers.preset === "acp-3tier") {
    tiers = {
      trivial: [{ provider: "acp", model: "gemini-4-hydrogen", thinkingLevel: "LOW" }],
      standard: [{ provider: "acp", model: "gemini-4-hydrogen", thinkingLevel: "LOW" }],
      complex: [{ provider: "acp", model: "gemini-4-hydrogen", thinkingLevel: "MEDIUM" }],
      frontier: [
        { provider: "acp", model: "gemini-4-neon", thinkingLevel: "HIGH" },
        { provider: "acp", model: "claude-opus-5-5", thinkingLevel: "HIGH" },
      ],
      specialists: {
        vision: [{ provider: "acp", model: "gemini-4-hydrogen", thinkingLevel: "LOW" }],
        long_context: [{ provider: "acp", model: "gemini-4-hydrogen", thinkingLevel: "LOW" }],
        coding: answers.includeCodingSpecialist
          ? [
              answers.codingSpecialistCandidate ?? {
                provider: "acp",
                model: "claude-opus-5-5",
                thinkingLevel: "HIGH",
              },
              { provider: "acp", model: "claude-sonnet-5-5", thinkingLevel: "MEDIUM" },
            ]
          : [],
        reasoning: [{ provider: "acp", model: "gemini-4-neon", thinkingLevel: "HIGH" }],
      },
    };
  } else if (answers.preset === "gemini-free") {
    tiers = {
      trivial: [
        { provider: "gemini", model: "gemini-3.5-flash-lite" },
        { provider: "gemini", model: "gemma-4-26b-a4b-it" },
      ],
      standard: [
        { provider: "gemini", model: "gemini-3.5-flash-lite" },
        { provider: "gemini", model: "gemini-3-flash-preview" },
      ],
      complex: [
        { provider: "gemini", model: "gemini-3-flash-preview" },
        { provider: "gemini", model: "gemma-4-26b-a4b-it" },
      ],
      frontier: [
        { provider: "gemini", model: "gemini-3-flash-preview" },
        { provider: "gemini", model: "gemini-3.8-flash" },
      ],
      specialists: {
        vision: [{ provider: "gemini", model: "gemini-3-flash-preview" }],
        long_context: [{ provider: "gemini", model: "gemini-3-flash-preview" }],
        coding: answers.includeCodingSpecialist
          ? [
              answers.codingSpecialistCandidate ?? {
                provider: "gemini",
                model: "gemini-3-flash-preview",
              },
            ]
          : [],
        reasoning: [{ provider: "gemini", model: "gemini-3-flash-preview" }],
      },
    };
  } else if (answers.preset === "local-cloud") {
    const t1: CandidateRef = answers.customTiers?.tier1 ?? {
      provider: "ollama",
      model: "qwen3.5:9b",
    };
    const t2: CandidateRef = answers.customTiers?.tier2 ?? {
      provider: "openrouter",
      model: "qwen/qwen-3.8",
    };
    const t3: CandidateRef = answers.customTiers?.tier3 ?? {
      provider: "deepseek",
      model: "deepseek-v4-flash",
    };
    tiers =
      answers.tierLayout === "3tier-b"
        ? {
            trivial: [t1],
            standard: [t2],
            complex: [t3],
            frontier: [t3],
            specialists: {
              vision: [],
              long_context: [t2],
              coding: answers.includeCodingSpecialist ? [t3] : [],
              reasoning: [t3],
            },
          }
        : {
            trivial: [t1],
            standard: [t1],
            complex: [t2],
            frontier: [t3],
            specialists: {
              vision: [],
              long_context: [t2],
              coding: answers.includeCodingSpecialist ? [t3] : [],
              reasoning: [t3],
            },
          };
  } else if (answers.preset === "multi-api") {
    const findHint = (hint: CatalogModelSpec["tierHint"]): CandidateRef[] => {
      const matches: CandidateRef[] = [];
      for (const entry of PROVIDER_CATALOG) {
        if (!providers[entry.id]) continue;
        for (const m of entry.defaultModels) {
          if (m.tierHint === hint) {
            matches.push({ provider: entry.id, model: m.id });
          }
        }
      }
      return matches;
    };
    const allCands = Object.entries(providers).flatMap(([pid, cfg]) =>
      Object.keys((cfg.models as Record<string, unknown>) ?? {}).map((model) => ({
        provider: pid,
        model,
      })),
    );
    const lowList = findHint("low");
    const medList = findHint("medium");
    const highList = findHint("high");
    const codingList = findHint("coding");

    const t1 = lowList[0] ?? allCands[0] ?? { provider: "gemini", model: "gemini-3.5-flash-lite" };
    const t2 = medList[0] ?? highList[0] ?? t1;
    const t3 = highList[0] ?? medList[medList.length - 1] ?? t2;

    tiers =
      answers.tierLayout === "3tier-b"
        ? {
            trivial: lowList.length > 0 ? lowList : [t1],
            standard: medList.length > 0 ? medList : [t2],
            complex: highList.length > 0 ? highList : [t3],
            frontier: highList.length > 0 ? highList : [t3],
            specialists: {
              vision: [t2],
              long_context: [t2],
              coding: answers.includeCodingSpecialist
                ? codingList.length > 0
                  ? codingList
                  : [t3]
                : [],
              reasoning: [t3],
            },
          }
        : {
            trivial: lowList.length > 0 ? lowList : [t1],
            standard: lowList.length > 0 ? lowList : [t1],
            complex: medList.length > 0 ? medList : [t2],
            frontier: highList.length > 0 ? highList : [t3],
            specialists: {
              vision: [t2],
              long_context: [t2],
              coding: answers.includeCodingSpecialist
                ? codingList.length > 0
                  ? codingList
                  : [t3]
                : [],
              reasoning: [t3],
            },
          };
  } else {
    const t1 = answers.customTiers?.tier1 ?? {
      provider: "gemini",
      model: "gemini-3.5-flash-lite",
    };
    const t2 = answers.customTiers?.tier2 ?? {
      provider: "acp",
      model: "gemini-4-hydrogen",
      thinkingLevel: "LOW" as ThinkingLevel,
    };
    const t3 = answers.customTiers?.tier3 ?? {
      provider: "acp",
      model: "gemini-4-neon",
      thinkingLevel: "HIGH" as ThinkingLevel,
    };
    tiers =
      answers.tierLayout === "3tier-b"
        ? {
            trivial: [t1],
            standard: [t2],
            complex: [t3],
            frontier: [t3],
            specialists: {
              vision: [t2],
              long_context: [t2],
              coding: answers.includeCodingSpecialist
                ? [answers.codingSpecialistCandidate ?? t3]
                : [],
              reasoning: [t3],
            },
          }
        : {
            trivial: [t1],
            standard: [t1],
            complex: [t2],
            frontier: [t3],
            specialists: {
              vision: [t2],
              long_context: [t2],
              coding: answers.includeCodingSpecialist
                ? [answers.codingSpecialistCandidate ?? t3]
                : [],
              reasoning: [t3],
            },
          };
  }

  const topCand = tiers.frontier[0] ?? tiers.complex[0] ?? tiers.standard[0];
  const baselineModel = `${topCand.provider}/${topCand.model}`;

  const autoBaseByDefault: Record<
    SetupWizardAnswers["defaultProfile"],
    { highRiskThreshold: number; frontierRiskThreshold: number; selfConfidenceMin: number; selfMaxRisk: number; defaultTier: "trivial" | "standard"; maxTier: "complex" | "frontier" }
  > = {
    auto: {
      defaultTier: "standard",
      maxTier: "frontier",
      highRiskThreshold: 0.32,
      frontierRiskThreshold: 0.78,
      selfConfidenceMin: 0.85,
      selfMaxRisk: 0.38,
    },
    "auto:quality": {
      defaultTier: "standard",
      maxTier: "frontier",
      highRiskThreshold: 0.30,
      frontierRiskThreshold: 0.78,
      selfConfidenceMin: 0.88,
      selfMaxRisk: 0.35,
    },
    "auto:balanced": {
      defaultTier: "standard",
      maxTier: "frontier",
      highRiskThreshold: 0.45,
      frontierRiskThreshold: 0.80,
      selfConfidenceMin: 0.80,
      selfMaxRisk: 0.45,
    },
    "auto:eco": {
      defaultTier: "trivial",
      maxTier: "complex",
      highRiskThreshold: 0.62,
      frontierRiskThreshold: 0.88,
      selfConfidenceMin: 0.72,
      selfMaxRisk: 0.55,
    },
  };
  const autoDefaults = autoBaseByDefault[answers.defaultProfile];

  const classifierMode = answers.classifierMode ?? "gemini-decisions";
  const decisionModels =
    classifierMode === "gemini-flash"
      ? [
          {
            id: "gemini-2.5-flash-lite",
            api: "generateContent" as const,
            rpm: 15,
            rpd: 1000,
          },
          {
            id: "gemini-2.5-flash",
            api: "generateContent" as const,
            rpm: 10,
            rpd: 250,
          },
        ]
      : [
          {
            id: "gemini-decision-1",
            api: "decisions" as const,
            rpm: 200,
            tpm: 50_000,
            rpd: 10_000,
          },
        ];

  const effectiveSelfAnswer =
    classifierMode === "heuristic-only" ? false : answers.allowSelfAnswer;

  const rawConfig = {
    server: {
      host: answers.host || "127.0.0.1",
      port: answers.port || 4000,
      authToken: answers.authToken ?? "${ROUTER_AUTH_TOKEN:-}",
      dbPath: "./data/router.db",
      dashboardEnabled: true,
    },
    decisionModel: {
      provider: "gemini" as const,
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      timeoutMs: 4000,
      maxContextChars: 1800,
      cacheTtlSec: 60,
      allowSelfAnswer: effectiveSelfAnswer,
      selfAnswerMaxInputTokens: 1500,
      apiKeys: classifierMode === "heuristic-only" ? [] : keyPlaceholders,
      models: decisionModels,
    },
    providers,
    tiers,
    profiles: {
      auto: {
        defaultTier: autoDefaults.defaultTier,
        minTier: "trivial" as const,
        maxTier: autoDefaults.maxTier,
        cacheStickyEnabled: true,
        cacheTtlSec: 300,
        escalationEnabled: true,
        allowSelfAnswer: answers.allowSelfAnswer,
        highRiskThreshold: autoDefaults.highRiskThreshold,
        frontierRiskThreshold: autoDefaults.frontierRiskThreshold,
        selfConfidenceMin: autoDefaults.selfConfidenceMin,
        selfMaxRisk: autoDefaults.selfMaxRisk,
        cascadeVerifyEnabled: answers.cascadeVerifyEnabled,
        escalationLockTurns: 2,
        contextInertiaEnabled: true,
        autoCalibrate: answers.autoCalibrate,
        baselineModel,
      },
      "auto:quality": {
        defaultTier: "standard" as const,
        minTier: "trivial" as const,
        maxTier: "frontier" as const,
        cacheStickyEnabled: true,
        cacheTtlSec: 300,
        escalationEnabled: true,
        allowSelfAnswer: answers.allowSelfAnswer,
        highRiskThreshold: 0.30,
        frontierRiskThreshold: 0.78,
        selfConfidenceMin: 0.88,
        selfMaxRisk: 0.35,
        cascadeVerifyEnabled: answers.cascadeVerifyEnabled,
        escalationLockTurns: 2,
        contextInertiaEnabled: true,
        autoCalibrate: answers.autoCalibrate,
        baselineModel,
      },
      "auto:balanced": {
        defaultTier: "standard" as const,
        minTier: "trivial" as const,
        maxTier: "frontier" as const,
        cacheStickyEnabled: true,
        cacheTtlSec: 300,
        escalationEnabled: true,
        allowSelfAnswer: answers.allowSelfAnswer,
        highRiskThreshold: 0.45,
        frontierRiskThreshold: 0.80,
        selfConfidenceMin: 0.80,
        selfMaxRisk: 0.45,
        cascadeVerifyEnabled: answers.cascadeVerifyEnabled,
        escalationLockTurns: 2,
        contextInertiaEnabled: true,
        autoCalibrate: answers.autoCalibrate,
        baselineModel,
      },
      "auto:eco": {
        defaultTier: "trivial" as const,
        minTier: "trivial" as const,
        maxTier: "complex" as const,
        cacheStickyEnabled: true,
        cacheTtlSec: 300,
        escalationEnabled: true,
        allowSelfAnswer: answers.allowSelfAnswer,
        highRiskThreshold: 0.62,
        frontierRiskThreshold: 0.88,
        selfConfidenceMin: 0.72,
        selfMaxRisk: 0.55,
        cascadeVerifyEnabled: false,
        escalationLockTurns: 1,
        contextInertiaEnabled: true,
        autoCalibrate: answers.autoCalibrate,
        baselineModel,
      },
      "auto:coding": {
        defaultTier: "standard" as const,
        minTier: "trivial" as const,
        maxTier: "frontier" as const,
        cacheStickyEnabled: true,
        cacheTtlSec: 300,
        escalationEnabled: true,
        allowSelfAnswer: answers.allowSelfAnswer,
        cascadeVerifyEnabled: answers.cascadeVerifyEnabled,
        autoCalibrate: answers.autoCalibrate,
        baselineModel,
      },
      "auto:max": {
        defaultTier: "complex" as const,
        minTier: "complex" as const,
        maxTier: "frontier" as const,
        cacheStickyEnabled: true,
        cacheTtlSec: 300,
        escalationEnabled: true,
        allowSelfAnswer: answers.allowSelfAnswer,
        autoCalibrate: answers.autoCalibrate,
        baselineModel,
      },
    },
    intercepts: [],
    circuitBreaker: {
      failureThreshold: 2,
      cooldownSec: 30,
    },
  };

  const config = RouterConfigSchema.parse(rawConfig);
  const header = [
    `# DecisionRouter configuration (generated by \`decision-router setup\`)`,
    `# Preset: ${answers.preset} | Default profile: ${answers.defaultProfile} | AutoCalibrate: ${answers.autoCalibrate}`,
    ``,
  ].join("\n");

  return {
    config,
    yaml: header + YAML.stringify(config),
  };
}

/**
 * Renders a concise summary preview of the configured ladder and AutoCalibrator priors.
 */
export function renderSetupPreview(
  config: RouterConfig,
  answers: SetupWizardAnswers,
): string {
  const cal = new AutoCalibrator(config);
  const profile = config.profiles[answers.defaultProfile] ?? config.profiles.auto;
  const eff = cal.getEffectiveThresholds(answers.defaultProfile, profile);

  const fmtList = (list: CandidateRef[]) =>
    list.length > 0 ? list.map(formatCandidateKey).join(" -> ") : "(none)";

  const providerList = Object.entries(config.providers)
    .map(([name, cfg]) =>
      cfg.type === "acp"
        ? `${name}(acp:${cfg.acpProfiles.join(",")})`
        : `${name}(${cfg.type})`,
    )
    .join(", ");

  const classifierSummary =
    config.decisionModel.apiKeys.length === 0
      ? "heuristic-only (<1ms local rules)"
      : `${config.decisionModel.models.map((m) => m.id).join(", ")} (self=${config.decisionModel.allowSelfAnswer})`;

  const lines = [
    c(ANSI.bold + ANSI.cyan, "=== DecisionRouter Configuration Preview ==="),
    `  Preset:            ${c(ANSI.bold, answers.preset)}`,
    `  Server:            http://${config.server.host}:${config.server.port} (dashboard=${config.server.dashboardEnabled})`,
    `  Providers:         ${providerList}`,
    `  Classifier:        ${classifierSummary}`,
    `  Default Profile:   ${answers.defaultProfile} (autoCalibrate=${answers.autoCalibrate}, cascade=${answers.cascadeVerifyEnabled})`,
    `  Cold-Start Priors: ${eff.standardState ? `standard=${eff.standardRiskThreshold} | ` : ""}high=${eff.highRiskThreshold} | frontier=${eff.frontierRiskThreshold}`,
    `  Tier 1 (trivial):  ${fmtList(config.tiers.trivial)}`,
    `  Tier 1 (standard): ${fmtList(config.tiers.standard)}`,
    `  Tier 2 (complex):  ${fmtList(config.tiers.complex)}`,
    `  Tier 3 (frontier): ${fmtList(config.tiers.frontier)}`,
    `  Coding Specialist: ${fmtList(config.tiers.specialists.coding)}`,
    ...(config.providers.acp
      ? [`  ACP Profiles:      ${config.providers.acp.acpProfiles.join(", ")}`]
      : []),
  ];
  return lines.join("\n");
}

/**
 * Writes generated YAML config atomically with a `.bak` backup if the target already exists.
 */
export function writeSetupConfig(
  configPath: string,
  yamlText: string,
): { writtenPath: string; backupPath?: string } {
  const writtenPath = path.resolve(configPath);
  fs.mkdirSync(path.dirname(writtenPath), { recursive: true });
  let backupPath: string | undefined;
  if (fs.existsSync(writtenPath)) {
    backupPath = `${writtenPath}.bak`;
    fs.copyFileSync(writtenPath, backupPath);
  }
  fs.writeFileSync(writtenPath, yamlText, "utf8");
  return { writtenPath, ...(backupPath ? { backupPath } : {}) };
}

function renderDiscoverySummary(disc: EnvDiscoveryResult): string {
  const otherKeys = Object.entries(disc.envKeys.providers)
    .filter(([id]) => id !== "gemini")
    .map(([id, info]) =>
      info.configured ? c(ANSI.green, `${id}✓`) : c(ANSI.dim, `${id}✗`),
    )
    .join("  ");

  const lines: string[] = [
    c(ANSI.bold + ANSI.cyan, "=== Environment Discovery ==="),
    `  Gemini API Keys: ${disc.envKeys.geminiKeyCount} configured${disc.envKeys.geminiKeyNames.length > 0 ? ` (${disc.envKeys.geminiKeyNames.join(", ")})` : ""}`,
    `  API Keys:        ${otherKeys}`,
    `  ACP Profiles:    ${
      disc.acpProfiles
        .map((p) =>
          p.available ? c(ANSI.green, `${p.profile}✓`) : c(ANSI.dim, `${p.profile}✗`),
        )
        .join("  ")
    }`,
  ];
  if (disc.ollamaModels.length > 0) {
    lines.push(
      `  Ollama Models:   ${disc.ollamaModels.slice(0, 6).join(", ")}${disc.ollamaModels.length > 6 ? ` (+${disc.ollamaModels.length - 6} more)` : ""}`,
    );
  }
  if (disc.lmStudioModels.length > 0) {
    lines.push(
      `  LM Studio:       ${disc.lmStudioModels.slice(0, 6).join(", ")}${disc.lmStudioModels.length > 6 ? ` (+${disc.lmStudioModels.length - 6} more)` : ""}`,
    );
  }
  if (disc.geminiModelProbes.length > 0) {
    lines.push(
      `  Gemini Probes:   ${disc.geminiModelProbes
        .map((g) =>
          g.ok
            ? c(ANSI.green, `${g.model} (${g.latencyMs}ms)`)
            : c(ANSI.yellow, `${g.model} (${g.status ?? "err"})`),
        )
        .join(", ")}`,
    );
  }
  if (disc.acpAvailableModels.length > 0) {
    lines.push(
      `  ACP Models:      ${disc.acpAvailableModels.slice(0, 8).map((m) => m.modelId).join(", ")}${disc.acpAvailableModels.length > 8 ? ` (+${disc.acpAvailableModels.length - 8} more)` : ""}`,
    );
  }
  return lines.join("\n");
}

function buildPresetDefaultAnswers(
  disc: EnvDiscoveryResult,
  preset: SetupPreset,
): SetupWizardAnswers {
  const availableAcp = disc.acpProfiles
    .filter((p) => p.available)
    .map((p) => p.profile);
  const detectedProviders = Object.entries(disc.envKeys.providers)
    .filter(([, info]) => info.configured)
    .map(([id]) => id);
  if (disc.ollamaModels.length > 0 && !detectedProviders.includes("ollama")) {
    detectedProviders.push("ollama");
  }
  if (disc.lmStudioModels.length > 0 && !detectedProviders.includes("lmstudio")) {
    detectedProviders.push("lmstudio");
  }
  if (availableAcp.length > 0 && !detectedProviders.includes("acp")) {
    detectedProviders.push("acp");
  }

  return {
    preset,
    acpProfiles: availableAcp.length > 0 ? availableAcp : ["agy"],
    defaultProfile: "auto:quality",
    autoCalibrate: true,
    cascadeVerifyEnabled: true,
    allowSelfAnswer: true,
    host: "127.0.0.1",
    port: 4000,
    includeCodingSpecialist:
      availableAcp.length > 0 ||
      preset === "gemini-free" ||
      preset === "local-cloud" ||
      preset === "multi-api",
    detectedProviders,
    geminiKeyNames: disc.envKeys.geminiKeyNames,
    hasAnthropic: disc.envKeys.hasAnthropic,
    hasOpenAI: disc.envKeys.hasOpenAI,
    ...(preset === "local-cloud" && disc.ollamaModels.length > 0
      ? {
          customTiers: {
            tier1: { provider: "ollama", model: disc.ollamaModels[0] },
            tier2: { provider: "openrouter", model: "qwen/qwen-3.8" },
            tier3: { provider: "deepseek", model: "deepseek-v4-flash" },
          },
        }
      : {}),
  };
}

/**
 * Runs the DecisionRouter setup wizard (interactive ANSI TUI on TTY, or clean
 * non-interactive preset generation when `--non-interactive` or piped).
 */
export async function runSetupTui(
  opts?: RunSetupTuiOptions,
): Promise<RunSetupTuiResult> {
  const targetConfigPath = opts?.configPath ?? "config.yaml";
  const interactive = Boolean(
    process.stdin.isTTY &&
      typeof process.stdin.setRawMode === "function" &&
      !opts?.nonInteractive,
  );
  if (interactive) {
    const { runControlCenterTui } = await import("./app.js");
    const res = await runControlCenterTui({
      configPath: targetConfigPath,
      initialTab: "setup",
      standaloneSetup: true,
    });
    const absPath = path.resolve(targetConfigPath);
    const savedCfg =
      !res.cancelled && fs.existsSync(absPath)
        ? loadConfig(absPath).config
        : undefined;
    return {
      cancelled: res.cancelled,
      preset: opts?.preset ?? "custom",
      ...(savedCfg ? { config: savedCfg, writtenPath: absPath } : {}),
    };
  }

  const disc = await discoverEnvironment({
    probeLive: opts?.probeLive,
    binDir: opts?.binDir,
    homeDir: opts?.homeDir,
    env: opts?.env,
  });

  const availableAcp = disc.acpProfiles.filter((p) => p.available);
  const detectedNonGemini = Object.entries(disc.envKeys.providers)
    .filter(([id, info]) => id !== "gemini" && info.configured)
    .map(([id]) => id);
  const autoPreset: SetupPreset =
    opts?.preset ??
    (disc.envKeys.geminiKeyCount > 0 && availableAcp.length > 0
      ? "hybrid-3tier"
      : disc.ollamaModels.length > 0 && detectedNonGemini.length > 0
        ? "local-cloud"
        : detectedNonGemini.length >= 2
          ? "multi-api"
          : availableAcp.length > 0
            ? "acp-3tier"
            : "gemini-free");

  console.log("");
  console.log(c(ANSI.bold + ANSI.magenta, "DecisionRouter Interactive Setup"));
  console.log(renderDiscoverySummary(disc));
  console.log("");

  const answers = buildPresetDefaultAnswers(disc, autoPreset);
  const { config, yaml } = buildConfigFromWizardAnswers(answers);
  console.log(renderSetupPreview(config, answers));
  console.log("");

  const { writtenPath, backupPath } = writeSetupConfig(targetConfigPath, yaml);
  console.log(`Saved ${writtenPath}${backupPath ? ` (backup: ${backupPath})` : ""}`);
  console.log(`Next: run \`pnpm start\` or \`pnpm cli test-route "<prompt>" --config ${targetConfigPath}\``);
  return { cancelled: false, preset: answers.preset, config, writtenPath, backupPath };
}
