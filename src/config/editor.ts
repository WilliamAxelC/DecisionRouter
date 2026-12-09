import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import {
  PROVIDER_CATALOG,
  writeSetupConfig,
  type ClassifierSetupMode,
  type CustomProviderWizardSpec,
} from "../tui/setup.js";
import type { CandidateRef } from "../types/ir.js";
import { interpolateEnv } from "./loader.js";
import {
  RouterConfigSchema,
  type ProfileConfig,
  type RouterConfig,
} from "./schema.js";

export type TierKey =
  | "trivial"
  | "standard"
  | "complex"
  | "frontier"
  | "specialists.coding"
  | "specialists.reasoning"
  | "specialists.vision"
  | "specialists.long_context";

export interface RawConfigLoadResult {
  raw: Record<string, unknown>;
  resolvedPath: string;
  exists: boolean;
}

function asObject(val: unknown): Record<string, unknown> {
  if (val && typeof val === "object" && !Array.isArray(val)) {
    return val as Record<string, unknown>;
  }
  return {};
}

function defaultRawSkeleton(): Record<string, unknown> {
  return YAML.parse(YAML.stringify(RouterConfigSchema.parse({}))) as Record<
    string,
    unknown
  >;
}

/**
 * Loads raw YAML config without expanding `${ENV_VAR}` placeholders so secrets
 * remain environment references when editing and saving `config.yaml`.
 */
export function loadRawConfig(configPath = "config.yaml"): RawConfigLoadResult {
  const resolvedPath = path.resolve(configPath);
  if (fs.existsSync(resolvedPath)) {
    const text = fs.readFileSync(resolvedPath, "utf8");
    const parsed = asObject(YAML.parse(text));
    return { raw: parsed, resolvedPath, exists: true };
  }

  const packageExamplePath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../config.example.yaml",
  );
  const templateCandidates = [
    path.join(path.dirname(resolvedPath), "config.example.yaml"),
    path.resolve("config.example.yaml"),
    packageExamplePath,
  ];
  for (const tpl of templateCandidates) {
    if (fs.existsSync(tpl)) {
      const text = fs.readFileSync(tpl, "utf8");
      const parsed = asObject(YAML.parse(text));
      return { raw: parsed, resolvedPath, exists: false };
    }
  }

  return { raw: defaultRawSkeleton(), resolvedPath, exists: false };
}

/**
 * Validates raw YAML config by interpolating env vars on a deep copy without
 * mutating the raw object.
 */
export function validateRawConfig(
  raw: Record<string, unknown>,
  env: Record<string, string | undefined> = process.env,
): RouterConfig {
  const copy = structuredClone(raw);
  const interpolated = interpolateEnv(copy, env);
  const config = RouterConfigSchema.parse(interpolated);
  config.decisionModel.apiKeys = config.decisionModel.apiKeys
    .map((k) => k.trim())
    .filter((k) => k.length > 0);
  for (const p of Object.values(config.providers)) {
    p.apiKeys = p.apiKeys.map((k) => k.trim()).filter((k) => k.length > 0);
  }
  return config;
}

/**
 * Validates and saves raw YAML config atomically with `.bak` backup, keeping
 * `${ENV_VAR}` placeholders intact.
 */
export function saveRawConfig(
  configPath: string,
  raw: Record<string, unknown>,
  env: Record<string, string | undefined> = process.env,
): { writtenPath: string; backupPath?: string; config: RouterConfig } {
  const config = validateRawConfig(raw, env);
  const yamlText = YAML.stringify(raw);
  const { writtenPath, backupPath } = writeSetupConfig(configPath, yamlText);
  return {
    writtenPath,
    ...(backupPath ? { backupPath } : {}),
    config,
  };
}

/**
 * Updates `server` configuration fields on a raw config clone.
 */
export function updateServerSettings(
  raw: Record<string, unknown>,
  patch: {
    host?: string;
    port?: number;
    authToken?: string;
    dashboardEnabled?: boolean;
    dbPath?: string;
  },
): Record<string, unknown> {
  const next = structuredClone(raw);
  const server = asObject(next.server);
  if (patch.host !== undefined) server.host = patch.host.trim() || "127.0.0.1";
  if (patch.port !== undefined) {
    const p = Math.round(Number(patch.port));
    if (!Number.isFinite(p) || p < 1 || p > 65535) {
      throw new Error(`Invalid port: ${patch.port} (must be 1..65535)`);
    }
    server.port = p;
  }
  if (patch.authToken !== undefined) server.authToken = patch.authToken;
  if (patch.dashboardEnabled !== undefined) {
    server.dashboardEnabled = patch.dashboardEnabled;
  }
  if (patch.dbPath !== undefined) server.dbPath = patch.dbPath.trim() || "./data/router.db";
  next.server = server;
  return next;
}

/**
 * Updates `decisionModel` settings (classifier mode, timeout, inline self-answer)
 * on a raw config clone.
 */
export function updateClassifierSettings(
  raw: Record<string, unknown>,
  patch: {
    mode?: ClassifierSetupMode;
    customApi?: {
      provider: "openai" | "anthropic" | "gemini";
      baseUrl: string;
      modelId: string;
      apiKeyEnvVar?: string;
    };
    timeoutMs?: number;
    allowSelfAnswer?: boolean;
    maxContextChars?: number;
  },
): Record<string, unknown> {
  const next = structuredClone(raw);
  const dm = asObject(next.decisionModel);

  if (patch.customApi) {
    dm.provider = patch.customApi.provider;
    dm.baseUrl = patch.customApi.baseUrl;
    dm.models = [
      {
        id: patch.customApi.modelId,
        rpm: 60,
        rpd: 10_000,
      },
    ];
    dm.apiKeys = patch.customApi.apiKeyEnvVar
      ? [`\${${patch.customApi.apiKeyEnvVar}:-}`]
      : [];
    if (patch.timeoutMs === undefined && (!dm.timeoutMs || Number(dm.timeoutMs) < 1500)) {
      dm.timeoutMs = 3000;
    }
  } else if (patch.mode === "gemini-decisions") {
    dm.provider = "gemini";
    dm.baseUrl = "https://generativelanguage.googleapis.com/v1beta";
    dm.models = [
      {
        id: "gemini-decision-1",
        api: "decisions",
        rpm: 200,
        tpm: 50_000,
        rpd: 10_000,
      },
    ];
    const keys = Array.isArray(dm.apiKeys) ? dm.apiKeys : [];
    if (keys.length === 0) {
      dm.apiKeys = ["${GEMINI_API_KEY:-}", "${GEMINI_API_KEY_2:-}"];
    }
    if (patch.timeoutMs === undefined && (!dm.timeoutMs || Number(dm.timeoutMs) < 1500)) {
      dm.timeoutMs = 4000;
    }
  } else if (patch.mode === "gemini-flash") {
    dm.provider = "gemini";
    dm.baseUrl = "https://generativelanguage.googleapis.com/v1beta";
    dm.models = [
      { id: "gemini-3.5-flash-lite", api: "generateContent", rpm: 15, rpd: 1000 },
      { id: "gemini-3.5-flash", api: "generateContent", rpm: 10, rpd: 250 },
    ];
    const keys = Array.isArray(dm.apiKeys) ? dm.apiKeys : [];
    if (keys.length === 0) {
      dm.apiKeys = ["${GEMINI_API_KEY:-}", "${GEMINI_API_KEY_2:-}"];
    }
  } else if (patch.mode === "heuristic-only") {
    dm.provider = "heuristic";
    dm.apiKeys = [];
    dm.allowSelfAnswer = false;
  }

  if (patch.timeoutMs !== undefined) {
    const ms = Math.round(Number(patch.timeoutMs));
    if (!Number.isFinite(ms) || ms <= 0) {
      throw new Error(`Invalid timeoutMs: ${patch.timeoutMs}`);
    }
    dm.timeoutMs = ms;
  }
  if (patch.allowSelfAnswer !== undefined && patch.mode !== "heuristic-only") {
    dm.allowSelfAnswer = patch.allowSelfAnswer;
  }
  if (patch.maxContextChars !== undefined) {
    const chars = Math.round(Number(patch.maxContextChars));
    if (!Number.isFinite(chars) || chars <= 0) {
      throw new Error(`Invalid maxContextChars: ${patch.maxContextChars}`);
    }
    dm.maxContextChars = chars;
  }

  next.decisionModel = dm;
  return next;
}

/**
 * Updates a named routing profile on a raw config clone.
 */
export function updateProfileSettings(
  raw: Record<string, unknown>,
  profileName: string,
  patch: Partial<ProfileConfig>,
): Record<string, unknown> {
  const next = structuredClone(raw);
  const profiles = asObject(next.profiles);
  const existing = asObject(profiles[profileName]);
  profiles[profileName] = { ...existing, ...patch };
  next.profiles = profiles;
  return next;
}

/**
 * Updates `circuitBreaker` thresholds on a raw config clone.
 */
export function updateCircuitBreakerSettings(
  raw: Record<string, unknown>,
  patch: { failureThreshold?: number; cooldownSec?: number },
): Record<string, unknown> {
  const next = structuredClone(raw);
  const cb = asObject(next.circuitBreaker);
  if (patch.failureThreshold !== undefined) {
    const ft = Math.round(Number(patch.failureThreshold));
    if (!Number.isFinite(ft) || ft <= 0) {
      throw new Error(`Invalid failureThreshold: ${patch.failureThreshold}`);
    }
    cb.failureThreshold = ft;
  }
  if (patch.cooldownSec !== undefined) {
    const cs = Math.round(Number(patch.cooldownSec));
    if (!Number.isFinite(cs) || cs <= 0) {
      throw new Error(`Invalid cooldownSec: ${patch.cooldownSec}`);
    }
    cb.cooldownSec = cs;
  }
  next.circuitBreaker = cb;
  return next;
}

/**
 * Replaces the candidate list for a base tier or specialist slot on a raw config clone.
 */
export function updateTierCandidates(
  raw: Record<string, unknown>,
  tierKey: TierKey,
  candidates: CandidateRef[],
): Record<string, unknown> {
  const next = structuredClone(raw);
  const tiers = asObject(next.tiers);
  const cleaned = candidates.map((c) => ({
    provider: c.provider,
    model: c.model,
    ...(c.thinkingLevel ? { thinkingLevel: c.thinkingLevel } : {}),
  }));

  if (tierKey.startsWith("specialists.")) {
    const specKey = tierKey.slice("specialists.".length);
    const specialists = asObject(tiers.specialists);
    specialists[specKey] = cleaned;
    tiers.specialists = specialists;
  } else {
    tiers[tierKey] = cleaned;
  }

  next.tiers = tiers;
  return next;
}

/**
 * Enables (from `PROVIDER_CATALOG` with `${ENV_VAR:-}` placeholders) or disables a provider.
 */
export function toggleCatalogProvider(
  raw: Record<string, unknown>,
  providerId: string,
  enabled: boolean,
  acpProfiles = ["agy"],
): Record<string, unknown> {
  const next = structuredClone(raw);
  const providers = asObject(next.providers);

  if (!enabled) {
    delete providers[providerId];
    next.providers = providers;
    return next;
  }

  if (providers[providerId]) {
    next.providers = providers;
    return next;
  }

  const entry = PROVIDER_CATALOG.find((e) => e.id === providerId);
  if (!entry) {
    throw new Error(`Unknown catalog provider: ${providerId}`);
  }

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
    providers[providerId] = {
      type: "acp",
      acpProfiles: acpProfiles.length > 0 ? acpProfiles : ["agy"],
      timeoutMs: 300_000,
      acpDangerouslySkipPermissions: false,
      models,
    };
  } else {
    const keyExpr = entry.envKeyName ? `\${${entry.envKeyName}:-}` : "";
    providers[providerId] = {
      type: entry.type,
      baseUrl: entry.baseUrl,
      ...(keyExpr ? { apiKey: keyExpr } : {}),
      ...(entry.id === "gemini"
        ? {
            apiKeys: [
              "${GEMINI_API_KEY:-}",
              "${GEMINI_API_KEY_2:-}",
              "${GEMINI_API_KEY_3:-}",
              "${GEMINI_API_KEY_4:-}",
            ],
          }
        : {}),
      ...(entry.authHeader ? { authHeader: entry.authHeader } : {}),
      ...(entry.authPrefix !== undefined ? { authPrefix: entry.authPrefix } : {}),
      ...(entry.queryParams ? { queryParams: entry.queryParams } : {}),
      ...(entry.defaultHeaders ? { headers: entry.defaultHeaders } : {}),
      timeoutMs: entry.id === "gemini" ? 90_000 : 60_000,
      models,
    };
  }

  next.providers = providers;
  return next;
}

/**
 * Adds or updates a custom OpenAI/Anthropic/Gemini-compatible provider on a raw config clone.
 */
export function upsertCustomProviderRaw(
  raw: Record<string, unknown>,
  spec: CustomProviderWizardSpec,
): Record<string, unknown> {
  const next = structuredClone(raw);
  const providers = asObject(next.providers);
  const existing = asObject(providers[spec.id]);
  const existingModels = asObject(existing.models);
  const models: Record<string, Record<string, unknown>> = {};
  for (const m of spec.models) {
    const trimmed = m.trim();
    if (trimmed) {
      const prevMeta = asObject(existingModels[trimmed]);
      models[trimmed] = {
        contextWindow: 128_000,
        supportsTools: true,
        ...prevMeta,
      };
    }
  }
  const authHeader =
    spec.authHeader !== undefined
      ? spec.authHeader
      : typeof existing.authHeader === "string"
        ? existing.authHeader
        : undefined;
  const authPrefix =
    spec.authPrefix !== undefined
      ? spec.authPrefix
      : typeof existing.authPrefix === "string"
        ? existing.authPrefix
        : undefined;
  const queryParams =
    spec.queryParams !== undefined
      ? spec.queryParams
      : (asObject(existing.queryParams) as Record<string, string>);
  const headers =
    spec.headers !== undefined
      ? spec.headers
      : (asObject(existing.headers) as Record<string, string>);
  const timeoutMs =
    typeof existing.timeoutMs === "number" && Number.isFinite(existing.timeoutMs)
      ? existing.timeoutMs
      : 60_000;

  providers[spec.id] = {
    type: spec.type,
    baseUrl: spec.baseUrl,
    apiKey: spec.apiKeyEnvVar ? `\${${spec.apiKeyEnvVar}:-}` : "",
    ...(authHeader ? { authHeader } : {}),
    ...(authPrefix !== undefined ? { authPrefix } : {}),
    ...(Object.keys(queryParams).length > 0 ? { queryParams } : {}),
    ...(Object.keys(headers).length > 0 ? { headers } : {}),
    timeoutMs,
    models,
  };
  next.providers = providers;
  return next;
}

/**
 * Updates authHeader, authPrefix, queryParams, and custom HTTP headers on an existing provider.
 */
export function upsertProviderAuthHeadersRaw(
  raw: Record<string, unknown>,
  providerId: string,
  patch: {
    authHeader?: string;
    authPrefix?: string;
    queryParams?: Record<string, string>;
    headers?: Record<string, string>;
  },
): Record<string, unknown> {
  const next = structuredClone(raw);
  const providers = asObject(next.providers);
  const existing = asObject(providers[providerId]);
  if (Object.keys(existing).length === 0) {
    throw new Error(`Unknown provider: ${providerId}`);
  }
  const updated = { ...existing };
  if (patch.authHeader?.trim()) {
    updated.authHeader = patch.authHeader.trim();
  } else {
    delete updated.authHeader;
  }
  if (patch.authPrefix !== undefined) {
    updated.authPrefix = patch.authPrefix;
  } else {
    delete updated.authPrefix;
  }
  if (patch.queryParams && Object.keys(patch.queryParams).length > 0) {
    updated.queryParams = patch.queryParams;
  } else {
    delete updated.queryParams;
  }
  if (patch.headers && Object.keys(patch.headers).length > 0) {
    updated.headers = patch.headers;
  } else {
    delete updated.headers;
  }
  providers[providerId] = updated;
  next.providers = providers;
  return next;
}

/**
 * Replaces the `intercepts` list on a raw config clone.
 */
export function setInterceptRules(
  raw: Record<string, unknown>,
  rules: Array<{ pattern: string; profile: string }>,
): Record<string, unknown> {
  const next = structuredClone(raw);
  next.intercepts = rules
    .map((r) => ({ pattern: r.pattern.trim(), profile: r.profile.trim() }))
    .filter((r) => r.pattern && r.profile);
  return next;
}
