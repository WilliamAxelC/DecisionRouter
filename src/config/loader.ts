import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config as loadDotenv } from "dotenv";
import YAML from "yaml";
import { RouterConfigSchema, type RouterConfig } from "./schema.js";
import { readEnvFile } from "./env-file.js";
import type { ModelPricing, TokenUsage } from "../types/ir.js";

const ENV_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-(.*?))?\}/g;

/**
 * Recursively interpolates `${VAR}` and `${VAR:-default}` across parsed YAML values.
 */
export function interpolateEnv<T>(
  value: T,
  env: Record<string, string | undefined> = process.env,
): T {
  if (typeof value === "string") {
    return value.replace(ENV_PATTERN, (_match, name: string, fallback?: string) => {
      let resolved = env[name];
      if (resolved === undefined) {
        const lower = name.toLowerCase();
        const matchedKey = Object.keys(env).find(
          (k) => k.toLowerCase() === lower,
        );
        if (matchedKey) {
          resolved = env[matchedKey];
        }
      }
      if (resolved !== undefined && resolved !== "") {
        return resolved;
      }
      return fallback ?? "";
    }) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => interpolateEnv(item, env)) as unknown as T;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = interpolateEnv(v, env);
    }
    return out as T;
  }
  return value;
}

export interface LoadedConfigResult {
  config: RouterConfig;
  configPath: string;
  usedFallbackExample: boolean;
}

/**
 * Loads YAML configuration from explicitPath -> ROUTER_CONFIG -> ./config.yaml -> ./config.example.yaml.
 */
export function loadConfig(explicitPath?: string): LoadedConfigResult {
  loadDotenv({ quiet: true } as Parameters<typeof loadDotenv>[0]);

  const cwd = process.cwd();
  const packageExamplePath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../config.example.yaml",
  );
  const candidates = [
    explicitPath,
    process.env.ROUTER_CONFIG,
    path.join(cwd, "config.yaml"),
    path.join(cwd, "config.example.yaml"),
    packageExamplePath,
  ].filter((p): p is string => Boolean(p && p.trim().length > 0));

  let resolvedPath: string | undefined;
  for (const candidate of candidates) {
    const abs = path.isAbsolute(candidate) ? candidate : path.resolve(cwd, candidate);
    if (fs.existsSync(abs)) {
      resolvedPath = abs;
      break;
    }
  }

  if (!resolvedPath) {
    throw new Error(
      `No configuration file found. Checked: ${candidates.join(", ")}`,
    );
  }

  const siblingEnvPath = path.join(path.dirname(resolvedPath), ".env");
  if (fs.existsSync(siblingEnvPath)) {
    loadDotenv({
      path: siblingEnvPath,
      quiet: true,
    } as Parameters<typeof loadDotenv>[0]);
  }

  // Backfill any empty-string exported shell vars (`FOO=""`) from cwd or sibling `.env`
  const effectiveEnv: Record<string, string | undefined> = { ...process.env };
  const mergeDotenvIfEmpty = (envFilePath: string) => {
    if (!fs.existsSync(envFilePath)) return;
    const parsed = readEnvFile(envFilePath).values;
    for (const [k, v] of Object.entries(parsed)) {
      if (!v || !v.trim()) continue;
      if (effectiveEnv[k] === undefined || effectiveEnv[k]?.trim() === "") {
        effectiveEnv[k] = v.trim();
      }
    }
  };
  mergeDotenvIfEmpty(path.join(cwd, ".env"));
  mergeDotenvIfEmpty(siblingEnvPath);

  const rawText = fs.readFileSync(resolvedPath, "utf8");
  const parsedYaml = YAML.parse(rawText) ?? {};
  const interpolated = interpolateEnv(parsedYaml, effectiveEnv);
  const config = RouterConfigSchema.parse(interpolated);

  // Filter empty API keys produced by unset env vars
  config.decisionModel.apiKeys = config.decisionModel.apiKeys
    .map((k) => k.trim())
    .filter((k) => k.length > 0);

  for (const p of Object.values(config.providers)) {
    p.apiKeys = p.apiKeys.map((k) => k.trim()).filter((k) => k.length > 0);
  }

  const usedFallbackExample =
    !explicitPath &&
    !process.env.ROUTER_CONFIG &&
    path.basename(resolvedPath) === "config.example.yaml";

  return {
    config,
    configPath: resolvedPath,
    usedFallbackExample,
  };
}

/** Built-in fallback pricing per 1M tokens (USD) for common models. */
const DEFAULT_PRICING: Record<string, ModelPricing> = {
  "claude-opus-5-5": { inputPer1M: 15.0, cachedInputPer1M: 1.5, outputPer1M: 75.0 },
  "claude-sonnet-5-5": { inputPer1M: 3.0, cachedInputPer1M: 0.3, outputPer1M: 15.0 },
  "claude-opus-4-6": { inputPer1M: 15.0, cachedInputPer1M: 1.5, outputPer1M: 75.0 },
  "claude-sonnet-4-6": { inputPer1M: 3.0, cachedInputPer1M: 0.3, outputPer1M: 15.0 },
  "claude-haiku-4-5": { inputPer1M: 1.0, cachedInputPer1M: 0.1, outputPer1M: 5.0 },
  "gpt-4.1": { inputPer1M: 2.0, cachedInputPer1M: 0.5, outputPer1M: 8.0 },
  "gpt-4.1-mini": { inputPer1M: 0.4, cachedInputPer1M: 0.1, outputPer1M: 1.6 },
  "gpt-4.1-nano": { inputPer1M: 0.1, cachedInputPer1M: 0.025, outputPer1M: 0.4 },
  "o4-mini": { inputPer1M: 1.1, cachedInputPer1M: 0.275, outputPer1M: 4.4 },
  "gemini-2.5-pro": { inputPer1M: 1.25, cachedInputPer1M: 0.31, outputPer1M: 10.0 },
  "gemini-2.5-flash": { inputPer1M: 0.3, cachedInputPer1M: 0.075, outputPer1M: 2.5 },
  "gemini-2.5-flash-lite": { inputPer1M: 0.1, cachedInputPer1M: 0.025, outputPer1M: 0.4 },
  "gemini-3.5-flash-lite": { inputPer1M: 0.1, cachedInputPer1M: 0.025, outputPer1M: 0.4 },
  "gemini-3-flash-preview": { inputPer1M: 0.3, cachedInputPer1M: 0.075, outputPer1M: 2.5 },
  "gemini-3.8-flash": { inputPer1M: 0.3, cachedInputPer1M: 0.075, outputPer1M: 2.5 },
  "gemini-4-hydrogen": { inputPer1M: 3.0, cachedInputPer1M: 0.75, outputPer1M: 15.0 },
  "gemini-4-carbon": { inputPer1M: 3.0, cachedInputPer1M: 0.75, outputPer1M: 15.0 },
  "gemini-4-neon": { inputPer1M: 10.0, cachedInputPer1M: 2.5, outputPer1M: 40.0 },
  "deepseek-chat": { inputPer1M: 0.27, cachedInputPer1M: 0.07, outputPer1M: 1.1 },
  "deepseek-reasoner": { inputPer1M: 0.55, cachedInputPer1M: 0.14, outputPer1M: 2.19 },
  "deepseek-v4-flash": { inputPer1M: 0.14, cachedInputPer1M: 0.035, outputPer1M: 0.5 },
  "qwen-3.8": { inputPer1M: 0.4, cachedInputPer1M: 0.1, outputPer1M: 1.2 },
  "qwen3.8": { inputPer1M: 0.4, cachedInputPer1M: 0.1, outputPer1M: 1.2 },
  "qwen4-35b": { inputPer1M: 0.2, cachedInputPer1M: 0.05, outputPer1M: 0.6 },
  "qwen-plus": { inputPer1M: 0.4, cachedInputPer1M: 0.1, outputPer1M: 1.2 },
  "qwen-max": { inputPer1M: 1.6, cachedInputPer1M: 0.4, outputPer1M: 6.4 },
};

const ZERO_PRICING: ModelPricing = {
  inputPer1M: 0,
  cachedInputPer1M: 0,
  outputPer1M: 0,
};

export type PricingSource =
  | "configured"
  | "builtin"
  | "local_free"
  | "fallback_default";

export function resolveModelPricing(
  config: RouterConfig,
  provider: string,
  model: string,
): { pricing: ModelPricing; source: PricingSource } {
  if (provider === "decision-model") {
    return { pricing: ZERO_PRICING, source: "builtin" };
  }
  const modelCfg = config.providers[provider]?.models[model];
  if (
    modelCfg &&
    (modelCfg.inputPer1M !== undefined || modelCfg.outputPer1M !== undefined)
  ) {
    const inputPer1M = modelCfg.inputPer1M ?? 0;
    return {
      pricing: {
        inputPer1M,
        cachedInputPer1M: modelCfg.cachedInputPer1M ?? inputPer1M * 0.25,
        outputPer1M: modelCfg.outputPer1M ?? 0,
      },
      source: "configured",
    };
  }

  // Case-insensitive + namespace-prefix-stripped match against built-in pricing table
  const lower = model.trim().toLowerCase();
  const colonIdx = lower.indexOf(":");
  const stripped = colonIdx >= 0 ? lower.slice(colonIdx + 1) : lower;
  const candidates = stripped !== lower ? [lower, stripped] : [lower];

  for (const cand of candidates) {
    if (DEFAULT_PRICING[cand]) {
      return { pricing: DEFAULT_PRICING[cand], source: "builtin" };
    }
  }
  for (const cand of candidates) {
    for (const [key, pricing] of Object.entries(DEFAULT_PRICING)) {
      if (cand.startsWith(key)) {
        return { pricing, source: "builtin" };
      }
    }
  }
  if (/^(?:ollama|lmstudio|local|vllm|llamacpp)$/i.test(provider)) {
    return { pricing: ZERO_PRICING, source: "local_free" };
  }
  return {
    pricing: { inputPer1M: 1.0, cachedInputPer1M: 0.25, outputPer1M: 4.0 },
    source: "fallback_default",
  };
}

export function getModelPricing(
  config: RouterConfig,
  provider: string,
  model: string,
): ModelPricing {
  return resolveModelPricing(config, provider, model).pricing;
}

export function estimateCostUsd(
  config: RouterConfig,
  provider: string,
  model: string,
  usage: TokenUsage,
): number {
  const pricing = getModelPricing(config, provider, model);
  const cached = Math.min(usage.cachedInputTokens ?? 0, usage.inputTokens);
  const uncached = Math.max(0, usage.inputTokens - cached);
  const cost =
    (uncached / 1_000_000) * pricing.inputPer1M +
    (cached / 1_000_000) * pricing.cachedInputPer1M +
    (usage.outputTokens / 1_000_000) * pricing.outputPer1M;
  return Number(cost.toFixed(8));
}

export function getProviderApiKeys(providerCfg: {
  apiKey?: string;
  apiKeys?: string[];
}): string[] {
  const pool = (providerCfg.apiKeys ?? [])
    .map((k) => k.trim())
    .filter((k) => k.length > 0);
  if (pool.length > 0) return pool;
  if (providerCfg.apiKey && providerCfg.apiKey.trim().length > 0) {
    return [providerCfg.apiKey.trim()];
  }
  return [];
}

export function parseModelRef(
  ref: string,
  defaultProvider = "anthropic",
): { provider: string; model: string } {
  const slashIdx = ref.indexOf("/");
  if (slashIdx > 0) {
    return {
      provider: ref.slice(0, slashIdx),
      model: ref.slice(slashIdx + 1),
    };
  }
  return { provider: defaultProvider, model: ref };
}
