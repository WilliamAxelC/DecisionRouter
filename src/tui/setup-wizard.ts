import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { maskSecret } from "../config/env-file.js";
import { interpolateEnv } from "../config/loader.js";
import { RouterConfigSchema, type RouterConfig } from "../config/schema.js";
import { findCommandOnPath, resolveAcpBinary } from "../providers/acp-adapter.js";
import { joinUrl } from "../providers/base.js";
import {
  AutoCalibrator,
  estimateModelStrength,
  formatCandidateKey,
} from "../router/auto-calibrator.js";
import type { CandidateRef, ThinkingLevel } from "../types/ir.js";
import { ANSI, padAnsi, renderBox, truncateAnsi } from "./screen.js";
import { PROVIDER_CATALOG, type EnvDiscoveryResult } from "./setup.js";

export type WizardStep =
  | "source"
  | "acp"
  | "api"
  | "tiers"
  | "classifier"
  | "review";

export type WizardSourceMode = "hybrid" | "acp" | "api";

export type WizardClassifierKind =
  | "gemini-decisions"
  | "gemini-flash"
  | "openai-compat"
  | "anthropic"
  | "heuristic";

export type AcpAvailability = "bin" | "npx" | "missing";

export interface WizardAcpAgent {
  id: string;
  templateId?: string;
  usesProfiles?: boolean;
  label: string;
  enabled: boolean;
  command: string;
  args: string[];
  profiles: string[];
  cwd?: string;
  env: Record<string, string>;
  thinkingSuffix: boolean;
  availability: AcpAvailability;
  foundProfiles?: string[];
  models: string[];
  probed: boolean;
  probeNote?: string;
  custom?: boolean;
}

export interface WizardApiProvider {
  id: string;
  label: string;
  type: "openai" | "anthropic" | "gemini";
  enabled: boolean;
  baseUrl: string;
  envKeyName?: string;
  needsApiKey: boolean;
  authHeader?: string;
  authPrefix?: string;
  queryParams?: Record<string, string>;
  headers?: Record<string, string>;
  models: string[];
  liveModels: string[];
  custom?: boolean;
}

export interface SetupWizardState {
  step: WizardStep;
  sourceMode: WizardSourceMode;
  acpAgents: WizardAcpAgent[];
  apiProviders: WizardApiProvider[];
  tier1: CandidateRef[];
  tier2: CandidateRef[];
  tier3: CandidateRef[];
  codingSpecialistEnabled: boolean;
  codingSpecialist: CandidateRef[];
  tierLayout: "3tier-a" | "3tier-b";
  classifierKind: WizardClassifierKind;
  classifierProviderId?: string;
  classifierModelId?: string;
  classifierBaseUrl?: string;
  classifierEnvKey?: string;
  defaultProfile: "auto:quality" | "auto:balanced" | "auto:eco" | "auto";
  autoCalibrate: boolean;
  allowSelfAnswer: boolean;
  cascadeVerifyEnabled: boolean;
  host: string;
  port: number;
  authToken: string;
  sourceIdx: number;
  acpIdx: number;
  apiIdx: number;
  tiersIdx: number;
  classifierIdx: number;
  reviewIdx: number;
  dirty: boolean;
}

export interface AcpAgentTemplate {
  id: string;
  label: string;
  directCommands: string[];
  defaultCommand: string;
  defaultArgs: string[];
  npxPackage?: string;
  usesProfiles?: boolean;
  thinkingSuffix: boolean;
  defaultModels: string[];
}

export const ACP_AGENT_TEMPLATES: AcpAgentTemplate[] = [
  {
    id: "agy",
    label: "Antigravity ACP (agy profiles)",
    directCommands: ["agy"],
    defaultCommand: "agy",
    defaultArgs: ["acp", "--include-default-customizations=false", "--disable-telemetry"],
    usesProfiles: true,
    thinkingSuffix: true,
    defaultModels: [
      "gemini-4-hydrogen",
      "gemini-4-neon",
      "claude-opus-5-5",
      "claude-sonnet-5-5",
    ],
  },
  {
    id: "claude-code-acp",
    label: "Claude Code ACP (@zed-industries)",
    directCommands: ["claude-code-acp", "claude-agent-acp"],
    defaultCommand: "npx",
    defaultArgs: ["-y", "@zed-industries/claude-agent-acp"],
    npxPackage: "@zed-industries/claude-agent-acp",
    thinkingSuffix: false,
    defaultModels: ["claude-sonnet-4-6", "claude-opus-4-6", "claude-haiku-4-5"],
  },
  {
    id: "codex-acp",
    label: "Codex ACP (@zed-industries)",
    directCommands: ["codex-acp"],
    defaultCommand: "npx",
    defaultArgs: ["-y", "@zed-industries/codex-acp"],
    npxPackage: "@zed-industries/codex-acp",
    thinkingSuffix: false,
    defaultModels: ["gpt-5-codex", "o4-mini"],
  },
  {
    id: "opencode",
    label: "OpenCode ACP",
    directCommands: ["opencode"],
    defaultCommand: "opencode",
    defaultArgs: ["acp"],
    thinkingSuffix: false,
    defaultModels: ["default"],
  },
  {
    id: "gemini-cli",
    label: "Gemini CLI ACP",
    directCommands: ["gemini"],
    defaultCommand: "gemini",
    defaultArgs: ["--experimental-acp"],
    thinkingSuffix: false,
    defaultModels: ["gemini-3.5-flash", "gemini-3.5-flash-lite"],
  },
  {
    id: "goose",
    label: "Goose ACP",
    directCommands: ["goose"],
    defaultCommand: "goose",
    defaultArgs: ["acp"],
    thinkingSuffix: false,
    defaultModels: ["default"],
  },
];

export interface ExtraAcpAgentPreset {
  id: string;
  label: string;
  defaultCommand: string;
  defaultArgs: string[];
  directCommands: string[];
  installDirNames?: string[];
  relativeExe?: string;
  workingSubdir?: string;
  secretSubdir?: string;
  pythonNoUserSite?: boolean;
  thinkingSuffix: boolean;
  defaultModels: string[];
}

export const EXTRA_ACP_AGENT_PRESETS: ExtraAcpAgentPreset[] = [
  {
    id: "noc-cowork",
    label: "NOC Cowork (qwenpaw acp)",
    defaultCommand: "D:\\Program Files\\NOC Cowork\\Scripts\\qwenpaw.exe",
    defaultArgs: ["acp", "--agent", "default", "--local-diagnostics"],
    directCommands: ["noc-cowork"],
    installDirNames: ["NOC Cowork"],
    relativeExe: "Scripts\\qwenpaw.exe",
    workingSubdir: ".noccowork",
    secretSubdir: ".noccowork.secret",
    pythonNoUserSite: true,
    thinkingSuffix: false,
    defaultModels: ["default"],
  },
  {
    id: "gdeclaw",
    label: "GDEClaw (qwenpaw acp)",
    defaultCommand: "D:\\Program Files\\GDEClaw\\Scripts\\qwenpaw.exe",
    defaultArgs: ["acp", "--agent", "default", "--local-diagnostics"],
    directCommands: ["gdeclaw"],
    installDirNames: ["GDEClaw"],
    relativeExe: "Scripts\\qwenpaw.exe",
    workingSubdir: ".gdeclaw",
    secretSubdir: ".gdeclaw.secret",
    pythonNoUserSite: true,
    thinkingSuffix: false,
    defaultModels: ["default"],
  },
  {
    id: "csio-codev",
    label: "CSIO CoDev Studio (qwenpaw acp)",
    defaultCommand: "D:\\Program Files\\CSIO_CoDev_Studio\\Scripts\\qwenpaw.exe",
    defaultArgs: ["acp", "--agent", "default", "--local-diagnostics"],
    directCommands: ["csio-codev"],
    installDirNames: ["CSIO_CoDev_Studio", "CSIO CoDev Studio"],
    relativeExe: "Scripts\\qwenpaw.exe",
    workingSubdir: ".saworkbench",
    secretSubdir: ".saworkbench.secret",
    pythonNoUserSite: true,
    thinkingSuffix: false,
    defaultModels: ["default"],
  },
  {
    id: "qwenpaw",
    label: "QwenPaw / CoPaw ACP",
    defaultCommand: "qwenpaw",
    defaultArgs: ["acp", "--agent", "default", "--local-diagnostics"],
    directCommands: ["qwenpaw", "copaw"],
    pythonNoUserSite: true,
    thinkingSuffix: false,
    defaultModels: ["default"],
  },
  {
    id: "kimi",
    label: "Kimi CLI ACP",
    defaultCommand: "kimi",
    defaultArgs: ["acp"],
    directCommands: ["kimi"],
    thinkingSuffix: false,
    defaultModels: ["default"],
  },
  {
    id: "kiro-cli",
    label: "Kiro CLI ACP",
    defaultCommand: "kiro-cli",
    defaultArgs: ["acp"],
    directCommands: ["kiro-cli"],
    thinkingSuffix: false,
    defaultModels: ["default"],
  },
  {
    id: "auggie",
    label: "Auggie ACP",
    defaultCommand: "auggie",
    defaultArgs: ["--acp"],
    directCommands: ["auggie"],
    thinkingSuffix: false,
    defaultModels: ["default"],
  },
  {
    id: "cline",
    label: "Cline ACP",
    defaultCommand: "cline",
    defaultArgs: ["--acp"],
    directCommands: ["cline"],
    thinkingSuffix: false,
    defaultModels: ["default"],
  },
];

export interface WizardPreflightReport {
  ok: boolean;
  requiredMissingKeys: string[];
  unusedMissingKeys: string[];
  enabledAcpCount: number;
  enabledApiCount: number;
  warnings: string[];
}

const DEFAULT_AGY_PROFILES = ["agy", "agy2", "agy3", "agy4", "agy5"];

function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

function asArr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function checkCommandExists(
  cmd: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const trimmed = cmd.trim();
  if (!trimmed) return false;
  if (
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    /^[A-Za-z]:[\\/]/.test(trimmed) ||
    path.isAbsolute(trimmed)
  ) {
    return fs.existsSync(trimmed);
  }
  return Boolean(findCommandOnPath(trimmed, env, platform));
}

function findExtraPresetCommand(
  preset: ExtraAcpAgentPreset,
  opts?: {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    homeDir?: string;
    extraSearchRoots?: string[];
  },
): { command: string; found: boolean } {
  const env = opts?.env ?? process.env;
  const platform = opts?.platform ?? process.platform;
  const pathApi = platform === "win32" ? path.win32 : path.posix;

  for (const cmd of preset.directCommands) {
    if (checkCommandExists(cmd, env, platform)) {
      return { command: cmd, found: true };
    }
  }

  if (preset.installDirNames && preset.relativeExe) {
    const searchRoots: string[] = [...(opts?.extraSearchRoots ?? [])];
    if (platform === "win32") {
      searchRoots.push(
        "D:\\Program Files",
        "C:\\Program Files",
        env.ProgramFiles ?? "",
        env["ProgramFiles(x86)"] ?? "",
        env.LOCALAPPDATA ? pathApi.join(env.LOCALAPPDATA, "Programs") : "",
      );
    }
    const relNormalized = preset.relativeExe.replace(/[\\/]/g, path.sep);
    for (const root of searchRoots) {
      if (!root) continue;
      for (const dirName of preset.installDirNames) {
        const candidate = path.join(root, dirName, relNormalized);
        if (fs.existsSync(candidate)) {
          return { command: candidate, found: true };
        }
      }
    }
  }

  return { command: preset.defaultCommand, found: false };
}

function buildPresetEnv(
  preset: ExtraAcpAgentPreset,
  homeDir: string,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const envMap: Record<string, string> = {};
  if (preset.workingSubdir) {
    envMap.QWENPAW_WORKING_DIR = pathApi.join(homeDir, preset.workingSubdir);
  }
  if (preset.secretSubdir) {
    envMap.QWENPAW_SECRET_DIR = pathApi.join(homeDir, preset.secretSubdir);
  }
  if (preset.pythonNoUserSite) {
    envMap.PYTHONNOUSERSITE = "1";
  }
  return envMap;
}

/**
 * Instantiates a WizardAcpAgent pre-populated from `EXTRA_ACP_AGENT_PRESETS`
 * (e.g., NOC Cowork, GDEClaw, CSIO CoDev Studio, QwenPaw, Kimi, Kiro, Auggie, Cline).
 */
export function buildAcpAgentFromExtraPreset(
  presetId: string,
  opts?: {
    homeDir?: string;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    extraSearchRoots?: string[];
  },
): WizardAcpAgent | null {
  const preset = EXTRA_ACP_AGENT_PRESETS.find((p) => p.id === presetId);
  if (!preset) return null;
  const platform = opts?.platform ?? process.platform;
  const homeDir = opts?.homeDir ?? os.homedir();
  const resolved = findExtraPresetCommand(preset, {
    env: opts?.env,
    platform,
    homeDir,
    extraSearchRoots: opts?.extraSearchRoots,
  });
  return {
    id: preset.id,
    templateId: preset.id,
    usesProfiles: false,
    label: preset.label,
    enabled: resolved.found,
    command: resolved.command,
    args: [...preset.defaultArgs],
    profiles: [],
    env: buildPresetEnv(preset, homeDir, platform),
    thinkingSuffix: preset.thinkingSuffix,
    availability: resolved.found ? "bin" : "missing",
    models: [...preset.defaultModels],
    probed: false,
    custom: true,
  };
}

/**
 * Probes any OpenAI-compatible `/models` endpoint cleanly with timeout and `AbortSignal`.
 */
export async function probeOpenAICompatModels(opts: {
  baseUrl: string;
  apiKey?: string;
  authHeader?: string;
  authPrefix?: string;
  headers?: Record<string, string>;
  queryParams?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{
  ok: boolean;
  cancelled?: boolean;
  models: string[];
  error?: string;
  latencyMs: number;
}> {
  const t0 = performance.now();
  if (opts.signal?.aborted) {
    return { ok: false, cancelled: true, models: [], error: "Cancelled", latencyMs: 0 };
  }
  const ac = new AbortController();
  const timeoutMs = opts.timeoutMs ?? 4_000;
  const timer = setTimeout(
    () => ac.abort(new Error(`Timed out after ${timeoutMs}ms`)),
    timeoutMs,
  );
  timer.unref?.();
  const onParentAbort = () => ac.abort(new Error("Cancelled"));
  opts.signal?.addEventListener("abort", onParentAbort, { once: true });

  try {
    const url = joinUrl(opts.baseUrl, "/models", opts.queryParams);
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.apiKey?.trim()) {
      const hdrName = opts.authHeader ?? "authorization";
      const prefix =
        opts.authPrefix !== undefined
          ? opts.authPrefix
          : opts.authHeader
            ? ""
            : "Bearer ";
      headers[hdrName] = `${prefix}${opts.apiKey.trim()}`;
    }
    const res = await fetch(url, { headers, signal: ac.signal });
    if (!res.ok) {
      return {
        ok: false,
        models: [],
        error: `HTTP ${res.status}`,
        latencyMs: Math.round(performance.now() - t0),
      };
    }
    const rawText = await res.text();
    if (/text\/html/i.test(res.headers.get("content-type") ?? "") || /^\s*(?:<!doctype\b|<html\b)/i.test(rawText)) {
      return {
        ok: false,
        models: [],
        error: `Returned HTML (${res.status}; check /v1 baseUrl or proxy/SSO gate)`,
        latencyMs: Math.round(performance.now() - t0),
      };
    }
    const json = JSON.parse(rawText) as { data?: Array<{ id?: unknown }> };
    const models = (json.data ?? [])
      .map((m) => String(m.id ?? "").trim())
      .filter(Boolean);
    return {
      ok: true,
      models,
      latencyMs: Math.round(performance.now() - t0),
    };
  } catch (err) {
    const cancelled = Boolean(opts.signal?.aborted);
    return {
      ok: false,
      cancelled,
      models: [],
      error: cancelled
        ? "Cancelled by user"
        : err instanceof Error
          ? err.message
          : String(err),
      latencyMs: Math.round(performance.now() - t0),
    };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onParentAbort);
  }
}

/**
 * Passively discovers built-in ACP agent availability (and installed QwenPaw/lesser-known ACP
 * presets on disk/PATH) in <50ms without spawning subprocesses.
 */
export function discoverAcpAgentTemplates(opts?: {
  binDir?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  extraSearchRoots?: string[];
}): WizardAcpAgent[] {
  const env = opts?.env ?? process.env;
  const platform = opts?.platform ?? process.platform;
  const homeDir = opts?.homeDir ?? os.homedir();
  const hasNpx = Boolean(findCommandOnPath("npx", env, platform));

  const core: WizardAcpAgent[] = ACP_AGENT_TEMPLATES.map((tpl) => {
    if (tpl.usesProfiles) {
      const foundProfiles: string[] = [];
      for (const prof of DEFAULT_AGY_PROFILES) {
        const resolved = resolveAcpBinary(prof, opts?.binDir, opts?.homeDir, platform);
        const exists =
          path.isAbsolute(resolved.command) && fs.existsSync(resolved.command);
        if (exists) foundProfiles.push(prof);
      }
      return {
        id: tpl.id,
        templateId: tpl.id,
        usesProfiles: true,
        label: tpl.label,
        enabled: false,
        command: tpl.defaultCommand,
        args: [...tpl.defaultArgs],
        profiles: foundProfiles.length > 0 ? foundProfiles : ["agy"],
        env: {},
        thinkingSuffix: tpl.thinkingSuffix,
        availability: foundProfiles.length > 0 ? "bin" : "missing",
        foundProfiles,
        models: [...tpl.defaultModels],
        probed: false,
      };
    }

    let directFound: string | undefined;
    for (const cmd of tpl.directCommands) {
      if (checkCommandExists(cmd, env, platform)) {
        directFound = cmd;
        break;
      }
    }

    if (directFound) {
      return {
        id: tpl.id,
        templateId: tpl.id,
        usesProfiles: false,
        label: tpl.label,
        enabled: false,
        command: directFound,
        args: tpl.npxPackage ? [] : [...tpl.defaultArgs],
        profiles: [],
        env: {},
        thinkingSuffix: tpl.thinkingSuffix,
        availability: "bin",
        models: [...tpl.defaultModels],
        probed: false,
      };
    }

    if (tpl.npxPackage && hasNpx) {
      return {
        id: tpl.id,
        templateId: tpl.id,
        usesProfiles: false,
        label: tpl.label,
        enabled: false,
        command: "npx",
        args: ["-y", tpl.npxPackage],
        profiles: [],
        env: {},
        thinkingSuffix: tpl.thinkingSuffix,
        availability: "npx",
        models: [...tpl.defaultModels],
        probed: false,
      };
    }

    return {
      id: tpl.id,
      templateId: tpl.id,
      usesProfiles: false,
      label: tpl.label,
      enabled: false,
      command: tpl.defaultCommand,
      args: [...tpl.defaultArgs],
      profiles: [],
      env: {},
      thinkingSuffix: tpl.thinkingSuffix,
      availability: "missing",
      models: [...tpl.defaultModels],
      probed: false,
    };
  });

  // Auto-surface any installed QwenPaw/lesser-known ACP agents detected on disk/PATH
  for (const preset of EXTRA_ACP_AGENT_PRESETS) {
    const resolved = findExtraPresetCommand(preset, {
      env,
      platform,
      homeDir,
      extraSearchRoots: opts?.extraSearchRoots,
    });
    if (resolved.found) {
      core.push({
        id: preset.id,
        templateId: preset.id,
        usesProfiles: false,
        label: preset.label,
        enabled: false,
        command: resolved.command,
        args: [...preset.defaultArgs],
        profiles: [],
        env: buildPresetEnv(preset, homeDir, platform),
        thinkingSuffix: preset.thinkingSuffix,
        availability: "bin",
        models: [...preset.defaultModels],
        probed: false,
        custom: true,
      });
    }
  }

  return core;
}

function getEnvKeyValue(
  keyName: string | undefined,
  envValues: Record<string, string>,
  env: Record<string, string | undefined> = process.env,
): string {
  if (!keyName) return "";
  if (envValues[keyName]?.trim()) return envValues[keyName].trim();
  const direct = env[keyName];
  if (direct?.trim()) return direct.trim();
  const lower = keyName.toLowerCase();
  const matched = Object.keys(env).find((k) => k.toLowerCase() === lower);
  return matched ? (env[matched]?.trim() ?? "") : "";
}

function countGeminiKeys(
  envValues: Record<string, string>,
  env: Record<string, string | undefined> = process.env,
): number {
  let count = 0;
  for (const name of [
    "GEMINI_API_KEY",
    "GEMINI_API_KEY_2",
    "GEMINI_API_KEY_3",
    "GEMINI_API_KEY_4",
  ]) {
    if (getEnvKeyValue(name, envValues, env)) count += 1;
  }
  return count;
}

/**
 * Returns the ordered sequence of steps for the chosen `sourceMode`.
 */
export function getWizardStepsForSource(sourceMode: WizardSourceMode): WizardStep[] {
  if (sourceMode === "acp") {
    return ["source", "acp", "tiers", "classifier", "review"];
  }
  if (sourceMode === "api") {
    return ["source", "api", "tiers", "classifier", "review"];
  }
  return ["source", "acp", "api", "tiers", "classifier", "review"];
}

export function createSetupWizardState(opts: {
  rawConfig?: Record<string, unknown>;
  configExists: boolean;
  discovery: EnvDiscoveryResult | null;
  envValues: Record<string, string>;
  binDir?: string;
  homeDir?: string;
}): SetupWizardState {
  const envValues = opts.envValues;
  const acpAgents = discoverAcpAgentTemplates({
    binDir: opts.binDir,
    homeDir: opts.homeDir,
  });

  if (opts.discovery?.acpAvailableModels.length) {
    const agy = acpAgents.find((a) => a.id === "agy");
    if (agy) {
      agy.models = opts.discovery.acpAvailableModels.map((m) => m.modelId);
      agy.probed = true;
    }
  }

  const apiProviders: WizardApiProvider[] = PROVIDER_CATALOG.filter(
    (e) => e.type !== "acp",
  ).map((e) => {
    const liveModels =
      e.id === "ollama"
        ? (opts.discovery?.ollamaModels ?? [])
        : e.id === "lmstudio"
          ? (opts.discovery?.lmStudioModels ?? [])
          : [];
    const defaultModels = e.defaultModels.map((m) => m.id);
    const models = liveModels.length > 0 ? [...liveModels] : defaultModels;
    const hasKey = e.envKeyName
      ? Boolean(getEnvKeyValue(e.envKeyName, envValues))
      : false;
    const hasLocal = liveModels.length > 0;
    return {
      id: e.id,
      label: e.label,
      type: e.type as "openai" | "anthropic" | "gemini",
      enabled: !opts.configExists && (hasKey || hasLocal),
      baseUrl: e.baseUrl,
      envKeyName: e.envKeyName,
      needsApiKey: e.needsApiKey,
      authHeader: e.authHeader,
      authPrefix: e.authPrefix,
      queryParams: e.queryParams,
      headers: e.defaultHeaders,
      models,
      liveModels,
    };
  });

  const anyAcpFound = acpAgents.some((a) => a.availability === "bin");
  const anyApiFound = apiProviders.some((p) => p.enabled);

  if (!opts.configExists) {
    for (const a of acpAgents) {
      if (a.availability === "bin") a.enabled = true;
    }
  }

  let sourceMode: WizardSourceMode =
    anyAcpFound && anyApiFound
      ? "hybrid"
      : anyAcpFound
        ? "acp"
        : "api";

  let tier1: CandidateRef[] = [];
  let tier2: CandidateRef[] = [];
  let tier3: CandidateRef[] = [];
  let codingSpecialistEnabled = true;
  let codingSpecialist: CandidateRef[] = [];
  let tierLayout: "3tier-a" | "3tier-b" = "3tier-a";
  let classifierKind: WizardClassifierKind =
    countGeminiKeys(envValues) > 0 ? "gemini-decisions" : "heuristic";
  let classifierProviderId: string | undefined;
  let classifierModelId: string | undefined;
  let classifierBaseUrl: string | undefined;
  let classifierEnvKey: string | undefined;
  let defaultProfile: SetupWizardState["defaultProfile"] = "auto:quality";
  let autoCalibrate = true;
  let allowSelfAnswer = classifierKind !== "heuristic";
  let cascadeVerifyEnabled = true;
  let host = "127.0.0.1";
  let port = 4000;
  let authToken = "${ROUTER_AUTH_TOKEN:-}";

  if (opts.configExists && opts.rawConfig) {
    const raw = opts.rawConfig;
    const srv = asObj(raw.server);
    host = String(srv.host ?? "127.0.0.1");
    port = Number(srv.port ?? 4000) || 4000;
    authToken = String(srv.authToken ?? "${ROUTER_AUTH_TOKEN:-}");

    const rawProviders = asObj(raw.providers);
    let enabledAcpFromCfg = 0;
    let enabledApiFromCfg = 0;

    for (const [pid, pVal] of Object.entries(rawProviders)) {
      const pObj = asObj(pVal);
      const pType = String(pObj.type ?? "openai");
      const modelIds = Object.keys(asObj(pObj.models));

      if (pType === "acp") {
        enabledAcpFromCfg += 1;
        const profs = asArr(pObj.acpProfiles).map((x) => String(x));
        const cmd = typeof pObj.acpCommand === "string" ? pObj.acpCommand : undefined;
        const args = Array.isArray(pObj.acpArgs)
          ? pObj.acpArgs.map((x) => String(x))
          : undefined;
        const rawEnvObj = asObj(pObj.acpEnv);
        const parsedEnv: Record<string, string> = {};
        for (const [ek, ev] of Object.entries(rawEnvObj)) {
          if (typeof ev === "string") parsedEnv[ek] = ev;
        }
        const existingIdx = acpAgents.findIndex(
          (a) => a.id === pid || (pid === "acp" && a.id === "agy"),
        );
        if (existingIdx >= 0) {
          const target = acpAgents[existingIdx];
          target.id = pid; // preserve "acp" or "agy" id cleanly
          target.enabled = true;
          if (cmd) target.command = cmd;
          if (args) target.args = args;
          if (profs.length > 0) target.profiles = profs;
          if (typeof pObj.acpCwd === "string") target.cwd = pObj.acpCwd;
          if (Object.keys(parsedEnv).length > 0) target.env = parsedEnv;
          if (typeof pObj.acpThinkingSuffix === "boolean") {
            target.thinkingSuffix = pObj.acpThinkingSuffix;
          }
          if (modelIds.length > 0) target.models = modelIds;
        } else {
          acpAgents.push({
            id: pid,
            label: `Custom ACP (${cmd ?? pid})`,
            enabled: true,
            command: cmd ?? pid,
            args: args ?? [],
            profiles: profs,
            cwd: typeof pObj.acpCwd === "string" ? pObj.acpCwd : undefined,
            env: parsedEnv,
            thinkingSuffix: Boolean(pObj.acpThinkingSuffix),
            availability: checkCommandExists(cmd ?? pid) ? "bin" : "missing",
            models: modelIds.length > 0 ? modelIds : ["default"],
            probed: false,
            custom: true,
          });
        }
      } else if (pType === "openai" || pType === "anthropic" || pType === "gemini") {
        enabledApiFromCfg += 1;
        const existing = apiProviders.find((p) => p.id === pid);
        if (existing) {
          existing.enabled = true;
          if (typeof pObj.baseUrl === "string" && pObj.baseUrl) {
            existing.baseUrl = pObj.baseUrl;
          }
          if (modelIds.length > 0) existing.models = modelIds;
        } else {
          const keyRef = String(pObj.apiKey ?? "");
          const envVarMatch = /\$\{([A-Za-z_][A-Za-z0-9_]*)/.exec(keyRef);
          apiProviders.push({
            id: pid,
            label: `Custom (${String(pObj.baseUrl ?? pid)})`,
            type: pType,
            enabled: true,
            baseUrl: String(pObj.baseUrl ?? "http://127.0.0.1:8000/v1"),
            envKeyName: envVarMatch?.[1],
            needsApiKey: Boolean(envVarMatch?.[1]),
            authHeader: typeof pObj.authHeader === "string" ? pObj.authHeader : undefined,
            authPrefix: typeof pObj.authPrefix === "string" ? pObj.authPrefix : undefined,
            models: modelIds.length > 0 ? modelIds : ["default-model"],
            liveModels: [],
            custom: true,
          });
        }
      }
    }

    if (enabledAcpFromCfg > 0 && enabledApiFromCfg > 0) sourceMode = "hybrid";
    else if (enabledAcpFromCfg > 0) sourceMode = "acp";
    else if (enabledApiFromCfg > 0) sourceMode = "api";

    const rawTiers = asObj(raw.tiers);
    const mapCands = (list: unknown): CandidateRef[] =>
      asArr(list)
        .map((c) => asObj(c))
        .filter((o) => typeof o.provider === "string" && typeof o.model === "string")
        .map((o) => ({
          provider: String(o.provider),
          model: String(o.model),
          ...(typeof o.thinkingLevel === "string"
            ? { thinkingLevel: o.thinkingLevel as ThinkingLevel }
            : {}),
        }));
    const trivial = mapCands(rawTiers.trivial);
    const standard = mapCands(rawTiers.standard);
    const complex = mapCands(rawTiers.complex);
    const frontier = mapCands(rawTiers.frontier);
    const coding = mapCands(asObj(rawTiers.specialists).coding);

    const sameChain = (a: CandidateRef[], b: CandidateRef[]) =>
      a.length > 0 &&
      b.length > 0 &&
      a[0].provider === b[0].provider &&
      a[0].model === b[0].model &&
      a[0].thinkingLevel === b[0].thinkingLevel;

    if (
      !sameChain(trivial, standard) &&
      sameChain(complex, frontier) &&
      standard.length > 0
    ) {
      tierLayout = "3tier-b";
      tier1 = trivial;
      tier2 = standard;
      tier3 = frontier;
    } else {
      tierLayout = "3tier-a";
      tier1 = standard.length > 0 ? standard : trivial;
      tier2 = complex;
      tier3 = frontier;
    }
    codingSpecialistEnabled = coding.length > 0;
    codingSpecialist = coding;

    const dm = asObj(raw.decisionModel);
    const dmProv = String(dm.provider ?? "gemini");
    const dmModels = asArr(dm.models).map((m) => asObj(m));
    const dmKeys = asArr(dm.apiKeys);
    if (dmProv === "heuristic" || (dmProv === "gemini" && dmKeys.length === 0)) {
      classifierKind = "heuristic";
    } else if (dmProv === "openai") {
      classifierKind = "openai-compat";
      classifierModelId = String(dmModels[0]?.id ?? "qwen3.5:9b");
      classifierBaseUrl = String(dm.baseUrl ?? "http://127.0.0.1:11434/v1");
    } else if (dmProv === "anthropic") {
      classifierKind = "anthropic";
      classifierModelId = String(dmModels[0]?.id ?? "claude-haiku-4-5");
    } else if (
      dmModels.some((m) => m.api === "decisions" || m.id === "gemini-decision-1")
    ) {
      classifierKind = "gemini-decisions";
    } else {
      classifierKind = "gemini-flash";
      classifierModelId = String(dmModels[0]?.id ?? "gemini-3.5-flash-lite");
    }

    const profiles = asObj(raw.profiles);
    if (profiles["auto:quality"]) defaultProfile = "auto:quality";
    else if (profiles["auto:balanced"]) defaultProfile = "auto:balanced";
    else if (profiles["auto:eco"]) defaultProfile = "auto:eco";
    else defaultProfile = "auto";
    const activeProf = asObj(profiles[defaultProfile] ?? profiles.auto);
    autoCalibrate = activeProf.autoCalibrate !== false;
    cascadeVerifyEnabled = activeProf.cascadeVerifyEnabled !== false;
    allowSelfAnswer =
      classifierKind === "heuristic" ? false : dm.allowSelfAnswer !== false;
  }

  const state: SetupWizardState = {
    step: "source",
    sourceMode,
    acpAgents,
    apiProviders,
    tier1,
    tier2,
    tier3,
    codingSpecialistEnabled,
    codingSpecialist,
    tierLayout,
    classifierKind,
    classifierProviderId,
    classifierModelId,
    classifierBaseUrl,
    classifierEnvKey,
    defaultProfile,
    autoCalibrate,
    allowSelfAnswer,
    cascadeVerifyEnabled,
    host,
    port,
    authToken,
    sourceIdx: sourceMode === "hybrid" ? 0 : sourceMode === "acp" ? 1 : 2,
    acpIdx: acpAgents.length > 0 ? 1 : 0,
    apiIdx: apiProviders.length > 0 ? 1 : 0,
    tiersIdx: 0,
    classifierIdx:
      classifierKind === "gemini-decisions"
        ? 0
        : classifierKind === "gemini-flash"
          ? 1
          : classifierKind === "openai-compat"
            ? 2
            : classifierKind === "anthropic"
              ? 3
              : 4,
    reviewIdx: 0,
    dirty: false,
  };

  if (state.tier1.length === 0 || state.tier2.length === 0 || state.tier3.length === 0) {
    autoPopulateTiersFromDraft(state);
  }
  return state;
}

export interface WizardPoolCandidate {
  ref: CandidateRef;
  label: string;
  tag: string;
  supportsThinking: boolean;
  strength: number;
}

/**
 * Returns ONLY models from the user's currently enabled ACP agents & API providers
 * in the active `sourceMode`.
 */
export function getWizardEnabledPool(
  draft: SetupWizardState,
): WizardPoolCandidate[] {
  const out: WizardPoolCandidate[] = [];
  const includeAcp = draft.sourceMode === "hybrid" || draft.sourceMode === "acp";
  const includeApi = draft.sourceMode === "hybrid" || draft.sourceMode === "api";
  const estimateWithPricing = (ref: CandidateRef, outputPer1M?: number): number => {
    const pseudoCfg = {
      providers: {
        [ref.provider]: {
          models: {
            [ref.model]: {
              ...(outputPer1M !== undefined ? { outputPer1M } : {}),
            },
          },
        },
      },
    } as unknown as RouterConfig;
    return estimateModelStrength(pseudoCfg, ref).strength;
  };

  if (includeAcp) {
    for (const agent of draft.acpAgents) {
      if (!agent.enabled) continue;
      for (const m of agent.models.length > 0 ? agent.models : ["default"]) {
        const ref: CandidateRef = { provider: agent.id, model: m };
        out.push({
          ref,
          label: `${agent.id}/${m}`,
          tag: agent.probed ? "ACP probed" : "ACP",
          supportsThinking: agent.thinkingSuffix,
          strength: estimateWithPricing(ref),
        });
      }
    }
  }

  if (includeApi) {
    for (const prov of draft.apiProviders) {
      if (!prov.enabled) continue;
      const cat = PROVIDER_CATALOG.find((c) => c.id === prov.id);
      for (const m of prov.models.length > 0 ? prov.models : ["default-model"]) {
        const spec = cat?.defaultModels.find((d) => d.id === m);
        const ref: CandidateRef = { provider: prov.id, model: m };
        const isLocal = !prov.needsApiKey;
        const priceHint =
          spec?.inputPer1M !== undefined
            ? `$${spec.inputPer1M}/$${spec.outputPer1M ?? 0}`
            : isLocal
              ? "(free)"
              : prov.type;
        out.push({
          ref,
          label: `${prov.id}/${m}`,
          tag: `${isLocal ? "Local" : "API"} ${priceHint}`,
          supportsThinking: prov.type === "gemini",
          strength: estimateWithPricing(ref, spec?.outputPer1M),
        });
      }
    }
  }

  return out;
}

export function doesCandidateSupportThinking(
  draft: SetupWizardState,
  providerId: string,
): boolean {
  const acp = draft.acpAgents.find((a) => a.id === providerId);
  if (acp) return acp.thinkingSuffix;
  const api = draft.apiProviders.find((p) => p.id === providerId);
  if (api) return api.type === "gemini";
  return false;
}

/**
 * Automatically populates 3 tiers + Coding specialist from enabled Step 2 backends.
 */
export function autoPopulateTiersFromDraft(
  draft: SetupWizardState,
  forceOverwrite = false,
): void {
  const pool = getWizardEnabledPool(draft);
  if (pool.length === 0) return;

  const sorted = [...pool].sort((a, b) => a.strength - b.strength);
  const poolKeys = new Set(pool.map((p) => `${p.ref.provider}/${p.ref.model}`));
  const isStillValid = (c: CandidateRef) =>
    poolKeys.has(`${c.provider}/${c.model}`);

  const lowPick = sorted[0].ref;
  const midIdx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) / 2));
  const midPick = sorted[midIdx].ref;
  const highPick = sorted[sorted.length - 1].ref;

  const withThinking = (ref: CandidateRef, level: ThinkingLevel): CandidateRef =>
    doesCandidateSupportThinking(draft, ref.provider) &&
    !/flash|gemma/i.test(ref.model)
      ? { ...ref, thinkingLevel: level }
      : { ...ref };

  if (forceOverwrite || draft.tier1.length === 0 || !draft.tier1.every(isStillValid)) {
    draft.tier1 = [withThinking(lowPick, "LOW")];
    if (sorted.length > 1 && sorted[1].ref.provider !== lowPick.provider) {
      draft.tier1.push(sorted[1].ref);
    }
  }

  if (forceOverwrite || draft.tier2.length === 0 || !draft.tier2.every(isStillValid)) {
    draft.tier2 = [withThinking(midPick, "LOW")];
  }

  if (forceOverwrite || draft.tier3.length === 0 || !draft.tier3.every(isStillValid)) {
    draft.tier3 = [withThinking(highPick, "HIGH")];
  }

  if (
    forceOverwrite ||
    draft.codingSpecialist.length === 0 ||
    !draft.codingSpecialist.every(isStillValid)
  ) {
    const codingBest =
      [...sorted]
        .reverse()
        .find((c) => /claude|codex|coder|deepseek|opus|sonnet/i.test(c.ref.model))
        ?.ref ?? highPick;
    draft.codingSpecialist = [withThinking(codingBest, "HIGH")];
  }
}

export function getEnabledBackendsCount(draft: SetupWizardState): {
  acp: number;
  api: number;
  total: number;
} {
  const acp =
    draft.sourceMode === "api"
      ? 0
      : draft.acpAgents.filter((a) => a.enabled).length;
  const api =
    draft.sourceMode === "acp"
      ? 0
      : draft.apiProviders.filter((p) => p.enabled).length;
  return { acp, api, total: acp + api };
}

function buildModelMap(
  providerId: string,
  modelIds: string[],
  isLocal = false,
): Record<string, Record<string, unknown>> {
  const cat = PROVIDER_CATALOG.find((e) => e.id === providerId);
  const out: Record<string, Record<string, unknown>> = {};
  for (const id of modelIds) {
    const trimmed = id.trim();
    if (!trimmed) continue;
    const spec = cat?.defaultModels.find((m) => m.id === trimmed);
    out[trimmed] = {
      contextWindow: spec?.contextWindow ?? 128_000,
      supportsVision: spec?.supportsVision ?? false,
      supportsTools: spec?.supportsTools ?? true,
      ...(spec?.inputPer1M !== undefined
        ? { inputPer1M: spec.inputPer1M }
        : isLocal
          ? { inputPer1M: 0 }
          : {}),
      ...(spec?.cachedInputPer1M !== undefined
        ? { cachedInputPer1M: spec.cachedInputPer1M }
        : isLocal
          ? { cachedInputPer1M: 0 }
          : {}),
      ...(spec?.outputPer1M !== undefined
        ? { outputPer1M: spec.outputPer1M }
        : isLocal
          ? { outputPer1M: 0 }
          : {}),
    };
  }
  if (Object.keys(out).length === 0) {
    out.default = { contextWindow: 128_000, supportsTools: true };
  }
  return out;
}

const UNCONFIGURED_BUILTIN_ACP_PREFIXES = new Set([
  "github-models",
  "openai",
  "azure-openai",
  "anthropic",
  "google",
  "gemini",
  "volcengine",
  "volcengine-coding-plan",
  "aliyun",
  "aliyun-coding-plan",
  "dashscope",
  "deepseek",
  "mistral",
  "groq",
  "together",
  "openrouter",
  "xai",
  "cohere",
  "fireworks",
  "perplexity",
  "bedrock",
  "vertex",
  "moonshot",
  "zhipu",
  "baichuan",
  "minimax",
  "yi",
  "siliconflow",
]);

/**
 * Filters large multi-backend QwenPaw catalogs down to `currentModelId` and configured
 * custom provider prefixes while omitting unconfigured built-in catalog entries.
 */
export function filterDiscoveredAcpModels(
  models: Array<{ modelId: string; name?: string }>,
  opts?: { currentModelId?: string; isQwenPaw?: boolean },
): string[] {
  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const m of models) {
    const id = m.modelId?.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    uniqueIds.push(id);
  }
  if (!opts?.isQwenPaw || uniqueIds.length <= 25) {
    return uniqueIds;
  }

  const prefixOf = (id: string): string | undefined => {
    const idx = id.indexOf(":");
    return idx > 0 ? id.slice(0, idx).toLowerCase() : undefined;
  };
  const activeId = opts.currentModelId?.trim();
  const activePrefix = activeId ? prefixOf(activeId) : undefined;

  const filtered = uniqueIds.filter((id) => {
    if (activeId && id === activeId) return true;
    const pref = prefixOf(id);
    if (!pref) return true;
    if (activePrefix && pref === activePrefix) return true;
    return !UNCONFIGURED_BUILTIN_ACP_PREFIXES.has(pref);
  });

  if (filtered.length > 0) return filtered;
  if (activeId && seen.has(activeId)) return [activeId];
  return uniqueIds.slice(0, 12);
}

/**
 * Compiles the current SetupWizardState into:
 * - placeholder-safe `rawConfig` (never hardcodes API keys)
 * - validated `RouterConfig`
 * - formatted YAML text
 * - pre-flight readiness & missing-key report
 */
export function buildConfigFromWizardDraft(
  draft: SetupWizardState,
  envValues: Record<string, string> = {},
  env: Record<string, string | undefined> = process.env,
): {
  rawConfig: Record<string, unknown>;
  config: RouterConfig;
  yaml: string;
  preflight: WizardPreflightReport;
} {
  const providers: Record<string, Record<string, unknown>> = {};
  const includeAcp = draft.sourceMode === "hybrid" || draft.sourceMode === "acp";
  const includeApi = draft.sourceMode === "hybrid" || draft.sourceMode === "api";

  if (includeAcp) {
    for (const agent of draft.acpAgents) {
      if (!agent.enabled) continue;
      const models = buildModelMap(agent.id, agent.models, false);
      const isProfilePool = agent.profiles.length > 0 && !agent.custom && agent.command === "agy";
      providers[agent.id] = {
        type: "acp",
        ...(isProfilePool
          ? { acpProfiles: agent.profiles }
          : {
              acpCommand: agent.command,
              acpArgs: agent.args,
              ...(agent.profiles.length > 0 ? { acpProfiles: agent.profiles } : {}),
            }),
        ...(agent.cwd ? { acpCwd: agent.cwd } : {}),
        ...(Object.keys(agent.env).length > 0 ? { acpEnv: agent.env } : {}),
        acpThinkingSuffix: agent.thinkingSuffix,
        timeoutMs: 300_000,
        acpDangerouslySkipPermissions: false,
        models,
      };
    }
  }

  if (includeApi) {
    for (const prov of draft.apiProviders) {
      if (!prov.enabled) continue;
      const models = buildModelMap(prov.id, prov.models, !prov.needsApiKey);
      if (prov.id === "gemini") {
        const gemKeys = [
          "GEMINI_API_KEY",
          "GEMINI_API_KEY_2",
          "GEMINI_API_KEY_3",
          "GEMINI_API_KEY_4",
        ];
        const present = gemKeys.filter((k) => Boolean(getEnvKeyValue(k, envValues, env)));
        const keyList = (present.length > 0 ? present : ["GEMINI_API_KEY"]).map(
          (k) => `\${${k}:-}`,
        );
        providers[prov.id] = {
          type: prov.type,
          baseUrl: prov.baseUrl,
          apiKey: keyList[0],
          apiKeys: keyList,
          timeoutMs: 90_000,
          models,
        };
      } else {
        providers[prov.id] = {
          type: prov.type,
          baseUrl: prov.baseUrl,
          ...(prov.envKeyName ? { apiKey: `\${${prov.envKeyName}:-}` } : {}),
          ...(prov.authHeader ? { authHeader: prov.authHeader } : {}),
          ...(prov.authPrefix !== undefined ? { authPrefix: prov.authPrefix } : {}),
          ...(prov.queryParams && Object.keys(prov.queryParams).length > 0
            ? { queryParams: prov.queryParams }
            : {}),
          ...(prov.headers && Object.keys(prov.headers).length > 0
            ? { headers: prov.headers }
            : {}),
          timeoutMs: 60_000,
          models,
        };
      }
    }
  }

  // Ensure every referenced tier candidate exists under providers
  const allRefs = [
    ...draft.tier1,
    ...draft.tier2,
    ...draft.tier3,
    ...(draft.codingSpecialistEnabled ? draft.codingSpecialist : []),
  ];
  for (const ref of allRefs) {
    const pObj = providers[ref.provider];
    if (pObj) {
      const mMap = asObj(pObj.models);
      if (!mMap[ref.model]) {
        mMap[ref.model] = { contextWindow: 128_000, supportsTools: true };
        pObj.models = mMap;
      }
    }
  }

  const cleanRefs = (list: CandidateRef[]) =>
    list
      .filter((c) => Boolean(providers[c.provider]))
      .map((c) => ({
        provider: c.provider,
        model: c.model,
        ...(c.thinkingLevel && doesCandidateSupportThinking(draft, c.provider)
          ? { thinkingLevel: c.thinkingLevel }
          : {}),
      }));

  const t1 = cleanRefs(draft.tier1);
  const t2 = cleanRefs(draft.tier2);
  const t3 = cleanRefs(draft.tier3);
  const coding = draft.codingSpecialistEnabled ? cleanRefs(draft.codingSpecialist) : [];

  const tiers =
    draft.tierLayout === "3tier-b"
      ? {
          trivial: t1,
          standard: t2.length > 0 ? t2 : t1,
          complex: t3.length > 0 ? t3 : t2,
          frontier: t3.length > 0 ? t3 : t2,
          specialists: {
            vision: t2,
            long_context: t2,
            coding,
            reasoning: t3,
          },
        }
      : {
          trivial: t1,
          standard: t1,
          complex: t2.length > 0 ? t2 : t1,
          frontier: t3.length > 0 ? t3 : t2,
          specialists: {
            vision: t2,
            long_context: t2,
            coding,
            reasoning: t3,
          },
        };

  // Classifier config
  const gemPlaceholders = (() => {
    const present = [
      "GEMINI_API_KEY",
      "GEMINI_API_KEY_2",
      "GEMINI_API_KEY_3",
      "GEMINI_API_KEY_4",
    ].filter((k) => Boolean(getEnvKeyValue(k, envValues, env)));
    return (present.length > 0 ? present : ["GEMINI_API_KEY"]).map(
      (k) => `\${${k}:-}`,
    );
  })();

  let decisionModel: Record<string, unknown>;
  if (draft.classifierKind === "heuristic") {
    decisionModel = {
      provider: "heuristic",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      timeoutMs: 600,
      maxContextChars: 1800,
      cacheTtlSec: 60,
      allowSelfAnswer: false,
      selfAnswerMaxInputTokens: 1500,
      apiKeys: [],
      models: [],
    };
  } else if (draft.classifierKind === "openai-compat") {
    const chosenProv = draft.apiProviders.find(
      (p) => p.id === draft.classifierProviderId && p.type === "openai",
    );
    const baseUrl =
      draft.classifierBaseUrl ||
      chosenProv?.baseUrl ||
      "http://127.0.0.1:11434/v1";
    const envKey = draft.classifierEnvKey ?? chosenProv?.envKeyName;
    const modelId =
      draft.classifierModelId ||
      chosenProv?.models[0] ||
      "qwen3.5:9b";
    decisionModel = {
      provider: "openai",
      baseUrl,
      timeoutMs: 4000,
      maxContextChars: 1800,
      cacheTtlSec: 60,
      allowSelfAnswer: draft.allowSelfAnswer,
      selfAnswerMaxInputTokens: 1500,
      ...(chosenProv?.authHeader ? { authHeader: chosenProv.authHeader } : {}),
      ...(chosenProv?.authPrefix !== undefined
        ? { authPrefix: chosenProv.authPrefix }
        : {}),
      ...(chosenProv?.queryParams ? { queryParams: chosenProv.queryParams } : {}),
      apiKeys: envKey ? [`\${${envKey}:-}`] : [],
      models: [{ id: modelId, rpm: 60, rpd: 10_000 }],
    };
  } else if (draft.classifierKind === "anthropic") {
    decisionModel = {
      provider: "anthropic",
      baseUrl: "https://api.anthropic.com/v1",
      timeoutMs: 4000,
      maxContextChars: 1800,
      cacheTtlSec: 60,
      allowSelfAnswer: draft.allowSelfAnswer,
      selfAnswerMaxInputTokens: 1500,
      apiKeys: ["${ANTHROPIC_API_KEY:-}"],
      models: [
        {
          id: draft.classifierModelId || "claude-haiku-4-5",
          rpm: 50,
          rpd: 5000,
        },
      ],
    };
  } else if (draft.classifierKind === "gemini-flash") {
    const primaryFlash = draft.classifierModelId || "gemini-3.5-flash-lite";
    const secondaryFlash =
      primaryFlash === "gemini-3.5-flash-lite"
        ? "gemini-3.5-flash"
        : "gemini-3.5-flash-lite";
    decisionModel = {
      provider: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      timeoutMs: 2500,
      maxContextChars: 1800,
      cacheTtlSec: 60,
      allowSelfAnswer: draft.allowSelfAnswer,
      selfAnswerMaxInputTokens: 1500,
      apiKeys: gemPlaceholders,
      models: [
        { id: primaryFlash, api: "generateContent", rpm: 15, rpd: 1000 },
        { id: secondaryFlash, api: "generateContent", rpm: 10, rpd: 250 },
      ],
    };
  } else {
    decisionModel = {
      provider: "gemini",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      timeoutMs: 4000,
      maxContextChars: 1800,
      cacheTtlSec: 60,
      allowSelfAnswer: draft.allowSelfAnswer,
      selfAnswerMaxInputTokens: 1500,
      apiKeys: gemPlaceholders,
      models: [
        {
          id: "gemini-decision-1",
          api: "decisions",
          rpm: 200,
          tpm: 50_000,
          rpd: 10_000,
        },
      ],
    };
  }

  const topCand = t3[0] ?? t2[0] ?? t1[0];
  const baselineModel = topCand
    ? `${topCand.provider}/${topCand.model}`
    : "anthropic/claude-opus-4-6";

  const defaultsByProfile = {
    auto: {
      defaultTier: "standard",
      maxTier: "frontier",
      highRiskThreshold: 0.32,
      frontierRiskThreshold: 0.78,
      selfConfidenceMin: 0.85,
      selfMaxRisk: 0.38,
      lock: 2,
    },
    "auto:quality": {
      defaultTier: "standard",
      maxTier: "frontier",
      highRiskThreshold: 0.3,
      frontierRiskThreshold: 0.78,
      selfConfidenceMin: 0.88,
      selfMaxRisk: 0.35,
      lock: 2,
    },
    "auto:balanced": {
      defaultTier: "standard",
      maxTier: "frontier",
      highRiskThreshold: 0.45,
      frontierRiskThreshold: 0.8,
      selfConfidenceMin: 0.8,
      selfMaxRisk: 0.45,
      lock: 2,
    },
    "auto:eco": {
      defaultTier: "trivial",
      maxTier: "complex",
      highRiskThreshold: 0.62,
      frontierRiskThreshold: 0.88,
      selfConfidenceMin: 0.72,
      selfMaxRisk: 0.55,
      lock: 1,
    },
  } as const;
  const activeDefaults = defaultsByProfile[draft.defaultProfile];
  const effectiveSelf = draft.classifierKind === "heuristic" ? false : draft.allowSelfAnswer;

  const rawConfig: Record<string, unknown> = {
    server: {
      host: draft.host || "127.0.0.1",
      port: draft.port || 4000,
      authToken: draft.authToken ?? "${ROUTER_AUTH_TOKEN:-}",
      dbPath: "./data/router.db",
      dashboardEnabled: true,
    },
    decisionModel,
    providers,
    tiers,
    profiles: {
      auto: {
        defaultTier: activeDefaults.defaultTier,
        minTier: "trivial",
        maxTier: activeDefaults.maxTier,
        cacheStickyEnabled: true,
        cacheTtlSec: 300,
        escalationEnabled: true,
        allowSelfAnswer: effectiveSelf,
        highRiskThreshold: activeDefaults.highRiskThreshold,
        frontierRiskThreshold: activeDefaults.frontierRiskThreshold,
        selfConfidenceMin: activeDefaults.selfConfidenceMin,
        selfMaxRisk: activeDefaults.selfMaxRisk,
        cascadeVerifyEnabled: draft.cascadeVerifyEnabled,
        escalationLockTurns: activeDefaults.lock,
        contextInertiaEnabled: true,
        autoCalibrate: draft.autoCalibrate,
        baselineModel,
      },
      "auto:quality": {
        defaultTier: "standard",
        minTier: "trivial",
        maxTier: "frontier",
        cacheStickyEnabled: true,
        cacheTtlSec: 300,
        escalationEnabled: true,
        allowSelfAnswer: effectiveSelf,
        highRiskThreshold: 0.3,
        frontierRiskThreshold: 0.78,
        selfConfidenceMin: 0.88,
        selfMaxRisk: 0.35,
        cascadeVerifyEnabled: draft.cascadeVerifyEnabled,
        escalationLockTurns: 2,
        contextInertiaEnabled: true,
        autoCalibrate: draft.autoCalibrate,
        baselineModel,
      },
      "auto:balanced": {
        defaultTier: "standard",
        minTier: "trivial",
        maxTier: "frontier",
        cacheStickyEnabled: true,
        cacheTtlSec: 300,
        escalationEnabled: true,
        allowSelfAnswer: effectiveSelf,
        highRiskThreshold: 0.45,
        frontierRiskThreshold: 0.8,
        selfConfidenceMin: 0.8,
        selfMaxRisk: 0.45,
        cascadeVerifyEnabled: draft.cascadeVerifyEnabled,
        escalationLockTurns: 2,
        contextInertiaEnabled: true,
        autoCalibrate: draft.autoCalibrate,
        baselineModel,
      },
      "auto:eco": {
        defaultTier: "trivial",
        minTier: "trivial",
        maxTier: "complex",
        cacheStickyEnabled: true,
        cacheTtlSec: 300,
        escalationEnabled: true,
        allowSelfAnswer: effectiveSelf,
        highRiskThreshold: 0.62,
        frontierRiskThreshold: 0.88,
        selfConfidenceMin: 0.72,
        selfMaxRisk: 0.55,
        cascadeVerifyEnabled: false,
        escalationLockTurns: 1,
        contextInertiaEnabled: true,
        autoCalibrate: draft.autoCalibrate,
        baselineModel,
      },
      "auto:coding": {
        defaultTier: "standard",
        minTier: "trivial",
        maxTier: "frontier",
        cacheStickyEnabled: true,
        cacheTtlSec: 300,
        escalationEnabled: true,
        allowSelfAnswer: effectiveSelf,
        cascadeVerifyEnabled: draft.cascadeVerifyEnabled,
        autoCalibrate: draft.autoCalibrate,
        baselineModel,
      },
      "auto:max": {
        defaultTier: "complex",
        minTier: "complex",
        maxTier: "frontier",
        cacheStickyEnabled: true,
        cacheTtlSec: 300,
        escalationEnabled: true,
        allowSelfAnswer: effectiveSelf,
        autoCalibrate: draft.autoCalibrate,
        baselineModel,
      },
    },
    intercepts: [],
    circuitBreaker: {
      failureThreshold: 2,
      cooldownSec: 30,
    },
  };

  const mergedEnv: Record<string, string | undefined> = { ...env, ...envValues };
  const interpolated = interpolateEnv(structuredClone(rawConfig), mergedEnv);
  const config = RouterConfigSchema.parse(interpolated);
  config.decisionModel.apiKeys = config.decisionModel.apiKeys
    .map((k) => k.trim())
    .filter((k) => k.length > 0);
  for (const p of Object.values(config.providers)) {
    p.apiKeys = p.apiKeys.map((k) => k.trim()).filter((k) => k.length > 0);
  }

  // Preflight check
  const usedProviders = new Set(allRefs.map((r) => r.provider));
  const requiredMissing = new Set<string>();
  const unusedMissing = new Set<string>();
  const warnings: string[] = [];

  if (includeApi) {
    for (const prov of draft.apiProviders) {
      if (!prov.enabled || !prov.needsApiKey || !prov.envKeyName) continue;
      const hasVal = Boolean(getEnvKeyValue(prov.envKeyName, envValues, env));
      if (!hasVal) {
        if (usedProviders.has(prov.id)) requiredMissing.add(prov.envKeyName);
        else unusedMissing.add(prov.envKeyName);
      }
    }
  }
  if (
    draft.classifierKind === "gemini-decisions" ||
    draft.classifierKind === "gemini-flash"
  ) {
    if (countGeminiKeys(envValues, mergedEnv) === 0) {
      requiredMissing.add("GEMINI_API_KEY");
    }
  } else if (draft.classifierKind === "anthropic") {
    if (!getEnvKeyValue("ANTHROPIC_API_KEY", envValues, mergedEnv)) {
      requiredMissing.add("ANTHROPIC_API_KEY");
    }
  } else if (draft.classifierKind === "openai-compat" && draft.classifierEnvKey) {
    if (!getEnvKeyValue(draft.classifierEnvKey, envValues, mergedEnv)) {
      requiredMissing.add(draft.classifierEnvKey);
    }
  }

  if (includeAcp) {
    for (const a of draft.acpAgents) {
      if (a.enabled && a.availability === "missing") {
        warnings.push(`ACP command '${a.command}' not found on PATH yet`);
      }
    }
  }
  if (t1.length === 0 || t2.length === 0 || t3.length === 0) {
    warnings.push("One or more tiers have no models assigned");
  }

  const header = [
    "# DecisionRouter configuration (generated by Setup Wizard)",
    `# Source: ${draft.sourceMode} | Profile: ${draft.defaultProfile} | Classifier: ${draft.classifierKind}`,
    "",
  ].join("\n");

  const counts = getEnabledBackendsCount(draft);
  return {
    rawConfig,
    config,
    yaml: header + YAML.stringify(rawConfig),
    preflight: {
      ok: requiredMissing.size === 0 && warnings.length === 0 && counts.total > 0,
      requiredMissingKeys: [...requiredMissing],
      unusedMissingKeys: [...unusedMissing],
      enabledAcpCount: counts.acp,
      enabledApiCount: counts.api,
      warnings,
    },
  };
}

function renderListSlice<T>(
  rows: T[],
  cursor: number,
  cap: number,
  format: (row: T, index: number, selected: boolean) => string,
): string[] {
  const total = rows.length;
  if (total === 0) return ["(none)"];
  const safeCap = Math.max(2, cap);
  let start = 0;
  if (total > safeCap) {
    start = Math.max(0, Math.min(cursor - Math.floor(safeCap / 2), total - safeCap));
  }
  return rows
    .slice(start, start + safeCap)
    .map((r, offset) => format(r, start + offset, start + offset === cursor));
}

function renderStepperBar(
  draft: SetupWizardState,
  cols: number,
  unicode: boolean,
): string {
  const steps = getWizardStepsForSource(draft.sourceMode);
  const activeIdx = Math.max(0, steps.indexOf(draft.step));
  const sep = unicode ? " > " : " > ";
  const labelOf = (s: WizardStep): string => {
    switch (s) {
      case "source":
        return "1 Source";
      case "acp":
        return draft.sourceMode === "hybrid" ? "2a ACP" : "2 ACP";
      case "api":
        return draft.sourceMode === "hybrid" ? "2b APIs" : "2 APIs";
      case "tiers":
        return "3 Tiers";
      case "classifier":
        return "4 Classifier";
      case "review":
        return "5 Review";
    }
  };
  const parts = steps.map((s, idx) => {
    const lbl = labelOf(s);
    if (idx === activeIdx) return `${ANSI.bold}${ANSI.cyan}[${lbl}]${ANSI.reset}`;
    if (idx < activeIdx) return `${ANSI.green}${lbl}${ANSI.reset}`;
    return `${ANSI.dim}${lbl}${ANSI.reset}`;
  });
  return padAnsi(` ${parts.join(sep)}`, cols);
}

function renderSidebarBox(
  draft: SetupWizardState,
  envValues: Record<string, string>,
  width: number,
  boxHeight: number,
  unicode: boolean,
): string[] {
  const { config, preflight } = buildConfigFromWizardDraft(draft, envValues);
  const innerCap = Math.max(6, boxHeight - 2);
  const lines: string[] = [];
  const srcLabel =
    draft.sourceMode === "hybrid"
      ? "Hybrid (ACP + API)"
      : draft.sourceMode === "acp"
        ? "ACP Agents Only"
        : "API Keys / Local";
  lines.push(`Source: ${ANSI.bold}${srcLabel}${ANSI.reset}`);
  lines.push(
    `Backends: ${preflight.enabledAcpCount} ACP, ${preflight.enabledApiCount} API`,
  );

  if (draft.sourceMode !== "api") {
    const enabledAcp = draft.acpAgents.filter((a) => a.enabled).map((a) => a.id);
    lines.push(`ACP: ${enabledAcp.join(", ") || "(none)"}`);
  }
  if (draft.sourceMode !== "acp") {
    const enabledApi = draft.apiProviders.filter((p) => p.enabled).map((p) => p.id);
    lines.push(`API: ${enabledApi.join(", ") || "(none)"}`);
  }

  lines.push("-".repeat(Math.max(8, width - 4)));
  const fmtChain = (arr: CandidateRef[]) =>
    arr.length > 0 ? arr.map(formatCandidateKey).join(" -> ") : "(unset)";
  lines.push(`T1: ${fmtChain(draft.tier1)}`);
  lines.push(`T2: ${fmtChain(draft.tier2)}`);
  lines.push(`T3: ${fmtChain(draft.tier3)}`);
  lines.push(
    `Code: ${draft.codingSpecialistEnabled ? fmtChain(draft.codingSpecialist) : "off"}`,
  );
  lines.push(`Layout: ${draft.tierLayout === "3tier-a" ? "3-Tier A" : "3-Tier B"}`);
  lines.push("-".repeat(Math.max(8, width - 4)));
  lines.push(`Clf: ${draft.classifierKind}`);
  lines.push(`Prof: ${draft.defaultProfile}`);

  const cal = new AutoCalibrator(config);
  const prof = config.profiles[draft.defaultProfile] ?? config.profiles.auto;
  const eff = cal.getEffectiveThresholds(draft.defaultProfile, prof);
  lines.push(
    `Priors: hi=${eff.highRiskThreshold.toFixed(2)} fr=${eff.frontierRiskThreshold.toFixed(2)}`,
  );

  if (preflight.requiredMissingKeys.length > 0) {
    lines.push(
      `${ANSI.yellow}! Missing: ${preflight.requiredMissingKeys.join(", ")}${ANSI.reset}`,
    );
  } else if (preflight.ok) {
    lines.push(`${ANSI.green}+ Ready to save/start${ANSI.reset}`);
  }

  while (lines.length < innerCap) lines.push("");
  return renderBox("Live Draft Summary", lines.slice(0, innerCap), width, unicode);
}

/**
 * Renders the active 5-step Setup Wizard cleanly within `cols x maxLines`
 * (mathematically guaranteed `<= 20` body lines at `80x24`, split sidebar at `cols >= 112`).
 */
export function renderSetupWizardBody(
  draft: SetupWizardState,
  cols: number,
  maxLines: number,
  configExists: boolean,
  envValues: Record<string, string>,
  unicode: boolean,
): string[] {
  const stepper = renderStepperBar(draft, cols, unicode);
  const useSplit = cols >= 112 && draft.step !== "source";
  const sidebarW = 34;
  const mainW = useSplit ? cols - sidebarW - 2 : cols;
  const boxHeight = Math.max(10, maxLines - 2); // 1 stepper + 1 nav strip
  const innerCap = Math.max(6, boxHeight - 2); // <= 16 at 80x24
  const ptrChar = unicode ? "❯" : ">";
  const okChar = unicode ? "✓" : "+";
  const missChar = unicode ? "✗" : "-";
  const liveChar = unicode ? "●" : "*";
  const offChar = unicode ? "○" : "o";
  const hr = "-".repeat(Math.max(10, mainW - 4));

  let boxTitle = "Setup Wizard";
  const inner: string[] = [];
  let navHint = "";

  if (draft.step === "source") {
    boxTitle = "Step 1: Choose Model Sources";
    const foundAcp = draft.acpAgents
      .filter((a) => a.availability === "bin")
      .map((a) => a.id);
    const setKeys = draft.apiProviders
      .filter((p) => p.needsApiKey && Boolean(getEnvKeyValue(p.envKeyName, envValues)))
      .map((p) => p.id);
    const ollamaCount =
      draft.apiProviders.find((p) => p.id === "ollama")?.liveModels.length ?? 0;

    inner.push(
      `Detected: ACP=[${foundAcp.join(",") || "none"}]  Keys=[${setKeys.join(",") || "none"}]  Ollama=${ollamaCount}`,
    );
    inner.push(
      configExists
        ? `Editing ${ANSI.cyan}config.yaml${ANSI.reset}. Pick your backend architecture:`
        : `${ANSI.yellow}Welcome!${ANSI.reset} Choose how DecisionRouter reaches LLMs:`,
    );
    inner.push(hr);

    const anyAcp = foundAcp.length > 0;
    const recTag = (cond: boolean) =>
      cond ? ` ${ANSI.green}[Recommended]${ANSI.reset}` : "";
    const opts = [
      {
        label: `Hybrid: ACP Agents + API Keys${recTag(anyAcp && setKeys.length > 0)}`,
        desc: "Mix local ACP CLIs with cloud/local APIs (e.g. Gemini + agy)",
      },
      {
        label: `ACP Agents Only (Any ACP CLI)${recTag(anyAcp && setKeys.length === 0)}`,
        desc: "Specify any ACP agent (agy, claude-code-acp, opencode, custom...)",
      },
      {
        label: `API Keys / Local Servers Only${recTag(!anyAcp)}`,
        desc: "Huawei Ascend (models.ascend.huawei.com), cloud/custom APIs & Ollama",
      },
      {
        label: "Express Quick-Fill from Detected -> Review",
        desc: "Auto-populate Steps 2-4 from detected keys/agents and preview",
      },
    ];

    opts.forEach((opt, i) => {
      const sel = i === draft.sourceIdx;
      const ptr = sel ? `${ANSI.cyan}${ptrChar}${ANSI.reset}` : " ";
      const radio =
        i < 3
          ? (i === 0 && draft.sourceMode === "hybrid") ||
            (i === 1 && draft.sourceMode === "acp") ||
            (i === 2 && draft.sourceMode === "api")
            ? `(${liveChar})`
            : "( )"
          : "[>]";
      const lbl = sel ? `${ANSI.bold}${ANSI.cyan}${opt.label}${ANSI.reset}` : opt.label;
      inner.push(`${ptr} ${radio} ${lbl}`);
      inner.push(`      ${ANSI.dim}${opt.desc}${ANSI.reset}`);
    });
    inner.push(hr);
    inner.push(
      `${ANSI.dim}You will pick exact agents, keys, 3 tiers & classifier next.${ANSI.reset}`,
    );
    navHint = "[Enter] Select + Next ->   [f] Re-scan   [b/Esc] Back   [?] Help";
  } else if (draft.step === "acp") {
    type AcpVisualRow = { isAdd: true } | { isAdd: false; agent: WizardAcpAgent };
    const visualAcpRows: AcpVisualRow[] = [
      { isAdd: true },
      ...draft.acpAgents.map((agent) => ({ isAdd: false as const, agent })),
    ];
    const totalAcp = visualAcpRows.length;
    const safeAcpIdx = Math.max(0, Math.min(draft.acpIdx, totalAcp - 1));
    const listCap = Math.max(4, innerCap - 6);
    let acpStart = 0;
    if (totalAcp > listCap) {
      acpStart = Math.max(
        0,
        Math.min(safeAcpIdx - Math.floor(listCap / 2), totalAcp - listCap),
      );
    }
    const acpEnd = Math.min(totalAcp, acpStart + listCap);
    boxTitle = `Step 2a: ACP Agents (${acpStart + 1}-${acpEnd} of ${totalAcp})`;
    inner.push(
      "Toggle ACP CLIs ([Space]), configure/add ([Enter]), probe models ([p]):",
    );
    inner.push(hr);
    const rows = renderListSlice(
      visualAcpRows,
      safeAcpIdx,
      listCap,
      (row, _i, sel) => {
        const ptr = sel ? `${ANSI.cyan}${ptrChar}${ANSI.reset}` : " ";
        if (row.isAdd) {
          const addLbl = sel
            ? `${ANSI.bold}${ANSI.cyan}Add Custom ACP Agent / Preset...${ANSI.reset}`
            : `${ANSI.green}Add Custom ACP Agent / Preset...${ANSI.reset}`;
          return `${ptr} ${ANSI.green}[+]${ANSI.reset} ${addLbl}  ${ANSI.dim}(command, args, env, QwenPaw)${ANSI.reset}`;
        }
        const agent = row.agent;
        const chk = agent.enabled
          ? `${ANSI.green}[x]${ANSI.reset}`
          : "[ ]";
        const avail =
          agent.availability === "bin"
            ? `${ANSI.green}${okChar} bin${agent.foundProfiles && agent.foundProfiles.length > 0 ? `(${agent.foundProfiles.length})` : ""}${ANSI.reset}`
            : agent.availability === "npx"
              ? `${ANSI.yellow}~ npx${ANSI.reset}`
              : `${ANSI.dim}- miss${ANSI.reset}`;
        const mInfo = `${agent.models.length} ${agent.probed ? "probed" : "mdl"}`;
        const name = sel
          ? `${ANSI.bold}${ANSI.cyan}${padAnsi(agent.id, 17)}${ANSI.reset}`
          : padAnsi(agent.id, 17);
        return `${ptr} ${chk} ${name} ${padAnsi(avail, 12)} ${padAnsi(mInfo, 10)} ${ANSI.dim}${agent.command}${ANSI.reset}`;
      },
    );
    inner.push(...rows);
    while (inner.length < innerCap - 4) inner.push("");
    inner.push(hr);

    const focusedRow = visualAcpRows[safeAcpIdx];
    const focused = focusedRow && !focusedRow.isAdd ? focusedRow.agent : undefined;
    const envCount = focused ? Object.keys(focused.env).length : 0;
    const cmdLine = focusedRow?.isAdd
      ? "Action: Press [Enter] or [a] to add any custom ACP CLI or preset"
      : focused
        ? `Cmd: ${focused.command} ${focused.args.join(" ")}${focused.profiles.length > 0 ? ` (prof: ${focused.profiles.join(",")})` : ""}${envCount > 0 ? ` [Env:${envCount}]` : ""}`
        : "";
    const mdlLine = focusedRow?.isAdd
      ? "Presets: NOC Cowork, GDEClaw, CSIO CoDev Studio, Kimi, Kiro, Cline..."
      : focused
        ? focused.probeNote
          ? `Probe: ${focused.probeNote}`
          : `Models: ${focused.models.slice(0, 4).join(", ")}${focused.models.length > 4 ? ` (+${focused.models.length - 4})` : ""}`
        : "";
    inner.push(cmdLine);
    inner.push(mdlLine);
    inner.push(
      `Enabled: ${draft.acpAgents.filter((a) => a.enabled).length} ACP | [a] Add  [v] Env  [m] Models  [p] Probe  [x] Del`,
    );
    navHint =
      draft.sourceMode === "hybrid"
        ? "[n] Next: API & Local ->   [b/Esc] Back   [f] Re-scan   [?] Help"
        : "[n] Next: 3 Tiers ->   [b/Esc] Back   [f] Re-scan   [?] Help";
  } else if (draft.step === "api") {
    type ApiVisualRow = { isAdd: true } | { isAdd: false; prov: WizardApiProvider };
    const visualApiRows: ApiVisualRow[] = [
      { isAdd: true },
      ...draft.apiProviders.map((prov) => ({ isAdd: false as const, prov })),
    ];
    const totalApi = visualApiRows.length;
    const safeApiIdx = Math.max(0, Math.min(draft.apiIdx, totalApi - 1));
    const listCap = Math.max(4, innerCap - 6);
    let apiStart = 0;
    if (totalApi > listCap) {
      apiStart = Math.max(
        0,
        Math.min(safeApiIdx - Math.floor(listCap / 2), totalApi - listCap),
      );
    }
    const apiEnd = Math.min(totalApi, apiStart + listCap);
    boxTitle = `Step 2${draft.sourceMode === "hybrid" ? "b" : ""}: API Keys & Custom URLs (${apiStart + 1}-${apiEnd} of ${totalApi})`;
    inner.push(
      "Toggle ([Space]), configure/add ([Enter]), pick models ([m]):",
    );
    inner.push(hr);
    const rows = renderListSlice(
      visualApiRows,
      safeApiIdx,
      listCap,
      (row, _i, sel) => {
        const ptr = sel ? `${ANSI.cyan}${ptrChar}${ANSI.reset}` : " ";
        if (row.isAdd) {
          const addLbl = sel
            ? `${ANSI.bold}${ANSI.cyan}Add Custom API Provider...${ANSI.reset}`
            : `${ANSI.green}Add Custom API Provider...${ANSI.reset}`;
          return `${ptr} ${ANSI.green}[+]${ANSI.reset} ${addLbl}  ${ANSI.dim}(OpenAI / Anthropic / Gemini URL)${ANSI.reset}`;
        }
        const prov = row.prov;
        const chk = prov.enabled
          ? `${ANSI.green}[x]${ANSI.reset}`
          : "[ ]";
        let status: string;
        if (!prov.needsApiKey) {
          status =
            prov.liveModels.length > 0
              ? `${ANSI.green}${liveChar} ${prov.liveModels.length} live${ANSI.reset}`
              : `${ANSI.dim}${offChar} offline${ANSI.reset}`;
        } else {
          const val = getEnvKeyValue(prov.envKeyName, envValues);
          if (val) {
            status = `${ANSI.green}${okChar} ${maskSecret(val)}${ANSI.reset}`;
          } else if (prov.enabled) {
            status = `${ANSI.yellow}! key miss${ANSI.reset}`;
          } else {
            status = `${ANSI.dim}${missChar} no key${ANSI.reset}`;
          }
        }
        const name = sel
          ? `${ANSI.bold}${ANSI.cyan}${padAnsi(prov.id, 13)}${ANSI.reset}`
          : padAnsi(prov.id, 13);
        return `${ptr} ${chk} ${name} ${padAnsi(prov.type, 10)} ${padAnsi(status, 17)} ${prov.models.length} mdl`;
      },
    );
    inner.push(...rows);
    while (inner.length < innerCap - 4) inner.push("");
    inner.push(hr);

    const focusedRow = visualApiRows[safeApiIdx];
    const focused = focusedRow && !focusedRow.isAdd ? focusedRow.prov : undefined;
    const line1 = focusedRow?.isAdd
      ? "Action: Press [Enter] or [a] to add any custom API Base URL & key"
      : focused
        ? `URL: ${focused.baseUrl}${focused.envKeyName ? ` | Env: ${focused.envKeyName}` : " (keyless)"}`
        : "";
    const line2 = focusedRow?.isAdd
      ? "Need an API? Get keys at https://models.ascend.huawei.com (OpenAI-compat)"
      : focused
        ? `Models: ${focused.models.slice(0, 4).join(", ")}${focused.models.length > 4 ? ` (+${focused.models.length - 4})` : ""}`
        : "";
    inner.push(line1);
    inner.push(line2);
    inner.push(
      `Enabled: ${draft.apiProviders.filter((p) => p.enabled).length} API | [a] Add  [e] Edit  [h] Auth/Hdr  [m] Models  [p] Probe`,
    );
    navHint = "[n] Next: 3 Tiers ->   [b/Esc] Back   [f] Re-scan   [?] Help";
  } else if (draft.step === "tiers") {
    boxTitle = "Step 3: Assign Your 3 Tiers & Specialist";
    inner.push("Models come from your Step 2 ACP agents & APIs ([Enter] pick):");
    inner.push(hr);

    const fmtSlot = (list: CandidateRef[]) =>
      list.length > 0 ? formatCandidateKey(list[0]) : `${ANSI.yellow}(none)${ANSI.reset}`;
    const fbTag = (list: CandidateRef[]) =>
      list.length > 1 ? ` ${ANSI.dim}+${list.length - 1} fb${ANSI.reset}` : "";

    const rows = [
      {
        label: "Tier 1 Fast     ",
        val: `${fmtSlot(draft.tier1)}${fbTag(draft.tier1)}`,
        detail: `Chain: ${draft.tier1.map(formatCandidateKey).join(" -> ") || "(none)"}`,
      },
      {
        label: "Tier 2 Balanced ",
        val: `${fmtSlot(draft.tier2)}${fbTag(draft.tier2)}`,
        detail: `Chain: ${draft.tier2.map(formatCandidateKey).join(" -> ") || "(none)"}`,
      },
      {
        label: "Tier 3 Frontier ",
        val: `${fmtSlot(draft.tier3)}${fbTag(draft.tier3)}`,
        detail: `Chain: ${draft.tier3.map(formatCandidateKey).join(" -> ") || "(none)"}`,
      },
      {
        label: `Coding Spec ${draft.codingSpecialistEnabled ? "[x]" : "[ ]"} `,
        val: draft.codingSpecialistEnabled
          ? `${fmtSlot(draft.codingSpecialist)}${fbTag(draft.codingSpecialist)}`
          : `${ANSI.dim}(disabled)${ANSI.reset}`,
        detail: "Space toggles specialist ON/off; Enter picks dedicated coding model",
      },
      {
        label: "Tier Mapping    ",
        val: `< ${draft.tierLayout === "3tier-a" ? "Layout A" : "Layout B"} >`,
        detail:
          draft.tierLayout === "3tier-a"
            ? "Layout A: T1=trivial+standard, T2=complex, T3=frontier"
            : "Layout B: T1=trivial, T2=standard, T3=complex+frontier",
      },
    ];

    rows.forEach((r, idx) => {
      const sel = idx === draft.tiersIdx;
      const ptr = sel ? `${ANSI.cyan}${ptrChar}${ANSI.reset}` : " ";
      const lbl = sel
        ? `${ANSI.bold}${ANSI.cyan}${r.label}${ANSI.reset}`
        : r.label;
      inner.push(`${ptr} ${lbl} : ${r.val}`);
    });

    while (inner.length < innerCap - 4) inner.push("");
    inner.push(hr);
    const focused = rows[draft.tiersIdx] ?? rows[0];
    inner.push(focused.detail);
    inner.push(
      `Enabled Pool: ${getWizardEnabledPool(draft).length} models  |  ${ANSI.dim}[←/→] Layout when on Mapping row${ANSI.reset}`,
    );
    inner.push(
      "[Enter] Pick Model   [t] Thinking   [f] +Fallback   [x] Pop   [r] Auto-fill",
    );
    navHint = "[n] Next: Classifier ->   [b/Esc] Back   [r] Auto-fill   [?] Help";
  } else if (draft.step === "classifier") {
    boxTitle = "Step 4: Decision Classifier & Routing";
    inner.push("Select how each request is classified before routing:");

    const gemSet = countGeminiKeys(envValues) > 0;
    const antSet = Boolean(getEnvKeyValue("ANTHROPIC_API_KEY", envValues));
    const openaiModelLabel = `${draft.classifierModelId || "qwen3.5:9b"}`;
    const openaiKeyNeeded = Boolean(draft.classifierEnvKey);
    const openaiReady =
      !openaiKeyNeeded || Boolean(getEnvKeyValue(draft.classifierEnvKey, envValues));

    const clfRows: Array<{
      kind: WizardClassifierKind;
      label: string;
      model: string;
      badge: string;
    }> = [
      {
        kind: "gemini-decisions",
        label: "Gemini Decisions API",
        model: "gemini-decision-1",
        badge: gemSet
          ? `${ANSI.green}${okChar} GEMINI key${ANSI.reset}`
          : `${ANSI.yellow}! key miss${ANSI.reset}`,
      },
      {
        kind: "gemini-flash",
        label: "Gemini Flash Lite   ",
        model:
          draft.classifierKind === "gemini-flash" && draft.classifierModelId
            ? draft.classifierModelId
            : "gemini-3.5-flash-lite",
        badge: gemSet
          ? `${ANSI.green}${okChar} GEMINI key${ANSI.reset}`
          : `${ANSI.yellow}! key miss${ANSI.reset}`,
      },
      {
        kind: "openai-compat",
        label: "OpenAI-Compat/Local ",
        model: openaiModelLabel,
        badge: openaiReady
          ? `${ANSI.green}${okChar} ready${ANSI.reset}`
          : `${ANSI.yellow}! key miss${ANSI.reset}`,
      },
      {
        kind: "anthropic",
        label: "Anthropic Haiku     ",
        model: draft.classifierModelId && draft.classifierKind === "anthropic" ? draft.classifierModelId : "claude-haiku-4-5",
        badge: antSet
          ? `${ANSI.green}${okChar} ANTHROPIC key${ANSI.reset}`
          : `${ANSI.yellow}! key miss${ANSI.reset}`,
      },
      {
        kind: "heuristic",
        label: "Heuristic-Only (<1ms)",
        model: "local rules only",
        badge: `${ANSI.green}${okChar} no key${ANSI.reset}`,
      },
    ];

    clfRows.forEach((row, idx) => {
      const sel = idx === draft.classifierIdx;
      const ptr = sel ? `${ANSI.cyan}${ptrChar}${ANSI.reset}` : " ";
      const radio =
        row.kind === draft.classifierKind
          ? `${ANSI.green}(${liveChar})${ANSI.reset}`
          : "( )";
      const lbl = sel
        ? `${ANSI.bold}${ANSI.cyan}${row.label}${ANSI.reset}`
        : row.label;
      inner.push(
        `${ptr} ${radio} ${lbl} ${padAnsi(row.model, 22)} ${row.badge}`,
      );
    });

    inner.push(hr);
    const featureRows = [
      {
        label: "Default Profile ",
        val: `< ${draft.defaultProfile} >  (←/→: quality / balanced / eco / auto)`,
      },
      {
        label: `${draft.autoCalibrate ? "[x]" : "[ ]"} AutoCalibrator`,
        val: "Self-tunes risk cutoffs from live escalations",
      },
      {
        label: `${draft.allowSelfAnswer && draft.classifierKind !== "heuristic" ? "[x]" : "[ ]"} Self-Answer   `,
        val:
          draft.classifierKind === "heuristic"
            ? `${ANSI.dim}n/a in heuristic-only mode${ANSI.reset}`
            : "Classifier answers trivial lookups directly",
      },
      {
        label: `${draft.cascadeVerifyEnabled ? "[x]" : "[ ]"} Cascade Verify`,
        val: "Auto-escalate malformed/refused light outputs",
      },
    ];
    featureRows.forEach((fr, offset) => {
      const idx = 5 + offset;
      const sel = idx === draft.classifierIdx;
      const ptr = sel ? `${ANSI.cyan}${ptrChar}${ANSI.reset}` : " ";
      const lbl = sel
        ? `${ANSI.bold}${ANSI.cyan}${fr.label}${ANSI.reset}`
        : fr.label;
      inner.push(`${ptr} ${lbl} ${ANSI.dim}${fr.val}${ANSI.reset}`);
    });

    inner.push(hr);
    const { preflight } = buildConfigFromWizardDraft(draft, envValues);
    const clfKeyMissing = preflight.requiredMissingKeys.find((k) =>
      draft.classifierKind.startsWith("gemini")
        ? k === "GEMINI_API_KEY"
        : draft.classifierKind === "anthropic"
          ? k === "ANTHROPIC_API_KEY"
          : k === draft.classifierEnvKey,
    );
    inner.push(
      clfKeyMissing
        ? `${ANSI.yellow}! ${clfKeyMissing} missing — press [e] to set in .env or pick Heuristic-Only${ANSI.reset}`
        : `${ANSI.green}${okChar} Classifier ready (${draft.classifierKind}). Fallback is always <1ms heuristics.${ANSI.reset}`,
    );
    inner.push(
      "[Enter/Space] Select/Toggle   [←/→] Profile   [e] Set Key   [m] Pick Model",
    );
    navHint = "[n] Next: Review ->   [b/Esc] Back   [?] Help";
  } else {
    // Step 5: Review & Apply
    boxTitle = "Step 5: Review & Apply Configuration";
    const { config, preflight } = buildConfigFromWizardDraft(draft, envValues);
    const cal = new AutoCalibrator(config);
    const activeProf = config.profiles[draft.defaultProfile] ?? config.profiles.auto;
    const eff = cal.getEffectiveThresholds(draft.defaultProfile, activeProf);

    const fmtList = (cands: CandidateRef[]) =>
      cands.length > 0 ? cands.map(formatCandidateKey).join(" -> ") : "(none)";

    inner.push(
      `Server: http://${draft.host}:${draft.port}/v1 | Client Model: ${draft.defaultProfile} | Auth: ${draft.authToken && !draft.authToken.includes(":-}") ? "set" : "env/none"}`,
    );
    inner.push(
      `Classifier: ${draft.classifierKind} | AutoCal: ${draft.autoCalibrate ? "ON" : "off"} | Self: ${config.decisionModel.allowSelfAnswer ? "ON" : "off"} | Cascade: ${draft.cascadeVerifyEnabled ? "ON" : "off"}`,
    );
    inner.push(hr);
    inner.push(`T1 Fast      : ${fmtList(draft.tier1)}`);
    inner.push(`T2 Balanced  : ${fmtList(draft.tier2)}`);
    inner.push(`T3 Frontier  : ${fmtList(draft.tier3)}`);
    inner.push(
      `Coding Spec  : ${draft.codingSpecialistEnabled ? fmtList(draft.codingSpecialist) : "(disabled)"} (${draft.tierLayout})`,
    );
    inner.push(
      `Cold Priors  : highRisk=${eff.highRiskThreshold.toFixed(2)}  frontierRisk=${eff.frontierRiskThreshold.toFixed(2)}`,
    );
    inner.push(hr);

    if (preflight.requiredMissingKeys.length > 0) {
      inner.push(
        `${ANSI.yellow}! Missing required key(s): ${preflight.requiredMissingKeys.join(", ")} (press [e] to set)${ANSI.reset}`,
      );
    } else if (preflight.warnings.length > 0) {
      inner.push(`${ANSI.yellow}! ${preflight.warnings[0]}${ANSI.reset}`);
    } else {
      inner.push(
        `${ANSI.green}${okChar} Preflight OK: ${preflight.enabledAcpCount} ACP, ${preflight.enabledApiCount} API, all required keys set${ANSI.reset}`,
      );
    }
    inner.push("");
    inner.push("Apply Configuration (↑/↓ choose, Enter run):");

    const ctas = [
      {
        label: "Save & Start / Restart Daemon",
        hint: "write config.yaml + start",
      },
      {
        label: "Save & Run 20-Probe Calibration",
        hint: "benchmark tiers + priors",
      },
      {
        label: "Save Config Only",
        hint: "write config.yaml + .bak",
      },
    ];
    ctas.forEach((cta, i) => {
      const sel = i === draft.reviewIdx;
      const ptr = sel ? `${ANSI.cyan}${ptrChar}${ANSI.reset}` : " ";
      const lbl = sel
        ? `${ANSI.bold}${ANSI.cyan}${cta.label}${ANSI.reset}`
        : cta.label;
      inner.push(`${ptr} ${padAnsi(lbl, 34)} ${ANSI.dim}(${cta.hint})${ANSI.reset}`);
    });
    inner.push(
      "[t] Test Route  [e] Set Keys  [h] Server Host/Port  [g] Jump Step",
    );
    navHint = "[Enter] Run Selected   [t] Test Route   [b/Esc] Back   [?] Help";
  }

  while (inner.length < innerCap) {
    inner.push("");
  }

  const mainBox = renderBox(boxTitle, inner.slice(0, innerCap), mainW, unicode);
  const out: string[] = [stepper];

  if (useSplit) {
    const sideBox = renderSidebarBox(
      draft,
      envValues,
      sidebarW,
      mainBox.length,
      unicode,
    );
    for (let i = 0; i < mainBox.length; i++) {
      const l = mainBox[i] ?? " ".repeat(mainW);
      const r = sideBox[i] ?? " ".repeat(sidebarW);
      out.push(`${l}  ${r}`);
    }
  } else {
    out.push(...mainBox);
  }

  out.push(truncateAnsi(` ${ANSI.dim}${navHint}${ANSI.reset}`, cols));
  return out.slice(0, maxLines);
}
