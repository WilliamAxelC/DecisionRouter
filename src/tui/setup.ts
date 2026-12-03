import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { config as loadDotenv } from "dotenv";
import YAML from "yaml";
import { RouterConfigSchema, type RouterConfig } from "../config/schema.js";
import { parseOpenAIRequest } from "../protocols/openai.js";
import { resolveAcpBinary } from "../providers/acp-adapter.js";
import { AutoCalibrator, formatCandidateKey } from "../router/auto-calibrator.js";
import { DecisionEngine } from "../router/engine.js";
import type { CandidateRef, ThinkingLevel } from "../types/ir.js";

export type SetupPreset = "hybrid-3tier" | "acp-3tier" | "gemini-free" | "custom";

export interface DiscoveredEnvKeys {
  geminiKeyCount: number;
  geminiKeyNames: string[];
  hasAnthropic: boolean;
  hasOpenAI: boolean;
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
  const candidateNames = ["GEMINI_API_KEY", "GEMINI_API_KEY_2", "GEMINI_API_KEY_3", "GEMINI_API_KEY_4"];
  const extraGemini = Object.keys(env)
    .filter((k) => /^GEMINI_API_KEY_\d+$/.test(k) && !candidateNames.includes(k))
    .sort();
  const allGeminiNames = [...candidateNames, ...extraGemini];
  const geminiKeyNames = allGeminiNames.filter((name) => Boolean(env[name]?.trim()));
  return {
    geminiKeyCount: geminiKeyNames.length,
    geminiKeyNames,
    hasAnthropic: Boolean(env.ANTHROPIC_API_KEY?.trim()),
    hasOpenAI: Boolean(env.OPENAI_API_KEY?.trim()),
  };
}

async function probeAcpAvailableModels(
  firstProfile: DiscoveredAcpProfile,
  binDir?: string,
  homeDir?: string,
): Promise<AcpModelEntry[]> {
  const resolved = resolveAcpBinary(firstProfile.profile, binDir, homeDir);
  return await new Promise<AcpModelEntry[]>((resolve) => {
    let settled = false;
    const child = spawn(
      resolved.command,
      ["acp", "--include-default-customizations=false", "--disable-telemetry"],
      {
        cwd: os.tmpdir(),
        env: resolved.env,
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );

    const finish = (models: AcpModelEntry[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (child.pid) process.kill(-child.pid, "SIGTERM");
      } catch {
        // ignore
      }
      resolve(models);
    };

    const timer = setTimeout(() => finish([]), 5000);
    timer.unref();

    child.on("error", () => finish([]));

    let buf = "";
    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line) as {
            id?: number;
            result?: { models?: { availableModels?: Array<{ modelId?: unknown; name?: unknown }> } };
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
            const raw = msg.result?.models?.availableModels ?? [];
            const models = raw
              .map((m) => ({
                modelId: String(m.modelId ?? "").trim(),
                ...(m.name ? { name: String(m.name) } : {}),
              }))
              .filter((m) => m.modelId.length > 0);
            finish(models);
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

  const shouldProbe = opts?.probeLive !== false;
  let acpAvailableModels: AcpModelEntry[] = [];
  let geminiModelProbes: GeminiModelProbe[] = [];

  if (shouldProbe) {
    const firstAvailableAcp = acpProfiles.find((p) => p.available);
    const firstGeminiKey =
      envKeys.geminiKeyNames.length > 0 ? env[envKeys.geminiKeyNames[0]] : undefined;

    const [acpModels, geminiProbes] = await Promise.all([
      firstAvailableAcp
        ? probeAcpAvailableModels(firstAvailableAcp, opts?.binDir, opts?.homeDir)
        : Promise.resolve([]),
      firstGeminiKey ? probeGeminiModels(firstGeminiKey) : Promise.resolve([]),
    ]);
    acpAvailableModels = acpModels;
    geminiModelProbes = geminiProbes;
  }

  return {
    envKeys,
    acpProfiles,
    acpAvailableModels,
    geminiModelProbes,
  };
}

function buildApiKeyPlaceholders(geminiKeyNames?: string[]): string[] {
  const names =
    geminiKeyNames && geminiKeyNames.length > 0
      ? geminiKeyNames
      : ["GEMINI_API_KEY", "GEMINI_API_KEY_2", "GEMINI_API_KEY_3", "GEMINI_API_KEY_4"];
  return names.map((name) => `\${${name}:-}`);
}

function usesProvider(
  provider: string,
  answers: SetupWizardAnswers,
): boolean {
  if (answers.preset === "hybrid-3tier") {
    return provider === "gemini" || provider === "acp";
  }
  if (answers.preset === "acp-3tier") {
    return provider === "acp";
  }
  if (answers.preset === "gemini-free") {
    return provider === "gemini";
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
  const acpProfiles =
    answers.acpProfiles.length > 0 ? answers.acpProfiles : ["agy"];

  const providers: Record<string, unknown> = {
    gemini: {
      type: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      apiKey: keyPlaceholders[0],
      apiKeys: keyPlaceholders,
      timeoutMs: 90_000,
      models: {
        "gemini-3.5-flash-lite": {
          contextWindow: 1_048_576,
          supportsVision: true,
          supportsTools: true,
          rpm: 15,
          tpm: 1_000_000,
          rpd: 1000,
          inputPer1M: 0.1,
          cachedInputPer1M: 0.025,
          outputPer1M: 0.4,
        },
        "gemini-3-flash-preview": {
          contextWindow: 1_048_576,
          supportsVision: true,
          supportsTools: true,
          rpm: 15,
          tpm: 1_000_000,
          rpd: 500,
          inputPer1M: 0.3,
          cachedInputPer1M: 0.075,
          outputPer1M: 2.5,
        },
        "gemma-4-26b-a4b-it": {
          contextWindow: 262_144,
          supportsVision: true,
          supportsTools: true,
          rpm: 15,
          tpm: 500_000,
          rpd: 500,
          inputPer1M: 0.1,
          cachedInputPer1M: 0.025,
          outputPer1M: 0.3,
        },
        "gemini-3.8-flash": {
          contextWindow: 1_048_576,
          supportsVision: true,
          supportsTools: true,
          rpm: 20,
          tpm: 1_000_000,
          rpd: 80,
          inputPer1M: 0.3,
          cachedInputPer1M: 0.075,
          outputPer1M: 2.5,
        },
        "gemini-4-hydrogen": {
          contextWindow: 1_048_576,
          supportsVision: true,
          supportsTools: true,
          rpm: 20,
          tpm: 1_000_000,
          rpd: 80,
          inputPer1M: 3.0,
          cachedInputPer1M: 0.75,
          outputPer1M: 15.0,
        },
        "gemini-4-neon": {
          contextWindow: 1_048_576,
          supportsVision: true,
          supportsTools: true,
          rpm: 20,
          tpm: 1_000_000,
          rpd: 80,
          inputPer1M: 10.0,
          cachedInputPer1M: 2.5,
          outputPer1M: 40.0,
        },
      },
    },
  };

  if (usesProvider("acp", answers)) {
    providers.acp = {
      type: "acp",
      acpProfiles,
      timeoutMs: 300_000,
      acpDangerouslySkipPermissions: false,
      models: {
        "gemini-4-hydrogen": {
          contextWindow: 1_048_576,
          supportsVision: true,
          supportsTools: true,
          inputPer1M: 3.0,
          cachedInputPer1M: 0.75,
          outputPer1M: 15.0,
        },
        "gemini-4-neon": {
          contextWindow: 1_048_576,
          supportsVision: true,
          supportsTools: true,
          inputPer1M: 10.0,
          cachedInputPer1M: 2.5,
          outputPer1M: 40.0,
        },
        "claude-opus-5-5": {
          contextWindow: 200_000,
          supportsVision: true,
          supportsTools: true,
          inputPer1M: 15.0,
          cachedInputPer1M: 1.5,
          outputPer1M: 75.0,
        },
        "claude-sonnet-5-5": {
          contextWindow: 200_000,
          supportsVision: true,
          supportsTools: true,
          inputPer1M: 3.0,
          cachedInputPer1M: 0.3,
          outputPer1M: 15.0,
        },
      },
    };
  }

  if (usesProvider("anthropic", answers) || answers.hasAnthropic) {
    providers.anthropic = {
      type: "anthropic",
      baseUrl: "https://api.anthropic.com/v1",
      apiKey: "${ANTHROPIC_API_KEY:-}",
      timeoutMs: 60_000,
      models: {
        "claude-haiku-4-5": {
          contextWindow: 200_000,
          supportsVision: true,
          supportsTools: true,
          inputPer1M: 1.0,
          cachedInputPer1M: 0.1,
          outputPer1M: 5.0,
        },
        "claude-sonnet-4-6": {
          contextWindow: 200_000,
          supportsVision: true,
          supportsTools: true,
          inputPer1M: 3.0,
          cachedInputPer1M: 0.3,
          outputPer1M: 15.0,
        },
        "claude-opus-4-6": {
          contextWindow: 200_000,
          supportsVision: true,
          supportsTools: true,
          inputPer1M: 15.0,
          cachedInputPer1M: 1.5,
          outputPer1M: 75.0,
        },
      },
    };
  }

  if (usesProvider("openai", answers) || answers.hasOpenAI) {
    providers.openai = {
      type: "openai",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "${OPENAI_API_KEY:-}",
      timeoutMs: 60_000,
      models: {
        "gpt-4.1-mini": {
          contextWindow: 1_047_576,
          supportsVision: true,
          supportsTools: true,
          inputPer1M: 0.4,
          cachedInputPer1M: 0.1,
          outputPer1M: 1.6,
        },
        "gpt-4.1": {
          contextWindow: 1_047_576,
          supportsVision: true,
          supportsTools: true,
          inputPer1M: 2.0,
          cachedInputPer1M: 0.5,
          outputPer1M: 8.0,
        },
      },
    };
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
    tiers = {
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

  const rawConfig = {
    server: {
      host: answers.host || "127.0.0.1",
      port: answers.port || 4000,
      authToken: "${ROUTER_AUTH_TOKEN:-}",
      dbPath: "./data/router.db",
      dashboardEnabled: true,
    },
    decisionModel: {
      provider: "gemini" as const,
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      timeoutMs: 4000,
      maxContextChars: 1800,
      cacheTtlSec: 60,
      allowSelfAnswer: answers.allowSelfAnswer,
      selfAnswerMaxInputTokens: 1500,
      apiKeys: keyPlaceholders,
      models: [
        {
          id: "gemini-decision-1",
          api: "decisions" as const,
          rpm: 200,
          tpm: 50_000,
          rpd: 10_000,
        },
      ],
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

  const lines = [
    c(ANSI.bold + ANSI.cyan, "=== DecisionRouter Configuration Preview ==="),
    `  Preset:            ${c(ANSI.bold, answers.preset)}`,
    `  Server:            http://${config.server.host}:${config.server.port} (dashboard=${config.server.dashboardEnabled})`,
    `  Classifier:        ${config.decisionModel.models.map((m) => m.id).join(", ")} (self=${answers.allowSelfAnswer})`,
    `  Default Profile:   ${answers.defaultProfile} (autoCalibrate=${answers.autoCalibrate}, cascade=${answers.cascadeVerifyEnabled})`,
    `  Cold-Start Priors: high=${eff.highRiskThreshold} | frontier=${eff.frontierRiskThreshold}`,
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
  const lines: string[] = [
    c(ANSI.bold + ANSI.cyan, "=== Environment Discovery ==="),
    `  Gemini API Keys: ${disc.envKeys.geminiKeyCount} configured${disc.envKeys.geminiKeyNames.length > 0 ? ` (${disc.envKeys.geminiKeyNames.join(", ")})` : ""}`,
    `  Other API Keys:  Anthropic=${disc.envKeys.hasAnthropic ? "yes" : "no"}, OpenAI=${disc.envKeys.hasOpenAI ? "yes" : "no"}`,
    `  ACP Profiles:    ${
      disc.acpProfiles
        .map((p) =>
          p.available ? c(ANSI.green, `${p.profile}✓`) : c(ANSI.dim, `${p.profile}✗`),
        )
        .join("  ")
    }`,
  ];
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

async function selectSingle<T>(
  title: string,
  items: Array<{ label: string; hint?: string; value: T }>,
  defaultIdx = 0,
): Promise<T> {
  return await new Promise<T>((resolve, reject) => {
    let idx = Math.max(0, Math.min(defaultIdx, items.length - 1));
    let renderedLines = 0;

    const render = () => {
      if (renderedLines > 0) {
        process.stdout.write(`\x1b[${renderedLines}A\x1b[J`);
      }
      const out: string[] = [
        c(ANSI.bold, title) + c(ANSI.dim, "  (↑/↓ move, Enter confirm, Esc cancel)"),
      ];
      items.forEach((item, i) => {
        const cursor = i === idx ? c(ANSI.cyan, "❯") : " ";
        const text = i === idx ? c(ANSI.bold + ANSI.cyan, item.label) : item.label;
        const hint = item.hint ? c(ANSI.dim, ` — ${item.hint}`) : "";
        out.push(`  ${cursor} ${text}${hint}`);
      });
      const block = out.join("\n") + "\n";
      renderedLines = out.length;
      process.stdout.write(block);
    };

    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    process.stdout.write(ANSI.hideCursor);
    render();

    const cleanup = () => {
      stdin.removeListener("data", onKey);
      stdin.setRawMode(Boolean(wasRaw));
      stdin.pause();
      process.stdout.write(ANSI.showCursor);
    };

    const onKey = (buf: Buffer) => {
      const s = buf.toString("utf8");
      if (s === "\x03" || s === "\x1b") {
        cleanup();
        reject(new Error("SETUP_CANCELLED"));
        return;
      }
      if (s === "\r" || s === "\n") {
        cleanup();
        resolve(items[idx].value);
        return;
      }
      if (s === "\x1b[A" || s === "k") {
        idx = (idx - 1 + items.length) % items.length;
        render();
      } else if (s === "\x1b[B" || s === "j") {
        idx = (idx + 1) % items.length;
        render();
      }
    };

    stdin.on("data", onKey);
  });
}

async function selectMulti<T>(
  title: string,
  items: Array<{ label: string; value: T; checked?: boolean }>,
): Promise<T[]> {
  return await new Promise<T[]>((resolve, reject) => {
    let idx = 0;
    const selected = items.map((x) => Boolean(x.checked));
    let renderedLines = 0;

    const render = () => {
      if (renderedLines > 0) {
        process.stdout.write(`\x1b[${renderedLines}A\x1b[J`);
      }
      const out: string[] = [
        c(ANSI.bold, title) + c(ANSI.dim, "  (↑/↓ move, Space toggle, Enter confirm)"),
      ];
      items.forEach((item, i) => {
        const cursor = i === idx ? c(ANSI.cyan, "❯") : " ";
        const box = selected[i] ? c(ANSI.green, "[x]") : "[ ]";
        const text = i === idx ? c(ANSI.bold, item.label) : item.label;
        out.push(`  ${cursor} ${box} ${text}`);
      });
      const block = out.join("\n") + "\n";
      renderedLines = out.length;
      process.stdout.write(block);
    };

    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    process.stdout.write(ANSI.hideCursor);
    render();

    const cleanup = () => {
      stdin.removeListener("data", onKey);
      stdin.setRawMode(Boolean(wasRaw));
      stdin.pause();
      process.stdout.write(ANSI.showCursor);
    };

    const onKey = (buf: Buffer) => {
      const s = buf.toString("utf8");
      if (s === "\x03" || s === "\x1b") {
        cleanup();
        reject(new Error("SETUP_CANCELLED"));
        return;
      }
      if (s === "\r" || s === "\n") {
        cleanup();
        const picked = items.filter((_, i) => selected[i]).map((x) => x.value);
        resolve(picked);
        return;
      }
      if (s === " ") {
        selected[idx] = !selected[idx];
        render();
      } else if (s === "\x1b[A" || s === "k") {
        idx = (idx - 1 + items.length) % items.length;
        render();
      } else if (s === "\x1b[B" || s === "j") {
        idx = (idx + 1) % items.length;
        render();
      }
    };

    stdin.on("data", onKey);
  });
}

async function promptLine(label: string, defaultValue: string): Promise<string> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  return await new Promise<string>((resolve) => {
    rl.question(`${label} [${defaultValue}]: `, (ans) => {
      rl.close();
      const trimmed = ans.trim();
      resolve(trimmed || defaultValue);
    });
  });
}

function buildPresetDefaultAnswers(
  disc: EnvDiscoveryResult,
  preset: SetupPreset,
): SetupWizardAnswers {
  const availableAcp = disc.acpProfiles
    .filter((p) => p.available)
    .map((p) => p.profile);
  return {
    preset,
    acpProfiles: availableAcp.length > 0 ? availableAcp : ["agy"],
    defaultProfile: "auto:quality",
    autoCalibrate: true,
    cascadeVerifyEnabled: true,
    allowSelfAnswer: true,
    host: "127.0.0.1",
    port: 4000,
    includeCodingSpecialist: availableAcp.length > 0 || preset === "gemini-free",
    geminiKeyNames: disc.envKeys.geminiKeyNames,
    hasAnthropic: disc.envKeys.hasAnthropic,
    hasOpenAI: disc.envKeys.hasOpenAI,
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
  const disc = await discoverEnvironment({
    probeLive: opts?.probeLive,
    binDir: opts?.binDir,
    homeDir: opts?.homeDir,
    env: opts?.env,
  });

  const availableAcp = disc.acpProfiles.filter((p) => p.available);
  const autoPreset: SetupPreset =
    opts?.preset ??
    (disc.envKeys.geminiKeyCount > 0 && availableAcp.length > 0
      ? "hybrid-3tier"
      : availableAcp.length > 0
        ? "acp-3tier"
        : "gemini-free");

  const interactive = Boolean(process.stdin.isTTY && !opts?.nonInteractive);
  console.log("");
  console.log(c(ANSI.bold + ANSI.magenta, "DecisionRouter Interactive Setup"));
  console.log(renderDiscoverySummary(disc));
  console.log("");

  let answers = buildPresetDefaultAnswers(disc, autoPreset);

  if (interactive) {
    try {
      const preset = await selectSingle<SetupPreset>(
        "1. Choose routing architecture preset:",
        [
          {
            label: "3-Tier Hybrid (Recommended)",
            hint: "3.5-flash-lite -> hydrogen@LOW -> neon@HIGH + claude-opus-5-5 coding specialist",
            value: "hybrid-3tier",
          },
          {
            label: "All-ACP 3-Tier",
            hint: "hydrogen@LOW -> hydrogen@MEDIUM -> neon@HIGH over local agy profiles",
            value: "acp-3tier",
          },
          {
            label: "Free Gemini API Only",
            hint: "3.5-flash-lite -> 3-flash-preview -> gemma-4-26b-a4b-it (no ACP)",
            value: "gemini-free",
          },
          {
            label: "Custom 3-Tier Ladder",
            hint: "Pick exact models & thinking levels per rung",
            value: "custom",
          },
        ],
        autoPreset === "acp-3tier" ? 1 : autoPreset === "gemini-free" ? 2 : 0,
      );
      answers.preset = preset;

      if (preset === "custom") {
        const tier1 = await selectSingle<CandidateRef>("Pick Tier 1 (Light / Fast):", [
          { label: "gemini/gemini-3.5-flash-lite (3s, free API)", value: { provider: "gemini", model: "gemini-3.5-flash-lite" } },
          { label: "gemini/gemini-3-flash-preview (1.5s, free API)", value: { provider: "gemini", model: "gemini-3-flash-preview" } },
          { label: "gemini/gemma-4-26b-a4b-it (free API)", value: { provider: "gemini", model: "gemma-4-26b-a4b-it" } },
          { label: "acp/gemini-4-hydrogen@LOW (9s, ACP)", value: { provider: "acp", model: "gemini-4-hydrogen", thinkingLevel: "LOW" } },
        ]);
        const tier2 = await selectSingle<CandidateRef>("Pick Tier 2 (Workhorse):", [
          { label: "acp/gemini-4-hydrogen@LOW (9s, 70% hard-suite)", value: { provider: "acp", model: "gemini-4-hydrogen", thinkingLevel: "LOW" } },
          { label: "acp/gemini-4-hydrogen@MEDIUM (11s)", value: { provider: "acp", model: "gemini-4-hydrogen", thinkingLevel: "MEDIUM" } },
          { label: "acp/claude-sonnet-5-5@MEDIUM", value: { provider: "acp", model: "claude-sonnet-5-5", thinkingLevel: "MEDIUM" } },
          { label: "gemini/gemini-3-flash-preview (free API)", value: { provider: "gemini", model: "gemini-3-flash-preview" } },
        ]);
        const tier3 = await selectSingle<CandidateRef>("Pick Tier 3 (Frontier):", [
          { label: "acp/gemini-4-neon@HIGH (48s, 72.5%)", value: { provider: "acp", model: "gemini-4-neon", thinkingLevel: "HIGH" } },
          { label: "acp/gemini-4-hydrogen@XHIGH (66s, 72.5%)", value: { provider: "acp", model: "gemini-4-hydrogen", thinkingLevel: "XHIGH" } },
          { label: "acp/claude-opus-5-5@HIGH", value: { provider: "acp", model: "claude-opus-5-5", thinkingLevel: "HIGH" } },
          { label: "gemini/gemini-3-flash-preview", value: { provider: "gemini", model: "gemini-3-flash-preview" } },
        ]);
        const coding = await selectSingle<CandidateRef | null>(
          "Pick Coding Specialist (optional):",
          [
            { label: "acp/claude-opus-5-5@HIGH (Recommended)", value: { provider: "acp", model: "claude-opus-5-5", thinkingLevel: "HIGH" } },
            { label: "acp/claude-sonnet-5-5@MEDIUM", value: { provider: "acp", model: "claude-sonnet-5-5", thinkingLevel: "MEDIUM" } },
            { label: "Disabled", value: null },
          ],
        );
        answers.customTiers = { tier1, tier2, tier3 };
        answers.includeCodingSpecialist = Boolean(coding);
        if (coding) answers.codingSpecialistCandidate = coding;
      }

      if (usesProvider("acp", answers) && disc.acpProfiles.length > 0) {
        const pickedProfiles = await selectMulti<string>(
          "2. Select Antigravity ACP profiles to pool:",
          disc.acpProfiles.map((p) => ({
            label: `${p.profile} (${p.available ? p.command : "not found"})`,
            value: p.profile,
            checked: p.available,
          })),
        );
        answers.acpProfiles =
          pickedProfiles.length > 0 ? pickedProfiles : availableAcp.map((p) => p.profile);
      }

      answers.defaultProfile = await selectSingle<SetupWizardAnswers["defaultProfile"]>(
        "3. Choose default routing profile (`model: \"auto\"`):",
        [
          { label: "auto:quality", hint: "High retention (~97%+), conservative escalation (0.30)", value: "auto:quality" },
          { label: "auto:balanced", hint: "Balanced latency/cost/accuracy (0.45)", value: "auto:balanced" },
          { label: "auto:eco", hint: "Maximum cost/speed savings (0.62)", value: "auto:eco" },
          { label: "auto", hint: "Standard default (0.32)", value: "auto" },
        ],
      );

      const featureFlags = await selectMulti<string>("4. Toggle smart routing features:", [
        { label: "AutoCalibrator (capability-gap priors + online EWMA adaptation)", value: "autoCalibrate", checked: true },
        { label: "Non-streaming structural cascade retries", value: "cascadeVerifyEnabled", checked: true },
        { label: "Inline self-answer tier via gemini-decision-1", value: "allowSelfAnswer", checked: true },
        { label: "Domain specialist routing (coding -> Opus/Sonnet 5.5)", value: "includeCodingSpecialist", checked: answers.includeCodingSpecialist },
      ]);
      answers.autoCalibrate = featureFlags.includes("autoCalibrate");
      answers.cascadeVerifyEnabled = featureFlags.includes("cascadeVerifyEnabled");
      answers.allowSelfAnswer = featureFlags.includes("allowSelfAnswer");
      answers.includeCodingSpecialist = featureFlags.includes("includeCodingSpecialist");

      answers.host = await promptLine("Server host", "127.0.0.1");
      const portStr = await promptLine("Server port", "4000");
      answers.port = Math.max(1, Math.min(65535, Number(portStr) || 4000));
    } catch (err) {
      if (err instanceof Error && err.message === "SETUP_CANCELLED") {
        console.log(c(ANSI.yellow, "\nSetup cancelled; no files modified."));
        return { cancelled: true, preset: answers.preset };
      }
      throw err;
    }
  }

  const { config, yaml } = buildConfigFromWizardAnswers(answers);
  console.log(renderSetupPreview(config, answers));
  console.log("");

  if (interactive) {
    try {
      const action = await selectSingle<"save" | "save_test" | "cancel">(
        `5. Write configuration to ${path.resolve(targetConfigPath)}?`,
        [
          { label: "Save & run live test-route check", value: "save_test" },
          { label: "Save config only", value: "save" },
          { label: "Cancel without saving", value: "cancel" },
        ],
      );
      if (action === "cancel") {
        console.log(c(ANSI.yellow, "Setup cancelled; no files modified."));
        return { cancelled: true, preset: answers.preset };
      }
      const { writtenPath, backupPath } = writeSetupConfig(targetConfigPath, yaml);
      console.log(c(ANSI.green, `Saved ${writtenPath}`) + (backupPath ? ` (backup: ${backupPath})` : ""));
      if (action === "save_test") {
        const engine = new DecisionEngine(config);
        const plan = await engine.decide(
          parseOpenAIRequest({
            model: "auto",
            messages: [{ role: "user", content: "Write a concurrent LRU cache in TypeScript" }],
          }),
        );
        console.log(
          c(
            ANSI.cyan,
            `[test-route] tier=${plan.decision.tier}${plan.decision.specialist ? `:${plan.decision.specialist}` : ""} model=${plan.decision.selectedProvider}/${plan.decision.selectedModel} source=${plan.decision.source}`,
          ),
        );
      }
      console.log(`\nNext: run ${c(ANSI.bold, "pnpm start")} (or ${c(ANSI.bold, "pnpm dev")}) to launch the proxy.`);
      return { cancelled: false, preset: answers.preset, config, writtenPath, backupPath };
    } catch (err) {
      if (err instanceof Error && err.message === "SETUP_CANCELLED") {
        console.log(c(ANSI.yellow, "\nSetup cancelled; no files modified."));
        return { cancelled: true, preset: answers.preset };
      }
      throw err;
    }
  }

  const { writtenPath, backupPath } = writeSetupConfig(targetConfigPath, yaml);
  console.log(`Saved ${writtenPath}${backupPath ? ` (backup: ${backupPath})` : ""}`);
  console.log(`Next: run \`pnpm start\` or \`pnpm cli test-route "<prompt>" --config ${targetConfigPath}\``);
  return { cancelled: false, preset: answers.preset, config, writtenPath, backupPath };
}
