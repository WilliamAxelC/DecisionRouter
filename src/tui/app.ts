import fs from "node:fs";
import path from "node:path";
import {
  loadRawConfig,
  saveRawConfig,
  setInterceptRules,
  toggleCatalogProvider,
  updateCircuitBreakerSettings,
  updateClassifierSettings,
  updateProfileSettings,
  updateServerSettings,
  updateTierCandidates,
  upsertCustomProviderRaw,
  upsertProviderAuthHeadersRaw,
  validateRawConfig,
  type TierKey,
} from "../config/editor.js";
import {
  maskSecret,
  readEnvFile,
  resolveEnvPath,
  upsertEnvVars,
} from "../config/env-file.js";
import type { ProfileConfig, RouterConfig } from "../config/schema.js";
import { parseOpenAIRequest } from "../protocols/openai.js";
import { AutoCalibrator, formatCandidateKey } from "../router/auto-calibrator.js";
import {
  formatBenchmarkMarkdown,
  formatBenchmarkReport,
  parseCandidateKey,
  resolveCompareModels,
  runBenchmarkSuite,
  saveBenchmarkReportFiles,
  type BenchmarkEvalMode,
  type BenchmarkPreset,
  type BenchmarkProgressEvent,
} from "../router/benchmark-suite.js";
import {
  formatActiveCalibrationReport,
  runActiveCalibration,
  type CalibrationProgressEvent,
} from "../router/calibration-suite.js";
import { DecisionEngine } from "../router/engine.js";
import {
  runCandidatePreflight,
  type PreflightProbeResult,
} from "../router/preflight.js";
import {
  buildDiagnosticBundle,
  exportDiagnosticBundleToFiles,
  exportReportToFiles,
  formatCalibrationMarkdown,
  formatDecisionsCsv,
  redactLogLines,
} from "../utils/report-export.js";
import {
  buildClientSnippets,
  getDaemonStatus,
  normalizeProbeHost,
  openUrlInBrowser,
  readDaemonLogs,
  restartDaemon,
  resolveRuntimeDir,
  startDaemon,
  stopDaemon,
  type DaemonStatus,
} from "../runtime/daemon.js";
import {
  findCommandOnPath,
  probeAcpAgentModels,
  resolveAcpBinary,
} from "../providers/acp-adapter.js";
import { resetAcpAdapterState } from "../providers/registry.js";
import {
  DecisionStore,
  type CalibrationRecord,
  type DecisionLogRecord,
  type RouterStatsSummary,
} from "../storage/db.js";
import type { CandidateRef, ThinkingLevel } from "../types/ir.js";
import {
  ANSI,
  isUnicodeSupported,
  padAnsi,
  renderBar,
  renderBox,
  ScreenSession,
  truncateAnsi,
  visibleLength,
  wrapAnsi,
  type NormalizedKey,
} from "./screen.js";
import {
  discoverEnvironment,
  PROVIDER_CATALOG,
  writeSetupConfig,
  type ClassifierSetupMode,
  type EnvDiscoveryResult,
} from "./setup.js";
import {
  ACP_AGENT_TEMPLATES,
  autoPopulateTiersFromDraft,
  buildAcpAgentFromExtraPreset,
  buildConfigFromWizardDraft,
  createSetupWizardState,
  discoverAcpAgentTemplates,
  doesCandidateSupportThinking,
  EXTRA_ACP_AGENT_PRESETS,
  filterDiscoveredAcpModels,
  getEnabledBackendsCount,
  getWizardEnabledPool,
  getWizardStepsForSource,
  probeOpenAICompatModels,
  renderSetupWizardBody,
  type AcpAvailability,
  type SetupWizardState,
  type WizardAcpAgent,
  type WizardClassifierKind,
  type WizardSourceMode,
} from "./setup-wizard.js";

export type TuiTab =
  | "dashboard"
  | "setup"
  | "settings"
  | "models"
  | "keys"
  | "logs";

export const TUI_TABS: Array<{ id: TuiTab; num: string; label: string }> = [
  { id: "dashboard", num: "1", label: "Dashboard" },
  { id: "setup", num: "2", label: "Setup" },
  { id: "settings", num: "3", label: "Settings" },
  { id: "models", num: "4", label: "Models" },
  { id: "keys", num: "5", label: "Keys" },
  { id: "logs", num: "6", label: "Logs" },
];

export const MANAGED_ENV_KEYS: Array<{
  key: string;
  label: string;
  provider?: string;
}> = [
  { key: "GEMINI_API_KEY", label: "Google AI Studio (Primary + Decision Model)", provider: "gemini" },
  { key: "GEMINI_API_KEY_2", label: "Google AI Studio (Rotation Key #2)", provider: "gemini" },
  { key: "GEMINI_API_KEY_3", label: "Google AI Studio (Rotation Key #3)", provider: "gemini" },
  { key: "GEMINI_API_KEY_4", label: "Google AI Studio (Rotation Key #4)", provider: "gemini" },
  { key: "OPENAI_API_KEY", label: "OpenAI API Key", provider: "openai" },
  { key: "ANTHROPIC_API_KEY", label: "Anthropic Claude API Key", provider: "anthropic" },
  { key: "DEEPSEEK_API_KEY", label: "DeepSeek API Key", provider: "deepseek" },
  { key: "OPENROUTER_API_KEY", label: "OpenRouter API Key", provider: "openrouter" },
  { key: "GROQ_API_KEY", label: "Groq API Key", provider: "groq" },
  { key: "TOGETHER_API_KEY", label: "Together AI API Key", provider: "together" },
  { key: "DASHSCOPE_API_KEY", label: "Alibaba DashScope (Qwen) Key", provider: "dashscope" },
  { key: "XAI_API_KEY", label: "xAI (Grok) API Key", provider: "xai" },
  { key: "MISTRAL_API_KEY", label: "Mistral AI API Key", provider: "mistral" },
  { key: "AZURE_OPENAI_API_KEY", label: "Azure OpenAI API Key", provider: "azure" },
  { key: "HUAWEI_ASCEND_API_KEY", label: "Huawei Ascend API (models.ascend.huawei.com)", provider: "huawei-ascend" },
  { key: "ROUTER_AUTH_TOKEN", label: "Optional Proxy Bearer Auth Token" },
];

export type TuiModal =
  | {
      kind: "input";
      id: string;
      title: string;
      subtitle?: string;
      value: string;
      masked?: boolean;
      meta?: Record<string, string>;
    }
  | {
      kind: "select";
      id: string;
      title: string;
      subtitle?: string;
      options: Array<{ label: string; hint?: string; value: string }>;
      selectedIndex: number;
      meta?: Record<string, string>;
    }
  | {
      kind: "form";
      id: string;
      title: string;
      subtitle?: string;
      fields: Array<{
        key: string;
        label: string;
        value: string;
        kind?: "text" | "enum";
        options?: string[];
        masked?: boolean;
        placeholder?: string;
      }>;
      focusIndex: number;
      buttonIndex: 0 | 1;
      submitLabel?: string;
      error?: string;
      meta?: Record<string, string>;
    }
  | {
      kind: "checklist";
      id: string;
      title: string;
      subtitle?: string;
      items: Array<{
        label: string;
        hint?: string;
        value: string;
        checked: boolean;
      }>;
      selectedIndex: number;
      allowAddCustom?: boolean;
      meta?: Record<string, string>;
    }
  | {
      kind: "info";
      id: string;
      title: string;
      lines: string[];
      scroll?: number;
      exportSlug?: string;
      exportData?: unknown;
      exportMarkdown?: string;
      exportCsv?: string;
    };

export interface BackgroundJobLogEntry {
  text: string;
  ok?: boolean;
}

export interface BackgroundJobState {
  id: string;
  kind: "calibration" | "benchmark";
  title: string;
  status: "running" | "done" | "cancelled" | "error";
  phase: string;
  completed: number;
  total: number;
  passed: number;
  failed: number;
  errors: number;
  currentItem?: string;
  startedAtMs: number;
  finishedAtMs?: number;
  summaryLine?: string;
  reportTitle?: string;
  reportLines?: string[];
  reportData?: unknown;
  reportMarkdown?: string;
  savedPaths?: { markdownPath: string; jsonPath: string };
  recentEvents: BackgroundJobLogEntry[];
  errorMessage?: string;
}

export interface BenchmarkUiSettings {
  preset: BenchmarkPreset;
  mode: BenchmarkEvalMode;
  profile: string;
  useClassifier: boolean;
  concurrency: number;
  saveReport: boolean;
  compareModels?: string[];
}

export interface TuiState {
  tab: TuiTab;
  standaloneSetup: boolean;
  unicode: boolean;
  configPath: string;
  configExists: boolean;
  rawConfig: Record<string, unknown>;
  savedRawConfigJson: string;
  daemonStatus: DaemonStatus;
  stats: RouterStatsSummary | null;
  recentDecisions: DecisionLogRecord[];
  calibrationRecords: CalibrationRecord[];
  logLines: string[];
  discovery: EnvDiscoveryResult | null;
  envPath: string;
  envValues: Record<string, string>;
  toast?: { kind: "info" | "success" | "warn" | "error"; text: string; expiresAtMs: number };
  busyMessage?: string;
  backgroundJob: BackgroundJobState | null;
  jobSpinnerFrame: number;
  benchmarkSettings: BenchmarkUiSettings;
  dashboardIndex: number;
  wizard: SetupWizardState;
  settingsIndex: number;
  activeProfileName: string;
  modelsSubView: "tiers" | "providers";
  modelsIndex: number;
  modelTestResults: Record<string, PreflightProbeResult>;
  keysIndex: number;
  logsView: "daemon" | "decisions";
  logsScroll: number;
  modal: TuiModal | null;
}

const TIER_SLOTS: Array<{ key: TierKey; label: string }> = [
  { key: "trivial", label: "Tier 1 - Trivial" },
  { key: "standard", label: "Tier 1 - Standard" },
  { key: "complex", label: "Tier 2 - Complex" },
  { key: "frontier", label: "Tier 3 - Frontier" },
  { key: "specialists.coding", label: "Specialist - Coding" },
  { key: "specialists.reasoning", label: "Specialist - Reasoning" },
  { key: "specialists.vision", label: "Specialist - Vision" },
  { key: "specialists.long_context", label: "Specialist - Long Context" },
];

const THINKING_CYCLE: Array<ThinkingLevel | undefined> = [
  undefined,
  "MINIMAL",
  "LOW",
  "MEDIUM",
  "HIGH",
  "XHIGH",
];

function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

function asArr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

function isDirty(state: TuiState): boolean {
  return JSON.stringify(state.rawConfig) !== state.savedRawConfigJson;
}

/**
 * Merges `process.env` with TUI `.env` values so config validation picks up freshly
 * loaded or edited secrets without requiring a process restart.
 */
export function buildEffectiveEnv(
  state: Pick<TuiState, "envValues">,
): Record<string, string | undefined> {
  const merged: Record<string, string | undefined> = { ...process.env };
  for (const [k, v] of Object.entries(state.envValues)) {
    if (v && v.trim()) {
      const lower = k.toLowerCase();
      for (const existing of Object.keys(merged)) {
        if (existing.toLowerCase() === lower && existing !== k) {
          delete merged[existing];
        }
      }
      merged[k] = v.trim();
    }
  }
  return merged;
}

function safeValidatedConfig(state: TuiState): RouterConfig {
  const env = buildEffectiveEnv(state);
  try {
    return validateRawConfig(state.rawConfig, env);
  } catch {
    return validateRawConfig({}, env);
  }
}

function formatDuration(sec: number | undefined): string {
  if (sec === undefined || sec < 0) return "-";
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m < 60) return `${m}m ${s}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function getTierCandidateList(
  rawConfig: Record<string, unknown>,
  tierKey: TierKey,
): CandidateRef[] {
  const tiers = asObj(rawConfig.tiers);
  const rawList = tierKey.startsWith("specialists.")
    ? asArr(asObj(tiers.specialists)[tierKey.slice("specialists.".length)])
    : asArr(tiers[tierKey]);

  return rawList
    .map((item) => asObj(item))
    .filter((obj) => typeof obj.provider === "string" && typeof obj.model === "string")
    .map((obj) => ({
      provider: String(obj.provider),
      model: String(obj.model),
      ...(typeof obj.thinkingLevel === "string"
        ? { thinkingLevel: obj.thinkingLevel as ThinkingLevel }
        : {}),
    }));
}

function getClassifierModeFromRaw(rawConfig: Record<string, unknown>): string {
  const dm = asObj(rawConfig.decisionModel);
  const provider = String(dm.provider ?? "gemini");
  const models = asArr(dm.models).map((m) => asObj(m));
  const firstModel = String(models[0]?.id ?? "");

  if (provider === "heuristic") return "heuristic-only";
  if (provider === "openai" || provider === "anthropic") {
    return `custom-api (${provider}${firstModel ? `: ${firstModel}` : ""})`;
  }
  const baseUrl = String(dm.baseUrl ?? "");
  if (
    provider === "gemini" &&
    baseUrl &&
    baseUrl !== "https://generativelanguage.googleapis.com/v1beta"
  ) {
    return `custom-api (gemini${firstModel ? `: ${firstModel}` : ""})`;
  }

  const keys = asArr(dm.apiKeys);
  if (keys.length === 0) return "heuristic-only";
  if (models.some((m) => m.api === "decisions" || m.id === "gemini-decision-1")) {
    return "gemini-decisions";
  }
  return "gemini-flash";
}

interface SettingRow {
  id: string;
  section: string;
  label: string;
  valueText: string;
  kind: "toggle" | "input" | "select" | "action";
}

function buildSettingsRows(state: TuiState): SettingRow[] {
  const server = asObj(state.rawConfig.server);
  const dm = asObj(state.rawConfig.decisionModel);
  const profiles = asObj(state.rawConfig.profiles);
  const profileNames = Object.keys(profiles);
  const activeName = profiles[state.activeProfileName]
    ? state.activeProfileName
    : (profileNames[0] ?? "auto");
  const prof = asObj(profiles[activeName]);
  const cb = asObj(state.rawConfig.circuitBreaker);
  const intercepts = asArr(state.rawConfig.intercepts).map((r) => asObj(r));
  const mode = getClassifierModeFromRaw(state.rawConfig);

  const rows: SettingRow[] = [
    {
      id: "server.host",
      section: "Server",
      label: "Bind Host",
      valueText: String(server.host ?? "127.0.0.1"),
      kind: "input",
    },
    {
      id: "server.port",
      section: "Server",
      label: "Listen Port",
      valueText: String(server.port ?? 4000),
      kind: "input",
    },
    {
      id: "server.dashboardEnabled",
      section: "Server",
      label: "Web Dashboard (/_router)",
      valueText: server.dashboardEnabled !== false ? "enabled" : "disabled",
      kind: "toggle",
    },
    {
      id: "server.authToken",
      section: "Server",
      label: "Proxy Auth Token",
      valueText: String(server.authToken ?? "") || "(none)",
      kind: "input",
    },
    {
      id: "server.dbPath",
      section: "Server",
      label: "SQLite DB Path",
      valueText: String(server.dbPath ?? "./data/router.db"),
      kind: "input",
    },
    {
      id: "dm.mode",
      section: "Decision Classifier",
      label: "Classifier Mode",
      valueText: mode,
      kind: "select",
    },
    {
      id: "dm.timeoutMs",
      section: "Decision Classifier",
      label: "Classifier Timeout (ms)",
      valueText: String(dm.timeoutMs ?? 600),
      kind: "input",
    },
    {
      id: "dm.allowSelfAnswer",
      section: "Decision Classifier",
      label: "Inline Self-Answer",
      valueText: dm.allowSelfAnswer !== false ? "enabled" : "disabled",
      kind: "toggle",
    },
    {
      id: "profile.active",
      section: `Profile (${activeName})`,
      label: "Editing Profile",
      valueText: activeName,
      kind: "select",
    },
    {
      id: "profile.defaultTier",
      section: `Profile (${activeName})`,
      label: "Default Tier",
      valueText: String(prof.defaultTier ?? "standard"),
      kind: "select",
    },
    {
      id: "profile.maxTier",
      section: `Profile (${activeName})`,
      label: "Max Tier",
      valueText: String(prof.maxTier ?? "frontier"),
      kind: "select",
    },
    {
      id: "profile.highRiskThreshold",
      section: `Profile (${activeName})`,
      label: "High Risk Threshold",
      valueText: String(prof.highRiskThreshold ?? 0.32),
      kind: "input",
    },
    {
      id: "profile.frontierRiskThreshold",
      section: `Profile (${activeName})`,
      label: "Frontier Risk Threshold",
      valueText: String(prof.frontierRiskThreshold ?? 0.78),
      kind: "input",
    },
    {
      id: "profile.autoCalibrate",
      section: `Profile (${activeName})`,
      label: "AutoCalibrator",
      valueText: prof.autoCalibrate !== false ? "enabled" : "disabled",
      kind: "toggle",
    },
    {
      id: "profile.cascadeVerifyEnabled",
      section: `Profile (${activeName})`,
      label: "Cascade Verify Retries",
      valueText: prof.cascadeVerifyEnabled !== false ? "enabled" : "disabled",
      kind: "toggle",
    },
    {
      id: "profile.cacheStickyEnabled",
      section: `Profile (${activeName})`,
      label: "Cache Stickiness",
      valueText: prof.cacheStickyEnabled !== false ? "enabled" : "disabled",
      kind: "toggle",
    },
    {
      id: "profile.escalationEnabled",
      section: `Profile (${activeName})`,
      label: "Auto Error Escalation",
      valueText: prof.escalationEnabled !== false ? "enabled" : "disabled",
      kind: "toggle",
    },
    {
      id: "profile.allowSelfAnswer",
      section: `Profile (${activeName})`,
      label: "Profile Self-Answer",
      valueText: prof.allowSelfAnswer !== false ? "enabled" : "disabled",
      kind: "toggle",
    },
    {
      id: "cb.failureThreshold",
      section: "Circuit Breaker",
      label: "Failure Threshold",
      valueText: String(cb.failureThreshold ?? 2),
      kind: "input",
    },
    {
      id: "cb.cooldownSec",
      section: "Circuit Breaker",
      label: "Cooldown (sec)",
      valueText: String(cb.cooldownSec ?? 30),
      kind: "input",
    },
    {
      id: "intercept.add",
      section: "Model Intercepts",
      label: "+ Add Intercept Rule (e.g. claude-* -> auto:coding)",
      valueText: "[Enter]",
      kind: "action",
    },
  ];

  intercepts.forEach((rule, idx) => {
    rows.push({
      id: `intercept.item.${idx}`,
      section: "Model Intercepts",
      label: `Rule #${idx + 1}: "${String(rule.pattern ?? "*")}"`,
      valueText: `-> ${String(rule.profile ?? "auto")} [Del to remove]`,
      kind: "action",
    });
  });

  return rows;
}

interface ProviderListRow {
  id: string;
  label: string;
  type: string;
  enabled: boolean;
  configured: boolean;
  custom: boolean;
  modelsCount: number;
  isAddAction?: boolean;
}

interface EnvKeyRow {
  key: string;
  label: string;
  isAddAction?: boolean;
}

function deriveCustomEnvKeyName(providerId: string): string {
  const cleaned = providerId
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const safe = /^[A-Z_]/.test(cleaned) ? cleaned : `CUSTOM_${cleaned}`;
  return `${safe || "CUSTOM"}_API_KEY`;
}

function extractEnvVarName(apiKeyRef: unknown): string | undefined {
  if (typeof apiKeyRef !== "string") return undefined;
  const m = /\$\{([A-Za-z_][A-Za-z0-9_]*)/.exec(apiKeyRef);
  return m?.[1];
}

function buildEnvKeyRows(state: TuiState): EnvKeyRow[] {
  const rows: EnvKeyRow[] = [
    {
      key: "__add_key__",
      label: "Add Custom API Key (.env var)...",
      isAddAction: true,
    },
    ...MANAGED_ENV_KEYS.map((k) => ({ key: k.key, label: k.label })),
  ];
  const seen = new Set<string>(MANAGED_ENV_KEYS.map((k) => k.key));

  const providersMap = asObj(state.rawConfig.providers);
  for (const [pid, val] of Object.entries(providersMap)) {
    const obj = asObj(val);
    const envName = extractEnvVarName(obj.apiKey);
    if (envName && !seen.has(envName)) {
      seen.add(envName);
      rows.push({ key: envName, label: `Provider (${pid})` });
    }
  }

  for (const prov of state.wizard.apiProviders) {
    if (prov.envKeyName && !seen.has(prov.envKeyName)) {
      seen.add(prov.envKeyName);
      rows.push({ key: prov.envKeyName, label: `Provider (${prov.id})` });
    }
  }

  for (const envName of Object.keys(state.envValues)) {
    if (!seen.has(envName)) {
      seen.add(envName);
      rows.push({ key: envName, label: "Custom .env key" });
    }
  }

  return rows;
}

function buildProviderRows(state: TuiState): ProviderListRow[] {
  const providersMap = asObj(state.rawConfig.providers);
  const seen = new Set<string>();
  const rows: ProviderListRow[] = [
    {
      id: "__add_custom__",
      label: "Add Custom API Provider (OpenAI / Anthropic / Gemini)...",
      type: "custom",
      enabled: false,
      configured: false,
      custom: false,
      modelsCount: 0,
      isAddAction: true,
    },
  ];

  for (const entry of PROVIDER_CATALOG) {
    seen.add(entry.id);
    const rawProv = asObj(providersMap[entry.id]);
    const enabled = Boolean(providersMap[entry.id]);
    const envConfigured = entry.envKeyName
      ? Boolean(
          state.envValues[entry.envKeyName] ||
            process.env[entry.envKeyName],
        )
      : entry.id === "acp"
        ? Boolean(state.discovery?.acpProfiles.some((p) => p.available))
        : entry.id === "ollama"
          ? Boolean(state.discovery?.ollamaModels.length)
          : entry.id === "lmstudio"
            ? Boolean(state.discovery?.lmStudioModels.length)
            : true;
    const modelsCount = enabled
      ? Object.keys(asObj(rawProv.models)).length
      : entry.defaultModels.length;
    rows.push({
      id: entry.id,
      label: entry.label,
      type: entry.type,
      enabled,
      configured: envConfigured,
      custom: false,
      modelsCount,
    });
  }

  for (const [id, val] of Object.entries(providersMap)) {
    if (seen.has(id)) continue;
    const obj = asObj(val);
    const envVar = extractEnvVarName(obj.apiKey);
    const configured = envVar
      ? Boolean(state.envValues[envVar] || process.env[envVar])
      : true;
    rows.push({
      id,
      label: `Custom (${String(obj.baseUrl ?? id)})`,
      type: String(obj.type ?? "openai"),
      enabled: true,
      configured,
      custom: true,
      modelsCount: Object.keys(asObj(obj.models)).length,
    });
  }
  return rows;
}

/**
 * Creates an initial Control Center state snapshot for rendering or interactive execution.
 */
export function createInitialTuiState(opts?: {
  configPath?: string;
  initialTab?: TuiTab;
  unicode?: boolean;
  standaloneSetup?: boolean;
}): TuiState {
  const targetPath = opts?.configPath ?? "config.yaml";
  const rawLoaded = loadRawConfig(targetPath);
  const envPath = resolveEnvPath(rawLoaded.resolvedPath);
  const envParsed = readEnvFile(envPath);
  const defaultTab: TuiTab =
    opts?.standaloneSetup
      ? "setup"
      : (opts?.initialTab ?? (rawLoaded.exists ? "dashboard" : "setup"));
  const profiles = asObj(rawLoaded.raw.profiles);
  const activeProfileName = profiles["auto:quality"]
    ? "auto:quality"
    : (Object.keys(profiles)[0] ?? "auto");
  const serverRaw = asObj(rawLoaded.raw.server);
  const runtimeDir = resolveRuntimeDir(rawLoaded.resolvedPath);
  const wizard = createSetupWizardState({
    rawConfig: rawLoaded.raw,
    configExists: rawLoaded.exists,
    discovery: null,
    envValues: envParsed.values,
  });

  return {
    tab: defaultTab,
    standaloneSetup: Boolean(opts?.standaloneSetup),
    unicode: opts?.unicode ?? isUnicodeSupported(),
    configPath: rawLoaded.resolvedPath,
    configExists: rawLoaded.exists,
    rawConfig: rawLoaded.raw,
    savedRawConfigJson: JSON.stringify(rawLoaded.raw),
    daemonStatus: {
      state: "stopped",
      managed: false,
      external: false,
      host: String(serverRaw.host ?? "127.0.0.1"),
      port: Number(serverRaw.port ?? 4000) || 4000,
      configPath: rawLoaded.resolvedPath,
      runtimeDir,
      logPath: path.join(runtimeDir, "router.log"),
    },
    stats: null,
    recentDecisions: [],
    calibrationRecords: [],
    logLines: [],
    discovery: null,
    envPath,
    envValues: envParsed.values,
    backgroundJob: null,
    jobSpinnerFrame: 0,
    benchmarkSettings: {
      preset: "fast",
      mode: "router-only",
      profile: activeProfileName,
      useClassifier: true,
      concurrency: 2,
      saveReport: true,
    },
    dashboardIndex: 0,
    wizard,
    settingsIndex: 0,
    activeProfileName,
    modelsSubView: "tiers",
    modelsIndex: 0,
    modelTestResults: {},
    keysIndex: 0,
    logsView: "daemon",
    logsScroll: 0,
    modal: null,
  };
}

function getDashboardActions(state: TuiState) {
  const isRunning = state.daemonStatus.state === "running";
  const calRunning =
    state.backgroundJob?.status === "running" &&
    state.backgroundJob.kind === "calibration";
  const benchRunning =
    state.backgroundJob?.status === "running" &&
    state.backgroundJob.kind === "benchmark";
  return [
    {
      id: "toggle",
      hotkey: "s",
      label: isRunning ? "Stop Router Daemon" : "Start Router Daemon (Background)",
    },
    { id: "restart", hotkey: "r", label: "Restart Router Daemon" },
    { id: "test-route", hotkey: "t", label: "Test Route (Preview Routing Decision)" },
    {
      id: "calibrate",
      hotkey: "c",
      label: calRunning
        ? "View Active Calibration Progress"
        : "Run Active Calibration (20 Probes)",
    },
    {
      id: "benchmark",
      hotkey: "b",
      label: benchRunning
        ? "View Benchmark Progress"
        : "Run Benchmark Suite (Fast / Balanced / Complete)",
    },
    {
      id: "export-debug",
      hotkey: "e",
      label: "Export Debug Bundle (Stats / Decisions / Logs / Config)",
    },
    {
      id: "add-custom-api",
      hotkey: "a",
      label: "Add Custom API Provider (URL / Key / Models)",
    },
    { id: "reset-cal", hotkey: "x", label: "Reset Saved Calibration State" },
    { id: "snippets", hotkey: "p", label: "Client Setup Snippets (PowerShell / CMD / Bash)" },
    { id: "dashboard", hotkey: "d", label: "Open Web Dashboard in Browser" },
    { id: "setup", hotkey: "w", label: "Launch Quick Setup" },
  ];
}

function getSpinnerGlyph(spinnerFrame: number, unicode: boolean): string {
  const frames = unicode
    ? ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]
    : ["|", "/", "-", "\\"];
  return frames[Math.abs(spinnerFrame) % frames.length];
}

function renderBackgroundJobSummaryLines(
  job: BackgroundJobState,
  cols: number,
  unicode: boolean,
  spinnerFrame: number,
  compact: boolean,
): string[] {
  const innerW = Math.max(24, cols - 4);
  const ratio = job.total > 0 ? job.completed / job.total : 0;
  const pct = job.total > 0 ? Math.min(100, Math.round(ratio * 100)) : 0;
  const elapsedSec = Math.max(
    0,
    Math.round(((job.finishedAtMs ?? Date.now()) - job.startedAtMs) / 1000),
  );

  if (job.status === "running") {
    const spin = getSpinnerGlyph(spinnerFrame, unicode);
    const bar = renderBar(ratio, compact ? 14 : 24, unicode);
    const titleStr = truncateAnsi(job.title, compact ? 24 : 36);
    const line1 = `${ANSI.yellow}${spin}${ANSI.reset} ${ANSI.bold}${titleStr}${ANSI.reset}  ${bar} ${job.completed}/${job.total} (${pct}%) | ${job.phase} | ${elapsedSec}s`;
    const itemStr = truncateAnsi(
      job.currentItem ?? "starting...",
      compact ? 22 : Math.max(24, innerW - 56),
    );
    const line2 = `${ANSI.green}Pass:${job.passed}${ANSI.reset}  ${ANSI.yellow}Fail:${job.failed}${ANSI.reset}  ${ANSI.red}Err:${job.errors}${ANSI.reset} | ${itemStr}  ${ANSI.dim}[v] Details  [K] Cancel${ANSI.reset}`;
    const out = [line1, line2];
    if (!compact && job.recentEvents.length > 0) {
      for (const ev of job.recentEvents.slice(0, 2)) {
        const clr =
          ev.ok === true ? ANSI.green : ev.ok === false ? ANSI.red : ANSI.dim;
        out.push(`${clr}${truncateAnsi(ev.text, innerW)}${ANSI.reset}`);
      }
    }
    return out;
  }

  const badge =
    job.status === "done"
      ? `${ANSI.green}DONE${ANSI.reset}`
      : job.status === "cancelled"
        ? `${ANSI.yellow}CANCELLED${ANSI.reset}`
        : `${ANSI.red}ERROR${ANSI.reset}`;
  const detailText = job.summaryLine ?? job.errorMessage ?? "";
  const line1 = `${badge} ${ANSI.bold}${truncateAnsi(job.title, compact ? 26 : 38)}${ANSI.reset} (${elapsedSec}s)${detailText ? ` — ${truncateAnsi(detailText, Math.max(16, innerW - 48))}` : ""}`;
  const savedSuffix = job.savedPaths
    ? `   Saved: ${path.basename(job.savedPaths.markdownPath)}`
    : "";
  const line2 = `${ANSI.dim}[v] View Full Report   [X] Dismiss${savedSuffix}${ANSI.reset}`;
  return [line1, line2];
}

function renderDashboardBody(
  state: TuiState,
  cols: number,
  maxLines: number,
): string[] {
  const cfg = safeValidatedConfig(state);
  const host = state.daemonStatus.host || cfg.server.host;
  const port = state.daemonStatus.port || cfg.server.port;
  const connectHost = normalizeProbeHost(host);
  const baseUrl = `http://${connectHost}:${port}`;
  const isRunning = state.daemonStatus.state === "running";
  const statusBadge = isRunning
    ? `${ANSI.green}${state.unicode ? "●" : "*"} RUNNING${ANSI.reset}`
    : state.daemonStatus.state === "starting"
      ? `${ANSI.yellow}~ STARTING${ANSI.reset}`
      : `${ANSI.red}${state.unicode ? "○" : "o"} STOPPED${ANSI.reset}`;

  const profileNames = Object.keys(cfg.profiles);
  const altProfiles = profileNames
    .filter((p) => p !== state.activeProfileName)
    .slice(0, 3);
  const serverLines = [
    `Status:    ${statusBadge}${state.daemonStatus.pid ? ` (PID ${state.daemonStatus.pid})` : ""}${state.daemonStatus.external ? " [external]" : ""}`,
    `Uptime:    ${formatDuration(state.daemonStatus.uptimeSec)}`,
    `OpenAI:    ${ANSI.cyan}${baseUrl}/v1${ANSI.reset}`,
    `Anthropic: ${ANSI.cyan}${baseUrl}${ANSI.reset}`,
    `Client Mdl:${ANSI.green} ${state.activeProfileName}${ANSI.reset}${altProfiles.length > 0 ? ` ${ANSI.dim}(or ${altProfiles.join(", ")})${ANSI.reset}` : ""}`,
    `Web UI:    ${cfg.server.dashboardEnabled ? `${baseUrl}/_router` : "(disabled)"}`,
    `Config:    ${path.basename(state.configPath)}${state.configExists ? "" : " (unsaved)"} | Keys: ${cfg.decisionModel.apiKeys.length || 0} decision`,
  ];

  const actions = getDashboardActions(state);
  const formatActionRow = (
    act: (typeof actions)[number],
    _idx: number,
    selected: boolean,
  ) => {
    const pointer = selected
      ? `${ANSI.cyan}${state.unicode ? "❯" : ">"}${ANSI.reset}`
      : " ";
    const keyTag = `${ANSI.yellow}[${act.hotkey}]${ANSI.reset}`;
    const label = selected
      ? `${ANSI.bold}${ANSI.cyan}${act.label}${ANSI.reset}`
      : act.label;
    return `${pointer} ${keyTag} ${label}`;
  };

  const stats = state.stats;
  const statsLines: string[] = [];
  if (stats && stats.totalRequests > 0) {
    const total = Math.max(1, stats.totalRequests);
    statsLines.push(
      `24h Reqs: ${ANSI.bold}${stats.totalRequests}${ANSI.reset} | Cost: $${stats.totalCostUsd.toFixed(4)} vs $${stats.baselineCostUsd.toFixed(4)} (${ANSI.green}${stats.savingsPct.toFixed(1)}% saved${ANSI.reset})`,
    );
    statsLines.push(
      `Avg Decision: ${stats.avgDecisionMs.toFixed(1)}ms | Cache Sticky: ${stats.cacheStickyCount} | Escalated: ${stats.escalatedCount} | Self: ${stats.selfHandledCount}`,
    );
    const tierBarStr = stats.byTier
      .slice(0, 4)
      .map(
        (t) =>
          `${t.tier}:${t.count} ${renderBar(t.count / total, 10, state.unicode)}`,
      )
      .join("  ");
    statsLines.push(tierBarStr || "No tier traffic yet.");
  } else {
    statsLines.push("No recorded proxy traffic in the last 24h.");
    statsLines.push(
      `Point any OpenAI/Anthropic client to ${ANSI.cyan}${baseUrl}${ANSI.reset} with model ${ANSI.green}${state.activeProfileName}${ANSI.reset} ([p] snippets).`,
    );
  }

  const cal = new AutoCalibrator(cfg);
  const activeProf = cfg.profiles[state.activeProfileName] ?? cfg.profiles.auto;
  const eff = cal.getEffectiveThresholds(state.activeProfileName, activeProf);
  const savedCal = state.calibrationRecords.length;
  statsLines.push(
    `AutoCalibrator (${state.activeProfileName}): high=${eff.highRiskThreshold.toFixed(2)} | frontier=${eff.frontierRiskThreshold.toFixed(2)} | savedPairs=${savedCal}`,
  );

  const lines: string[] = [];
  if (cols >= 96) {
    const leftW = Math.floor((cols - 2) / 2);
    const rightW = cols - leftW - 2;
    const jobBox: string[] = state.backgroundJob
      ? renderBox(
          state.backgroundJob.status === "running"
            ? `Live Progress — ${state.backgroundJob.title}`
            : `Last Run — ${state.backgroundJob.title}`,
          renderBackgroundJobSummaryLines(
            state.backgroundJob,
            cols,
            state.unicode,
            state.jobSpinnerFrame,
            maxLines < 26,
          ),
          cols,
          state.unicode,
          state.backgroundJob.status === "running"
            ? ANSI.yellow
            : state.backgroundJob.status === "done"
              ? ANSI.green
              : ANSI.red,
        )
      : [];

    const reservedStatsRows = Math.min(6, statsLines.length + 2);
    const topMaxRows = Math.max(9, maxLines - jobBox.length - reservedStatsRows);
    const actionInnerCap = Math.min(actions.length, Math.max(5, topMaxRows - 2));
    const actionLines = renderListWindow(
      actions,
      state.dashboardIndex,
      actionInnerCap,
      formatActionRow,
    );

    const leftBox = renderBox("Server Status", serverLines, leftW, state.unicode);
    const rightBox = renderBox(
      "Quick Actions (↑/↓ + Enter or hotkey)",
      actionLines,
      rightW,
      state.unicode,
    );
    const pairH = Math.max(leftBox.length, rightBox.length);
    for (let i = 0; i < pairH; i++) {
      const l = leftBox[i] ?? " ".repeat(leftW);
      const r = rightBox[i] ?? " ".repeat(rightW);
      lines.push(`${l}  ${r}`);
    }
    if (jobBox.length > 0) {
      lines.push(...jobBox);
    }
    const rem = maxLines - lines.length;
    if (rem >= 4) {
      const trimmedStats =
        statsLines.length + 2 > rem ? statsLines.slice(0, rem - 2) : statsLines;
      lines.push(
        ...renderBox("24h Routing & Calibration", trimmedStats, cols, state.unicode),
      );
    }
  } else {
    const compactServerLines = [
      `Status: ${statusBadge}${state.daemonStatus.pid ? ` (${state.daemonStatus.pid})` : ""} | Up: ${formatDuration(state.daemonStatus.uptimeSec)} | Keys: ${cfg.decisionModel.apiKeys.length || 0}`,
      `URLs:   ${ANSI.cyan}${baseUrl}/v1${ANSI.reset} (OAI) | ${ANSI.cyan}${baseUrl}${ANSI.reset} (Ant)`,
      `Model:  ${ANSI.green}${state.activeProfileName}${ANSI.reset} | AutoCal hi=${eff.highRiskThreshold.toFixed(2)} fr=${eff.frontierRiskThreshold.toFixed(2)} (${savedCal}p)`,
    ];
    lines.push(...renderBox("Server Status", compactServerLines, cols, state.unicode));

    if (state.backgroundJob) {
      const jobBorder =
        state.backgroundJob.status === "running"
          ? ANSI.yellow
          : state.backgroundJob.status === "done"
            ? ANSI.green
            : ANSI.red;
      const jobTitle =
        state.backgroundJob.status === "running"
          ? "Live Progress"
          : "Last Run";
      lines.push(
        ...renderBox(
          jobTitle,
          renderBackgroundJobSummaryLines(
            state.backgroundJob,
            cols,
            state.unicode,
            state.jobSpinnerFrame,
            true,
          ),
          cols,
          state.unicode,
          jobBorder,
        ),
      );
    }

    const rem = maxLines - lines.length;
    const reserveStats = !state.backgroundJob && rem >= 11 ? 5 : 0;
    const actionInnerCap = Math.max(3, rem - reserveStats - 2);
    const actionLines = renderListWindow(
      actions,
      state.dashboardIndex,
      actionInnerCap,
      formatActionRow,
    );
    lines.push(
      ...renderBox("Quick Actions (↑/↓ + Enter or hotkey)", actionLines, cols, state.unicode),
    );

    const remAfter = maxLines - lines.length;
    if (reserveStats > 0 && remAfter >= 4) {
      lines.push(
        ...renderBox(
          "24h Routing & Calibration",
          statsLines.slice(0, remAfter - 2),
          cols,
          state.unicode,
        ),
      );
    }
  }

  return lines.slice(0, maxLines);
}

function renderListWindow<T>(
  rows: T[],
  cursor: number,
  visibleCount: number,
  formatRow: (row: T, index: number, selected: boolean) => string,
): string[] {
  const total = rows.length;
  if (total === 0) return ["(empty)"];
  const cap = Math.max(3, visibleCount);
  let start = 0;
  if (total > cap) {
    start = Math.max(0, Math.min(cursor - Math.floor(cap / 2), total - cap));
  }
  const slice = rows.slice(start, start + cap);
  return slice.map((r, offset) => {
    const idx = start + offset;
    return formatRow(r, idx, idx === cursor);
  });
}

function renderSettingsBody(
  state: TuiState,
  cols: number,
  maxLines: number,
): string[] {
  const rows = buildSettingsRows(state);
  const dirtyBadge = isDirty(state)
    ? `${ANSI.yellow}* Unsaved changes ([S] Save, [R] Save & Restart, [u] Revert)${ANSI.reset}`
    : `${ANSI.green}Config synced with disk ([S] Save, [R] Save & Restart)${ANSI.reset}`;
  const visibleCap = Math.max(5, maxLines - 5);
  let lastSection = "";
  const listLines = renderListWindow(rows, state.settingsIndex, visibleCap, (row, _i, selected) => {
    const pointer = selected
      ? `${ANSI.cyan}${state.unicode ? "❯" : ">"}${ANSI.reset}`
      : " ";
    const secTag =
      row.section !== lastSection
        ? `${ANSI.dim}[${row.section}]${ANSI.reset} `
        : "  ";
    lastSection = row.section;
    const label = selected ? `${ANSI.bold}${ANSI.cyan}${row.label}${ANSI.reset}` : row.label;
    return `${pointer} ${secTag}${padAnsi(label, Math.min(38, Math.floor(cols * 0.45)))} ${ANSI.yellow}${row.valueText}${ANSI.reset}`;
  });

  const out = [
    dirtyBadge,
    ...renderBox(
      "Settings Editor (↑/↓ navigate, Enter/Space edit or toggle)",
      listLines,
      cols,
      state.unicode,
    ),
  ];
  return out.slice(0, maxLines);
}

function renderModelsBody(
  state: TuiState,
  cols: number,
  maxLines: number,
): string[] {
  const dirtyBadge = isDirty(state)
    ? `${ANSI.yellow}* Unsaved changes ([S] Save, [R] Save & Restart, [u] Revert)${ANSI.reset}`
    : `${ANSI.green}Saved${ANSI.reset}`;
  const modeHeader =
    state.modelsSubView === "tiers"
      ? `${ANSI.bold}${ANSI.cyan}[Tier Ladder]${ANSI.reset}  Providers   ${ANSI.dim}(←/→ switch sub-view)${ANSI.reset}`
      : `Tier Ladder  ${ANSI.bold}${ANSI.cyan}[Providers]${ANSI.reset}   ${ANSI.dim}(←/→ switch sub-view)${ANSI.reset}`;

  const visibleCap = Math.max(6, maxLines - 6);
  let boxLines: string[];

  if (state.modelsSubView === "tiers") {
    const listLines = renderListWindow(
      TIER_SLOTS,
      state.modelsIndex,
      visibleCap,
      (slot, _idx, selected) => {
        const cands = getTierCandidateList(state.rawConfig, slot.key);
        const chain =
          cands.length > 0
            ? cands
                .map((c) => {
                  const key = formatCandidateKey(c);
                  const badge = formatModelTestBadge(
                    state.modelTestResults[key],
                    state.unicode,
                  );
                  return badge ? `${key} ${badge}` : key;
                })
                .join(" -> ")
            : `${ANSI.dim}(none)${ANSI.reset}`;
        const pointer = selected
          ? `${ANSI.cyan}${state.unicode ? "❯" : ">"}${ANSI.reset}`
          : " ";
        const label = selected
          ? `${ANSI.bold}${ANSI.cyan}${slot.label}${ANSI.reset}`
          : slot.label;
        return `${pointer} ${padAnsi(label, 27)} ${chain}`;
      },
    );
    boxLines = renderBox(
      "Tier Ladder (Enter: primary | a: fallback | p: test | T: test all | t: effort | x: pop)",
      listLines,
      cols,
      state.unicode,
    );
  } else {
    const providers = buildProviderRows(state);
    const safeIdx = Math.max(0, Math.min(state.modelsIndex, providers.length - 1));
    const listLines = renderListWindow(
      providers,
      safeIdx,
      visibleCap,
      (p, _idx, selected) => {
        const pointer = selected
          ? `${ANSI.cyan}${state.unicode ? "❯" : ">"}${ANSI.reset}`
          : " ";
        if (p.isAddAction) {
          const addLbl = selected
            ? `${ANSI.bold}${ANSI.cyan}${p.label}${ANSI.reset}`
            : `${ANSI.green}${p.label}${ANSI.reset}`;
          return `${pointer} ${ANSI.green}[+]${ANSI.reset} ${addLbl}`;
        }
        const status = p.enabled
          ? `${ANSI.green}[ON ]${ANSI.reset}`
          : `${ANSI.dim}[off]${ANSI.reset}`;
        const keyBadge = p.configured
          ? `${ANSI.green}key✓${ANSI.reset}`
          : `${ANSI.dim}key✗${ANSI.reset}`;
        const provModels = Object.keys(
          asObj(asObj(asObj(state.rawConfig.providers)[p.id]).models),
        );
        let testBadge = "";
        if (p.enabled && provModels.length > 0) {
          const results = provModels
            .map((m) => state.modelTestResults[`${p.id}/${m}`])
            .filter((r): r is PreflightProbeResult => Boolean(r));
          if (results.length > 0) {
            const okCount = results.filter((r) => r.ok).length;
            const color =
              okCount === results.length
                ? ANSI.green
                : okCount > 0
                  ? ANSI.yellow
                  : ANSI.red;
            const mark =
              okCount === results.length
                ? state.unicode
                  ? "✓"
                  : "+"
                : "!";
            testBadge = ` ${color}${mark}${okCount}/${results.length}${ANSI.reset}`;
          }
        }
        const name = selected ? `${ANSI.bold}${ANSI.cyan}${p.id}${ANSI.reset}` : p.id;
        return `${pointer} ${status} ${padAnsi(name, 14)} ${padAnsi(p.type, 10)} ${keyBadge}${testBadge}  ${p.label}`;
      },
    );
    boxLines = renderBox(
      "Providers (Enter: toggle/edit | t: test model | T: test all | h: hdrs | p: probe | x: del)",
      listLines,
      cols,
      state.unicode,
    );
  }

  return [`${modeHeader}  |  ${dirtyBadge}`, ...boxLines].slice(0, maxLines);
}

function renderKeysBody(
  state: TuiState,
  cols: number,
  maxLines: number,
): string[] {
  const visibleCap = Math.max(6, maxLines - 5);
  const keyRows = buildEnvKeyRows(state);
  const safeIdx = Math.max(0, Math.min(state.keysIndex, keyRows.length - 1));
  const listLines = renderListWindow(
    keyRows,
    safeIdx,
    visibleCap,
    (item, _idx, selected) => {
      const pointer = selected
        ? `${ANSI.cyan}${state.unicode ? "❯" : ">"}${ANSI.reset}`
        : " ";
      if (item.isAddAction) {
        const addLbl = selected
          ? `${ANSI.bold}${ANSI.cyan}${item.label}${ANSI.reset}`
          : `${ANSI.green}${item.label}${ANSI.reset}`;
        return `${pointer} ${ANSI.green}[+]${ANSI.reset} ${addLbl}`;
      }
      const rawVal = state.envValues[item.key] || process.env[item.key] || "";
      const isSet = rawVal.trim().length > 0;
      const badge = isSet
        ? `${ANSI.green}${state.unicode ? "✓" : "+"}${ANSI.reset}`
        : `${ANSI.dim}${state.unicode ? "✗" : "-"}${ANSI.reset}`;
      const masked = maskSecret(rawVal);
      const keyLabel = selected
        ? `${ANSI.bold}${ANSI.cyan}${item.key}${ANSI.reset}`
        : item.key;
      return `${pointer} ${badge} ${padAnsi(keyLabel, 24)} ${padAnsi(masked, 14)} ${ANSI.dim}${item.label}${ANSI.reset}`;
    },
  );

  return [
    `Env file: ${ANSI.cyan}${state.envPath}${ANSI.reset}  (Enter sets/adds, a adds var, x clears, p probes)`,
    ...renderBox("API Keys & Secrets (.env)", listLines, cols, state.unicode),
  ].slice(0, maxLines);
}

function renderLogsBody(
  state: TuiState,
  cols: number,
  maxLines: number,
): string[] {
  const viewSwitch =
    state.logsView === "daemon"
      ? `${ANSI.bold}${ANSI.cyan}[Server Logs]${ANSI.reset}  Recent Decisions   ${ANSI.dim}(v toggle, f refresh, ↑/↓ scroll)${ANSI.reset}`
      : `Server Logs  ${ANSI.bold}${ANSI.cyan}[Recent Decisions]${ANSI.reset}   ${ANSI.dim}(v toggle, f refresh, ↑/↓ scroll)${ANSI.reset}`;

  const rawLines: string[] =
    state.logsView === "daemon"
      ? state.logLines.length > 0
        ? state.logLines
        : [`(No daemon logs yet at ${state.daemonStatus.logPath})`]
      : state.recentDecisions.length > 0
        ? state.recentDecisions.map((d) => {
            const ts = new Date(d.createdAtMs).toTimeString().slice(0, 8);
            if (d.statusCode >= 400) {
              return `${ts} [${d.profile}] ERR ${d.statusCode} ${d.selectedProvider}/${d.selectedModel} — ${d.reason}`;
            }
            const spec = d.specialist ? `:${d.specialist}` : "";
            const fbTag = d.failovers > 0 ? ` [FALLBACK x${d.failovers}]` : "";
            const fbDetail =
              d.failovers > 0 && d.failoverSummary ? ` ${d.failoverSummary}` : "";
            return `${ts} [${d.profile}] ${d.tier}${spec} -> ${d.selectedProvider}/${d.selectedModel}${fbTag} (${d.decisionMs.toFixed(1)}ms/${d.totalMs.toFixed(0)}ms $${d.estimatedCostUsd.toFixed(5)})${fbDetail}`;
          })
        : ["(No routing decisions logged yet)"];

  const cap = Math.max(5, maxLines - 4);
  const maxStart = Math.max(0, rawLines.length - cap);
  const start = Math.max(0, Math.min(maxStart - state.logsScroll, maxStart));
  const slice = rawLines.slice(start, start + cap);

  return [
    viewSwitch,
    ...renderBox(
      state.logsView === "daemon"
        ? `Daemon Log (${rawLines.length} lines)`
        : `Recent Decisions (${rawLines.length})`,
      slice,
      cols,
      state.unicode,
    ),
  ].slice(0, maxLines);
}

function getModalWidth(kind: TuiModal["kind"], cols: number): number {
  const maxAvailable = Math.max(46, cols - 4);
  if (kind === "info") {
    return maxAvailable;
  }
  if (kind === "input") {
    return Math.max(46, Math.min(maxAvailable, 84));
  }
  return Math.max(46, Math.min(maxAvailable, 92));
}

function getWrappedInfoModalLines(lines: string[], cols: number): string[] {
  const modalW = getModalWidth("info", cols);
  const innerW = Math.max(20, modalW - 4);
  return lines.flatMap((line) => wrapAnsi(line, innerW));
}

function overlayModal(
  baseLines: string[],
  modal: TuiModal,
  cols: number,
  rows: number,
  unicode: boolean,
): string[] {
  const modalW = getModalWidth(modal.kind, cols);
  const inner: string[] = [];
  const ptr = unicode ? "❯" : ">";

  if (modal.kind === "input") {
    if (modal.subtitle) {
      inner.push(`${ANSI.dim}${modal.subtitle}${ANSI.reset}`);
    }
    const displayVal = modal.masked
      ? "•".repeat(Math.min(modal.value.length, modalW - 12))
      : modal.value;
    const shown =
      displayVal.length > modalW - 12
        ? displayVal.slice(-(modalW - 12))
        : displayVal;
    inner.push(`${ANSI.cyan}> ${ANSI.reset}${shown}${ANSI.inverse} ${ANSI.reset}`);
    inner.push("");
    inner.push(`${ANSI.dim}Enter: confirm   Ctrl+U: clear   Esc: cancel${ANSI.reset}`);
  } else if (modal.kind === "select") {
    if (modal.subtitle) {
      inner.push(`${ANSI.dim}${modal.subtitle}${ANSI.reset}`);
    }
    const cap = Math.max(4, rows - 10);
    const list = renderListWindow(
      modal.options,
      modal.selectedIndex,
      cap,
      (opt, _idx, sel) => {
        const p = sel ? `${ANSI.cyan}${ptr}${ANSI.reset}` : " ";
        const lbl = sel ? `${ANSI.bold}${ANSI.cyan}${opt.label}${ANSI.reset}` : opt.label;
        const hint = opt.hint ? ` ${ANSI.dim}- ${opt.hint}${ANSI.reset}` : "";
        return `${p} ${lbl}${hint}`;
      },
    );
    inner.push(...list);
    inner.push("");
    inner.push(`${ANSI.dim}↑/↓: choose   Enter: select   Esc: cancel${ANSI.reset}`);
  } else if (modal.kind === "form") {
    if (modal.subtitle) {
      inner.push(`${ANSI.dim}${modal.subtitle}${ANSI.reset}`);
    }
    const valCap = Math.max(16, modalW - 22);
    modal.fields.forEach((f, idx) => {
      const focused = idx === modal.focusIndex;
      const p = focused ? `${ANSI.cyan}${ptr}${ANSI.reset}` : " ";
      const lbl = focused
        ? `${ANSI.bold}${ANSI.cyan}${padAnsi(f.label, 11)}${ANSI.reset}`
        : padAnsi(f.label, 11);
      let renderedVal: string;
      if (f.kind === "enum") {
        renderedVal = `${ANSI.yellow}< ${f.value} >${ANSI.reset}`;
      } else {
        const raw = f.masked ? "•".repeat(f.value.length) : f.value;
        const trimmed = raw.length > valCap ? raw.slice(-valCap) : raw;
        if (focused) {
          renderedVal = trimmed
            ? `${trimmed}${ANSI.inverse} ${ANSI.reset}`
            : f.placeholder
              ? `${ANSI.inverse} ${ANSI.reset} ${ANSI.dim}${truncateAnsi(f.placeholder, Math.max(8, valCap - 2))}${ANSI.reset}`
              : `${ANSI.inverse} ${ANSI.reset}`;
        } else if (trimmed) {
          renderedVal = trimmed;
        } else {
          renderedVal = `${ANSI.dim}${f.placeholder ?? "(blank)"}${ANSI.reset}`;
        }
      }
      inner.push(`${p} ${lbl}: ${renderedVal}`);
    });
    if (modal.error) {
      inner.push(`${ANSI.red}! ${modal.error}${ANSI.reset}`);
    } else {
      inner.push("");
    }
    const onBtns = modal.focusIndex === modal.fields.length;
    const primaryLabel = modal.submitLabel ?? "Save";
    const saveBtn =
      onBtns && modal.buttonIndex === 0
        ? `${ANSI.bold}${ANSI.inverse}${ANSI.cyan} [ ${primaryLabel} ] ${ANSI.reset}`
        : ` [ ${primaryLabel} ] `;
    const cancelBtn =
      onBtns && modal.buttonIndex === 1
        ? `${ANSI.bold}${ANSI.inverse}${ANSI.cyan} [ Cancel ] ${ANSI.reset}`
        : " [ Cancel ] ";
    inner.push(`              ${saveBtn}   ${cancelBtn}`);
    const hasEnum = modal.fields.some((f) => f.kind === "enum");
    inner.push(
      `${ANSI.dim}Tab/↑↓: move   ${hasEnum ? "←/→/Space: cycle   " : "Ctrl+U: clear   "}Enter: next/${primaryLabel.toLowerCase()}   Esc: cancel${ANSI.reset}`,
    );
  } else if (modal.kind === "checklist") {
    if (modal.subtitle) {
      inner.push(`${ANSI.dim}${modal.subtitle}${ANSI.reset}`);
    }
    const cap = Math.max(4, rows - 10);
    const list = renderListWindow(
      modal.items,
      modal.selectedIndex,
      cap,
      (item, _idx, sel) => {
        const p = sel ? `${ANSI.cyan}${ptr}${ANSI.reset}` : " ";
        const box = item.checked ? `${ANSI.green}[x]${ANSI.reset}` : "[ ]";
        const lbl = sel ? `${ANSI.bold}${ANSI.cyan}${item.label}${ANSI.reset}` : item.label;
        const hint = item.hint ? ` ${ANSI.dim}- ${item.hint}${ANSI.reset}` : "";
        return `${p} ${box} ${lbl}${hint}`;
      },
    );
    inner.push(...list);
    inner.push("");
    inner.push(
      `${ANSI.dim}Space: toggle   Enter: save   ${modal.allowAddCustom ? "a: add custom   " : ""}Esc: cancel${ANSI.reset}`,
    );
  } else {
    const cap = Math.max(5, rows - 9);
    const wrappedLines = getWrappedInfoModalLines(modal.lines, cols);
    const maxScroll = Math.max(0, wrappedLines.length - cap);
    const scroll = modal.scroll ?? 0;
    const start = Math.max(0, Math.min(scroll, maxScroll));
    inner.push(...wrappedLines.slice(start, start + cap));
    inner.push("");
    const exportHint = modal.id !== "help-overlay" ? "   e: export .md/.json" : "";
    const arrows = unicode ? "↑/↓" : "Up/Dn";
    const scrollHint =
      wrappedLines.length > cap
        ? `   ${arrows}/PgUp/PgDn (${start + 1}-${Math.min(wrappedLines.length, start + cap)}/${wrappedLines.length})`
        : "";
    inner.push(`${ANSI.dim}Enter/Esc: close${exportHint}${scrollHint}${ANSI.reset}`);
  }

  const box = renderBox(modal.title, inner, modalW, unicode, ANSI.cyan);
  const out = [...baseLines];
  const topRow = Math.max(2, Math.floor((out.length - box.length) / 2));
  const leftPad = " ".repeat(Math.max(0, Math.floor((cols - modalW) / 2)));

  for (let i = 0; i < box.length; i++) {
    const targetRow = topRow + i;
    if (targetRow >= 0 && targetRow < out.length) {
      out[targetRow] = padAnsi(leftPad + box[i], cols);
    }
  }
  return out;
}

/**
 * Pure frame renderer for the DecisionRouter Control Center TUI.
 * Guarantees every output line fits `<= cols` visible chars and total height `<= rows`.
 */
export function renderTuiFrame(
  state: TuiState,
  cols = 100,
  rows = 30,
): string[] {
  const safeCols = Math.max(60, cols);
  const safeRows = Math.max(18, rows);
  const isRunning = state.daemonStatus.state === "running";
  const badge = isRunning
    ? `${ANSI.green}${state.unicode ? "●" : "*"} RUNNING :${state.daemonStatus.port}${ANSI.reset}`
    : state.daemonStatus.state === "starting"
      ? `${ANSI.yellow}~ STARTING${ANSI.reset}`
      : `${ANSI.red}${state.unicode ? "○" : "o"} STOPPED${ANSI.reset}`;

  const dirtyMark = isDirty(state) || state.wizard.dirty ? "*" : "";
  const headerLeft = `${ANSI.bold}${ANSI.magenta} DecisionRouter${ANSI.reset} ${ANSI.dim}(${path.basename(state.configPath)}${dirtyMark})${ANSI.reset}`;
  const badgeLen = visibleLength(badge) + 1;
  const headerLine =
    padAnsi(headerLeft, Math.max(20, safeCols - badgeLen)) + badge + " ";

  const showTabs = !state.standaloneSetup;
  const tabChunks = TUI_TABS.map((t) => {
    const active = t.id === state.tab;
    return active
      ? `${ANSI.bold}${ANSI.inverse}${ANSI.cyan} [${t.num}] ${t.label} ${ANSI.reset}`
      : `${ANSI.dim} [${t.num}] ${t.label} ${ANSI.reset}`;
  });
  const tabLine = padAnsi(" " + tabChunks.join(" "), safeCols);

  const bodyCap = Math.max(8, safeRows - (showTabs ? 4 : 3));
  let bodyLines: string[];
  switch (state.tab) {
    case "dashboard":
      bodyLines = renderDashboardBody(state, safeCols, bodyCap);
      break;
    case "setup":
      bodyLines = renderSetupWizardBody(
        state.wizard,
        safeCols,
        bodyCap,
        state.configExists,
        state.envValues,
        state.unicode,
      );
      break;
    case "settings":
      bodyLines = renderSettingsBody(state, safeCols, bodyCap);
      break;
    case "models":
      bodyLines = renderModelsBody(state, safeCols, bodyCap);
      break;
    case "keys":
      bodyLines = renderKeysBody(state, safeCols, bodyCap);
      break;
    case "logs":
      bodyLines = renderLogsBody(state, safeCols, bodyCap);
      break;
  }

  const paddedBody: string[] = [];
  for (let i = 0; i < bodyCap; i++) {
    paddedBody.push(padAnsi(bodyLines[i] ?? "", safeCols));
  }

  const now = Date.now();
  let statusLine = "";
  if (state.busyMessage) {
    statusLine = `${ANSI.yellow} ${state.busyMessage}${ANSI.reset}`;
  } else if (state.toast && state.toast.expiresAtMs > now) {
    const color =
      state.toast.kind === "error"
        ? ANSI.red
        : state.toast.kind === "warn"
          ? ANSI.yellow
          : state.toast.kind === "success"
            ? ANSI.green
            : ANSI.cyan;
    statusLine = ` ${color}${state.toast.text}${ANSI.reset}`;
  } else if (state.backgroundJob?.status === "running") {
    const job = state.backgroundJob;
    const spin = getSpinnerGlyph(state.jobSpinnerFrame, state.unicode);
    const ratio = job.total > 0 ? job.completed / job.total : 0;
    const pct = job.total > 0 ? Math.min(100, Math.round(ratio * 100)) : 0;
    const elapsedSec = Math.max(0, Math.round((now - job.startedAtMs) / 1000));
    const bar = renderBar(ratio, 12, state.unicode);
    statusLine = ` ${ANSI.yellow}${spin} ${truncateAnsi(job.title, 26)}${ANSI.reset} ${bar} ${job.completed}/${job.total} (${pct}%) ${job.phase} ${elapsedSec}s  ${ANSI.dim}[v] View [K] Cancel${ANSI.reset}`;
  } else if (state.backgroundJob) {
    const job = state.backgroundJob;
    const color =
      job.status === "done"
        ? ANSI.green
        : job.status === "cancelled"
          ? ANSI.yellow
          : ANSI.red;
    statusLine = ` ${color}${job.status.toUpperCase()}: ${truncateAnsi(job.summaryLine ?? job.title, Math.max(20, safeCols - 28))}${ANSI.reset}  ${ANSI.dim}[v] Report${ANSI.reset}`;
  }

  const hintByTab: Record<TuiTab, string> = {
    dashboard: "1-6 Tabs | s Start/Stop | c Calibrate | b Bench | v Job | a Custom API | ? Help | q Quit",
    setup: state.standaloneSetup
      ? "↑↓/jk Move | Enter Action | b/Esc Back | n Next | ? Help | q Quit"
      : "1-6 Tabs | ↑↓/jk Move | Enter Action | b/Esc Back | n Next | ? Help | q Quit",
    settings: "1-6 Tabs | ↑↓/jk Select | Enter Edit/Toggle | S Save | R Save+Restart | u Revert | q Quit",
    models: "1-6 Tabs | ←/→ Tiers/Providers | Enter Edit | p/t Test | T Test All | S Save | q Quit",
    keys: "1-6 Tabs | ↑↓/jk Select | Enter Set/Add | a Add Var | x Clear | p Probe | q Quit",
    logs: "1-6 Tabs | v Switch Server/Decisions | ↑↓/jk Scroll | e Export | f Refresh | q Quit",
  };
  const footerLine = `${ANSI.dim} ${hintByTab[state.tab]}${ANSI.reset}`;

  let frame = [
    padAnsi(headerLine, safeCols),
    ...(showTabs ? [padAnsi(tabLine, safeCols)] : []),
    ...paddedBody,
    padAnsi(statusLine, safeCols),
    padAnsi(footerLine, safeCols),
  ];

  if (state.modal) {
    frame = overlayModal(frame, state.modal, safeCols, safeRows, state.unicode);
  }

  return frame.slice(0, safeRows).map((l) => truncateAnsi(l, safeCols));
}

export function collectCandidateOptions(state: TuiState): Array<{
  label: string;
  hint?: string;
  value: string;
}> {
  const out: Array<{ label: string; hint?: string; value: string }> = [];
  const seen = new Set<string>();
  const providersMap = asObj(state.rawConfig.providers);

  for (const [pid, pVal] of Object.entries(providersMap)) {
    const pObj = asObj(pVal);
    const supportsThinkingSuffix =
      pObj.type === "acp" &&
      (typeof pObj.acpThinkingSuffix === "boolean"
        ? pObj.acpThinkingSuffix
        : !pObj.acpCommand);
    for (const model of Object.keys(asObj(pObj.models))) {
      const ref: CandidateRef = {
        provider: pid,
        model,
        ...(supportsThinkingSuffix ? { thinkingLevel: "LOW" as ThinkingLevel } : {}),
      };
      const key = formatCandidateKey(ref);
      if (!seen.has(key)) {
        seen.add(key);
        out.push({ label: key, hint: String(pObj.type ?? "provider"), value: key });
      }
    }
  }

  for (const m of state.discovery?.ollamaModels ?? []) {
    const key = `ollama/${m}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ label: key, hint: "ollama local", value: key });
    }
  }
  for (const m of state.discovery?.lmStudioModels ?? []) {
    const key = `lmstudio/${m}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push({ label: key, hint: "lmstudio local", value: key });
    }
  }

  out.push({
    label: "Type custom candidate (provider/model[@LEVEL])...",
    value: "__custom__",
  });
  return out;
}

export function collectTierTestCandidates(
  rawConfig: Record<string, unknown>,
  tierKey?: TierKey,
): CandidateRef[] {
  if (tierKey) {
    return getTierCandidateList(rawConfig, tierKey);
  }
  const seen = new Set<string>();
  const out: CandidateRef[] = [];
  for (const slot of TIER_SLOTS) {
    for (const c of getTierCandidateList(rawConfig, slot.key)) {
      const key = formatCandidateKey(c);
      if (!seen.has(key)) {
        seen.add(key);
        out.push(c);
      }
    }
  }
  return out;
}

export function collectProviderTestCandidates(
  rawConfig: Record<string, unknown>,
  providerId?: string,
): CandidateRef[] {
  const providersMap = asObj(rawConfig.providers);
  const pids = providerId ? [providerId] : Object.keys(providersMap);
  const seen = new Set<string>();
  const out: CandidateRef[] = [];
  for (const pid of pids) {
    const pObj = asObj(providersMap[pid]);
    for (const model of Object.keys(asObj(pObj.models))) {
      const ref: CandidateRef = { provider: pid, model };
      const key = formatCandidateKey(ref);
      if (!seen.has(key)) {
        seen.add(key);
        out.push(ref);
      }
    }
  }
  return out;
}

export function formatModelTestBadge(
  res: PreflightProbeResult | undefined,
  unicode: boolean,
): string {
  if (!res) return "";
  if (res.ok) {
    const okMark = unicode ? "✓" : "+";
    return `${ANSI.green}${okMark} ${Math.round(res.latencyMs)}ms${ANSI.reset}`;
  }
  const failMark = unicode ? "✗" : "!";
  return `${ANSI.red}${failMark} FAIL${ANSI.reset}`;
}

export function formatModelTestReportLines(
  title: string,
  results: PreflightProbeResult[],
): string[] {
  const okCount = results.filter((r) => r.ok).length;
  const lines: string[] = [
    `${title} — ${okCount}/${results.length} OK`,
    "",
  ];
  for (const r of results) {
    const mark = r.ok ? "✓ OK  " : "✗ FAIL";
    const att = (r.attempts ?? 1) > 1 ? ` (${r.attempts} attempts)` : "";
    const err = r.error
      ? ` | ${r.error.replace(/\s+/g, " ").trim().slice(0, 200)}`
      : "";
    lines.push(
      `  ${mark} ${r.candidateKey} (${Math.round(r.latencyMs)}ms)${att}${err}`,
    );
  }
  return lines;
}

function parseAuthHeaderFormFields(vals: Record<string, string>): {
  authHeader?: string;
  authPrefix?: string;
  queryParams?: Record<string, string>;
  headers?: Record<string, string>;
} {
  const authHeader = (vals.authHeader ?? "").trim() || undefined;
  const rawPrefix = (vals.authPrefix ?? "").trim();
  const authPrefix =
    rawPrefix === '""' || rawPrefix === "''"
      ? ""
      : rawPrefix || undefined;

  const qp: Record<string, string> = {};
  const qpRaw = (vals.queryParams ?? "").trim();
  if (qpRaw) {
    for (const pair of qpRaw.split("&")) {
      const eq = pair.indexOf("=");
      if (eq > 0) {
        qp[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
      }
    }
  }

  const hdrs: Record<string, string> = {};
  const hdrRaw = (vals.headers ?? "").trim();
  if (hdrRaw) {
    for (const pair of hdrRaw.split(";")) {
      const colon = pair.indexOf(":");
      if (colon > 0) {
        hdrs[pair.slice(0, colon).trim()] = pair.slice(colon + 1).trim();
      }
    }
  }

  return {
    authHeader,
    authPrefix,
    queryParams: Object.keys(qp).length > 0 ? qp : undefined,
    headers: Object.keys(hdrs).length > 0 ? hdrs : undefined,
  };
}

function splitShellArgs(raw: string): string[] {
  const args: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    args.push(m[1] ?? m[2] ?? m[3] ?? "");
  }
  return args;
}

function resolveGenericAcpAvailability(command: string): AcpAvailability {
  const trimmed = command.trim();
  if (!trimmed) return "missing";
  if (
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    /^[A-Za-z]:[\\/]/.test(trimmed) ||
    path.isAbsolute(trimmed)
  ) {
    return fs.existsSync(trimmed) ? "bin" : "missing";
  }
  if (trimmed === "npx") {
    return findCommandOnPath("npx") ? "npx" : "missing";
  }
  return findCommandOnPath(trimmed) ? "bin" : "missing";
}

/**
 * Launches the interactive full-screen DecisionRouter Terminal UI Control Center.
 */
export async function runControlCenterTui(opts?: {
  configPath?: string;
  initialTab?: TuiTab;
  standaloneSetup?: boolean;
}): Promise<{ cancelled: boolean }> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error(
      "Control Center TUI requires an interactive TTY terminal. Use `decision-router start --daemon` or `decision-router setup --non-interactive` in non-TTY environments.",
    );
  }

  const state = createInitialTuiState(opts);
  const screen = new ScreenSession();
  let running = true;
  let polling = false;
  let modalLock = false;
  let activeAbortController: AbortController | null = null;
  const activeJobAbort: { controller: AbortController | null } = { controller: null };
  let jobTicker: NodeJS.Timeout | null = null;
  let savedSuccessfully = false;
  let pausedChecklistModal: Extract<TuiModal, { kind: "checklist" }> | null = null;

  const setToast = (
    kind: "info" | "success" | "warn" | "error",
    text: string,
    ttlMs = 4500,
  ) => {
    state.toast = { kind, text, expiresAtMs: Date.now() + ttlMs };
  };

  const draw = () => {
    const { cols, rows } = screen.getSize();
    screen.draw(renderTuiFrame(state, cols, rows));
  };

  const resolveStoreDbPath = (cfg: RouterConfig): string =>
    path.isAbsolute(cfg.server.dbPath)
      ? cfg.server.dbPath
      : path.join(path.dirname(state.configPath), cfg.server.dbPath);

  const refreshRuntimeData = async () => {
    if (polling) return;
    polling = true;
    try {
      const cfg = safeValidatedConfig(state);
      const status = await getDaemonStatus({ configPath: state.configPath });
      state.daemonStatus = status;
      state.logLines = readDaemonLogs({ configPath: state.configPath, lines: 200 });

      const dbPath = resolveStoreDbPath(cfg);
      if (fs.existsSync(dbPath)) {
        const store = new DecisionStore(dbPath);
        try {
          state.stats = store.getStats(24);
          state.recentDecisions = store.getRecentDecisions(60);
          state.calibrationRecords = store.loadCalibrationStates();
        } finally {
          store.close();
        }
      }
      draw();
    } catch {
      // keep existing snapshot on transient poll errors
    } finally {
      polling = false;
    }
  };

  const syncDiscoveryIntoWizard = (disc: EnvDiscoveryResult) => {
    const discoveredAcp = discoverAcpAgentTemplates();
    for (const fresh of discoveredAcp) {
      const existing = state.wizard.acpAgents.find(
        (a) => a.id === fresh.id || a.templateId === fresh.id,
      );
      if (existing && !existing.custom) {
        existing.availability = fresh.availability;
        existing.foundProfiles = fresh.foundProfiles;
        if (!existing.enabled && fresh.usesProfiles && fresh.foundProfiles?.length) {
          existing.profiles = fresh.foundProfiles;
        }
      } else if (!existing) {
        state.wizard.acpAgents.push(fresh);
      }
    }

    const ollamaProv = state.wizard.apiProviders.find((p) => p.id === "ollama");
    if (ollamaProv) {
      ollamaProv.liveModels = [...disc.ollamaModels];
      if (disc.ollamaModels.length > 0 && !state.wizard.dirty) {
        const merged = [...disc.ollamaModels];
        for (const m of ollamaProv.models) {
          if (!merged.includes(m)) merged.push(m);
        }
        ollamaProv.models = merged;
      }
    }
    const lmsProv = state.wizard.apiProviders.find((p) => p.id === "lmstudio");
    if (lmsProv) {
      lmsProv.liveModels = [...disc.lmStudioModels];
      if (disc.lmStudioModels.length > 0 && !state.wizard.dirty) {
        const merged = [...disc.lmStudioModels];
        for (const m of lmsProv.models) {
          if (!merged.includes(m)) merged.push(m);
        }
        lmsProv.models = merged;
      }
    }
  };

  const refreshDiscovery = async (probeLive: boolean) => {
    try {
      const disc = await discoverEnvironment({ probeLive });
      state.discovery = disc;
      syncDiscoveryIntoWizard(disc);
      draw();
    } catch {
      // ignore discovery error
    }
  };

  const saveConfigToDisk = (): RouterConfig | null => {
    try {
      const res = saveRawConfig(
        state.configPath,
        state.rawConfig,
        buildEffectiveEnv(state),
      );
      state.savedRawConfigJson = JSON.stringify(state.rawConfig);
      state.configExists = true;
      savedSuccessfully = true;
      resetAcpAdapterState();
      setToast(
        "success",
        `Saved ${path.basename(res.writtenPath)}${res.backupPath ? " (backup created)" : ""}`,
      );
      return res.config;
    } catch (err) {
      setToast(
        "error",
        `Save failed: ${err instanceof Error ? err.message : String(err)}`,
        6500,
      );
      return null;
    }
  };

  const runAsyncAction = async (
    busyMsg: string,
    fn: (signal: AbortSignal, setBusy: (msg: string) => void) => Promise<void>,
    opts?: { cancellable?: boolean },
  ) => {
    modalLock = true;
    const ac = new AbortController();
    if (opts?.cancellable) {
      activeAbortController = ac;
    }
    const formatMsg = (msg: string) =>
      opts?.cancellable ? `${msg} [Esc: cancel]` : msg;
    state.busyMessage = formatMsg(busyMsg);
    draw();
    try {
      await fn(ac.signal, (nextMsg) => {
        if (!ac.signal.aborted) {
          state.busyMessage = formatMsg(nextMsg);
          draw();
        }
      });
    } catch (err) {
      setToast(
        "error",
        err instanceof Error ? err.message : String(err),
        6500,
      );
    } finally {
      if (activeAbortController === ac) {
        activeAbortController = null;
      }
      state.busyMessage = undefined;
      modalLock = false;
      await refreshRuntimeData();
      draw();
    }
  };

  const getRequiredClassifierEnvKey = (): string | undefined => {
    if (
      state.wizard.classifierKind === "gemini-decisions" ||
      state.wizard.classifierKind === "gemini-flash"
    ) {
      return "GEMINI_API_KEY";
    }
    if (state.wizard.classifierKind === "anthropic") {
      return "ANTHROPIC_API_KEY";
    }
    if (state.wizard.classifierKind === "openai-compat") {
      return state.wizard.classifierEnvKey || undefined;
    }
    return undefined;
  };

  const hasEnvKey = (keyName?: string): boolean => {
    if (!keyName) return true;
    if (keyName === "GEMINI_API_KEY") {
      return ["GEMINI_API_KEY", "GEMINI_API_KEY_2", "GEMINI_API_KEY_3", "GEMINI_API_KEY_4"].some(
        (k) => Boolean((state.envValues[k] || process.env[k] || "").trim()),
      );
    }
    return Boolean((state.envValues[keyName] || process.env[keyName] || "").trim());
  };

  const openMaskedKeyModal = (
    envKey: string,
    titlePrefix = "Set",
    metaExtra?: Record<string, string>,
  ) => {
    const existing = state.envValues[envKey] || process.env[envKey] || "";
    state.modal = {
      kind: "input",
      id: "env-key-edit",
      title: `${titlePrefix} ${envKey}`,
      subtitle: existing
        ? `Current: ${maskSecret(existing)} (Submit blank to keep existing key)`
        : `Paste key for ${path.basename(state.envPath)} (chmod 600):`,
      value: "",
      masked: true,
      meta: {
        key: envKey,
        keepIfEmpty: existing ? "true" : "false",
        ...metaExtra,
      },
    };
    draw();
  };

  const openHelpModal = () => {
    const wizardHelp =
      state.tab === "setup"
        ? [
            "Setup Wizard Shortcuts:",
            "  n / b / Esc  : Next step / Previous step (Esc cancels active probe)",
            "  Space        : Toggle checkbox / radio / Coding Specialist",
            "  Enter        : Configure item / Pick tier model / Run CTA",
            "  Left / Right : Cycle Tier Mapping Layout or Default Profile",
            "  a / v / h    : Add preset / ACP Env vars / API Auth+Headers",
            "  e / m / p    : Edit URL+Args / Pick models / Probe live",
            "  t / f / x / r: Cycle thinking / +Fallback / Pop / Auto-fill tiers",
          ]
        : [
            "Control Center Shortcuts:",
            "  1-6 / Tab    : Switch view tabs (Dashboard..Logs)",
            "  c / b / a    : Dashboard: Calibrate / Benchmark Suite / Add Custom API",
            "  e            : Export Debug Bundle (Dashboard), Logs, or any Report modal",
            "  v / K / X    : View live job or report / Cancel running job / Dismiss job",
            "  Enter / Space: Activate or toggle selected item",
            "  h / p        : Models Providers: Edit Auth+Headers / Probe /models",
            "  p / t / T    : Models: Test model(s) on Tier [p], Provider [t], or All [T]",
            "  S / R / u    : Save config / Save+Restart / Revert unsaved",
          ];
    state.modal = {
      kind: "info",
      id: "help-overlay",
      title: "DecisionRouter Keyboard Shortcuts",
      lines: [
        "Global Navigation:",
        "  Up/Down or k/j : Move cursor in lists (always safe, zero collisions)",
        "  K              : Cancel running background calibration/benchmark",
        "  q              : Quit TUI (asks confirmation if unsaved changes exist)",
        "  Ctrl+U / Ctrl+W: Clear text field / delete previous word in modals",
        "  ?              : Toggle this Help overlay",
        "",
        ...wizardHelp,
      ],
      scroll: 0,
    };
    draw();
  };

  const formatJobErrorNote = (err?: string): string =>
    err ? ` err:${err.replace(/\s+/g, " ").trim().slice(0, 200)}` : "";

  const pushJobEvent = (job: BackgroundJobState, text: string, ok?: boolean) => {
    job.recentEvents.unshift({ text, ok });
    if (job.recentEvents.length > 40) job.recentEvents.length = 40;
  };

  const buildJobModalLines = (job: BackgroundJobState): string[] => {
    if (job.status === "running") {
      const elapsedSec = Math.max(
        0,
        Math.round((Date.now() - job.startedAtMs) / 1000),
      );
      const ratio = job.total > 0 ? job.completed / job.total : 0;
      const pct = job.total > 0 ? Math.min(100, Math.round(ratio * 100)) : 0;
      const spin = getSpinnerGlyph(state.jobSpinnerFrame, state.unicode);
      const bar = renderBar(ratio, 26, state.unicode);
      return [
        `${spin} ${job.title}   [${job.phase}]   ${elapsedSec}s elapsed`,
        `${bar}  ${job.completed}/${job.total} (${pct}%)`,
        `Results: passed=${job.passed}  failed=${job.failed}  errors=${job.errors}`,
        `Current: ${job.currentItem ?? "initializing..."}`,
        "",
        "Recent Progress:",
        ...(job.recentEvents.length > 0
          ? job.recentEvents.map((e) => `  ${e.text}`)
          : ["  (waiting for first completion...)"]),
        "",
        "Esc/Enter: close (keeps running in background) | K: cancel job",
      ];
    }
    return job.reportLines ?? [job.errorMessage ?? job.summaryLine ?? "No report available."];
  };

  const syncLiveJobModal = () => {
    if (
      state.modal?.kind === "info" &&
      state.modal.id === "job-progress" &&
      state.backgroundJob
    ) {
      state.modal.title =
        state.backgroundJob.status === "running"
          ? `Live Progress — ${state.backgroundJob.title}`
          : (state.backgroundJob.reportTitle ?? state.backgroundJob.title);
      state.modal.lines = buildJobModalLines(state.backgroundJob);
      state.modal.exportSlug =
        state.backgroundJob.kind === "calibration"
          ? "calibration-report"
          : "benchmark-report";
      state.modal.exportData =
        state.backgroundJob.reportData ?? state.backgroundJob;
      state.modal.exportMarkdown = state.backgroundJob.reportMarkdown;
    }
  };

  const openJobModal = () => {
    if (!state.backgroundJob) {
      setToast("info", "No calibration or benchmark run yet — press [c] or [b].");
      draw();
      return;
    }
    state.modal = {
      kind: "info",
      id: "job-progress",
      title:
        state.backgroundJob.status === "running"
          ? `Live Progress — ${state.backgroundJob.title}`
          : (state.backgroundJob.reportTitle ?? state.backgroundJob.title),
      lines: buildJobModalLines(state.backgroundJob),
      scroll: 0,
      exportSlug:
        state.backgroundJob.kind === "calibration"
          ? "calibration-report"
          : "benchmark-report",
      exportData: state.backgroundJob.reportData ?? state.backgroundJob,
      exportMarkdown: state.backgroundJob.reportMarkdown,
    };
    draw();
  };

  const stopJobTicker = () => {
    if (jobTicker) {
      clearInterval(jobTicker);
      jobTicker = null;
    }
  };

  const startJobTicker = () => {
    stopJobTicker();
    jobTicker = setInterval(() => {
      if (!running || state.backgroundJob?.status !== "running") {
        stopJobTicker();
        return;
      }
      state.jobSpinnerFrame += 1;
      syncLiveJobModal();
      draw();
    }, 350);
    jobTicker.unref();
  };

  const cancelRunningJob = () => {
    if (activeJobAbort.controller && state.backgroundJob?.status === "running") {
      activeJobAbort.controller.abort();
      state.backgroundJob.phase = "cancelling";
      state.backgroundJob.currentItem = "stopping in-flight requests...";
      setToast("warn", `Cancelling ${state.backgroundJob.title}...`);
      syncLiveJobModal();
      draw();
    }
  };

  const startCalibrationJob = () => {
    if (state.backgroundJob?.status === "running") {
      setToast("warn", "A background job is already running ([v] View, [K] Cancel).");
      openJobModal();
      return;
    }
    let cfg: RouterConfig;
    try {
      cfg = validateRawConfig(state.rawConfig, buildEffectiveEnv(state));
    } catch (err) {
      setToast("error", err instanceof Error ? err.message : String(err), 6500);
      draw();
      return;
    }

    const job: BackgroundJobState = {
      id: `cal-${Date.now()}`,
      kind: "calibration",
      title: "Active Calibration (20 Probes)",
      status: "running",
      phase: "classify",
      completed: 0,
      total: 20,
      passed: 0,
      failed: 0,
      errors: 0,
      currentItem: "scoring probes...",
      startedAtMs: Date.now(),
      recentEvents: [],
    };
    state.backgroundJob = job;
    state.jobSpinnerFrame = 0;

    const ac = new AbortController();
    activeJobAbort.controller = ac;
    startJobTicker();
    setToast(
      "info",
      "Calibration started in background — dashboard stays responsive ([v] View, [K] Cancel).",
    );
    draw();

    void (async () => {
      const store = new DecisionStore(resolveStoreDbPath(cfg));
      try {
        const report = await runActiveCalibration({
          config: cfg,
          store,
          signal: ac.signal,
          onProgress: (ev: CalibrationProgressEvent) => {
            if (!running) return;
            job.phase = ev.phase;
            job.completed = ev.completed;
            job.total = ev.total;
            if (ev.phase === "preflight") {
              const lat =
                ev.latencyMs !== undefined ? ` ${Math.round(ev.latencyMs)}ms` : "";
              const mark = ev.passed ? "✓" : "!";
              const errNote = formatJobErrorNote(ev.error);
              job.currentItem = `preflight ${ev.candidateKey ?? ""}${lat}`;
              pushJobEvent(
                job,
                `${mark} [preflight] ${ev.candidateKey ?? ""}${lat}${errNote}`,
                ev.passed,
              );
            } else if (ev.phase === "probe") {
              if (ev.retrying) {
                if (!ev.error) {
                  job.errors = Math.max(0, job.errors - 1);
                  if (ev.passed) job.passed += 1;
                  else job.failed += 1;
                }
              } else {
                if (ev.passed) job.passed += 1;
                else if (ev.error) job.errors += 1;
                else job.failed += 1;
              }
              const lat =
                ev.latencyMs !== undefined ? ` ${Math.round(ev.latencyMs)}ms` : "";
              const mark = ev.passed ? "✓" : ev.error ? "!" : "✗";
              const retryTag = ev.retrying ? "[retry] " : "";
              const errNote = formatJobErrorNote(ev.error);
              job.currentItem = `${retryTag}${ev.candidateKey ?? ""} · ${ev.probeId ?? ""}${lat}`;
              pushJobEvent(
                job,
                `${mark} ${retryTag}${ev.candidateKey ?? ""} ${ev.probeId ?? ""} (${ev.band ?? ""})${lat}${errNote}`,
                ev.passed,
              );
            } else if (ev.phase === "classify") {
              job.currentItem = `scoring ${ev.probeId ?? ""} (${ev.band ?? ""})`;
            } else if (ev.phase === "solve") {
              job.currentItem = `fitting thresholds (${ev.completed}/${ev.total})`;
            }
            syncLiveJobModal();
            draw();
          },
        });
        job.finishedAtMs = Date.now();
        job.reportTitle = "Active Calibration Report";
        job.reportLines = formatActiveCalibrationReport(report).split(/\r?\n/);
        job.reportData = report;
        job.reportMarkdown = formatCalibrationMarkdown(report);
        if (report.cancelled || ac.signal.aborted) {
          job.status = "cancelled";
          job.summaryLine = "Cancelled (saved thresholds unchanged)";
          if (running) setToast("warn", "Active calibration cancelled.");
        } else if (report.abortedReason) {
          job.status = "error";
          job.errorMessage = report.abortedReason;
          job.summaryLine = report.abortedReason;
          if (running) {
            setToast(
              "warn",
              "Calibration aborted: all upstreams unreachable — press [v] to view report.",
            );
          }
        } else {
          job.status = "done";
          const validModels = report.models.filter(
            (m): m is typeof m & { accuracyPct: number } => m.accuracyPct !== null,
          );
          const accText =
            validModels.length > 0
              ? `avg ${Math.round(validModels.reduce((s, m) => s + m.accuracyPct, 0) / validModels.length)}% acc`
              : "n/a (all unreachable)";
          job.summaryLine = `${report.models.length} model(s), ${accText}, ${report.profiles.length} profile(s) calibrated`;
          if (running) {
            setToast("success", "Active calibration complete — press [v] to view report.");
          }
        }
      } catch (err) {
        job.finishedAtMs = Date.now();
        const msg = err instanceof Error ? err.message : String(err);
        job.status = ac.signal.aborted ? "cancelled" : "error";
        job.errorMessage = msg;
        job.summaryLine = msg;
        job.reportTitle = "Calibration Error";
        job.reportLines = [`Active calibration failed: ${msg}`];
        if (running) setToast("error", `Calibration failed: ${msg}`, 6500);
      } finally {
        store.close();
        if (activeJobAbort.controller === ac) activeJobAbort.controller = null;
        stopJobTicker();
        if (running) {
          syncLiveJobModal();
          void refreshRuntimeData();
          draw();
        }
      }
    })();
  };

  const startBenchmarkJob = (settings: BenchmarkUiSettings) => {
    if (state.backgroundJob?.status === "running") {
      setToast("warn", "A background job is already running ([v] View, [K] Cancel).");
      openJobModal();
      return;
    }
    let cfg: RouterConfig;
    try {
      cfg = validateRawConfig(state.rawConfig, buildEffectiveEnv(state));
    } catch (err) {
      setToast("error", err instanceof Error ? err.message : String(err), 6500);
      draw();
      return;
    }

    const baseTaskEst =
      settings.preset === "fast"
        ? 8
        : settings.preset === "complete"
          ? 32
          : 16;
    const explicitCompareRefs = (settings.compareModels ?? [])
      .map((s) => parseCandidateKey(s))
      .filter((c): c is CandidateRef => Boolean(c));
    const resolvedCompareCount =
      settings.mode === "model-compare"
        ? Math.max(1, resolveCompareModels(cfg, explicitCompareRefs).length)
        : 1;
    const estAbArms = (() => {
      const t = formatCandidateKey(cfg.tiers.trivial[0]);
      const s = formatCandidateKey(cfg.tiers.standard[0]);
      const c = formatCandidateKey(cfg.tiers.complex[0]);
      const f = formatCandidateKey(cfg.tiers.frontier[0]);
      const uniq = new Set([t, s, c, f].filter((x) => x && x !== "none"));
      return 1 + Math.min(3, Math.max(1, uniq.size));
    })();
    const totalEst =
      settings.mode === "model-compare"
        ? baseTaskEst * resolvedCompareCount
        : settings.mode === "ab-compare"
          ? baseTaskEst * estAbArms
          : baseTaskEst;
    const job: BackgroundJobState = {
      id: `bench-${Date.now()}`,
      kind: "benchmark",
      title: `Benchmark (${settings.preset} | ${settings.mode})`,
      status: "running",
      phase:
        settings.mode === "routing-only"
          ? "routing"
          : settings.mode === "model-compare"
            ? "model-arm"
            : "router-arm",
      completed: 0,
      total: totalEst,
      passed: 0,
      failed: 0,
      errors: 0,
      currentItem: `profile=${settings.profile} conc=${settings.concurrency}`,
      startedAtMs: Date.now(),
      recentEvents: [],
    };
    state.backgroundJob = job;
    state.jobSpinnerFrame = 0;

    const ac = new AbortController();
    activeJobAbort.controller = ac;
    startJobTicker();
    setToast(
      "info",
      `Benchmark (${settings.preset}, ${settings.mode}) started — dashboard stays responsive ([v] View, [K] Cancel).`,
    );
    draw();

    void (async () => {
      try {
        const report = await runBenchmarkSuite({
          config: cfg,
          preset: settings.preset,
          mode: settings.mode,
          profileName: settings.profile,
          useClassifier: settings.useClassifier,
          concurrency: settings.concurrency,
          ...(settings.mode === "model-compare" && explicitCompareRefs.length > 0
            ? { compareModels: explicitCompareRefs }
            : {}),
          signal: ac.signal,
          onProgress: (ev: BenchmarkProgressEvent) => {
            if (!running) return;
            job.phase = ev.phase;
            job.completed = ev.completed;
            job.total = ev.total;
            if (ev.phase === "preflight") {
              const lat =
                ev.latencyMs !== undefined ? ` ${Math.round(ev.latencyMs)}ms` : "";
              const mark = ev.passed ? "✓" : "!";
              const errNote = formatJobErrorNote(ev.error);
              job.currentItem = `preflight ${ev.selectedModel ?? ""}${lat}`;
              pushJobEvent(
                job,
                `${mark} [preflight] ${ev.selectedModel ?? ""}${lat}${errNote}`,
                ev.passed,
              );
            } else if (ev.phase !== "summarize") {
              if (ev.retrying) {
                if (!ev.error) {
                  job.errors = Math.max(0, job.errors - 1);
                  if (ev.passed) job.passed += 1;
                  else job.failed += 1;
                }
              } else {
                if (ev.passed) job.passed += 1;
                else if (ev.error) job.errors += 1;
                else job.failed += 1;
              }
              const lat =
                ev.latencyMs !== undefined ? ` ${Math.round(ev.latencyMs)}ms` : "";
              const mdl = ev.selectedModel ? ` ${ev.selectedModel}` : "";
              const mark = ev.passed ? "✓" : ev.error ? "!" : "✗";
              const retryTag = ev.retrying ? "[retry] " : "";
              const errNote = formatJobErrorNote(ev.error);
              job.currentItem = `${retryTag}${ev.arm ?? ev.phase} · ${ev.taskId ?? ""}${mdl}${lat}`;
              pushJobEvent(
                job,
                `${mark} ${retryTag}[${ev.arm ?? ev.phase}] ${ev.taskId ?? ""} (${ev.band ?? ""})${mdl}${lat}${errNote}`,
                ev.passed,
              );
            } else {
              job.currentItem = "summarizing report...";
            }
            syncLiveJobModal();
            draw();
          },
        });

        job.finishedAtMs = Date.now();
        const reportLines = formatBenchmarkReport(report).split(/\r?\n/);
        if (
          settings.saveReport &&
          (report.arms.decisionRouter ||
            (report.arms.models && report.arms.models.length > 0) ||
            report.routingAudit ||
            report.preflight)
        ) {
          const saved = saveBenchmarkReportFiles(
            report,
            path.dirname(state.configPath),
          );
          job.savedPaths = saved;
          reportLines.push(
            "",
            `Saved Markdown: ${saved.markdownPath}`,
            `Saved JSON:     ${saved.jsonPath}`,
          );
        }
        job.reportTitle = `Benchmark Report (${report.preset} | ${report.mode})`;
        job.reportLines = reportLines;
        job.reportData = report;
        job.reportMarkdown = formatBenchmarkMarkdown(report);

        if (ac.signal.aborted) {
          job.status = "cancelled";
          job.summaryLine = `Cancelled (${job.completed}/${job.total} completed)`;
          if (running) setToast("warn", "Benchmark cancelled.");
        } else if (report.infraAbort || report.abortedReason) {
          job.status = "error";
          job.errorMessage = report.abortedReason ?? "All upstream models unreachable";
          job.summaryLine = job.errorMessage;
          if (running) {
            setToast(
              "warn",
              "Benchmark aborted: all upstreams unreachable — press [v] to view report.",
            );
          }
        } else if (report.cancelled) {
          job.status = "cancelled";
          job.summaryLine = `Cancelled (${job.completed}/${job.total} completed)`;
          if (running) setToast("warn", "Benchmark cancelled.");
        } else {
          job.status = "done";
          const dr = report.arms.decisionRouter;
          const h2hTop = report.headToHead?.leaderboard[0];
          const audit = report.routingAudit;
          if (h2hTop && report.headToHead) {
            const accText =
              h2hTop.accuracyPct === null ? "n/a" : `${h2hTop.accuracyPct}%`;
            job.summaryLine = `#1 ${h2hTop.modelKey} (${accText}, med ${h2hTop.p50LatencyMs}ms, $${h2hTop.totalCostUsd.toFixed(4)}) across ${report.headToHead.modelsCompared} models`;
          } else if (dr) {
            const savedPct = report.comparisons?.costSavingsVsSmartPct;
            const accText = dr.accuracyPct === null ? "n/a" : `${dr.accuracyPct}%`;
            job.summaryLine = `${dr.passed}/${dr.validTasks} valid (${accText}) | med ${dr.p50LatencyMs}ms avg ${dr.avgLatencyMs}ms${typeof savedPct === "number" ? ` | ${savedPct}% cost saved` : ""}`;
          } else if (audit) {
            job.summaryLine = `exact ${audit.exactMatches}/${audit.total} (${audit.exactMatchPct}%) | under=${audit.underRoutedPct}%`;
          } else {
            job.summaryLine = `${job.passed}/${job.total} passed`;
          }
          if (running) {
            setToast("success", "Benchmark complete — press [v] to view report.");
          }
        }
      } catch (err) {
        job.finishedAtMs = Date.now();
        const msg = err instanceof Error ? err.message : String(err);
        job.status = ac.signal.aborted ? "cancelled" : "error";
        job.errorMessage = msg;
        job.summaryLine = msg;
        job.reportTitle = "Benchmark Error";
        job.reportLines = [`Benchmark failed: ${msg}`];
        if (running) setToast("error", `Benchmark failed: ${msg}`, 6500);
      } finally {
        if (activeJobAbort.controller === ac) activeJobAbort.controller = null;
        stopJobTicker();
        if (running) {
          syncLiveJobModal();
          void refreshRuntimeData();
          draw();
        }
      }
    })();
  };

  const openBenchmarkConfigModal = () => {
    if (state.backgroundJob?.status === "running") {
      setToast("warn", "A background job is already running ([v] View, [K] Cancel).");
      openJobModal();
      return;
    }
    const profilesObj = asObj(state.rawConfig.profiles);
    const profileNames = Object.keys(profilesObj);
    const optsProfiles = profileNames.length > 0 ? profileNames : ["auto"];
    const currentProfile = optsProfiles.includes(state.benchmarkSettings.profile)
      ? state.benchmarkSettings.profile
      : optsProfiles.includes(state.activeProfileName)
        ? state.activeProfileName
        : optsProfiles[0];

    state.modal = {
      kind: "form",
      id: "benchmark-config-form",
      title: "Benchmark Suite Configuration",
      subtitle: "fast=8 | balanced=16 | complete=32 | hard=16 (hard complex/frontier)",
      submitLabel: "Run",
      fields: [
        {
          key: "preset",
          label: "Preset",
          kind: "enum",
          options: ["fast", "balanced", "complete", "hard"],
          value: state.benchmarkSettings.preset,
        },
        {
          key: "mode",
          label: "Eval Mode",
          kind: "enum",
          options: ["router-only", "ab-compare", "model-compare", "routing-only"],
          value: state.benchmarkSettings.mode,
        },
        {
          key: "profile",
          label: "Profile",
          kind: "enum",
          options: optsProfiles,
          value: currentProfile,
        },
        {
          key: "classifier",
          label: "Classifier",
          kind: "enum",
          options: ["configured", "heuristic-only"],
          value: state.benchmarkSettings.useClassifier ? "configured" : "heuristic-only",
        },
        {
          key: "concurrency",
          label: "Parallel",
          kind: "enum",
          options: ["1", "2", "3", "4", "6"],
          value: String(state.benchmarkSettings.concurrency),
        },
        {
          key: "saveReport",
          label: "Save Files",
          kind: "enum",
          options: ["yes", "no"],
          value: state.benchmarkSettings.saveReport ? "yes" : "no",
        },
      ],
      focusIndex: 0,
      buttonIndex: 0,
    };
    draw();
  };

  const openWizardAcpForm = (agentIndex?: number, prefill?: WizardAcpAgent) => {
    const agent = agentIndex !== undefined ? state.wizard.acpAgents[agentIndex] : undefined;
    const src = agent ?? prefill;
    const isAgyPool = Boolean(
      agent && !agent.custom && (agent.usesProfiles || agent.templateId === "agy"),
    );

    if (isAgyPool && agent) {
      state.modal = {
        kind: "form",
        id: "wizard-acp-form",
        title: `Configure ${agent.id} (Antigravity Pool)`,
        subtitle: "Multi-profile pool resolves agy, agy2, ... on PATH / ~/.local/bin",
        fields: [
          {
            key: "profiles",
            label: "Profiles",
            value: agent.profiles.join(", "),
            placeholder: "agy, agy2, agy3",
          },
          {
            key: "args",
            label: "CLI Args",
            value: agent.args.join(" "),
            placeholder: "acp --include-default-customizations=false",
          },
          {
            key: "cwd",
            label: "Work Dir",
            value: agent.cwd ?? "",
            placeholder: "(optional cwd)",
          },
          {
            key: "models",
            label: "Models",
            value: agent.models.join(", "),
            placeholder: "gemini-4-hydrogen, gemini-4-neon",
          },
          {
            key: "thinkingSuffix",
            label: "Think Sfx",
            kind: "enum",
            options: ["yes", "no"],
            value: agent.thinkingSuffix ? "yes" : "no",
          },
        ],
        focusIndex: 0,
        buttonIndex: 0,
        meta: { mode: "agy", index: String(agentIndex) },
      };
    } else {
      state.modal = {
        kind: "form",
        id: "wizard-acp-form",
        title: agent
          ? `Configure ACP Agent: ${agent.id}`
          : src
            ? `Add ACP Preset: ${src.id}`
            : "Add Custom ACP Agent",
        subtitle: "Any ACP-compatible CLI or stdio wrapper (press [v] later for env)",
        fields: [
          {
            key: "id",
            label: "Agent ID",
            value: src?.id ?? "",
            placeholder: "e.g. noc-cowork, gdeclaw, csio-codev, claude-code",
          },
          {
            key: "command",
            label: "Command",
            value: src?.command ?? "",
            placeholder: "e.g. D:\\Program Files\\...\\qwenpaw.exe, npx",
          },
          {
            key: "args",
            label: "Args",
            value: src ? src.args.join(" ") : "acp",
            placeholder: "e.g. acp --agent default",
          },
          {
            key: "models",
            label: "Models",
            value: src ? src.models.join(", ") : "default",
            placeholder: "model-1, model-2 (or [p] Probe after save)",
          },
          {
            key: "thinkingSuffix",
            label: "Think Sfx",
            kind: "enum",
            options: ["no", "yes"],
            value: src?.thinkingSuffix ? "yes" : "no",
          },
        ],
        focusIndex: 0,
        buttonIndex: 0,
        meta: {
          mode: "generic",
          index: agentIndex !== undefined ? String(agentIndex) : "-1",
          ...(prefill?.templateId ? { templateId: prefill.templateId } : {}),
          ...(prefill && Object.keys(prefill.env).length > 0
            ? { presetEnvJson: JSON.stringify(prefill.env) }
            : {}),
        },
      };
    }
    draw();
  };

  const openWizardAcpAddPicker = () => {
    const discovered = discoverAcpAgentTemplates();
    const discMap = new Map(discovered.map((d) => [d.id, d]));
    state.modal = {
      kind: "select",
      id: "wizard-acp-add-preset",
      title: "Add ACP Agent (Preset or Custom)",
      subtitle: "Pick a QwenPaw / CLI ACP target or configure a blank custom CLI:",
      options: [
        {
          label: "Blank Custom ACP Agent (any command + args + env)",
          hint: "custom stdio ACP",
          value: "__blank__",
        },
        ...EXTRA_ACP_AGENT_PRESETS.map((p) => {
          const hit = discMap.get(p.id);
          return {
            label: p.label,
            hint: hit?.availability === "bin" ? "ready on disk/PATH" : p.defaultCommand,
            value: p.id,
          };
        }),
      ],
      selectedIndex: 0,
    };
    draw();
  };

  const openWizardAcpEnvForm = (agentIndex: number) => {
    const agent = state.wizard.acpAgents[agentIndex];
    if (!agent) return;
    const entries = Object.entries(agent.env).slice(0, 4);
    const fields: Extract<TuiModal, { kind: "form" }>["fields"] = entries.map(
      ([k, v]) => ({
        key: `var:${k}`,
        label: k.length > 11 ? k.slice(-11) : k,
        value: v,
        placeholder: "(empty removes var)",
      }),
    );
    fields.push({
      key: "__add__",
      label: "Set/Del Var",
      value: "",
      placeholder: "KEY=VALUE (or KEY= to remove)",
    });
    const extraCount = Math.max(0, Object.keys(agent.env).length - entries.length);
    state.modal = {
      kind: "form",
      id: "wizard-acp-env-form",
      title: `ACP Environment Vars: ${agent.id}`,
      subtitle:
        extraCount > 0
          ? `Showing ${entries.length} of ${entries.length + extraCount} vars; use Set/Del for others`
          : "Isolated workspace/secret/PATH vars for this ACP child process",
      fields,
      focusIndex: entries.length > 0 ? 0 : fields.length - 1,
      buttonIndex: 0,
      meta: { index: String(agentIndex) },
    };
    draw();
  };

  const openWizardApiHeadersForm = (provIndex: number) => {
    const prov = state.wizard.apiProviders[provIndex];
    if (!prov) return;
    const qpStr = prov.queryParams
      ? Object.entries(prov.queryParams)
          .map(([k, v]) => `${k}=${v}`)
          .join("&")
      : "";
    const hdrStr = prov.headers
      ? Object.entries(prov.headers)
          .map(([k, v]) => `${k}:${v}`)
          .join("; ")
      : "";
    state.modal = {
      kind: "form",
      id: "wizard-api-headers-form",
      title: `Auth Header & Params: ${prov.id}`,
      subtitle: "Configure custom gateway headers, query params (e.g. api-version)",
      fields: [
        {
          key: "authHeader",
          label: "Auth Header",
          value: prov.authHeader ?? "",
          placeholder: "(blank = Authorization, or e.g. api-key)",
        },
        {
          key: "authPrefix",
          label: "Auth Prefix",
          value: prov.authPrefix ?? "",
          placeholder: "(blank = Bearer, or '\"\"' for raw key)",
        },
        {
          key: "queryParams",
          label: "QueryParams",
          value: qpStr,
          placeholder: "api-version=2024-10-21",
        },
        {
          key: "headers",
          label: "Headers",
          value: hdrStr,
          placeholder: "X-Title:DecisionRouter; HTTP-Referer:...",
        },
      ],
      focusIndex: 0,
      buttonIndex: 0,
      meta: { index: String(provIndex) },
    };
    draw();
  };

  const openModelsProviderHeadersForm = (providerId: string) => {
    const rawProv = asObj(asObj(state.rawConfig.providers)[providerId]);
    const rawQp = asObj(rawProv.queryParams);
    const qpStr = Object.entries(rawQp)
      .map(([k, v]) => `${k}=${String(v ?? "")}`)
      .join("&");
    const rawHdrs = asObj(rawProv.headers);
    const hdrStr = Object.entries(rawHdrs)
      .map(([k, v]) => `${k}:${String(v ?? "")}`)
      .join("; ");
    const prefixVal =
      rawProv.authPrefix === ""
        ? '""'
        : typeof rawProv.authPrefix === "string"
          ? rawProv.authPrefix
          : "";

    state.modal = {
      kind: "form",
      id: "models-provider-headers-form",
      title: `Auth Header & Params: ${providerId}`,
      subtitle: "Configure custom gateway headers & query params (e.g. api-version)",
      fields: [
        {
          key: "authHeader",
          label: "Auth Header",
          value: typeof rawProv.authHeader === "string" ? rawProv.authHeader : "",
          placeholder: "(blank = Authorization, or e.g. api-key)",
        },
        {
          key: "authPrefix",
          label: "Auth Prefix",
          value: prefixVal,
          placeholder: "(blank = Bearer, or '\"\"' for raw key)",
        },
        {
          key: "queryParams",
          label: "QueryParams",
          value: qpStr,
          placeholder: "api-version=2024-10-21",
        },
        {
          key: "headers",
          label: "Headers",
          value: hdrStr,
          placeholder: "X-Title:DecisionRouter; HTTP-Referer:...",
        },
      ],
      focusIndex: 0,
      buttonIndex: 0,
      meta: { providerId },
    };
    draw();
  };

  const runModelTests = async (title: string, candidates: CandidateRef[]) => {
    if (candidates.length === 0) {
      setToast("warn", "No models configured to test.");
      draw();
      return;
    }
    let cfg: RouterConfig;
    try {
      cfg = validateRawConfig(state.rawConfig, buildEffectiveEnv(state));
    } catch (err) {
      setToast("error", err instanceof Error ? err.message : String(err), 6500);
      draw();
      return;
    }

    await runAsyncAction(
      `Testing ${candidates.length} model(s)...`,
      async (signal, setBusy) => {
        const summary = await runCandidatePreflight({
          config: cfg,
          candidates,
          concurrency: 4,
          signal,
          onProgress: (ev) => {
            state.modelTestResults[ev.result.candidateKey] = ev.result;
            setBusy(
              `Testing models (${ev.completed}/${ev.total}): ${ev.result.candidateKey} ${ev.result.ok ? "OK" : "FAIL"}`,
            );
            draw();
          },
        });
        for (const r of summary.results) {
          state.modelTestResults[r.candidateKey] = r;
        }
        if (signal.aborted) {
          setToast("info", "Cancelled model test.");
          return;
        }
        setToast(
          summary.reachable === summary.checked ? "success" : "warn",
          `Model test: ${summary.reachable}/${summary.checked} OK`,
        );
        state.modal = {
          kind: "info",
          id: "models-test-report",
          title,
          lines: formatModelTestReportLines(title, summary.results),
          scroll: 0,
          exportSlug: "model-test",
          exportData: summary,
        };
      },
      { cancellable: true },
    );
  };

  const openModelTestPicker = async (
    title: string,
    candidates: CandidateRef[],
  ) => {
    if (candidates.length <= 1) {
      await runModelTests(title, candidates);
      return;
    }
    state.modal = {
      kind: "select",
      id: "models-test-select",
      title,
      options: [
        {
          label: `Test All (${candidates.length} models)`,
          hint: "parallel / ACP-safe",
          value: "__all__",
        },
        ...candidates.map((c) => {
          const key = formatCandidateKey(c);
          const prev = state.modelTestResults[key];
          const hint = prev
            ? prev.ok
              ? `last OK ${Math.round(prev.latencyMs)}ms`
              : "last FAIL"
            : c.provider;
          return { label: key, hint, value: key };
        }),
      ],
      selectedIndex: 0,
      meta: { title, candidatesJson: JSON.stringify(candidates) },
    };
    draw();
  };

  const openSettingsCustomClassifierForm = () => {
    const dm = asObj(state.rawConfig.decisionModel);
    const curProv = String(dm.provider ?? "openai");
    const validProv =
      curProv === "anthropic" || curProv === "gemini" ? curProv : "openai";
    const rawBase = String(dm.baseUrl ?? "");
    const defaultUrl =
      rawBase && rawBase !== "https://generativelanguage.googleapis.com/v1beta"
        ? rawBase
        : "http://127.0.0.1:11434/v1";
    const models = asArr(dm.models).map((m) => asObj(m));
    const defaultModel = String(models[0]?.id ?? "") || "qwen3.5:9b";
    const firstKeyRef = asArr(dm.apiKeys)[0];
    const defaultEnvKey = extractEnvVarName(firstKeyRef) ?? "";
    const existingSecret = defaultEnvKey
      ? state.envValues[defaultEnvKey] || process.env[defaultEnvKey] || ""
      : "";

    state.modal = {
      kind: "form",
      id: "settings-clf-custom-form",
      title: "Custom API Classifier",
      subtitle: "OpenAI-compat, Anthropic-compat, or Gemini-compat decision endpoint",
      fields: [
        {
          key: "provider",
          label: "Protocol",
          kind: "enum",
          options: ["openai", "anthropic", "gemini"],
          value: validProv,
        },
        {
          key: "baseUrl",
          label: "Base URL",
          value: defaultUrl,
          placeholder: "http://127.0.0.1:11434/v1 or https://api.example.com/v1",
        },
        {
          key: "modelId",
          label: "Model ID",
          value: defaultModel,
          placeholder: "qwen3.5:9b, gpt-4o-mini, claude-haiku-4-5",
        },
        {
          key: "envKeyName",
          label: "Env Var",
          value: defaultEnvKey,
          placeholder: "(blank = keyless local server)",
        },
        {
          key: "secretValue",
          label: "API Key",
          value: "",
          masked: true,
          placeholder: existingSecret
            ? `keep ${maskSecret(existingSecret)} (or paste new)`
            : "optional: paste key (saved to .env)",
        },
      ],
      focusIndex: 0,
      buttonIndex: 0,
    };
    draw();
  };

  const openModelsCustomProviderForm = (existingId?: string) => {
    const rawProv = existingId
      ? asObj(asObj(state.rawConfig.providers)[existingId])
      : undefined;
    const keyRef = String(rawProv?.apiKey ?? "");
    const envName = extractEnvVarName(keyRef) ?? "";
    const existingKey = envName
      ? state.envValues[envName] || process.env[envName] || ""
      : "";
    const existingModels = rawProv ? Object.keys(asObj(rawProv.models)).join(", ") : "";

    state.modal = {
      kind: "form",
      id: "models-custom-provider-form",
      title: existingId
        ? `Edit Custom Provider: ${existingId}`
        : "Add Custom API / Local Provider",
      subtitle: "OpenAI/Anthropic/Gemini endpoint (need an API? models.ascend.huawei.com)",
      fields: [
        {
          key: "id",
          label: "Provider ID",
          value: existingId ?? "",
          placeholder: "e.g. vllm, azure-prod, my-gateway",
        },
        {
          key: "type",
          label: "Protocol",
          kind: "enum",
          options: ["openai", "anthropic", "gemini"],
          value: String(rawProv?.type ?? "openai"),
        },
        {
          key: "baseUrl",
          label: "Base URL",
          value: rawProv ? String(rawProv.baseUrl ?? "") : "",
          placeholder: "https://api.example.com/v1 or http://127.0.0.1:8000/v1",
        },
        {
          key: "envKeyName",
          label: "Env Var",
          value: envName,
          placeholder: "MY_API_KEY (blank + API Key = auto-named)",
        },
        {
          key: "secretValue",
          label: "API Key",
          value: "",
          masked: true,
          placeholder: existingKey
            ? `keep ${maskSecret(existingKey)} (or paste new)`
            : "optional: paste key (saved to .env)",
        },
        {
          key: "models",
          label: "Models",
          value: existingModels,
          placeholder: "gpt-4o-mini, deepseek-chat, default-model",
        },
      ],
      focusIndex: existingId ? 2 : 0,
      buttonIndex: 0,
      ...(existingId ? { meta: { existingId } } : {}),
    };
    draw();
  };

  const openWizardApiForm = (provIndex?: number) => {
    const prov = provIndex !== undefined ? state.wizard.apiProviders[provIndex] : undefined;
    if (prov) {
      const existing = prov.envKeyName
        ? state.envValues[prov.envKeyName] || process.env[prov.envKeyName] || ""
        : "";
      state.modal = {
        kind: "form",
        id: "wizard-api-form",
        title: `Configure API Provider: ${prov.id}`,
        subtitle: `Protocol, Base URL, .env key (${prov.envKeyName || "keyless"}), and models`,
        fields: [
          {
            key: "type",
            label: "Protocol",
            kind: "enum",
            options: ["openai", "anthropic", "gemini"],
            value: prov.type,
          },
          {
            key: "baseUrl",
            label: "Base URL",
            value: prov.baseUrl,
            placeholder: "https://api.example.com/v1",
          },
          {
            key: "envKeyName",
            label: "Env Var",
            value: prov.envKeyName ?? "",
            placeholder: "(blank = keyless local server)",
          },
          {
            key: "secretValue",
            label: "API Key",
            value: "",
            masked: true,
            placeholder: existing
              ? `keep ${maskSecret(existing)} (or paste new)`
              : "optional paste to .env",
          },
          {
            key: "models",
            label: "Models",
            value: prov.models.join(", "),
            placeholder: "model-1, model-2",
          },
        ],
        focusIndex: 0,
        buttonIndex: 0,
        meta: { index: String(provIndex) },
      };
    } else {
      state.modal = {
        kind: "form",
        id: "wizard-api-form",
        title: "Add Custom API / Local Provider",
        subtitle: "OpenAI/Anthropic/Gemini endpoint (need an API? models.ascend.huawei.com)",
        fields: [
          {
            key: "id",
            label: "Provider ID",
            value: "",
            placeholder: "e.g. vllm, litellm, my-gateway",
          },
          {
            key: "type",
            label: "Protocol",
            kind: "enum",
            options: ["openai", "anthropic", "gemini"],
            value: "openai",
          },
          {
            key: "baseUrl",
            label: "Base URL",
            value: "",
            placeholder: "https://api.example.com/v1 or http://127.0.0.1:8000/v1",
          },
          {
            key: "envKeyName",
            label: "Env Var",
            value: "",
            placeholder: "MY_API_KEY (blank + API Key = auto-named)",
          },
          {
            key: "secretValue",
            label: "API Key",
            value: "",
            masked: true,
            placeholder: "optional: paste key (saved to .env)",
          },
          {
            key: "models",
            label: "Models",
            value: "",
            placeholder: "qwen2.5-coder:32b, gpt-4o-mini, default-model",
          },
        ],
        focusIndex: 0,
        buttonIndex: 0,
        meta: { index: "-1" },
      };
    }
    draw();
  };

  const openWizardModelChecklist = (kind: "acp" | "api", index: number) => {
    if (kind === "acp") {
      const agent = state.wizard.acpAgents[index];
      if (!agent) return;
      const tpl = ACP_AGENT_TEMPLATES.find(
        (t) => t.id === (agent.templateId ?? agent.id),
      );
      const union = new Set<string>([
        ...agent.models,
        ...(tpl?.defaultModels ?? []),
      ]);
      const items = [...union].map((m) => ({
        label: m,
        hint: agent.probed ? "probed/configured" : "template",
        value: m,
        checked: agent.models.includes(m),
      }));
      state.modal = {
        kind: "checklist",
        id: "wizard-model-checklist",
        title: `Models for ACP '${agent.id}'`,
        subtitle: "Toggle models included in Step 3 tier pool ([a] adds custom ID):",
        items,
        selectedIndex: 0,
        allowAddCustom: true,
        meta: { kind: "acp", index: String(index) },
      };
      draw();
      return;
    }

    const prov = state.wizard.apiProviders[index];
    if (!prov) return;
    const cat = PROVIDER_CATALOG.find((c) => c.id === prov.id);
    const union = new Set<string>([
      ...prov.liveModels,
      ...prov.models,
      ...(cat?.defaultModels.map((d) => d.id) ?? []),
    ]);
    const items = [...union].map((m) => {
      const spec = cat?.defaultModels.find((d) => d.id === m);
      const isLive = prov.liveModels.includes(m);
      const hint = isLive
        ? "live"
        : spec?.inputPer1M !== undefined
          ? `$${spec.inputPer1M}/$${spec.outputPer1M ?? 0}`
          : prov.type;
      return {
        label: m,
        hint,
        value: m,
        checked: prov.models.includes(m),
      };
    });
    state.modal = {
      kind: "checklist",
      id: "wizard-model-checklist",
      title: `Models for Provider '${prov.id}'`,
      subtitle: "Toggle models available in Step 3 ([a] adds custom model ID):",
      items,
      selectedIndex: 0,
      allowAddCustom: true,
      meta: { kind: "api", index: String(index) },
    };
    draw();
  };

  const getWizardTierSlotList = (slotIdx: number): CandidateRef[] => {
    if (slotIdx === 0) return state.wizard.tier1;
    if (slotIdx === 1) return state.wizard.tier2;
    if (slotIdx === 2) return state.wizard.tier3;
    return state.wizard.codingSpecialist;
  };

  const setWizardTierSlotList = (slotIdx: number, next: CandidateRef[]) => {
    if (slotIdx === 0) state.wizard.tier1 = next;
    else if (slotIdx === 1) state.wizard.tier2 = next;
    else if (slotIdx === 2) state.wizard.tier3 = next;
    else state.wizard.codingSpecialist = next;
    state.wizard.dirty = true;
  };

  const openTierModelPicker = (slotIdx: number, mode: "primary" | "append") => {
    const pool = getWizardEnabledPool(state.wizard);
    const slotNames = ["Tier 1 Fast", "Tier 2 Balanced", "Tier 3 Frontier", "Coding Specialist"];
    const curList = getWizardTierSlotList(slotIdx);
    const curPrimary = curList[0];

    const options = pool.map((p) => ({
      label: p.label,
      hint: p.tag,
      value: `${p.ref.provider}/${p.ref.model}`,
    }));
    options.push({
      label: "Type custom candidate (provider/model[@LEVEL])...",
      hint: "manual override",
      value: "__custom__",
    });

    const selectedIndex = curPrimary
      ? Math.max(
          0,
          options.findIndex((o) => o.value === `${curPrimary.provider}/${curPrimary.model}`),
        )
      : 0;

    state.modal = {
      kind: "select",
      id: "wizard-tier-select",
      title: `${mode === "append" ? "Add Fallback" : "Pick Primary"} — ${slotNames[slotIdx] ?? "Tier"}`,
      subtitle:
        pool.length > 0
          ? "Showing enabled Step 2 ACP agents & API/local models:"
          : "No enabled Step 2 models yet — press Esc + Back [b] to enable backends, or type custom.",
      options,
      selectedIndex,
      meta: { slotIdx: String(slotIdx), mode },
    };
    draw();
  };

  const openWizardOpenAiClassifierForm = () => {
    state.modal = {
      kind: "form",
      id: "wizard-clf-openai-form",
      title: "Configure OpenAI-Compat / Local Classifier",
      subtitle: "Use Ollama, LM Studio, vLLM, OpenRouter, DeepSeek, or Groq as classifier",
      fields: [
        {
          key: "baseUrl",
          label: "Base URL",
          value: state.wizard.classifierBaseUrl || "http://127.0.0.1:11434/v1",
          placeholder: "http://127.0.0.1:11434/v1",
        },
        {
          key: "modelId",
          label: "Model ID",
          value: state.wizard.classifierModelId || "qwen3.5:9b",
          placeholder: "qwen3.5:9b, gpt-4o-mini, llama-3.3-70b",
        },
        {
          key: "envKey",
          label: "Env Var",
          value: state.wizard.classifierEnvKey ?? "",
          placeholder: "(blank for keyless Ollama/LM Studio)",
        },
      ],
      focusIndex: 0,
      buttonIndex: 0,
    };
    draw();
  };

  const openClassifierModelPicker = () => {
    const focused = state.wizard.classifierIdx;
    const effectiveKind: WizardClassifierKind =
      focused === 0
        ? "gemini-decisions"
        : focused === 1
          ? "gemini-flash"
          : focused === 2
            ? "openai-compat"
            : focused === 3
              ? "anthropic"
              : focused === 4
                ? "heuristic"
                : state.wizard.classifierKind;

    if (effectiveKind === "heuristic") {
      setToast("info", "Heuristic-Only uses local regex/AST rules (<1ms, no model needed).");
      return;
    }

    if (effectiveKind === "gemini-decisions" || effectiveKind === "gemini-flash") {
      state.wizard.classifierKind = effectiveKind;
      state.modal = {
        kind: "select",
        id: "wizard-clf-model-select",
        title: "Pick Gemini Classifier Model",
        options: [
          {
            label: "gemini-decision-1",
            hint: "Decisions API (+ inline self-answer)",
            value: "gemini-decisions|gemini-decision-1",
          },
          {
            label: "gemini-3.5-flash-lite",
            hint: "ultra-fast Flash Lite JSON classifier",
            value: "gemini-flash|gemini-3.5-flash-lite",
          },
          {
            label: "gemini-3.5-flash",
            hint: "balanced Gemini Flash classifier",
            value: "gemini-flash|gemini-3.5-flash",
          },
        ],
        selectedIndex: 0,
      };
      draw();
      return;
    }

    if (effectiveKind === "anthropic") {
      state.wizard.classifierKind = "anthropic";
      state.modal = {
        kind: "select",
        id: "wizard-clf-model-select",
        title: "Pick Anthropic Classifier Model",
        options: [
          {
            label: "claude-haiku-4-5",
            hint: "fast low-cost Haiku 4.5",
            value: "anthropic|claude-haiku-4-5",
          },
          {
            label: "claude-3-5-haiku-latest",
            hint: "Haiku 3.5 alias",
            value: "anthropic|claude-3-5-haiku-latest",
          },
          {
            label: "claude-sonnet-4-6",
            hint: "higher accuracy Sonnet 4.6",
            value: "anthropic|claude-sonnet-4-6",
          },
        ],
        selectedIndex: 0,
      };
      draw();
      return;
    }

    state.wizard.classifierKind = "openai-compat";
    const opts: Array<{ label: string; hint?: string; value: string }> = [];
    for (const prov of state.wizard.apiProviders) {
      if (prov.type !== "openai") continue;
      const models = prov.liveModels.length > 0 ? prov.liveModels : prov.models;
      for (const m of models.slice(0, 6)) {
        opts.push({
          label: `${prov.id}/${m}`,
          hint: prov.needsApiKey ? prov.envKeyName ?? "API key" : "local keyless",
          value: JSON.stringify({
            kind: "openai-compat",
            providerId: prov.id,
            modelId: m,
            baseUrl: prov.baseUrl,
            envKey: prov.envKeyName ?? "",
          }),
        });
      }
    }
    opts.push({
      label: "Custom OpenAI-Compatible Base URL / Model / EnvVar...",
      hint: "open form",
      value: "__form__",
    });
    state.modal = {
      kind: "select",
      id: "wizard-clf-model-select",
      title: "Pick OpenAI-Compat / Local Classifier Model",
      options: opts,
      selectedIndex: 0,
    };
    draw();
  };

  const applyWizardDraftToDisk = async (
    after: "none" | "start" | "calibrate",
    ignoreMissingKeys = false,
  ) => {
    const { yaml, preflight } = buildConfigFromWizardDraft(state.wizard, state.envValues);
    if (!ignoreMissingKeys && after !== "none" && preflight.requiredMissingKeys.length > 0) {
      state.modal = {
        kind: "select",
        id: "wizard-fix-missing-keys",
        title: "Missing Required API Key(s)",
        subtitle: `Missing: ${preflight.requiredMissingKeys.join(", ")}`,
        options: [
          ...preflight.requiredMissingKeys.map((k) => ({
            label: `Set ${k} in .env now`,
            value: `key:${k}`,
          })),
          {
            label: "Save & continue anyway (may fail / fall back at runtime)",
            value: `proceed:${after}`,
          },
        ],
        selectedIndex: 0,
      };
      draw();
      return;
    }

    await runAsyncAction("Writing configuration to disk...", async () => {
      writeSetupConfig(state.configPath, yaml);
      const reloaded = loadRawConfig(state.configPath);
      state.rawConfig = reloaded.raw;
      state.savedRawConfigJson = JSON.stringify(reloaded.raw);
      state.configExists = true;
      state.wizard.dirty = false;
      savedSuccessfully = true;
      const profilesMap = asObj(reloaded.raw.profiles);
      if (profilesMap[state.wizard.defaultProfile]) {
        state.activeProfileName = state.wizard.defaultProfile;
      }

      const warnSuffix =
        preflight.requiredMissingKeys.length > 0
          ? ` (! Set ${preflight.requiredMissingKeys.join(", ")} in [e])`
          : "";
      setToast(
        preflight.requiredMissingKeys.length > 0 ? "warn" : "success",
        `Saved ${path.basename(state.configPath)}${warnSuffix}`,
      );

      if (after === "start") {
        state.busyMessage = "Starting DecisionRouter background daemon...";
        draw();
        const st = await restartDaemon({ configPath: state.configPath });
        setToast(
          "success",
          `Router running at http://${normalizeProbeHost(st.host)}:${st.port} (PID ${st.pid})`,
        );
        state.standaloneSetup = false;
        state.tab = "dashboard";
      }
    });

    if (after === "calibrate") {
      state.standaloneSetup = false;
      state.tab = "dashboard";
      startCalibrationJob();
    }
  };

  const goWizardNext = () => {
    const steps = getWizardStepsForSource(state.wizard.sourceMode);
    const curIdx = steps.indexOf(state.wizard.step);
    const cur = state.wizard.step;

    if (cur === "acp" && state.wizard.sourceMode === "acp") {
      if (getEnabledBackendsCount(state.wizard).acp === 0) {
        setToast("warn", "Enable at least 1 ACP agent ([Space]) or switch Source mode.");
        draw();
        return;
      }
    }
    if (cur === "api") {
      if (getEnabledBackendsCount(state.wizard).total === 0) {
        setToast("warn", "Enable at least 1 ACP agent or API/local provider before Tiers.");
        draw();
        return;
      }
    }
    if (cur === "tiers") {
      if (
        state.wizard.tier1.length === 0 &&
        state.wizard.tier2.length === 0 &&
        state.wizard.tier3.length === 0
      ) {
        setToast("warn", "Assign at least one tier model (press [r] to Auto-fill).");
        draw();
        return;
      }
    }
    if (cur === "classifier") {
      const missingClfKey = getRequiredClassifierEnvKey();
      if (missingClfKey && !hasEnvKey(missingClfKey)) {
        state.modal = {
          kind: "select",
          id: "wizard-clf-key-rescue",
          title: `${missingClfKey} Not Set`,
          subtitle: `Chosen classifier '${state.wizard.classifierKind}' needs ${missingClfKey}:`,
          options: [
            { label: `Set ${missingClfKey} in .env now`, value: "set-key" },
            { label: "Switch classifier to Heuristic-Only (<1ms, zero keys)", value: "heuristic" },
            { label: "Continue to Review anyway", value: "continue" },
          ],
          selectedIndex: 0,
          meta: { envKey: missingClfKey },
        };
        draw();
        return;
      }
    }

    if (curIdx >= 0 && curIdx < steps.length - 1) {
      const nextStep = steps[curIdx + 1];
      if (nextStep === "tiers") {
        autoPopulateTiersFromDraft(state.wizard, false);
      }
      state.wizard.step = nextStep;
      draw();
    }
  };

  const goWizardBack = () => {
    const steps = getWizardStepsForSource(state.wizard.sourceMode);
    const curIdx = steps.indexOf(state.wizard.step);
    if (curIdx > 0) {
      state.wizard.step = steps[curIdx - 1];
      draw();
      return;
    }
    if (!state.standaloneSetup) {
      state.tab = "dashboard";
      draw();
      return;
    }
    setToast("info", "Already at Step 1 ([n] Next, [q] Quit)");
    draw();
  };

  const triggerDashboardAction = async (actionId: string) => {
    if (actionId === "toggle") {
      if (state.daemonStatus.state === "running") {
        await runAsyncAction("Stopping DecisionRouter daemon...", async () => {
          const res = await stopDaemon({ configPath: state.configPath });
          setToast(res.stopped ? "success" : "warn", res.detail);
        });
      } else {
        await runAsyncAction("Starting DecisionRouter daemon...", async () => {
          const st = await startDaemon({ configPath: state.configPath });
          setToast(
            "success",
            `Started PID ${st.pid} on http://${normalizeProbeHost(st.host)}:${st.port}`,
          );
        });
      }
    } else if (actionId === "restart") {
      await runAsyncAction("Restarting DecisionRouter daemon...", async () => {
        const st = await restartDaemon({ configPath: state.configPath });
        setToast(
          "success",
          `Restarted PID ${st.pid} on http://${normalizeProbeHost(st.host)}:${st.port}`,
        );
      });
    } else if (actionId === "test-route") {
      state.modal = {
        kind: "input",
        id: "test-route-prompt",
        title: "Test Route Prompt",
        subtitle: "Type a sample user prompt to preview routing decision:",
        value: "Fix the race condition in our distributed lock manager",
      };
      draw();
    } else if (actionId === "calibrate") {
      startCalibrationJob();
    } else if (actionId === "benchmark") {
      openBenchmarkConfigModal();
    } else if (actionId === "export-debug") {
      await runAsyncAction("Exporting diagnostic debug bundle...", async () => {
        const cfg = safeValidatedConfig(state);
        const baseDir = path.dirname(state.configPath);
        const dbPath = resolveStoreDbPath(cfg);
        let stats = state.stats;
        let recentDecisions = state.recentDecisions;
        let calibration = state.calibrationRecords;
        if (fs.existsSync(dbPath)) {
          const store = new DecisionStore(dbPath);
          try {
            stats = store.getStats(24);
            recentDecisions = store.getRecentDecisions(200);
            calibration = store.loadCalibrationStates();
          } finally {
            store.close();
          }
        }
        const logLines = readDaemonLogs({ configPath: state.configPath, lines: 200 });
        const bundle = buildDiagnosticBundle({
          config: cfg,
          daemonStatus: state.daemonStatus,
          stats,
          recentDecisions,
          calibration,
          daemonLogs: logLines,
          ...(state.backgroundJob ? { lastJob: state.backgroundJob } : {}),
        });
        const exported = exportDiagnosticBundleToFiles(baseDir, bundle);
        setToast(
          "success",
          `Exported debug bundle to ${path.relative(baseDir, exported.dir)}`,
        );
        state.modal = {
          kind: "info",
          id: "export-summary",
          title: "Debug Bundle Exported",
          lines: [
            "All API keys, tokens, and sensitive env/headers were redacted.",
            "",
            `Markdown: ${exported.markdownPath}`,
            `JSON:     ${exported.jsonPath}`,
            `CSV:      ${exported.csvPath}`,
            "",
            `Included: ${recentDecisions.length} recent decision(s), ${calibration.length} calibration record(s), ${logLines.length} log line(s).`,
          ],
          scroll: 0,
          exportSlug: "debug-bundle",
          exportData: bundle,
          exportCsv: formatDecisionsCsv(recentDecisions),
        };
      });
    } else if (actionId === "add-custom-api") {
      openModelsCustomProviderForm();
    } else if (actionId === "reset-cal") {
      await runAsyncAction("Resetting calibration state...", async () => {
        const cfg = validateRawConfig(state.rawConfig, buildEffectiveEnv(state));
        const store = new DecisionStore(resolveStoreDbPath(cfg));
        try {
          const removed = new AutoCalibrator(cfg, store).reset();
          setToast("info", `Reset ${removed} persisted AutoCalibrator record(s).`);
        } finally {
          store.close();
        }
      });
    } else if (actionId === "snippets") {
      const cfg = safeValidatedConfig(state);
      const snips = buildClientSnippets(
        cfg.server.host,
        cfg.server.port,
        Boolean(cfg.server.authToken),
        state.activeProfileName,
      );
      const profileNames = Object.keys(cfg.profiles);
      const firstDirectEntry = Object.entries(cfg.providers).find(
        ([, pCfg]) => Object.keys(pCfg.models).length > 0,
      );
      const exampleDirect = firstDirectEntry
        ? `direct/${firstDirectEntry[0]}/${Object.keys(firstDirectEntry[1].models)[0]}`
        : "";
      const interceptSummary =
        cfg.intercepts.length > 0
          ? cfg.intercepts.map((r) => `${r.pattern}->${r.profile}`).join(", ")
          : "";
      state.modal = {
        kind: "info",
        id: "client-snippets",
        title: "Client Integration Snippets",
        lines: [
          `OpenAI / Cursor Base URL: ${snips.openaiBaseUrl}`,
          `Anthropic / Claude Code:  ${snips.anthropicBaseUrl}`,
          `Client Model to Add:      ${snips.defaultModel}`,
          `All Routed Models:        ${profileNames.join(", ")}`,
          `API Key / Auth Token:     ${cfg.server.authToken ? "<YOUR_ROUTER_AUTH_TOKEN>" : "local (any non-empty string)"}`,
          `Direct Bypass Format:     direct/<provider>/<model>${exampleDirect ? ` (e.g. ${exampleDirect})` : ""}`,
          ...(interceptSummary ? [`Intercepted Aliases:      ${interceptSummary}`] : []),
          "",
          "--- Windows PowerShell ---",
          ...snips.powershell.split("\n"),
          "",
          "--- Windows CMD ---",
          ...snips.cmd.split("\n"),
          "",
          "--- macOS / Linux Bash ---",
          ...snips.bash.split("\n"),
        ],
        scroll: 0,
        exportSlug: "client-snippets",
        exportData: { ...snips, profiles: profileNames },
      };
      draw();
    } else if (actionId === "dashboard") {
      const cfg = safeValidatedConfig(state);
      const url = `http://${normalizeProbeHost(cfg.server.host)}:${cfg.server.port}/_router`;
      const opened = openUrlInBrowser(url);
      setToast(
        opened ? "success" : "info",
        opened ? `Opened ${url}` : `Open in browser: ${url}`,
      );
      draw();
    } else if (actionId === "setup") {
      state.tab = "setup";
      draw();
    }
  };

  const submitFormModal = async (
    modal: Extract<TuiModal, { kind: "form" }>,
  ) => {
    const vals: Record<string, string> = {};
    for (const f of modal.fields) vals[f.key] = f.value;

    if (modal.id === "wizard-acp-form") {
      if (modal.meta?.mode === "agy") {
        const idx = Number(modal.meta.index ?? "0");
        const agent = state.wizard.acpAgents[idx];
        if (!agent) {
          state.modal = null;
          draw();
          return;
        }
        const profiles = (vals.profiles ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        if (profiles.length === 0) {
          modal.error = "Provide at least 1 profile name (e.g. agy)";
          draw();
          return;
        }
        const models = (vals.models ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        agent.profiles = profiles;
        agent.args = splitShellArgs(vals.args ?? "");
        agent.cwd = (vals.cwd ?? "").trim() || undefined;
        agent.models = models.length > 0 ? models : ["gemini-4-hydrogen"];
        agent.thinkingSuffix = vals.thinkingSuffix === "yes";
        agent.enabled = true;
        state.wizard.dirty = true;
        state.modal = null;
        setToast("success", `Updated ${agent.id} (${profiles.length} profile(s))`);
        draw();
        return;
      }

      const idx = Number(modal.meta?.index ?? "-1");
      const id = (vals.id ?? "").trim();
      const command = (vals.command ?? "").trim();
      if (!/^[a-zA-Z0-9._-]+$/.test(id)) {
        modal.error = "Agent ID must match [a-zA-Z0-9._-]+";
        draw();
        return;
      }
      if (!command) {
        modal.error = "Command is required (e.g. npx, opencode, /path/bin)";
        draw();
        return;
      }
      const collision = state.wizard.acpAgents.findIndex(
        (a, i) => a.id === id && i !== idx,
      );
      if (collision >= 0) {
        modal.error = `Agent ID '${id}' already exists`;
        draw();
        return;
      }
      const args = splitShellArgs(vals.args ?? "");
      const rawModels = (vals.models ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const models = rawModels.length > 0 ? rawModels : ["default"];
      const thinkingSuffix = vals.thinkingSuffix === "yes";
      const availability = resolveGenericAcpAvailability(command);

      if (idx >= 0 && state.wizard.acpAgents[idx]) {
        const agent = state.wizard.acpAgents[idx];
        const cmdChanged =
          agent.command !== command ||
          JSON.stringify(agent.args) !== JSON.stringify(args);
        agent.id = id;
        agent.label = agent.custom ? `Custom (${id})` : agent.label;
        agent.command = command;
        agent.args = args;
        agent.models = models;
        agent.thinkingSuffix = thinkingSuffix;
        agent.availability = availability;
        agent.enabled = true;
        if (cmdChanged) {
          agent.probed = false;
          agent.probeNote = undefined;
        }
      } else {
        let presetEnv: Record<string, string> = {};
        if (modal.meta?.presetEnvJson) {
          try {
            presetEnv = JSON.parse(modal.meta.presetEnvJson) as Record<string, string>;
          } catch {
            presetEnv = {};
          }
        }
        state.wizard.acpAgents.push({
          id,
          ...(modal.meta?.templateId ? { templateId: modal.meta.templateId } : {}),
          label: `Custom (${id})`,
          enabled: true,
          command,
          args,
          profiles: [],
          env: presetEnv,
          thinkingSuffix,
          availability,
          models,
          probed: false,
          custom: true,
        });
        state.wizard.acpIdx = state.wizard.acpAgents.length;
      }
      state.wizard.dirty = true;
      state.modal = null;
      setToast("success", `Saved ACP agent '${id}' (press [p] to probe, [v] for env)`);
      draw();
      return;
    }

    if (modal.id === "wizard-acp-env-form") {
      const idx = Number(modal.meta?.index ?? "-1");
      const agent = state.wizard.acpAgents[idx];
      if (!agent) {
        state.modal = null;
        draw();
        return;
      }
      const nextEnv: Record<string, string> = { ...agent.env };
      for (const f of modal.fields) {
        if (f.key.startsWith("var:")) {
          const origKey = f.key.slice(4);
          const nextVal = f.value.trim();
          if (nextVal) nextEnv[origKey] = nextVal;
          else delete nextEnv[origKey];
        }
      }
      const addRaw = (vals.__add__ ?? "").trim();
      if (addRaw) {
        for (const chunk of addRaw.split(/\s*;\s*/)) {
          const eq = chunk.indexOf("=");
          if (eq <= 0) {
            modal.error = "Set/Del Var must use KEY=VALUE (or KEY= to remove)";
            draw();
            return;
          }
          const k = chunk.slice(0, eq).trim();
          const v = chunk.slice(eq + 1).trim();
          if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
            modal.error = `Invalid env var name '${k}'`;
            draw();
            return;
          }
          if (v) nextEnv[k] = v;
          else delete nextEnv[k];
        }
      }
      agent.env = nextEnv;
      agent.probed = false;
      state.wizard.dirty = true;
      state.modal = null;
      setToast(
        "success",
        `Updated env for '${agent.id}' (${Object.keys(nextEnv).length} var(s))`,
      );
      draw();
      return;
    }

    if (modal.id === "wizard-api-headers-form") {
      const idx = Number(modal.meta?.index ?? "-1");
      const prov = state.wizard.apiProviders[idx];
      if (!prov) {
        state.modal = null;
        draw();
        return;
      }
      const parsed = parseAuthHeaderFormFields(vals);
      prov.authHeader = parsed.authHeader;
      prov.authPrefix = parsed.authPrefix;
      prov.queryParams = parsed.queryParams;
      prov.headers = parsed.headers;
      prov.enabled = true;
      state.wizard.dirty = true;
      state.modal = null;
      setToast("success", `Updated Auth/Headers for '${prov.id}'`);
      draw();
      return;
    }

    if (modal.id === "models-provider-headers-form") {
      const providerId = modal.meta?.providerId ?? "";
      if (!providerId) {
        state.modal = null;
        draw();
        return;
      }
      const parsed = parseAuthHeaderFormFields(vals);
      state.rawConfig = upsertProviderAuthHeadersRaw(
        state.rawConfig,
        providerId,
        parsed,
      );
      state.modal = null;
      setToast("success", `Updated Auth/Headers for '${providerId}' (press [S] to save)`);
      draw();
      return;
    }

    if (modal.id === "settings-clf-custom-form") {
      const provider = ((vals.provider ?? "openai").trim() || "openai") as
        | "openai"
        | "anthropic"
        | "gemini";
      const baseUrl = (vals.baseUrl ?? "").trim();
      const modelId = (vals.modelId ?? "").trim();
      const envKeyName = (vals.envKeyName ?? "").trim();
      const secret = (vals.secretValue ?? "").trim();

      if (!/^https?:\/\/.+/.test(baseUrl)) {
        modal.error = "Base URL must start with http:// or https://";
        draw();
        return;
      }
      if (!modelId) {
        modal.error = "Model ID is required";
        draw();
        return;
      }
      if (envKeyName && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(envKeyName)) {
        modal.error = "Env Var must match [A-Za-z_][A-Za-z0-9_]*";
        draw();
        return;
      }
      const effectiveEnvKey =
        envKeyName || (secret ? "CLASSIFIER_API_KEY" : "");
      if (secret && effectiveEnvKey) {
        upsertEnvVars(state.envPath, { [effectiveEnvKey]: secret });
        state.envValues = readEnvFile(state.envPath).values;
        resetAcpAdapterState();
      }
      state.rawConfig = updateClassifierSettings(state.rawConfig, {
        customApi: {
          provider,
          baseUrl,
          modelId,
          ...(effectiveEnvKey ? { apiKeyEnvVar: effectiveEnvKey } : {}),
        },
      });
      state.modal = null;
      if (effectiveEnvKey && !secret && !hasEnvKey(effectiveEnvKey)) {
        openMaskedKeyModal(effectiveEnvKey, `Paste key for classifier (${modelId}):`);
        return;
      }
      setToast(
        "success",
        `Updated classifier to ${provider}/${modelId} (press [S] to save)`,
      );
      draw();
      return;
    }

    if (modal.id === "benchmark-config-form") {
      const preset = (vals.preset ?? "fast") as BenchmarkPreset;
      const mode = (vals.mode ?? "router-only") as BenchmarkEvalMode;
      const profile = (vals.profile ?? state.activeProfileName).trim() || "auto";
      const useClassifier = vals.classifier !== "heuristic-only";
      const parsedConc = Number(vals.concurrency ?? "2");
      const concurrency =
        Number.isFinite(parsedConc) && parsedConc >= 1 ? Math.min(8, parsedConc) : 2;
      const saveReport = vals.saveReport !== "no";

      state.benchmarkSettings = {
        ...state.benchmarkSettings,
        preset,
        mode,
        profile,
        useClassifier,
        concurrency,
        saveReport,
      };
      state.modal = null;
      if (mode === "model-compare") {
        let cfg: RouterConfig;
        try {
          cfg = validateRawConfig(state.rawConfig, buildEffectiveEnv(state));
        } catch (err) {
          setToast("error", err instanceof Error ? err.message : String(err), 6500);
          draw();
          return;
        }
        const candidates = resolveCompareModels(cfg);
        const savedSet = new Set(state.benchmarkSettings.compareModels ?? []);
        const defaultSet = new Set(
          candidates.slice(0, 4).map((c) => formatCandidateKey(c)),
        );
        const items: Array<{ label: string; hint?: string; value: string; checked: boolean }> =
          candidates.map((c) => {
            const key = formatCandidateKey(c);
            const checked = savedSet.size > 0 ? savedSet.has(key) : defaultSet.has(key);
            return {
              label: key,
              hint: cfg.providers[c.provider]?.type ?? "provider",
              value: key,
              checked,
            };
          });
        for (const extra of state.benchmarkSettings.compareModels ?? []) {
          if (!items.some((i) => i.value === extra)) {
            items.push({ label: extra, hint: "custom", value: extra, checked: true });
          }
        }
        state.modal = {
          kind: "checklist",
          id: "benchmark-model-compare-select",
          title: "Head-to-Head Model Selection",
          subtitle: "Toggle models to compare (Space), [a] add provider/model, Enter to run:",
          items,
          selectedIndex: 0,
          allowAddCustom: true,
        };
        draw();
        return;
      }
      startBenchmarkJob(state.benchmarkSettings);
      return;
    }

    if (modal.id === "models-custom-provider-form") {
      const id = (vals.id ?? "").trim();
      const type = ((vals.type ?? "openai").trim() || "openai") as
        | "openai"
        | "anthropic"
        | "gemini";
      const rawBaseUrl = (vals.baseUrl ?? "").trim();
      const baseUrl = rawBaseUrl
        .replace(/\/+$/, "")
        .replace(/\/(?:chat\/completions|messages)$/i, "");
      const strippedEndpoint = baseUrl !== rawBaseUrl.replace(/\/+$/, "");
      const envKeyName = (vals.envKeyName ?? "").trim();
      const secret = (vals.secretValue ?? "").trim();
      const models = (vals.models ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (!/^[a-zA-Z0-9._-]+$/.test(id)) {
        modal.error = "Provider ID must match [a-zA-Z0-9._-]+";
        draw();
        return;
      }
      if (!/^https?:\/\/.+/.test(baseUrl)) {
        modal.error = "Base URL must start with http:// or https://";
        draw();
        return;
      }
      if (envKeyName && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(envKeyName)) {
        modal.error = "Env Var must match [A-Za-z_][A-Za-z0-9_]*";
        draw();
        return;
      }
      const effectiveEnvKey =
        envKeyName || (secret ? deriveCustomEnvKeyName(id) : "");
      if (secret && effectiveEnvKey) {
        upsertEnvVars(state.envPath, { [effectiveEnvKey]: secret });
        state.envValues = readEnvFile(state.envPath).values;
        resetAcpAdapterState();
      }
      if (modal.meta?.existingId && modal.meta.existingId !== id) {
        state.rawConfig = toggleCatalogProvider(
          state.rawConfig,
          modal.meta.existingId,
          false,
        );
      }
      state.rawConfig = upsertCustomProviderRaw(state.rawConfig, {
        id,
        type,
        baseUrl,
        ...(effectiveEnvKey ? { apiKeyEnvVar: effectiveEnvKey } : {}),
        models: models.length > 0 ? models : ["default-model"],
      });
      const updatedRows = buildProviderRows(state);
      const savedIdx = updatedRows.findIndex((r) => r.id === id);
      if (savedIdx >= 0) state.modelsIndex = savedIdx;
      state.modal = null;
      const fromDashboard = state.tab === "dashboard";
      if (fromDashboard) {
        saveConfigToDisk();
      }
      if (effectiveEnvKey && !secret && !hasEnvKey(effectiveEnvKey)) {
        openMaskedKeyModal(effectiveEnvKey, `Paste key for ${id}:`, {
          providerId: id,
        });
        return;
      }
      if (!fromDashboard) {
        setToast(
          "success",
          `Saved '${id}'${strippedEndpoint ? " (trimmed endpoint path from baseUrl)" : ""} (press [S] to save)`,
        );
      }
      draw();
      return;
    }

    if (modal.id === "wizard-api-form") {
      const idx = Number(modal.meta?.index ?? "-1");
      const type = ((vals.type ?? "openai").trim() || "openai") as
        | "openai"
        | "anthropic"
        | "gemini";
      const rawBaseUrl = (vals.baseUrl ?? "").trim();
      const baseUrl = rawBaseUrl
        .replace(/\/+$/, "")
        .replace(/\/(?:chat\/completions|messages)$/i, "");
      const strippedEndpoint = baseUrl !== rawBaseUrl.replace(/\/+$/, "");
      const envKeyName = (vals.envKeyName ?? "").trim();
      const secret = (vals.secretValue ?? "").trim();
      const rawModels = (vals.models ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);

      if (!/^https?:\/\/.+/.test(baseUrl)) {
        modal.error = "Base URL must start with http:// or https://";
        draw();
        return;
      }
      if (envKeyName && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(envKeyName)) {
        modal.error = "Env Var must match [A-Za-z_][A-Za-z0-9_]*";
        draw();
        return;
      }

      if (idx >= 0 && state.wizard.apiProviders[idx]) {
        const prov = state.wizard.apiProviders[idx];
        const effectiveEnvKey =
          envKeyName || (secret ? deriveCustomEnvKeyName(prov.id) : "");
        prov.type = type;
        prov.baseUrl = baseUrl;
        prov.envKeyName = effectiveEnvKey || undefined;
        prov.needsApiKey = Boolean(effectiveEnvKey);
        if (rawModels.length > 0) prov.models = rawModels;
        if (secret && effectiveEnvKey) {
          upsertEnvVars(state.envPath, { [effectiveEnvKey]: secret });
          state.envValues = readEnvFile(state.envPath).values;
          resetAcpAdapterState();
        }
        prov.enabled = true;
        state.wizard.dirty = true;
        state.modal = null;
        setToast(
          "success",
          `Updated provider '${prov.id}'${strippedEndpoint ? " (trimmed endpoint path from baseUrl)" : ""}`,
        );
        draw();
        return;
      }

      const id = (vals.id ?? "").trim();
      if (!/^[a-zA-Z0-9._-]+$/.test(id)) {
        modal.error = "Provider ID must match [a-zA-Z0-9._-]+";
        draw();
        return;
      }
      if (state.wizard.apiProviders.some((p) => p.id === id)) {
        modal.error = `Provider '${id}' already exists`;
        draw();
        return;
      }
      const effectiveEnvKey =
        envKeyName || (secret ? deriveCustomEnvKeyName(id) : "");
      if (secret && effectiveEnvKey) {
        upsertEnvVars(state.envPath, { [effectiveEnvKey]: secret });
        state.envValues = readEnvFile(state.envPath).values;
        resetAcpAdapterState();
      }
      const models = rawModels.length > 0 ? rawModels : ["default-model"];
      state.wizard.apiProviders.push({
        id,
        label: `Custom (${id})`,
        type,
        enabled: true,
        baseUrl,
        ...(effectiveEnvKey ? { envKeyName: effectiveEnvKey } : {}),
        needsApiKey: Boolean(effectiveEnvKey),
        models,
        liveModels: [],
        custom: true,
      });
      state.wizard.apiIdx = state.wizard.apiProviders.length;
      state.wizard.dirty = true;
      state.modal = null;
      if (effectiveEnvKey && !secret && !hasEnvKey(effectiveEnvKey)) {
        openMaskedKeyModal(effectiveEnvKey, `Paste key for ${id}:`, {
          providerId: id,
        });
        return;
      }
      setToast("success", `Added provider '${id}'`);
      draw();
      return;
    }

    if (modal.id === "wizard-clf-openai-form") {
      const baseUrl = (vals.baseUrl ?? "").trim();
      const modelId = (vals.modelId ?? "").trim();
      const envKey = (vals.envKey ?? "").trim();
      if (!/^https?:\/\/.+/.test(baseUrl)) {
        modal.error = "Base URL must start with http:// or https://";
        draw();
        return;
      }
      if (!modelId) {
        modal.error = "Model ID is required";
        draw();
        return;
      }
      state.wizard.classifierKind = "openai-compat";
      state.wizard.classifierBaseUrl = baseUrl;
      state.wizard.classifierModelId = modelId;
      state.wizard.classifierEnvKey = envKey || undefined;
      state.wizard.classifierProviderId = undefined;
      state.wizard.dirty = true;
      state.modal = null;
      if (envKey && !hasEnvKey(envKey)) {
        openMaskedKeyModal(envKey, "Classifier API key:");
        return;
      }
      setToast("success", `Classifier set to ${modelId}`);
      draw();
      return;
    }

    if (modal.id === "wizard-server-form") {
      const host = (vals.host ?? "127.0.0.1").trim() || "127.0.0.1";
      const port = Number((vals.port ?? "4000").trim());
      const authToken = (vals.authToken ?? "").trim();
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        modal.error = "Port must be an integer 1..65535";
        draw();
        return;
      }
      state.wizard.host = host;
      state.wizard.port = port;
      state.wizard.authToken = authToken;
      state.wizard.dirty = true;
      state.modal = null;
      setToast("success", `Server target: http://${host}:${port}`);
      draw();
      return;
    }

    state.modal = null;
    draw();
  };

  const handleModalSubmit = async (
    modal: Extract<TuiModal, { kind: "input" | "select" | "checklist" }>,
    chosenValue?: string,
  ) => {
    state.modal = null;

    if (modal.kind === "checklist" && modal.id === "benchmark-model-compare-select") {
      const checked = modal.items.filter((i) => i.checked).map((i) => i.value);
      pausedChecklistModal = null;
      if (checked.length === 0) {
        setToast("warn", "Select at least 1 model for head-to-head benchmark.");
        state.modal = modal;
        draw();
        return;
      }
      state.benchmarkSettings = {
        ...state.benchmarkSettings,
        mode: "model-compare",
        compareModels: checked,
      };
      startBenchmarkJob(state.benchmarkSettings);
      return;
    }

    if (modal.kind === "checklist" && modal.id === "wizard-model-checklist") {
      const checked = modal.items.filter((i) => i.checked).map((i) => i.value);
      const kind = modal.meta?.kind;
      const idx = Number(modal.meta?.index ?? "-1");
      if (kind === "acp") {
        const agent = state.wizard.acpAgents[idx];
        if (agent) {
          agent.models = checked.length > 0 ? checked : agent.models;
          agent.enabled = true;
          state.wizard.dirty = true;
          setToast("success", `Selected ${agent.models.length} model(s) for ${agent.id}`);
        }
      } else if (kind === "api") {
        const prov = state.wizard.apiProviders[idx];
        if (prov) {
          prov.models = checked.length > 0 ? checked : prov.models;
          prov.enabled = true;
          state.wizard.dirty = true;
          setToast("success", `Selected ${prov.models.length} model(s) for ${prov.id}`);
        }
      }
      pausedChecklistModal = null;
      draw();
      return;
    }

    if (modal.id === "checklist-add-custom") {
      const customId = (chosenValue ?? "").trim();
      const targetChecklist = pausedChecklistModal;
      pausedChecklistModal = null;
      if (targetChecklist) {
        if (customId) {
          let entryValue = customId;
          if (targetChecklist.id === "benchmark-model-compare-select") {
            const parsed = parseCandidateKey(customId);
            if (!parsed) {
              setToast("error", "Invalid format. Expected provider/model[@LEVEL]");
              state.modal = targetChecklist;
              draw();
              return;
            }
            entryValue = formatCandidateKey(parsed);
          }
          if (!targetChecklist.items.some((i) => i.value === entryValue)) {
            targetChecklist.items.push({
              label: entryValue,
              hint: "custom",
              value: entryValue,
              checked: true,
            });
            targetChecklist.selectedIndex = targetChecklist.items.length - 1;
          }
        }
        state.modal = targetChecklist;
      }
      draw();
      return;
    }

    if (modal.id === "wizard-acp-add-preset" && chosenValue) {
      if (chosenValue === "__blank__") {
        openWizardAcpForm();
        return;
      }
      const existingIdx = state.wizard.acpAgents.findIndex(
        (a) => a.id === chosenValue || a.templateId === chosenValue,
      );
      if (existingIdx >= 0) {
        openWizardAcpForm(existingIdx);
        return;
      }
      const prefill = buildAcpAgentFromExtraPreset(chosenValue);
      openWizardAcpForm(undefined, prefill ?? undefined);
      return;
    }

    if (modal.id === "quit-confirm") {
      if (chosenValue === "discard-quit") {
        running = false;
        return;
      }
      if (chosenValue === "save-quit") {
        if (state.tab === "setup") {
          await applyWizardDraftToDisk("none", true);
        } else {
          saveConfigToDisk();
        }
        running = false;
        return;
      }
      draw();
      return;
    }

    if (modal.id === "wizard-test-route-prompt") {
      const promptText = (chosenValue ?? "").trim();
      if (!promptText) {
        draw();
        return;
      }
      await runAsyncAction("Evaluating draft routing decision...", async () => {
        const { config } = buildConfigFromWizardDraft(state.wizard, state.envValues);
        const engine = new DecisionEngine(config);
        const req = parseOpenAIRequest({
          model: state.wizard.defaultProfile || "auto",
          messages: [{ role: "user", content: promptText }],
        });
        const plan = await engine.decide(req);
        const d = plan.decision;
        state.modal = {
          kind: "info",
          id: "test-route-result",
          title: "Draft Test Route Result",
          lines: [
            `Tier:        ${d.tier}${d.specialist ? `:${d.specialist}` : ""}`,
            `Model:       ${d.selectedProvider}/${d.selectedModel}${d.thinkingLevel ? `@${d.thinkingLevel}` : ""}`,
            `Profile:     ${d.profile}`,
            `Source:      ${d.source}`,
            `Risk Score:  ${d.riskScore ?? "-"}`,
            `Decision Ms: ${d.decisionMs.toFixed(1)} ms`,
            `Reason:      ${d.reason}`,
          ],
          scroll: 0,
          exportSlug: "draft-test-route",
          exportData: {
            prompt: promptText,
            decision: d,
            candidates: plan.candidates,
            features: plan.features,
          },
        };
      });
      return;
    }

    if (modal.id === "wizard-tier-select" && modal.meta?.slotIdx && chosenValue) {
      const slotIdx = Number(modal.meta.slotIdx);
      const mode = modal.meta.mode === "append" ? "append" : "primary";
      if (chosenValue === "__custom__") {
        state.modal = {
          kind: "input",
          id: "wizard-tier-custom",
          title: "Custom Tier Candidate",
          subtitle: "Format: provider/model or provider/model@HIGH",
          value: "",
          meta: { slotIdx: String(slotIdx), mode },
        };
        draw();
        return;
      }
      const parsed = parseCandidateKey(chosenValue);
      if (parsed) {
        if (!parsed.thinkingLevel && doesCandidateSupportThinking(state.wizard, parsed.provider)) {
          const defaultLevels: ThinkingLevel[] = ["LOW", "LOW", "HIGH", "HIGH"];
          parsed.thinkingLevel = defaultLevels[slotIdx] ?? "LOW";
        }
        const cur = getWizardTierSlotList(slotIdx);
        const key = `${parsed.provider}/${parsed.model}/${parsed.thinkingLevel ?? ""}`;
        const next =
          mode === "append"
            ? [
                ...cur.filter((c) => `${c.provider}/${c.model}/${c.thinkingLevel ?? ""}` !== key),
                parsed,
              ]
            : [parsed, ...cur.slice(1)];
        setWizardTierSlotList(slotIdx, next);
        if (slotIdx === 3) state.wizard.codingSpecialistEnabled = true;
        setToast("success", `Updated ${formatCandidateKey(parsed)}`);
      }
      draw();
      return;
    }

    if (modal.id === "wizard-tier-custom" && modal.meta?.slotIdx && chosenValue) {
      const slotIdx = Number(modal.meta.slotIdx);
      const mode = modal.meta.mode === "append" ? "append" : "primary";
      const parsed = parseCandidateKey(chosenValue);
      if (!parsed) {
        setToast("error", "Invalid format. Expected provider/model[@LEVEL]");
        draw();
        return;
      }
      const acpMatch = state.wizard.acpAgents.find((a) => a.id === parsed.provider);
      const apiMatch = state.wizard.apiProviders.find((p) => p.id === parsed.provider);
      if (!acpMatch && !apiMatch) {
        setToast(
          "error",
          `Unknown provider '${parsed.provider}' — add it in Step 2 first`,
        );
        draw();
        return;
      }
      let autoNote = "";
      if (acpMatch) {
        if (!acpMatch.enabled) {
          acpMatch.enabled = true;
          autoNote = ` (enabled ACP '${acpMatch.id}')`;
        }
        if (!acpMatch.models.includes(parsed.model)) {
          acpMatch.models.push(parsed.model);
        }
        if (state.wizard.sourceMode === "api") {
          state.wizard.sourceMode = "hybrid";
        }
      } else if (apiMatch) {
        if (!apiMatch.enabled) {
          apiMatch.enabled = true;
          autoNote = ` (enabled provider '${apiMatch.id}')`;
        }
        if (!apiMatch.models.includes(parsed.model)) {
          apiMatch.models.push(parsed.model);
        }
        if (state.wizard.sourceMode === "acp") {
          state.wizard.sourceMode = "hybrid";
        }
      }
      const cur = getWizardTierSlotList(slotIdx);
      const next = mode === "append" ? [...cur, parsed] : [parsed, ...cur.slice(1)];
      setWizardTierSlotList(slotIdx, next);
      if (slotIdx === 3) state.wizard.codingSpecialistEnabled = true;
      setToast("success", `Updated ${formatCandidateKey(parsed)}${autoNote}`);
      draw();
      return;
    }

    if (modal.id === "wizard-clf-model-select" && chosenValue) {
      if (chosenValue === "__form__") {
        openWizardOpenAiClassifierForm();
        return;
      }
      if (chosenValue.startsWith("{")) {
        try {
          const spec = JSON.parse(chosenValue) as {
            kind: WizardClassifierKind;
            providerId: string;
            modelId: string;
            baseUrl: string;
            envKey: string;
          };
          state.wizard.classifierKind = "openai-compat";
          state.wizard.classifierProviderId = spec.providerId;
          state.wizard.classifierModelId = spec.modelId;
          state.wizard.classifierBaseUrl = spec.baseUrl;
          state.wizard.classifierEnvKey = spec.envKey || undefined;
          state.wizard.dirty = true;
          setToast("success", `Classifier: ${spec.providerId}/${spec.modelId}`);
        } catch {
          // ignore malformed selection
        }
        draw();
        return;
      }
      const sep = chosenValue.indexOf("|");
      if (sep > 0) {
        const kind = chosenValue.slice(0, sep) as WizardClassifierKind;
        const modelId = chosenValue.slice(sep + 1);
        state.wizard.classifierKind = kind;
        state.wizard.classifierModelId = modelId;
        state.wizard.dirty = true;
        setToast("success", `Classifier model: ${modelId}`);
      }
      draw();
      return;
    }

    if (modal.id === "wizard-clf-key-rescue" && chosenValue) {
      if (chosenValue === "set-key" && modal.meta?.envKey) {
        openMaskedKeyModal(modal.meta.envKey, "Set", { resumeAction: "advance-review" });
        return;
      }
      if (chosenValue === "heuristic") {
        state.wizard.classifierKind = "heuristic";
        state.wizard.dirty = true;
        state.wizard.step = "review";
        setToast("info", "Switched classifier to Heuristic-Only (<1ms).");
        draw();
        return;
      }
      if (chosenValue === "continue") {
        state.wizard.step = "review";
        draw();
        return;
      }
    }

    if (modal.id === "wizard-fix-missing-keys" && chosenValue) {
      if (chosenValue.startsWith("key:")) {
        openMaskedKeyModal(chosenValue.slice(4), "Set");
        return;
      }
      if (chosenValue.startsWith("proceed:")) {
        const after = chosenValue.slice("proceed:".length) as "none" | "start" | "calibrate";
        await applyWizardDraftToDisk(after, true);
        return;
      }
    }

    if (modal.id === "wizard-jump-step" && chosenValue) {
      const steps = getWizardStepsForSource(state.wizard.sourceMode);
      if (chosenValue === "tiers") {
        autoPopulateTiersFromDraft(state.wizard, false);
      }
      if (steps.includes(chosenValue as SetupWizardState["step"])) {
        state.wizard.step = chosenValue as SetupWizardState["step"];
      }
      draw();
      return;
    }

    if (modal.id === "wizard-pick-key" && chosenValue) {
      openMaskedKeyModal(chosenValue, "Set");
      return;
    }

    if (modal.id === "test-route-prompt") {
      const promptText = (chosenValue ?? "").trim();
      if (!promptText) return;
      await runAsyncAction("Evaluating routing decision...", async () => {
        const cfg = validateRawConfig(state.rawConfig, buildEffectiveEnv(state));
        const engine = new DecisionEngine(cfg);
        const req = parseOpenAIRequest({
          model: state.activeProfileName || "auto",
          messages: [{ role: "user", content: promptText }],
        });
        const plan = await engine.decide(req);
        const d = plan.decision;
        state.modal = {
          kind: "info",
          id: "test-route-result",
          title: "Test Route Result",
          lines: [
            `Tier:        ${d.tier}${d.specialist ? `:${d.specialist}` : ""}`,
            `Model:       ${d.selectedProvider}/${d.selectedModel}${d.thinkingLevel ? `@${d.thinkingLevel}` : ""}`,
            `Profile:     ${d.profile}`,
            `Source:      ${d.source}`,
            `Risk Score:  ${d.riskScore ?? "-"}`,
            `Decision Ms: ${d.decisionMs.toFixed(1)} ms`,
            `Reason:      ${d.reason}`,
          ],
          scroll: 0,
          exportSlug: "test-route",
          exportData: {
            prompt: promptText,
            decision: d,
            candidates: plan.candidates,
            features: plan.features,
          },
        };
      });
      return;
    }

    if (modal.id === "env-key-add-name") {
      const name = (chosenValue ?? "").trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        setToast("error", "Invalid env var name (use A-Z, 0-9, _)");
        draw();
        return;
      }
      openMaskedKeyModal(name, "Set");
      return;
    }

    if (modal.id === "env-key-edit" && modal.meta?.key) {
      const envKey = modal.meta.key;
      const trimmed = (chosenValue ?? "").trim();
      if (modal.meta.keepIfEmpty === "true" && !trimmed) {
        setToast("info", `Kept existing ${envKey}`);
      } else {
        upsertEnvVars(state.envPath, { [envKey]: trimmed });
        state.envValues = readEnvFile(state.envPath).values;
        resetAcpAdapterState();
        setToast(
          "success",
          trimmed
            ? `Saved ${envKey} to ${path.basename(state.envPath)}`
            : `Cleared ${envKey}`,
        );
      }
      const rowsAfter = buildEnvKeyRows(state);
      const savedKeyIdx = rowsAfter.findIndex((r) => r.key === envKey);
      if (savedKeyIdx >= 0) state.keysIndex = savedKeyIdx;
      const keyIsNowSet = hasEnvKey(envKey);
      if (keyIsNowSet) {
        for (const prov of state.wizard.apiProviders) {
          if (
            prov.envKeyName === envKey ||
            (prov.id === "gemini" && envKey.startsWith("GEMINI_API_KEY"))
          ) {
            prov.enabled = true;
            state.wizard.dirty = true;
          }
        }
        if (modal.meta.resumeAction === "advance-review") {
          state.wizard.step = "review";
        }
      }
      await refreshDiscovery(false);
      draw();
      return;
    }

    if (modal.id === "setting-input" && modal.meta?.settingId) {
      const sid = modal.meta.settingId;
      const val = chosenValue ?? "";
      try {
        if (sid === "server.host") {
          state.rawConfig = updateServerSettings(state.rawConfig, { host: val });
        } else if (sid === "server.port") {
          state.rawConfig = updateServerSettings(state.rawConfig, { port: Number(val) });
        } else if (sid === "server.authToken") {
          state.rawConfig = updateServerSettings(state.rawConfig, { authToken: val });
        } else if (sid === "server.dbPath") {
          state.rawConfig = updateServerSettings(state.rawConfig, { dbPath: val });
        } else if (sid === "dm.timeoutMs") {
          state.rawConfig = updateClassifierSettings(state.rawConfig, {
            timeoutMs: Number(val),
          });
        } else if (sid === "profile.highRiskThreshold") {
          const n = Number(val);
          if (!Number.isFinite(n) || n < 0 || n > 1) throw new Error("Must be 0..1");
          state.rawConfig = updateProfileSettings(
            state.rawConfig,
            state.activeProfileName,
            { highRiskThreshold: n },
          );
        } else if (sid === "profile.frontierRiskThreshold") {
          const n = Number(val);
          if (!Number.isFinite(n) || n < 0 || n > 1) throw new Error("Must be 0..1");
          state.rawConfig = updateProfileSettings(
            state.rawConfig,
            state.activeProfileName,
            { frontierRiskThreshold: n },
          );
        } else if (sid === "cb.failureThreshold") {
          state.rawConfig = updateCircuitBreakerSettings(state.rawConfig, {
            failureThreshold: Number(val),
          });
        } else if (sid === "cb.cooldownSec") {
          state.rawConfig = updateCircuitBreakerSettings(state.rawConfig, {
            cooldownSec: Number(val),
          });
        } else if (sid === "intercept.add") {
          const eq = val.indexOf("=");
          const arrow = val.indexOf("->");
          let pattern = val.trim();
          let profile = "auto:coding";
          if (arrow > 0) {
            pattern = val.slice(0, arrow).trim();
            profile = val.slice(arrow + 2).trim();
          } else if (eq > 0) {
            pattern = val.slice(0, eq).trim();
            profile = val.slice(eq + 1).trim();
          }
          if (pattern && profile) {
            const cur = asArr(state.rawConfig.intercepts).map((r) => {
              const o = asObj(r);
              return { pattern: String(o.pattern ?? ""), profile: String(o.profile ?? "auto") };
            });
            cur.push({ pattern, profile });
            state.rawConfig = setInterceptRules(state.rawConfig, cur);
          }
        }
        setToast("info", "Updated in memory (press [S] to save)");
      } catch (err) {
        setToast("error", err instanceof Error ? err.message : String(err));
      }
      draw();
      return;
    }

    if (modal.id === "setting-select" && modal.meta?.settingId && chosenValue) {
      const sid = modal.meta.settingId;
      if (sid === "dm.mode") {
        if (chosenValue === "custom-api") {
          openSettingsCustomClassifierForm();
          return;
        }
        state.rawConfig = updateClassifierSettings(state.rawConfig, {
          mode: chosenValue as ClassifierSetupMode,
        });
      } else if (sid === "profile.active") {
        state.activeProfileName = chosenValue;
      } else if (sid === "profile.defaultTier") {
        state.rawConfig = updateProfileSettings(
          state.rawConfig,
          state.activeProfileName,
          { defaultTier: chosenValue as ProfileConfig["defaultTier"] },
        );
      } else if (sid === "profile.maxTier") {
        state.rawConfig = updateProfileSettings(
          state.rawConfig,
          state.activeProfileName,
          { maxTier: chosenValue as ProfileConfig["maxTier"] },
        );
      }
      draw();
      return;
    }

    if (modal.id === "tier-candidate-select" && modal.meta?.tierKey && chosenValue) {
      const tierKey = modal.meta.tierKey as TierKey;
      const mode = modal.meta.mode ?? "primary";
      if (chosenValue === "__custom__") {
        state.modal = {
          kind: "input",
          id: "tier-candidate-custom",
          title: `Custom Candidate for ${tierKey}`,
          subtitle: "Format: provider/model or provider/model@HIGH",
          value: "gemini/gemini-3.5-flash-lite",
          meta: { tierKey, mode },
        };
        draw();
        return;
      }
      const parsed = parseCandidateKey(chosenValue);
      if (parsed) {
        const cur = getTierCandidateList(state.rawConfig, tierKey);
        const next =
          mode === "append"
            ? [...cur, parsed]
            : [parsed, ...cur.slice(1)];
        state.rawConfig = updateTierCandidates(state.rawConfig, tierKey, next);
        setToast("info", `Updated ${tierKey} (press [S] to save)`);
      }
      draw();
      return;
    }

    if (modal.id === "tier-candidate-custom" && modal.meta?.tierKey && chosenValue) {
      const tierKey = modal.meta.tierKey as TierKey;
      const mode = modal.meta.mode ?? "primary";
      const parsed = parseCandidateKey(chosenValue);
      if (!parsed) {
        setToast("error", "Invalid format. Expected provider/model[@LEVEL]");
        draw();
        return;
      }
      const cur = getTierCandidateList(state.rawConfig, tierKey);
      const next = mode === "append" ? [...cur, parsed] : [parsed, ...cur.slice(1)];
      state.rawConfig = updateTierCandidates(state.rawConfig, tierKey, next);
      setToast("info", `Updated ${tierKey} (press [S] to save)`);
      draw();
    }

    if (modal.id === "models-test-select" && chosenValue) {
      const title = modal.meta?.title ?? "Model Test";
      let candidates: CandidateRef[] = [];
      try {
        candidates = JSON.parse(modal.meta?.candidatesJson ?? "[]") as CandidateRef[];
      } catch {
        candidates = [];
      }
      const selected =
        chosenValue === "__all__"
          ? candidates
          : candidates.filter((c) => formatCandidateKey(c) === chosenValue);
      await runModelTests(title, selected);
    }
  };

  const handleKey = async (key: NormalizedKey) => {
    if (key.name === "ctrl-c") {
      running = false;
      return;
    }
    if (modalLock) return;

    // 1. Active modal handles keys exclusively
    if (state.modal) {
      const modal = state.modal;
      if (modal.kind === "input") {
        if (key.name === "escape") {
          state.modal = null;
          if (modal.id === "checklist-add-custom" && pausedChecklistModal) {
            state.modal = pausedChecklistModal;
            pausedChecklistModal = null;
          }
          draw();
          return;
        }
        if (key.name === "enter") {
          await handleModalSubmit(modal, modal.value);
          return;
        }
        if (key.name === "ctrl-u") {
          modal.value = "";
          draw();
          return;
        }
        if (key.name === "ctrl-w") {
          modal.value = modal.value.replace(/\S+\s*$/, "");
          draw();
          return;
        }
        if (key.name === "backspace") {
          modal.value = modal.value.slice(0, -1);
          draw();
          return;
        }
        if ((key.name === "char" || key.name === "space") && key.char) {
          modal.value += key.char;
          draw();
        }
        return;
      }

      if (modal.kind === "form") {
        const totalRows = modal.fields.length + 1;
        if (key.name === "escape") {
          state.modal = null;
          draw();
          return;
        }
        if (key.name === "up" || key.name === "shift-tab") {
          modal.focusIndex = (modal.focusIndex - 1 + totalRows) % totalRows;
          draw();
          return;
        }
        if (key.name === "down" || key.name === "tab") {
          modal.focusIndex = (modal.focusIndex + 1) % totalRows;
          draw();
          return;
        }

        if (modal.focusIndex === modal.fields.length) {
          if (key.name === "left" || key.name === "right") {
            modal.buttonIndex = modal.buttonIndex === 0 ? 1 : 0;
            draw();
            return;
          }
          if (key.name === "enter" || key.name === "space") {
            if (modal.buttonIndex === 0) {
              await submitFormModal(modal);
            } else {
              state.modal = null;
              draw();
            }
            return;
          }
          return;
        }

        const f = modal.fields[modal.focusIndex];
        if (!f) return;

        if (f.kind === "enum" && f.options && f.options.length > 0) {
          if (key.name === "left" || key.name === "right" || key.name === "space") {
            const cur = Math.max(0, f.options.indexOf(f.value));
            const delta = key.name === "left" ? -1 : 1;
            f.value = f.options[(cur + delta + f.options.length) % f.options.length];
            modal.error = undefined;
            draw();
            return;
          }
          if (key.name === "enter") {
            if (modal.focusIndex < modal.fields.length - 1) {
              modal.focusIndex += 1;
              draw();
            } else {
              await submitFormModal(modal);
            }
            return;
          }
          return;
        }

        if (key.name === "enter") {
          if (modal.focusIndex < modal.fields.length - 1) {
            modal.focusIndex += 1;
            draw();
          } else {
            await submitFormModal(modal);
          }
          return;
        }
        if (key.name === "ctrl-u") {
          f.value = "";
          modal.error = undefined;
          draw();
          return;
        }
        if (key.name === "ctrl-w") {
          f.value = f.value.replace(/\S+\s*$/, "");
          modal.error = undefined;
          draw();
          return;
        }
        if (key.name === "backspace") {
          f.value = f.value.slice(0, -1);
          modal.error = undefined;
          draw();
          return;
        }
        if ((key.name === "char" || key.name === "space") && key.char) {
          f.value += key.char;
          modal.error = undefined;
          draw();
        }
        return;
      }

      if (modal.kind === "checklist") {
        if (key.name === "escape") {
          state.modal = null;
          pausedChecklistModal = null;
          draw();
          return;
        }
        if (modal.items.length > 0) {
          if (key.name === "up" || key.char === "k") {
            modal.selectedIndex =
              (modal.selectedIndex - 1 + modal.items.length) % modal.items.length;
            draw();
            return;
          }
          if (key.name === "down" || key.char === "j") {
            modal.selectedIndex = (modal.selectedIndex + 1) % modal.items.length;
            draw();
            return;
          }
          if (key.name === "space") {
            const it = modal.items[modal.selectedIndex];
            if (it) it.checked = !it.checked;
            draw();
            return;
          }
        }
        if (key.char === "a" && modal.allowAddCustom) {
          pausedChecklistModal = modal;
          state.modal = {
            kind: "input",
            id: "checklist-add-custom",
            title:
              modal.id === "benchmark-model-compare-select"
                ? "Add Candidate Model"
                : "Add Custom Model ID",
            subtitle:
              modal.id === "benchmark-model-compare-select"
                ? "Format: provider/model or provider/model@HIGH"
                : "Enter exact model identifier to include:",
            value: "",
          };
          draw();
          return;
        }
        if (key.name === "enter") {
          await handleModalSubmit(modal);
        }
        return;
      }

      if (modal.kind === "select") {
        if (key.name === "escape") {
          state.modal = null;
          draw();
          return;
        }
        if (modal.options.length > 0) {
          if (key.name === "up" || key.char === "k") {
            modal.selectedIndex =
              (modal.selectedIndex - 1 + modal.options.length) % modal.options.length;
            draw();
            return;
          }
          if (key.name === "down" || key.char === "j") {
            modal.selectedIndex = (modal.selectedIndex + 1) % modal.options.length;
            draw();
            return;
          }
          if (key.name === "enter") {
            const picked = modal.options[modal.selectedIndex];
            await handleModalSubmit(modal, picked?.value);
          }
        }
        return;
      }

      if (modal.kind === "info") {
        if (modal.id === "job-progress" && key.char === "K") {
          cancelRunningJob();
          return;
        }
        if (key.char === "e" && modal.id !== "help-overlay") {
          try {
            const baseDir = path.dirname(state.configPath);
            const res = exportReportToFiles({
              baseDir,
              slug: modal.exportSlug ?? modal.id,
              title: modal.title,
              lines: modal.lines,
              markdown: modal.exportMarkdown,
              jsonData: modal.exportData,
              csvData: modal.exportCsv,
            });
            const relMd = path.relative(baseDir, res.markdownPath);
            const extras = [
              res.jsonPath ? ".json" : "",
              res.csvPath ? ".csv" : "",
            ].filter(Boolean);
            setToast(
              "success",
              `Exported ${relMd}${extras.length > 0 ? ` (+ ${extras.join(", ")})` : ""}`,
            );
          } catch (err) {
            setToast(
              "error",
              `Export failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
          draw();
          return;
        }
        if (
          key.name === "escape" ||
          key.name === "enter" ||
          key.char === "q" ||
          (modal.id === "help-overlay" && key.char === "?")
        ) {
          state.modal = null;
          draw();
          return;
        }
        const { cols, rows } = screen.getSize();
        const safeCols = Math.max(60, cols);
        const safeRows = Math.max(18, rows);
        const cap = Math.max(5, safeRows - 9);
        const maxScroll = Math.max(
          0,
          getWrappedInfoModalLines(modal.lines, safeCols).length - cap,
        );
        const curScroll = Math.max(0, Math.min(modal.scroll ?? 0, maxScroll));
        const pageStep = Math.max(1, cap - 2);
        if (key.name === "up" || key.char === "k") {
          modal.scroll = Math.max(0, curScroll - 1);
          draw();
          return;
        }
        if (key.name === "down" || key.char === "j") {
          modal.scroll = Math.min(maxScroll, curScroll + 1);
          draw();
          return;
        }
        if (key.name === "pageup") {
          modal.scroll = Math.max(0, curScroll - pageStep);
          draw();
          return;
        }
        if (key.name === "pagedown") {
          modal.scroll = Math.min(maxScroll, curScroll + pageStep);
          draw();
          return;
        }
        if (key.name === "home") {
          modal.scroll = 0;
          draw();
          return;
        }
        if (key.name === "end") {
          modal.scroll = maxScroll;
          draw();
        }
        return;
      }
    }

    // 2. Global shortcuts (Esc NEVER quits!)
    if (key.char === "K" && state.backgroundJob?.status === "running") {
      cancelRunningJob();
      return;
    }
    if (key.char === "?") {
      openHelpModal();
      return;
    }
    if (
      key.char === "v" &&
      state.tab !== "setup" &&
      state.tab !== "logs" &&
      (state.tab === "dashboard" || state.backgroundJob)
    ) {
      openJobModal();
      return;
    }
    if (key.char === "q") {
      if (isDirty(state) || state.wizard.dirty) {
        state.modal = {
          kind: "select",
          id: "quit-confirm",
          title: "Unsaved Changes",
          subtitle: "You have unsaved edits in Setup or Settings.",
          options: [
            { label: "Save Config & Quit", value: "save-quit" },
            { label: "Discard Changes & Quit", value: "discard-quit" },
            { label: "Cancel (Stay in TUI)", value: "cancel" },
          ],
          selectedIndex: 0,
        };
        draw();
        return;
      }
      running = false;
      return;
    }
    if (!state.standaloneSetup) {
      if (key.name === "tab") {
        const idx = TUI_TABS.findIndex((t) => t.id === state.tab);
        state.tab = TUI_TABS[(idx + 1) % TUI_TABS.length].id;
        draw();
        return;
      }
      if (key.name === "shift-tab") {
        const idx = TUI_TABS.findIndex((t) => t.id === state.tab);
        state.tab = TUI_TABS[(idx - 1 + TUI_TABS.length) % TUI_TABS.length].id;
        draw();
        return;
      }
      if (key.char && key.char >= "1" && key.char <= "6") {
        state.tab = TUI_TABS[Number(key.char) - 1].id;
        draw();
        return;
      }
    }

    // 3. Per-tab navigation & actions
    if (state.tab === "dashboard") {
      const actions = getDashboardActions(state);
      if (key.name === "up" || key.char === "k") {
        state.dashboardIndex =
          (state.dashboardIndex - 1 + actions.length) % actions.length;
        draw();
        return;
      }
      if (key.name === "down" || key.char === "j") {
        state.dashboardIndex = (state.dashboardIndex + 1) % actions.length;
        draw();
        return;
      }
      if (key.char === "X" && state.backgroundJob && state.backgroundJob.status !== "running") {
        state.backgroundJob = null;
        setToast("info", "Cleared background job banner.");
        draw();
        return;
      }
      if (key.char === "S" && isDirty(state)) {
        saveConfigToDisk();
        draw();
        return;
      }
      if (key.name === "enter") {
        await triggerDashboardAction(actions[state.dashboardIndex].id);
        return;
      }
      const match = actions.find((a) => a.hotkey === key.char);
      if (match) {
        await triggerDashboardAction(match.id);
        return;
      }
      if (key.char === "f") {
        await refreshRuntimeData();
      }
      return;
    }

    if (state.tab === "setup") {
      const w = state.wizard;

      const runExpressQuickFill = () => {
        let detectedAcp = 0;
        for (const agent of w.acpAgents) {
          const avail = agent.usesProfiles
            ? (agent.foundProfiles?.length ?? 0) > 0
            : agent.availability === "bin";
          if (avail) {
            agent.enabled = true;
            detectedAcp++;
          } else {
            agent.enabled = false;
          }
        }
        let detectedApi = 0;
        for (const prov of w.apiProviders) {
          const ready = prov.needsApiKey
            ? hasEnvKey(prov.envKeyName)
            : prov.liveModels.length > 0;
          if (ready) {
            prov.enabled = true;
            detectedApi++;
          } else {
            prov.enabled = false;
          }
        }

        if (detectedAcp === 0 && detectedApi === 0) {
          setToast("warn", "Nothing auto-detected yet — enable an ACP agent or set an API key.");
          w.step = w.acpAgents.some((a) => a.availability === "npx") ? "acp" : "api";
          w.sourceMode = w.step === "acp" ? "hybrid" : "api";
          draw();
          return;
        }

        w.sourceMode =
          detectedAcp > 0 && detectedApi > 0
            ? "hybrid"
            : detectedAcp > 0
              ? "acp"
              : "api";

        if (hasEnvKey("GEMINI_API_KEY")) {
          w.classifierKind = "gemini-decisions";
        } else {
          const ollamaProv = w.apiProviders.find(
            (p) => p.id === "ollama" && p.liveModels.length > 0,
          );
          if (ollamaProv) {
            w.classifierKind = "openai-compat";
            w.classifierProviderId = "ollama";
            w.classifierBaseUrl = ollamaProv.baseUrl;
            w.classifierModelId = ollamaProv.liveModels[0];
            w.classifierEnvKey = undefined;
          } else if (hasEnvKey("ANTHROPIC_API_KEY")) {
            w.classifierKind = "anthropic";
            w.classifierModelId = "claude-haiku-4-5";
          } else {
            w.classifierKind = "heuristic";
          }
        }

        autoPopulateTiersFromDraft(w, true);
        w.step = "review";
        w.dirty = true;
        setToast("success", "Express Quick-Fill complete. Review & apply below.");
        draw();
      };

      if (key.name === "escape" || key.char === "b") {
        goWizardBack();
        return;
      }
      if (key.char === "n") {
        if (w.step === "source") {
          if (w.sourceIdx === 3) {
            runExpressQuickFill();
            return;
          }
          const modes: WizardSourceMode[] = ["hybrid", "acp", "api"];
          w.sourceMode = modes[w.sourceIdx] ?? w.sourceMode;
          w.dirty = true;
        }
        goWizardNext();
        return;
      }

      if (w.step === "source") {
        if (key.name === "up" || key.char === "k") {
          w.sourceIdx = (w.sourceIdx - 1 + 4) % 4;
          draw();
          return;
        }
        if (key.name === "down" || key.char === "j") {
          w.sourceIdx = (w.sourceIdx + 1) % 4;
          draw();
          return;
        }
        if (key.char === "f") {
          await runAsyncAction("Scanning ACP CLIs, keys & local servers...", async () => {
            await refreshDiscovery(true);
            setToast("success", "Environment re-scan complete.");
          });
          return;
        }
        if (key.name === "space" && w.sourceIdx < 3) {
          const modes: WizardSourceMode[] = ["hybrid", "acp", "api"];
          w.sourceMode = modes[w.sourceIdx];
          w.dirty = true;
          draw();
          return;
        }
        if (key.name === "enter") {
          if (w.sourceIdx < 3) {
            const modes: WizardSourceMode[] = ["hybrid", "acp", "api"];
            w.sourceMode = modes[w.sourceIdx];
            w.dirty = true;
            goWizardNext();
            return;
          }
          runExpressQuickFill();
        }
        return;
      }

      if (w.step === "acp") {
        const nRows = w.acpAgents.length + 1;
        if (key.name === "up" || key.char === "k") {
          w.acpIdx = (w.acpIdx - 1 + nRows) % nRows;
          draw();
          return;
        }
        if (key.name === "down" || key.char === "j") {
          w.acpIdx = (w.acpIdx + 1) % nRows;
          draw();
          return;
        }
        if (key.char === "f") {
          await runAsyncAction("Re-scanning ACP binaries...", async () => {
            await refreshDiscovery(true);
            setToast("success", "ACP availability refreshed.");
          });
          return;
        }
        if (key.char === "a") {
          openWizardAcpAddPicker();
          return;
        }
        if (w.acpIdx === 0) {
          if (key.name === "enter" || key.name === "space" || key.char === "e") {
            openWizardAcpAddPicker();
          } else if (key.char === "p" || key.char === "v" || key.char === "m") {
            setToast("info", "Press Enter to add a custom ACP agent, or ↓ to select an agent.");
            draw();
          }
          return;
        }
        const agentIdx = w.acpIdx - 1;
        const agent = w.acpAgents[agentIdx];
        if (!agent) return;

        if (key.name === "space") {
          agent.enabled = !agent.enabled;
          w.dirty = true;
          draw();
          return;
        }
        if (key.name === "enter" || key.char === "e") {
          openWizardAcpForm(agentIdx);
          return;
        }
        if (key.char === "v") {
          openWizardAcpEnvForm(agentIdx);
          return;
        }
        if (key.char === "m") {
          openWizardModelChecklist("acp", agentIdx);
          return;
        }
        if (key.char === "x" || key.name === "delete") {
          if (agent.custom) {
            w.acpAgents.splice(agentIdx, 1);
            w.acpIdx = Math.max(0, Math.min(w.acpIdx, w.acpAgents.length));
            w.dirty = true;
            setToast("info", `Removed custom ACP agent '${agent.id}'`);
          } else {
            agent.enabled = false;
            w.dirty = true;
            setToast("info", `Disabled '${agent.id}'`);
          }
          draw();
          return;
        }
        if (key.char === "p") {
          await runAsyncAction(
            `Probing ACP agent '${agent.id}'...`,
            async (signal, setBusy) => {
              const useProfile =
                agent.profiles.length > 0 &&
                !agent.custom &&
                (Boolean(agent.usesProfiles) || agent.command === "agy");
              const resolved = useProfile
                ? resolveAcpBinary(agent.profiles[0])
                : undefined;
              const res = await probeAcpAgentModels({
                command: resolved ? resolved.command : agent.command,
                args: agent.args,
                ...(resolved ? { env: resolved.env } : {}),
                extraEnv: agent.env,
                cwd: agent.cwd,
                signal,
                onProgress: (stage) => setBusy(`Probing '${agent.id}' (${stage})...`),
              });
              if (res.cancelled) {
                agent.probeNote = "Probe cancelled ([m] / [Enter] set models manually)";
                setToast("info", `Cancelled probe for '${agent.id}'`);
              } else if (res.ok && res.models.length > 0) {
                const isQwenPaw =
                  /qwenpaw|copaw/i.test(res.agentInfo?.name ?? "") ||
                  /qwenpaw|copaw/i.test(agent.command) ||
                  agent.id === "noc-cowork" ||
                  agent.id === "gdeclaw" ||
                  agent.id === "csio-codev" ||
                  agent.id === "qwenpaw";
                const filtered = filterDiscoveredAcpModels(res.models, {
                  currentModelId: res.currentModelId,
                  isQwenPaw,
                });
                agent.models = filtered;
                agent.probed = true;
                agent.enabled = true;
                agent.availability = "bin";
                agent.probeNote =
                  filtered.length < res.models.length
                    ? `Probed ${res.models.length} model(s), kept ${filtered.length} configured in ${res.latencyMs}ms`
                    : `Probed ${res.models.length} model(s) in ${res.latencyMs}ms`;
                w.dirty = true;
                setToast(
                  "success",
                  filtered.length < res.models.length
                    ? `${agent.id}: ${filtered.length} configured model(s) (${res.models.length} total)`
                    : `${agent.id}: discovered ${res.models.length} model(s)`,
                );
              } else if (res.ok) {
                agent.probed = true;
                agent.enabled = true;
                agent.availability = "bin";
                const isQwenPaw =
                  /qwenpaw|copaw/i.test(res.agentInfo?.name ?? "") ||
                  /qwenpaw|copaw/i.test(agent.command) ||
                  agent.id === "noc-cowork" ||
                  agent.id === "gdeclaw" ||
                  agent.id === "csio-codev" ||
                  agent.id === "qwenpaw";
                const agentTag = res.agentInfo?.name
                  ? `${res.agentInfo.name}${res.agentInfo.version ? ` ${res.agentInfo.version}` : ""}`
                  : agent.id;
                agent.probeNote = isQwenPaw
                  ? `Connected (${agentTag}): 0 models — set active_model, --runtime-provider openai-env, or models.ascend.huawei.com`
                  : `Handshake OK (${agentTag}, ${res.latencyMs}ms); agent returned 0 models`;
                setToast(
                  "info",
                  isQwenPaw
                    ? `${agent.id}: ACP OK (0 models; set active_model / models.ascend.huawei.com)`
                    : `${agent.id}: connected (keeping configured model list)`,
                );
              } else {
                agent.probed = false;
                agent.probeNote = `Probe failed: ${(res.error ?? "timeout").slice(0, 56)}`;
                setToast("warn", `${agent.id} probe failed (models still editable manually)`);
              }
            },
            { cancellable: true },
          );
        }
        return;
      }

      if (w.step === "api") {
        const nRows = w.apiProviders.length + 1;
        if (key.name === "up" || key.char === "k") {
          w.apiIdx = (w.apiIdx - 1 + nRows) % nRows;
          draw();
          return;
        }
        if (key.name === "down" || key.char === "j") {
          w.apiIdx = (w.apiIdx + 1) % nRows;
          draw();
          return;
        }
        if (key.char === "f") {
          await runAsyncAction("Re-scanning API keys & local servers...", async () => {
            await refreshDiscovery(true);
            setToast("success", "Discovery refreshed.");
          });
          return;
        }
        if (key.char === "a") {
          openWizardApiForm();
          return;
        }
        if (w.apiIdx === 0) {
          if (key.name === "enter" || key.name === "space" || key.char === "e") {
            openWizardApiForm();
          } else if (key.char === "h" || key.char === "m" || key.char === "p") {
            setToast("info", "Press Enter to add a custom API URL, or ↓ to select a provider.");
            draw();
          }
          return;
        }
        const provIdx = w.apiIdx - 1;
        const prov = w.apiProviders[provIdx];
        if (!prov) return;

        if (key.name === "space") {
          prov.enabled = !prov.enabled;
          w.dirty = true;
          draw();
          return;
        }
        if (key.name === "enter") {
          if (!prov.custom && prov.needsApiKey && prov.envKeyName) {
            openMaskedKeyModal(prov.envKeyName, "Set");
          } else {
            openWizardApiForm(provIdx);
          }
          return;
        }
        if (key.char === "e") {
          openWizardApiForm(provIdx);
          return;
        }
        if (key.char === "h") {
          openWizardApiHeadersForm(provIdx);
          return;
        }
        if (key.char === "m") {
          openWizardModelChecklist("api", provIdx);
          return;
        }
        if (key.char === "x" || key.name === "delete") {
          if (prov.custom) {
            w.apiProviders.splice(provIdx, 1);
            w.apiIdx = Math.max(0, Math.min(w.apiIdx, w.apiProviders.length));
            w.dirty = true;
            setToast("info", `Removed custom provider '${prov.id}'`);
          } else {
            prov.enabled = false;
            w.dirty = true;
            setToast("info", `Disabled '${prov.id}'`);
          }
          draw();
          return;
        }
        if (key.char === "p") {
          await runAsyncAction(
            `Probing ${prov.id} & local servers...`,
            async (signal, setBusy) => {
              let customResultLine = "";
              if (prov.type === "openai" || prov.type === "anthropic") {
                setBusy(`Probing ${prov.id}/models...`);
                const keyVal = prov.envKeyName
                  ? state.envValues[prov.envKeyName] || process.env[prov.envKeyName] || ""
                  : "";
                const probeHeaders =
                  prov.type === "anthropic"
                    ? { "anthropic-version": "2023-06-01", ...(prov.headers ?? {}) }
                    : prov.headers;
                const customRes = await probeOpenAICompatModels({
                  baseUrl: prov.baseUrl,
                  apiKey: keyVal,
                  authHeader:
                    prov.authHeader ??
                    (prov.type === "anthropic" ? "x-api-key" : undefined),
                  authPrefix:
                    prov.authPrefix ??
                    (prov.type === "anthropic" ? "" : undefined),
                  headers: probeHeaders,
                  queryParams: prov.queryParams,
                  timeoutMs: 4_000,
                  signal,
                });
                if (customRes.cancelled) {
                  setToast("info", `Cancelled probe for '${prov.id}'`);
                  return;
                }
                if (customRes.ok && customRes.models.length > 0) {
                  prov.liveModels = customRes.models;
                  for (const m of customRes.models) {
                    if (!prov.models.includes(m)) prov.models.push(m);
                  }
                  w.dirty = true;
                  customResultLine = `${prov.id} /models: OK (${customRes.models.length} models in ${customRes.latencyMs}ms)`;
                } else {
                  customResultLine = `${prov.id} /models: ${customRes.error ?? "0 models"} (${customRes.latencyMs}ms)`;
                }
              }
              if (signal.aborted) {
                setToast("info", "Probe cancelled.");
                return;
              }
              setBusy("Probing local Ollama/LM Studio & Gemini...");
              const disc = await discoverEnvironment({ probeLive: true });
              if (signal.aborted) {
                setToast("info", "Probe cancelled.");
                return;
              }
              state.discovery = disc;
              syncDiscoveryIntoWizard(disc);
              const lines: string[] = [
                ...(customResultLine ? [customResultLine, ""] : []),
                `Ollama Local : ${disc.ollamaModels.length > 0 ? disc.ollamaModels.join(", ") : "not running"}`,
                `LM Studio    : ${disc.lmStudioModels.length > 0 ? disc.lmStudioModels.join(", ") : "not running"}`,
                `Gemini Keys  : ${disc.envKeys.geminiKeyCount}`,
                "",
                ...disc.geminiModelProbes.map(
                  (g) =>
                    `${g.model}: ${g.ok ? `OK (${g.latencyMs}ms)` : `FAIL (${g.status ?? g.detail ?? "err"})`}`,
                ),
              ];
              state.modal = {
                kind: "info",
                id: "probe-results",
                title: "API & Local Server Probe",
                lines,
                scroll: 0,
                exportSlug: "probe-results",
                exportData: { customResultLine, discovery: disc },
              };
            },
            { cancellable: true },
          );
        }
        return;
      }

      if (w.step === "tiers") {
        if (key.name === "up" || key.char === "k") {
          w.tiersIdx = (w.tiersIdx - 1 + 5) % 5;
          draw();
          return;
        }
        if (key.name === "down" || key.char === "j") {
          w.tiersIdx = (w.tiersIdx + 1) % 5;
          draw();
          return;
        }
        if (key.char === "r") {
          autoPopulateTiersFromDraft(w, true);
          w.dirty = true;
          setToast("success", "Auto-filled 3 tiers + specialist from enabled models.");
          draw();
          return;
        }
        if (w.tiersIdx === 4) {
          if (
            key.name === "left" ||
            key.name === "right" ||
            key.name === "space" ||
            key.name === "enter"
          ) {
            w.tierLayout = w.tierLayout === "3tier-a" ? "3tier-b" : "3tier-a";
            w.dirty = true;
            draw();
          }
          return;
        }

        if (w.tiersIdx === 3 && key.name === "space") {
          w.codingSpecialistEnabled = !w.codingSpecialistEnabled;
          w.dirty = true;
          draw();
          return;
        }

        const slotIdx = w.tiersIdx;
        if (key.name === "enter") {
          openTierModelPicker(slotIdx, "primary");
          return;
        }
        if (key.char === "f") {
          openTierModelPicker(slotIdx, "append");
          return;
        }
        if (key.char === "t") {
          const cur = getWizardTierSlotList(slotIdx);
          if (cur.length === 0) return;
          const first = { ...cur[0] };
          if (!doesCandidateSupportThinking(w, first.provider)) {
            setToast("info", `${first.provider} does not use thinking suffixes.`);
            draw();
            return;
          }
          const pos = THINKING_CYCLE.indexOf(first.thinkingLevel);
          const nextLevel = THINKING_CYCLE[(pos + 1) % THINKING_CYCLE.length];
          if (nextLevel) first.thinkingLevel = nextLevel;
          else delete first.thinkingLevel;
          setWizardTierSlotList(slotIdx, [first, ...cur.slice(1)]);
          setToast("info", `Set thinking=${nextLevel ?? "none"} on ${first.provider}/${first.model}`);
          draw();
          return;
        }
        if (key.char === "x" || key.name === "delete" || key.name === "backspace") {
          const cur = getWizardTierSlotList(slotIdx);
          if (cur.length > 0) {
            setWizardTierSlotList(slotIdx, cur.slice(0, -1));
            setToast("info", cur.length > 1 ? "Removed last fallback" : "Cleared primary slot");
            draw();
          }
        }
        return;
      }

      if (w.step === "classifier") {
        const TOTAL_ROWS = 9;
        if (key.name === "up" || key.char === "k") {
          w.classifierIdx = (w.classifierIdx - 1 + TOTAL_ROWS) % TOTAL_ROWS;
          draw();
          return;
        }
        if (key.name === "down" || key.char === "j") {
          w.classifierIdx = (w.classifierIdx + 1) % TOTAL_ROWS;
          draw();
          return;
        }
        if ((key.name === "left" || key.name === "right") && w.classifierIdx === 5) {
          const profiles: SetupWizardState["defaultProfile"][] = [
            "auto:quality",
            "auto:balanced",
            "auto:eco",
            "auto",
          ];
          const cur = Math.max(0, profiles.indexOf(w.defaultProfile));
          const delta = key.name === "left" ? -1 : 1;
          w.defaultProfile = profiles[(cur + delta + profiles.length) % profiles.length];
          w.dirty = true;
          draw();
          return;
        }
        if (key.char === "e") {
          const kinds: WizardClassifierKind[] = [
            "gemini-decisions",
            "gemini-flash",
            "openai-compat",
            "anthropic",
            "heuristic",
          ];
          const effective = w.classifierIdx <= 4 ? kinds[w.classifierIdx] : w.classifierKind;
          if (effective.startsWith("gemini")) {
            openMaskedKeyModal("GEMINI_API_KEY", "Set");
          } else if (effective === "anthropic") {
            openMaskedKeyModal("ANTHROPIC_API_KEY", "Set");
          } else if (effective === "openai-compat") {
            if (w.classifierEnvKey) openMaskedKeyModal(w.classifierEnvKey, "Set");
            else openWizardOpenAiClassifierForm();
          } else {
            setToast("info", "Heuristic-Only requires no API keys.");
            draw();
          }
          return;
        }
        if (key.char === "m") {
          openClassifierModelPicker();
          return;
        }
        if (key.name === "enter" || key.name === "space") {
          if (w.classifierIdx <= 4) {
            const kinds: WizardClassifierKind[] = [
              "gemini-decisions",
              "gemini-flash",
              "openai-compat",
              "anthropic",
              "heuristic",
            ];
            const chosenKind = kinds[w.classifierIdx];
            const alreadyActive = w.classifierKind === chosenKind;
            w.classifierKind = chosenKind;
            w.dirty = true;
            if (chosenKind === "openai-compat") {
              const ollama = w.apiProviders.find(
                (p) => p.id === "ollama" && p.liveModels.length > 0,
              );
              const firstEnabledOai = w.apiProviders.find(
                (p) => p.type === "openai" && p.enabled,
              );
              const preferred = ollama ?? firstEnabledOai;
              if (!w.classifierBaseUrl && preferred) {
                w.classifierProviderId = preferred.id;
                w.classifierBaseUrl = preferred.baseUrl;
                w.classifierEnvKey = preferred.envKeyName;
              } else if (!w.classifierBaseUrl) {
                w.classifierBaseUrl = "http://127.0.0.1:11434/v1";
              }
              if (!w.classifierModelId || !w.classifierProviderId) {
                w.classifierProviderId = preferred?.id ?? w.classifierProviderId;
                w.classifierModelId =
                  preferred?.liveModels[0] ??
                  preferred?.models[0] ??
                  w.classifierModelId ??
                  "qwen3.5:9b";
                if (preferred?.envKeyName && !w.classifierEnvKey) {
                  w.classifierEnvKey = preferred.envKeyName;
                }
              }
              if (alreadyActive && key.name === "enter") {
                openClassifierModelPicker();
                return;
              }
            }
            draw();
            return;
          }
          if (w.classifierIdx === 5) {
            const profiles: SetupWizardState["defaultProfile"][] = [
              "auto:quality",
              "auto:balanced",
              "auto:eco",
              "auto",
            ];
            const cur = Math.max(0, profiles.indexOf(w.defaultProfile));
            w.defaultProfile = profiles[(cur + 1) % profiles.length];
            w.dirty = true;
            draw();
            return;
          }
          if (w.classifierIdx === 6) {
            w.autoCalibrate = !w.autoCalibrate;
            w.dirty = true;
            draw();
            return;
          }
          if (w.classifierIdx === 7) {
            w.allowSelfAnswer = !w.allowSelfAnswer;
            w.dirty = true;
            draw();
            return;
          }
          if (w.classifierIdx === 8) {
            w.cascadeVerifyEnabled = !w.cascadeVerifyEnabled;
            w.dirty = true;
            draw();
            return;
          }
        }
        return;
      }

      // Step 5: review
      if (key.name === "up" || key.char === "k") {
        w.reviewIdx = (w.reviewIdx - 1 + 3) % 3;
        draw();
        return;
      }
      if (key.name === "down" || key.char === "j") {
        w.reviewIdx = (w.reviewIdx + 1) % 3;
        draw();
        return;
      }
      if (key.char === "t") {
        state.modal = {
          kind: "input",
          id: "wizard-test-route-prompt",
          title: "Dry-Run Draft Test Route",
          subtitle: "Test routing on current wizard draft (does not write disk):",
          value: "Refactor authentication middleware to eliminate race conditions",
        };
        draw();
        return;
      }
      if (key.char === "h") {
        state.modal = {
          kind: "form",
          id: "wizard-server-form",
          title: "Server Host / Port / Auth Token",
          subtitle: "Configure local proxy bind address and optional Bearer auth",
          fields: [
            { key: "host", label: "Host", value: w.host, placeholder: "127.0.0.1" },
            { key: "port", label: "Port", value: String(w.port), placeholder: "4000" },
            {
              key: "authToken",
              label: "Auth Token",
              value: w.authToken,
              placeholder: "(blank or ${ROUTER_AUTH_TOKEN:-})",
            },
          ],
          focusIndex: 0,
          buttonIndex: 0,
        };
        draw();
        return;
      }
      if (key.char === "g") {
        const steps = getWizardStepsForSource(w.sourceMode);
        const stepLabels: Record<SetupWizardState["step"], string> = {
          source: "Step 1: Model Sources",
          acp: "Step 2a: ACP Agents",
          api: "Step 2b: API Keys & Local",
          tiers: "Step 3: 3 Tiers & Specialist",
          classifier: "Step 4: Decision Classifier",
          review: "Step 5: Review & Apply",
        };
        state.modal = {
          kind: "select",
          id: "wizard-jump-step",
          title: "Jump to Wizard Step",
          options: steps.map((s) => ({ label: stepLabels[s], value: s })),
          selectedIndex: Math.max(0, steps.indexOf(w.step)),
        };
        draw();
        return;
      }
      if (key.char === "e") {
        const { preflight } = buildConfigFromWizardDraft(w, state.envValues);
        const relevant = new Set<string>(preflight.requiredMissingKeys);
        for (const p of w.apiProviders) {
          if (p.enabled && p.envKeyName) relevant.add(p.envKeyName);
        }
        relevant.add("GEMINI_API_KEY");
        relevant.add("ROUTER_AUTH_TOKEN");
        const keyList = [...relevant];
        if (preflight.requiredMissingKeys.length === 1 && keyList.length <= 2) {
          openMaskedKeyModal(preflight.requiredMissingKeys[0], "Set");
          return;
        }
        state.modal = {
          kind: "select",
          id: "wizard-pick-key",
          title: "Select .env Key to Edit",
          options: keyList.map((k) => ({
            label: k,
            hint: hasEnvKey(k) ? `set (${maskSecret(state.envValues[k] || process.env[k])})` : "missing",
            value: k,
          })),
          selectedIndex: 0,
        };
        draw();
        return;
      }
      if (key.char === "S") {
        await applyWizardDraftToDisk("none", true);
        return;
      }
      if (key.name === "enter") {
        const actions: Array<"start" | "calibrate" | "none"> = ["start", "calibrate", "none"];
        await applyWizardDraftToDisk(actions[w.reviewIdx] ?? "start");
      }
      return;
    }

    if (state.tab === "settings") {
      const rows = buildSettingsRows(state);
      if (key.name === "up" || key.char === "k") {
        state.settingsIndex = (state.settingsIndex - 1 + rows.length) % rows.length;
        draw();
        return;
      }
      if (key.name === "down" || key.char === "j") {
        state.settingsIndex = (state.settingsIndex + 1) % rows.length;
        draw();
        return;
      }
      if (key.char === "S") {
        saveConfigToDisk();
        draw();
        return;
      }
      if (key.char === "R") {
        const saved = saveConfigToDisk();
        if (saved) {
          await runAsyncAction("Restarting DecisionRouter with new settings...", async () => {
            const st = await restartDaemon({ configPath: state.configPath });
            setToast("success", `Restarted PID ${st.pid} on :${st.port}`);
          });
        }
        return;
      }
      if (key.char === "u") {
        state.rawConfig = JSON.parse(state.savedRawConfigJson) as Record<string, unknown>;
        setToast("info", "Reverted unsaved changes.");
        draw();
        return;
      }
      const row = rows[state.settingsIndex];
      if (!row) return;

      if ((key.name === "delete" || key.name === "backspace") && row.id.startsWith("intercept.item.")) {
        const idx = Number(row.id.split(".")[2]);
        const cur = asArr(state.rawConfig.intercepts).map((r) => {
          const o = asObj(r);
          return { pattern: String(o.pattern ?? ""), profile: String(o.profile ?? "auto") };
        });
        cur.splice(idx, 1);
        state.rawConfig = setInterceptRules(state.rawConfig, cur);
        state.settingsIndex = Math.max(0, state.settingsIndex - 1);
        setToast("info", "Removed intercept rule (press [S] to save)");
        draw();
        return;
      }

      if (key.name === "enter" || key.name === "space") {
        if (row.kind === "toggle") {
          const server = asObj(state.rawConfig.server);
          const dm = asObj(state.rawConfig.decisionModel);
          const prof = asObj(asObj(state.rawConfig.profiles)[state.activeProfileName]);
          if (row.id === "server.dashboardEnabled") {
            state.rawConfig = updateServerSettings(state.rawConfig, {
              dashboardEnabled: server.dashboardEnabled === false,
            });
          } else if (row.id === "dm.allowSelfAnswer") {
            state.rawConfig = updateClassifierSettings(state.rawConfig, {
              allowSelfAnswer: dm.allowSelfAnswer === false,
            });
          } else if (row.id === "profile.autoCalibrate") {
            state.rawConfig = updateProfileSettings(state.rawConfig, state.activeProfileName, {
              autoCalibrate: prof.autoCalibrate === false,
            });
          } else if (row.id === "profile.cascadeVerifyEnabled") {
            state.rawConfig = updateProfileSettings(state.rawConfig, state.activeProfileName, {
              cascadeVerifyEnabled: prof.cascadeVerifyEnabled === false,
            });
          } else if (row.id === "profile.cacheStickyEnabled") {
            state.rawConfig = updateProfileSettings(state.rawConfig, state.activeProfileName, {
              cacheStickyEnabled: prof.cacheStickyEnabled === false,
            });
          } else if (row.id === "profile.escalationEnabled") {
            state.rawConfig = updateProfileSettings(state.rawConfig, state.activeProfileName, {
              escalationEnabled: prof.escalationEnabled === false,
            });
          } else if (row.id === "profile.allowSelfAnswer") {
            state.rawConfig = updateProfileSettings(state.rawConfig, state.activeProfileName, {
              allowSelfAnswer: prof.allowSelfAnswer === false,
            });
          }
          draw();
          return;
        }

        if (row.kind === "select") {
          let options: Array<{ label: string; hint?: string; value: string }> = [];
          if (row.id === "dm.mode") {
            options = [
              { label: "gemini-decisions", hint: "Decisions API + inline self-answer", value: "gemini-decisions" },
              { label: "gemini-flash", hint: "gemini-3.5-flash-lite / flash", value: "gemini-flash" },
              { label: "custom-api", hint: "Custom OpenAI / Anthropic / Gemini URL & model", value: "custom-api" },
              { label: "heuristic-only", hint: "Zero external classifier calls", value: "heuristic-only" },
            ];
          } else if (row.id === "profile.active") {
            options = Object.keys(asObj(state.rawConfig.profiles)).map((name) => ({
              label: name,
              value: name,
            }));
          } else {
            options = ["trivial", "standard", "complex", "frontier"].map((t) => ({
              label: t,
              value: t,
            }));
          }
          const matchVal =
            row.id === "dm.mode" && row.valueText.startsWith("custom-api")
              ? "custom-api"
              : row.valueText;
          const selIdx = Math.max(
            0,
            options.findIndex((o) => o.value === matchVal),
          );
          state.modal = {
            kind: "select",
            id: "setting-select",
            title: row.label,
            options,
            selectedIndex: selIdx,
            meta: { settingId: row.id },
          };
          draw();
          return;
        }

        if (row.id === "intercept.add") {
          state.modal = {
            kind: "input",
            id: "setting-input",
            title: "Add Intercept Rule",
            subtitle: "Format: pattern -> profile (e.g. claude-* -> auto:coding)",
            value: "claude-* -> auto:coding",
            meta: { settingId: "intercept.add" },
          };
          draw();
          return;
        }

        if (row.kind === "input") {
          state.modal = {
            kind: "input",
            id: "setting-input",
            title: `Edit ${row.label}`,
            value: row.valueText === "(none)" ? "" : row.valueText,
            meta: { settingId: row.id },
          };
          draw();
        }
      }
      return;
    }

    if (state.tab === "models") {
      if (key.name === "left" || key.name === "right") {
        state.modelsSubView =
          state.modelsSubView === "tiers" ? "providers" : "tiers";
        state.modelsIndex = 0;
        draw();
        return;
      }
      if (key.char === "S") {
        saveConfigToDisk();
        draw();
        return;
      }
      if (key.char === "R") {
        const saved = saveConfigToDisk();
        if (saved) {
          await runAsyncAction("Restarting DecisionRouter with updated models...", async () => {
            const st = await restartDaemon({ configPath: state.configPath });
            setToast("success", `Restarted PID ${st.pid} on :${st.port}`);
          });
        }
        return;
      }
      if (key.char === "u") {
        state.rawConfig = JSON.parse(state.savedRawConfigJson) as Record<string, unknown>;
        setToast("info", "Reverted unsaved changes.");
        draw();
        return;
      }

      if (state.modelsSubView === "tiers") {
        if (key.name === "up" || key.char === "k") {
          state.modelsIndex =
            (state.modelsIndex - 1 + TIER_SLOTS.length) % TIER_SLOTS.length;
          draw();
          return;
        }
        if (key.name === "down" || key.char === "j") {
          state.modelsIndex = (state.modelsIndex + 1) % TIER_SLOTS.length;
          draw();
          return;
        }
        const slot = TIER_SLOTS[state.modelsIndex];
        if (!slot) return;

        if (key.name === "enter" || key.char === "a") {
          const mode = key.char === "a" ? "append" : "primary";
          state.modal = {
            kind: "select",
            id: "tier-candidate-select",
            title:
              mode === "append"
                ? `Add Fallback to ${slot.label}`
                : `Set Primary Model for ${slot.label}`,
            options: collectCandidateOptions(state),
            selectedIndex: 0,
            meta: { tierKey: slot.key, mode },
          };
          draw();
          return;
        }
        if (key.char === "t") {
          const cur = getTierCandidateList(state.rawConfig, slot.key);
          if (cur.length > 0) {
            const first = { ...cur[0] };
            const pos = THINKING_CYCLE.indexOf(first.thinkingLevel);
            const nextLevel = THINKING_CYCLE[(pos + 1) % THINKING_CYCLE.length];
            if (nextLevel) first.thinkingLevel = nextLevel;
            else delete first.thinkingLevel;
            state.rawConfig = updateTierCandidates(state.rawConfig, slot.key, [
              first,
              ...cur.slice(1),
            ]);
            setToast(
              "info",
              `Set thinkingLevel=${nextLevel ?? "none"} on ${slot.key}`,
            );
            draw();
          }
          return;
        }
        if (key.char === "p") {
          const cands = collectTierTestCandidates(state.rawConfig, slot.key);
          if (cands.length === 0) {
            setToast("warn", `No models configured in ${slot.label}.`);
            draw();
          } else {
            await openModelTestPicker(`Test ${slot.label}`, cands);
          }
          return;
        }
        if (key.char === "T") {
          const cands = collectTierTestCandidates(state.rawConfig);
          if (cands.length === 0) {
            setToast("warn", "No tier models configured.");
            draw();
          } else {
            await runModelTests("Test All Tier Models", cands);
          }
          return;
        }
        if (key.char === "x" || key.name === "delete" || key.name === "backspace") {
          const cur = getTierCandidateList(state.rawConfig, slot.key);
          if (cur.length > 0) {
            const next = cur.slice(0, -1);
            state.rawConfig = updateTierCandidates(state.rawConfig, slot.key, next);
            setToast("info", `Removed last candidate from ${slot.key}`);
            draw();
          }
          return;
        }
      } else {
        const providers = buildProviderRows(state);
        if (key.name === "up" || key.char === "k") {
          state.modelsIndex =
            (state.modelsIndex - 1 + providers.length) % providers.length;
          draw();
          return;
        }
        if (key.name === "down" || key.char === "j") {
          state.modelsIndex = (state.modelsIndex + 1) % providers.length;
          draw();
          return;
        }
        if (key.char === "a") {
          openModelsCustomProviderForm();
          return;
        }
        if (key.char === "T") {
          const cands = collectProviderTestCandidates(state.rawConfig);
          if (cands.length === 0) {
            setToast("warn", "No provider models configured.");
            draw();
          } else {
            await runModelTests("Test All Provider Models", cands);
          }
          return;
        }
        const prov = providers[state.modelsIndex];
        if (!prov) return;

        if (prov.isAddAction) {
          if (key.name === "enter" || key.name === "space" || key.char === "e") {
            openModelsCustomProviderForm();
          }
          return;
        }

        if (key.char === "e" && prov.custom) {
          openModelsCustomProviderForm(prov.id);
          return;
        }

        if (key.char === "t") {
          if (!prov.enabled) {
            setToast("warn", "Enable provider ([Space]) first before testing its models.");
            draw();
            return;
          }
          const cands = collectProviderTestCandidates(state.rawConfig, prov.id);
          if (cands.length === 0) {
            setToast("warn", `No models configured under '${prov.id}'. Use [p] to probe or [e] to add.`);
            draw();
          } else {
            await openModelTestPicker(`Test ${prov.id} Models`, cands);
          }
          return;
        }

        if (key.char === "h") {
          if (!prov.enabled || prov.type === "acp") {
            setToast(
              "warn",
              prov.type === "acp"
                ? "ACP providers do not use HTTP auth headers."
                : "Enable provider ([Space]) first before editing Auth/Headers.",
            );
            draw();
            return;
          }
          openModelsProviderHeadersForm(prov.id);
          return;
        }

        if (key.char === "p") {
          if (prov.type === "acp") {
            setToast(
              "info",
              "Probe ACP models in [2] Setup -> Step 2a or `decision-router probe-acp`.",
            );
            draw();
            return;
          }
          const rawProv = asObj(asObj(state.rawConfig.providers)[prov.id]);
          const cat = PROVIDER_CATALOG.find((c) => c.id === prov.id);
          const provType = String(rawProv.type ?? cat?.type ?? "openai");
          const baseUrl = String(rawProv.baseUrl ?? cat?.baseUrl ?? "");
          const envVar =
            extractEnvVarName(rawProv.apiKey) ?? cat?.envKeyName ?? "";
          const keyVal = envVar
            ? state.envValues[envVar] || process.env[envVar] || ""
            : "";
          const authHeader =
            typeof rawProv.authHeader === "string"
              ? rawProv.authHeader
              : cat?.authHeader;
          const authPrefix =
            typeof rawProv.authPrefix === "string"
              ? rawProv.authPrefix
              : cat?.authPrefix;
          const rawQp = asObj(rawProv.queryParams);
          const queryParams =
            Object.keys(rawQp).length > 0
              ? (rawQp as Record<string, string>)
              : cat?.queryParams;
          const rawHdrs = asObj(rawProv.headers);
          const headers =
            Object.keys(rawHdrs).length > 0
              ? (rawHdrs as Record<string, string>)
              : cat?.defaultHeaders;

          await runAsyncAction(
            `Probing ${prov.id}...`,
            async (signal, setBusy) => {
              const lines: string[] = [];
              if ((provType === "openai" || provType === "anthropic") && baseUrl) {
                setBusy(`Probing ${prov.id} /models...`);
                const probeHeaders =
                  provType === "anthropic"
                    ? { "anthropic-version": "2023-06-01", ...(headers ?? {}) }
                    : headers;
                const res = await probeOpenAICompatModels({
                  baseUrl,
                  apiKey: keyVal,
                  authHeader:
                    authHeader ??
                    (provType === "anthropic" ? "x-api-key" : undefined),
                  authPrefix:
                    authPrefix ?? (provType === "anthropic" ? "" : undefined),
                  headers: probeHeaders,
                  queryParams,
                  timeoutMs: 4_000,
                  signal,
                });
                if (res.cancelled) {
                  setToast("info", `Cancelled probe for '${prov.id}'`);
                  return;
                }
                if (res.ok && res.models.length > 0) {
                  lines.push(
                    `${prov.id} /models: OK (${res.models.length} models in ${res.latencyMs}ms)`,
                  );
                  lines.push(...res.models.slice(0, 14).map((m) => `  - ${m}`));
                  if (res.models.length > 14) {
                    lines.push(`  ... +${res.models.length - 14} more`);
                  }
                  if (asObj(state.rawConfig.providers)[prov.id]) {
                    const curProviders = asObj(
                      structuredClone(state.rawConfig.providers),
                    );
                    const curProv = asObj(curProviders[prov.id]);
                    const curModels = asObj(curProv.models);
                    let added = 0;
                    for (const m of res.models) {
                      if (!curModels[m]) {
                        curModels[m] = {
                          contextWindow: 128_000,
                          supportsTools: true,
                        };
                        added += 1;
                      }
                    }
                    curProv.models = curModels;
                    curProviders[prov.id] = curProv;
                    state.rawConfig = {
                      ...state.rawConfig,
                      providers: curProviders,
                    };
                    if (added > 0) {
                      lines.push(
                        "",
                        `Added ${added} new model(s) to '${prov.id}' (press [S] to save).`,
                      );
                    }
                  }
                } else {
                  lines.push(
                    `${prov.id} /models: ${res.error ?? "0 models"} (${res.latencyMs}ms)`,
                  );
                }
              } else {
                setBusy("Probing local & Gemini endpoints...");
                const disc = await discoverEnvironment({ probeLive: true });
                if (signal.aborted) {
                  setToast("info", "Probe cancelled.");
                  return;
                }
                state.discovery = disc;
                lines.push(
                  `Ollama Local : ${disc.ollamaModels.length > 0 ? disc.ollamaModels.join(", ") : "not running"}`,
                  `LM Studio    : ${disc.lmStudioModels.length > 0 ? disc.lmStudioModels.join(", ") : "not running"}`,
                  `Gemini Keys  : ${disc.envKeys.geminiKeyCount}`,
                  "",
                  ...disc.geminiModelProbes.map(
                    (g) =>
                      `${g.model}: ${g.ok ? `OK (${g.latencyMs}ms)` : `FAIL (${g.status ?? g.detail ?? "err"})`}`,
                  ),
                );
              }
              state.modal = {
                kind: "info",
                id: "probe-results",
                title: `Provider Probe: ${prov.id}`,
                lines,
                scroll: 0,
                exportSlug: `probe-${prov.id}`,
                exportData: { provider: prov.id, lines },
              };
            },
            { cancellable: true },
          );
          return;
        }

        if (key.name === "enter" || key.name === "space") {
          if (prov.custom && key.name === "enter") {
            openModelsCustomProviderForm(prov.id);
            return;
          }
          if (!prov.custom) {
            const acpAvail =
              state.discovery?.acpProfiles
                .filter((p) => p.available)
                .map((p) => p.profile) ?? ["agy"];
            state.rawConfig = toggleCatalogProvider(
              state.rawConfig,
              prov.id,
              !prov.enabled,
              acpAvail,
            );
            setToast(
              "info",
              `${!prov.enabled ? "Enabled" : "Disabled"} provider '${prov.id}' (press [S] to save)`,
            );
            draw();
          }
          return;
        }
        if ((key.char === "x" || key.name === "delete") && prov.custom) {
          state.rawConfig = toggleCatalogProvider(state.rawConfig, prov.id, false);
          state.modelsIndex = Math.max(0, state.modelsIndex - 1);
          setToast("info", `Removed custom provider '${prov.id}'`);
          draw();
          return;
        }
      }
      return;
    }

    if (state.tab === "keys") {
      const keyRows = buildEnvKeyRows(state);
      if (key.name === "up" || key.char === "k") {
        state.keysIndex =
          (state.keysIndex - 1 + keyRows.length) % keyRows.length;
        draw();
        return;
      }
      if (key.name === "down" || key.char === "j") {
        state.keysIndex = (state.keysIndex + 1) % keyRows.length;
        draw();
        return;
      }
      const openAddCustomKeyModal = () => {
        state.modal = {
          kind: "input",
          id: "env-key-add-name",
          title: "Add Custom API Key (.env)",
          subtitle: "Enter environment variable name (e.g. MY_GATEWAY_API_KEY):",
          value: "",
        };
        draw();
      };
      if (key.char === "a") {
        openAddCustomKeyModal();
        return;
      }
      const entry = keyRows[state.keysIndex];
      if (!entry) return;

      if (entry.isAddAction) {
        if (key.name === "enter" || key.name === "space" || key.char === "e") {
          openAddCustomKeyModal();
        }
        return;
      }

      if (key.name === "enter" || key.char === "e") {
        openMaskedKeyModal(entry.key, "Set");
        return;
      }
      if (key.char === "x" || key.name === "delete" || key.name === "backspace") {
        upsertEnvVars(state.envPath, { [entry.key]: "" });
        state.envValues = readEnvFile(state.envPath).values;
        resetAcpAdapterState();
        setToast("info", `Cleared ${entry.key} in ${path.basename(state.envPath)}`);
        draw();
        return;
      }
      if (key.char === "p") {
        await runAsyncAction("Probing configured APIs & local servers...", async () => {
          const disc = await discoverEnvironment({ probeLive: true });
          state.discovery = disc;
          const lines: string[] = [
            `Gemini Keys: ${disc.envKeys.geminiKeyCount}`,
            `Ollama Local: ${disc.ollamaModels.length > 0 ? disc.ollamaModels.join(", ") : "not running"}`,
            `LM Studio:    ${disc.lmStudioModels.length > 0 ? disc.lmStudioModels.join(", ") : "not running"}`,
            `ACP Profiles: ${disc.acpProfiles.filter((p) => p.available).map((p) => p.profile).join(", ") || "none"}`,
            "",
            ...disc.geminiModelProbes.map(
              (g) => `${g.model}: ${g.ok ? `OK (${g.latencyMs}ms)` : `FAIL (${g.status ?? g.detail ?? "err"})`}`,
            ),
          ];
          state.modal = {
            kind: "info",
            id: "probe-results",
            title: "Live Connectivity Probe",
            lines,
            scroll: 0,
            exportSlug: "connectivity-probe",
            exportData: disc,
          };
        });
      }
      return;
    }

    if (state.tab === "logs") {
      if (key.char === "v") {
        state.logsView = state.logsView === "daemon" ? "decisions" : "daemon";
        state.logsScroll = 0;
        draw();
        return;
      }
      if (key.name === "up" || key.char === "k") {
        state.logsScroll += 1;
        draw();
        return;
      }
      if (key.name === "down" || key.char === "j") {
        state.logsScroll = Math.max(0, state.logsScroll - 1);
        draw();
        return;
      }
      if (key.name === "pageup") {
        state.logsScroll += 10;
        draw();
        return;
      }
      if (key.name === "pagedown") {
        state.logsScroll = Math.max(0, state.logsScroll - 10);
        draw();
        return;
      }
      if (key.name === "home") {
        state.logsScroll = 10_000;
        draw();
        return;
      }
      if (key.name === "end") {
        state.logsScroll = 0;
        draw();
        return;
      }
      if (key.char === "e") {
        const baseDir = path.dirname(state.configPath);
        if (state.logsView === "daemon") {
          const cleanLogs = redactLogLines(state.logLines);
          const res = exportReportToFiles({
            baseDir,
            slug: "daemon-logs",
            title: "DecisionRouter Daemon Logs",
            lines: cleanLogs,
            jsonData: { exportedAt: new Date().toISOString(), lines: cleanLogs },
          });
          setToast("success", `Exported ${path.relative(baseDir, res.markdownPath)} (+ .json)`);
        } else {
          const summaryLines = state.recentDecisions.map(
            (d) =>
              `${new Date(d.createdAtMs).toISOString()} [${d.tier}] ${d.selectedProvider}/${d.selectedModel} (${d.source}) ${d.decisionMs.toFixed(1)}ms/${d.totalMs.toFixed(0)}ms - ${d.reason}`,
          );
          const res = exportReportToFiles({
            baseDir,
            slug: "recent-decisions",
            title: "Recent Routing Decisions",
            lines: summaryLines,
            jsonData: state.recentDecisions,
            csvData: formatDecisionsCsv(state.recentDecisions),
          });
          setToast("success", `Exported ${path.relative(baseDir, res.markdownPath)} (+ .json, .csv)`);
        }
        draw();
        return;
      }
      if (key.char === "f") {
        await refreshRuntimeData();
        setToast("info", "Refreshed logs.");
        draw();
      }
    }
  };

  let eventChain: Promise<void> = Promise.resolve();
  let resolveExit!: () => void;
  const exitPromise = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });

  screen.start({
    onKeys: (keys) => {
      let filtered = keys;
      if (modalLock && activeAbortController) {
        const cancelHit = keys.some(
          (k) => k.name === "escape" || k.name === "ctrl-c",
        );
        if (cancelHit) {
          activeAbortController.abort();
          state.busyMessage = "Cancelling probe...";
          draw();
          filtered = keys.filter(
            (k) => k.name !== "escape" && k.name !== "ctrl-c",
          );
        }
      } else if (modalLock && keys.some((k) => k.name === "ctrl-c")) {
        running = false;
        resolveExit();
        return;
      }
      if (filtered.length === 0) return;
      eventChain = eventChain.then(async () => {
        for (const k of filtered) {
          if (!running) break;
          await handleKey(k);
        }
        if (!running) {
          resolveExit();
        }
      });
    },
    onResize: () => draw(),
    onInterrupt: () => {
      running = false;
      activeJobAbort.controller?.abort();
      stopJobTicker();
      resolveExit();
    },
  });

  draw();
  void refreshRuntimeData();
  void refreshDiscovery(true);

  const timer = setInterval(() => {
    if (!running || state.modal || modalLock) return;
    void refreshRuntimeData();
  }, 2000);
  timer.unref();

  try {
    await exitPromise;
  } finally {
    running = false;
    activeJobAbort.controller?.abort();
    stopJobTicker();
    clearInterval(timer);
    screen.stop();
  }
  return { cancelled: Boolean(state.standaloneSetup && !savedSuccessfully) };
}
