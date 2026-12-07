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
  formatActiveCalibrationReport,
  runActiveCalibration,
} from "../router/calibration-suite.js";
import { DecisionEngine } from "../router/engine.js";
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
  type NormalizedKey,
} from "./screen.js";
import {
  buildConfigFromWizardAnswers,
  discoverEnvironment,
  PROVIDER_CATALOG,
  type ClassifierSetupMode,
  type CustomProviderWizardSpec,
  type EnvDiscoveryResult,
  type SetupPreset,
  type SetupWizardAnswers,
} from "./setup.js";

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
      kind: "info";
      id: string;
      title: string;
      lines: string[];
      scroll?: number;
    };

export interface TuiState {
  tab: TuiTab;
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
  dashboardIndex: number;
  setupIndex: number;
  setupPreset: "express" | SetupPreset;
  settingsIndex: number;
  activeProfileName: string;
  modelsSubView: "tiers" | "providers";
  modelsIndex: number;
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

function safeValidatedConfig(state: TuiState): RouterConfig {
  try {
    return validateRawConfig(state.rawConfig);
  } catch {
    return validateRawConfig({});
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

function recommendPresetFromDiscovery(
  disc: EnvDiscoveryResult | null,
): SetupPreset {
  if (!disc) return "gemini-free";
  const availableAcp = disc.acpProfiles.filter((p) => p.available);
  const nonGemini = Object.entries(disc.envKeys.providers)
    .filter(([id, info]) => id !== "gemini" && info.configured)
    .map(([id]) => id);
  if (disc.envKeys.geminiKeyCount > 0 && availableAcp.length > 0) {
    return "hybrid-3tier";
  }
  if (disc.ollamaModels.length > 0 && nonGemini.length > 0) {
    return "local-cloud";
  }
  if (nonGemini.length >= 2) {
    return "multi-api";
  }
  if (availableAcp.length > 0) {
    return "acp-3tier";
  }
  return "gemini-free";
}

function buildWizardAnswersForPreset(
  state: TuiState,
  presetChoice: "express" | SetupPreset,
): SetupWizardAnswers {
  const effectivePreset: SetupPreset =
    presetChoice === "express"
      ? recommendPresetFromDiscovery(state.discovery)
      : presetChoice;
  const disc = state.discovery;
  const availableAcp = disc
    ? disc.acpProfiles.filter((p) => p.available).map((p) => p.profile)
    : [];
  const detectedProviders = disc
    ? Object.entries(disc.envKeys.providers)
        .filter(([, info]) => info.configured)
        .map(([id]) => id)
    : [];
  if (disc && disc.ollamaModels.length > 0 && !detectedProviders.includes("ollama")) {
    detectedProviders.push("ollama");
  }
  if (disc && disc.lmStudioModels.length > 0 && !detectedProviders.includes("lmstudio")) {
    detectedProviders.push("lmstudio");
  }
  if (availableAcp.length > 0 && !detectedProviders.includes("acp")) {
    detectedProviders.push("acp");
  }
  const serverRaw = asObj(state.rawConfig.server);
  return {
    preset: effectivePreset,
    acpProfiles: availableAcp.length > 0 ? availableAcp : ["agy"],
    defaultProfile: "auto:quality",
    autoCalibrate: true,
    cascadeVerifyEnabled: true,
    allowSelfAnswer: true,
    host: String(serverRaw.host ?? "127.0.0.1"),
    port: Number(serverRaw.port ?? 4000) || 4000,
    includeCodingSpecialist:
      availableAcp.length > 0 ||
      effectivePreset === "gemini-free" ||
      effectivePreset === "local-cloud" ||
      effectivePreset === "multi-api",
    detectedProviders,
    geminiKeyNames: disc?.envKeys.geminiKeyNames,
    hasAnthropic: disc?.envKeys.hasAnthropic,
    hasOpenAI: disc?.envKeys.hasOpenAI,
    ...(effectivePreset === "local-cloud" && disc && disc.ollamaModels.length > 0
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

function getClassifierModeFromRaw(
  rawConfig: Record<string, unknown>,
): ClassifierSetupMode {
  const dm = asObj(rawConfig.decisionModel);
  const keys = asArr(dm.apiKeys);
  if (keys.length === 0) return "heuristic-only";
  const models = asArr(dm.models).map((m) => asObj(m));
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
}

function buildProviderRows(state: TuiState): ProviderListRow[] {
  const providersMap = asObj(state.rawConfig.providers);
  const seen = new Set<string>();
  const rows: ProviderListRow[] = [];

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
    rows.push({
      id,
      label: `Custom (${String(obj.baseUrl ?? id)})`,
      type: String(obj.type ?? "openai"),
      enabled: true,
      configured: true,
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
}): TuiState {
  const targetPath = opts?.configPath ?? "config.yaml";
  const rawLoaded = loadRawConfig(targetPath);
  const envPath = resolveEnvPath(rawLoaded.resolvedPath);
  const envParsed = readEnvFile(envPath);
  const defaultTab: TuiTab =
    opts?.initialTab ?? (rawLoaded.exists ? "dashboard" : "setup");
  const profiles = asObj(rawLoaded.raw.profiles);
  const activeProfileName = profiles["auto:quality"]
    ? "auto:quality"
    : (Object.keys(profiles)[0] ?? "auto");
  const serverRaw = asObj(rawLoaded.raw.server);
  const runtimeDir = resolveRuntimeDir(rawLoaded.resolvedPath);

  return {
    tab: defaultTab,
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
    dashboardIndex: 0,
    setupIndex: 0,
    setupPreset: "express",
    settingsIndex: 0,
    activeProfileName,
    modelsSubView: "tiers",
    modelsIndex: 0,
    keysIndex: 0,
    logsView: "daemon",
    logsScroll: 0,
    modal: null,
  };
}

function getDashboardActions(state: TuiState) {
  const isRunning = state.daemonStatus.state === "running";
  return [
    {
      id: "toggle",
      hotkey: "s",
      label: isRunning ? "Stop Router Daemon" : "Start Router Daemon (Background)",
    },
    { id: "restart", hotkey: "r", label: "Restart Router Daemon" },
    { id: "test-route", hotkey: "t", label: "Test Route (Preview Routing Decision)" },
    { id: "calibrate", hotkey: "c", label: "Run Active Calibration (20 Probes)" },
    { id: "reset-cal", hotkey: "x", label: "Reset Saved Calibration State" },
    { id: "snippets", hotkey: "p", label: "Client Setup Snippets (PowerShell / CMD / Bash)" },
    { id: "dashboard", hotkey: "d", label: "Open Web Dashboard in Browser" },
    { id: "setup", hotkey: "w", label: "Launch Quick Setup" },
  ];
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
      ? `${ANSI.yellow}${state.unicode ? "◐" : "~"} STARTING${ANSI.reset}`
      : `${ANSI.red}${state.unicode ? "○" : "o"} STOPPED${ANSI.reset}`;

  const serverLines = [
    `Status:    ${statusBadge}${state.daemonStatus.pid ? ` (PID ${state.daemonStatus.pid})` : ""}${state.daemonStatus.external ? " [external]" : ""}`,
    `Uptime:    ${formatDuration(state.daemonStatus.uptimeSec)}`,
    `OpenAI:    ${ANSI.cyan}${baseUrl}/v1${ANSI.reset}`,
    `Anthropic: ${ANSI.cyan}${baseUrl}${ANSI.reset}`,
    `Web UI:    ${cfg.server.dashboardEnabled ? `${baseUrl}/_router` : "(disabled)"}`,
    `Config:    ${path.basename(state.configPath)}${state.configExists ? "" : " (not saved yet)"}`,
    `Profile:   ${state.activeProfileName} | Keys: ${cfg.decisionModel.apiKeys.length || 0} decision`,
  ];

  const actions = getDashboardActions(state);
  const actionLines = actions.map((act, idx) => {
    const selected = idx === state.dashboardIndex;
    const pointer = selected
      ? `${ANSI.cyan}${state.unicode ? "❯" : ">"}${ANSI.reset}`
      : " ";
    const keyTag = `${ANSI.yellow}[${act.hotkey}]${ANSI.reset}`;
    const label = selected ? `${ANSI.bold}${ANSI.cyan}${act.label}${ANSI.reset}` : act.label;
    return `${pointer} ${keyTag} ${label}`;
  });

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
      `Point any OpenAI or Anthropic client to ${ANSI.cyan}${baseUrl}${ANSI.reset} to start routing.`,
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
    const leftBox = renderBox("Server Status", serverLines, leftW, state.unicode);
    const rightBox = renderBox("Quick Actions (↑/↓ + Enter or hotkey)", actionLines, rightW, state.unicode);
    const pairH = Math.max(leftBox.length, rightBox.length);
    for (let i = 0; i < pairH; i++) {
      const l = leftBox[i] ?? " ".repeat(leftW);
      const r = rightBox[i] ?? " ".repeat(rightW);
      lines.push(`${l}  ${r}`);
    }
  } else {
    lines.push(...renderBox("Server Status", serverLines, cols, state.unicode));
    lines.push(
      ...renderBox("Quick Actions (↑/↓ + Enter)", actionLines, cols, state.unicode),
    );
  }

  lines.push(
    ...renderBox("24h Routing & Calibration", statsLines, cols, state.unicode),
  );
  return lines.slice(0, maxLines);
}

function getSetupOptions(state: TuiState) {
  const recommended = recommendPresetFromDiscovery(state.discovery);
  return [
    {
      id: "preset:express",
      label: `★ Express Auto-Setup (Recommended: ${recommended})`,
      hint: "Best ladder from detected keys/local models",
      preset: "express" as const,
    },
    {
      id: "preset:gemini-free",
      label: "Free Gemini API Only",
      hint: "Requires only GEMINI_API_KEY",
      preset: "gemini-free" as const,
    },
    {
      id: "preset:local-cloud",
      label: "Local + Cloud Hybrid",
      hint: "Ollama / LM Studio + OpenRouter / DeepSeek",
      preset: "local-cloud" as const,
    },
    {
      id: "preset:hybrid-3tier",
      label: "3-Tier Hybrid (Gemini + Antigravity ACP)",
      hint: "flash-lite -> hydrogen@LOW -> neon@HIGH",
      preset: "hybrid-3tier" as const,
    },
    {
      id: "preset:multi-api",
      label: "Multi-API Cloud Auto-Mix",
      hint: "Auto-wire all detected API keys",
      preset: "multi-api" as const,
    },
    {
      id: "preset:acp-3tier",
      label: "All-ACP 3-Tier",
      hint: "Local agy profiles only",
      preset: "acp-3tier" as const,
    },
    {
      id: "action:set-gemini-key",
      label: "Set / Paste GEMINI_API_KEY into .env",
      hint: maskSecret(state.envValues.GEMINI_API_KEY ?? process.env.GEMINI_API_KEY),
    },
    {
      id: "action:save-start",
      label: "Save Config & Start/Restart Router Now",
      hint: "Applies selected preset above",
    },
    {
      id: "action:save-only",
      label: "Save Config Only (with .bak backup)",
      hint: path.basename(state.configPath),
    },
    {
      id: "action:save-calibrate",
      label: "Save Config & Run 20-Probe Active Calibration",
      hint: "Benchmarks tiers & saves priors",
    },
  ];
}

function renderSetupBody(
  state: TuiState,
  cols: number,
  maxLines: number,
): string[] {
  const disc = state.discovery;
  const geminiCount =
    disc?.envKeys.geminiKeyCount ??
    (state.envValues.GEMINI_API_KEY || process.env.GEMINI_API_KEY ? 1 : 0);
  const acpAvail = disc
    ? disc.acpProfiles.filter((p) => p.available).map((p) => p.profile)
    : [];
  const ollamaCount = disc?.ollamaModels.length ?? 0;

  const bannerLines = [
    state.configExists
      ? `Config exists at ${path.basename(state.configPath)}. Pick a preset below to regenerate or fine-tune.`
      : `${ANSI.yellow}First-time setup:${ANSI.reset} Choose a preset below, paste your API key if needed, and start!`,
    `Detected: GeminiKeys=${geminiCount} | ACP=${acpAvail.join(",") || "none"} | Ollama=${ollamaCount} models | [f] Re-scan`,
  ];

  const items = getSetupOptions(state);
  const optionLines = items.map((item, idx) => {
    const selected = idx === state.setupIndex;
    const pointer = selected
      ? `${ANSI.cyan}${state.unicode ? "❯" : ">"}${ANSI.reset}`
      : " ";
    const isChosenPreset =
      "preset" in item && item.preset === state.setupPreset;
    const mark = isChosenPreset ? `${ANSI.green}[*]${ANSI.reset} ` : "";
    const text = selected
      ? `${ANSI.bold}${ANSI.cyan}${item.label}${ANSI.reset}`
      : item.label;
    const hint = item.hint ? ` ${ANSI.dim}— ${item.hint}${ANSI.reset}` : "";
    return `${pointer} ${mark}${text}${hint}`;
  });

  const answers = buildWizardAnswersForPreset(state, state.setupPreset);
  const { config: previewCfg } = buildConfigFromWizardAnswers(answers);
  const fmt = (list: CandidateRef[]) =>
    list.length > 0 ? list.map(formatCandidateKey).join(" -> ") : "(none)";
  const previewLines = [
    `Preset: ${ANSI.bold}${answers.preset}${ANSI.reset} | Profile: ${answers.defaultProfile} | Classifier: ${previewCfg.decisionModel.models.map((m) => m.id).join(", ")}`,
    `T1 Standard: ${fmt(previewCfg.tiers.standard)}`,
    `T2 Complex:  ${fmt(previewCfg.tiers.complex)}`,
    `T3 Frontier: ${fmt(previewCfg.tiers.frontier)}`,
    `Coding Spec: ${fmt(previewCfg.tiers.specialists.coding)}`,
  ];

  const out: string[] = [
    ...renderBox("Simple Setup & Environment Discovery", bannerLines, cols, state.unicode),
    ...renderBox("1. Choose Architecture & Apply (↑/↓ move, Enter run)", optionLines, cols, state.unicode),
    ...renderBox("Preview Ladder", previewLines, cols, state.unicode),
  ];
  return out.slice(0, maxLines);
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
            ? cands.map(formatCandidateKey).join(" -> ")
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
      "Tier Ladder (Enter: primary | a: add fallback | t: thinkingLevel | x: pop/clear)",
      listLines,
      cols,
      state.unicode,
    );
  } else {
    const providers = buildProviderRows(state);
    const listLines = renderListWindow(
      providers,
      state.modelsIndex,
      visibleCap,
      (p, _idx, selected) => {
        const pointer = selected
          ? `${ANSI.cyan}${state.unicode ? "❯" : ">"}${ANSI.reset}`
          : " ";
        const status = p.enabled
          ? `${ANSI.green}[ON ]${ANSI.reset}`
          : `${ANSI.dim}[off]${ANSI.reset}`;
        const keyBadge = p.configured
          ? `${ANSI.green}key✓${ANSI.reset}`
          : `${ANSI.dim}key✗${ANSI.reset}`;
        const name = selected ? `${ANSI.bold}${ANSI.cyan}${p.id}${ANSI.reset}` : p.id;
        return `${pointer} ${status} ${padAnsi(name, 14)} ${padAnsi(p.type, 10)} ${keyBadge}  ${p.label}`;
      },
    );
    boxLines = renderBox(
      "Providers (Enter/Space: toggle | a: add custom endpoint | x: remove custom)",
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
  const listLines = renderListWindow(
    MANAGED_ENV_KEYS,
    state.keysIndex,
    visibleCap,
    (item, _idx, selected) => {
      const pointer = selected
        ? `${ANSI.cyan}${state.unicode ? "❯" : ">"}${ANSI.reset}`
        : " ";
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
    `Env file: ${ANSI.cyan}${state.envPath}${ANSI.reset}  (masked display; Enter sets key, x clears, p probes live)`,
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
            const spec = d.specialist ? `:${d.specialist}` : "";
            return `${ts} [${d.profile}] ${d.tier}${spec} -> ${d.selectedProvider}/${d.selectedModel} (${d.decisionMs.toFixed(1)}ms/${d.totalMs.toFixed(0)}ms $${d.estimatedCostUsd.toFixed(5)})`;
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

function overlayModal(
  baseLines: string[],
  modal: TuiModal,
  cols: number,
  rows: number,
  unicode: boolean,
): string[] {
  const modalW = Math.max(44, Math.min(cols - 4, 76));
  const inner: string[] = [];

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
    inner.push(`${ANSI.dim}Enter: confirm   Esc: cancel${ANSI.reset}`);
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
        const ptr = sel ? `${ANSI.cyan}${unicode ? "❯" : ">"}${ANSI.reset}` : " ";
        const lbl = sel ? `${ANSI.bold}${ANSI.cyan}${opt.label}${ANSI.reset}` : opt.label;
        const hint = opt.hint ? ` ${ANSI.dim}— ${opt.hint}${ANSI.reset}` : "";
        return `${ptr} ${lbl}${hint}`;
      },
    );
    inner.push(...list);
    inner.push("");
    inner.push(`${ANSI.dim}↑/↓: choose   Enter: select   Esc: cancel${ANSI.reset}`);
  } else {
    const cap = Math.max(5, rows - 9);
    const scroll = modal.scroll ?? 0;
    const start = Math.max(0, Math.min(scroll, Math.max(0, modal.lines.length - cap)));
    inner.push(...modal.lines.slice(start, start + cap));
    inner.push("");
    inner.push(`${ANSI.dim}Enter / Esc: close${modal.lines.length > cap ? "   ↑/↓: scroll" : ""}${ANSI.reset}`);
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
      ? `${ANSI.yellow}${state.unicode ? "◐" : "~"} STARTING${ANSI.reset}`
      : `${ANSI.red}${state.unicode ? "○" : "o"} STOPPED${ANSI.reset}`;

  const headerLeft = `${ANSI.bold}${ANSI.magenta} DecisionRouter${ANSI.reset} ${ANSI.dim}(${path.basename(state.configPath)}${isDirty(state) ? "*" : ""})${ANSI.reset}`;
  const badgeLen = visibleLength(badge) + 1;
  const headerLine =
    padAnsi(headerLeft, Math.max(20, safeCols - badgeLen)) + badge + " ";

  const tabChunks = TUI_TABS.map((t) => {
    const active = t.id === state.tab;
    return active
      ? `${ANSI.bold}${ANSI.inverse}${ANSI.cyan} [${t.num}] ${t.label} ${ANSI.reset}`
      : `${ANSI.dim} [${t.num}] ${t.label} ${ANSI.reset}`;
  });
  const tabLine = padAnsi(" " + tabChunks.join(" "), safeCols);

  const bodyCap = Math.max(8, safeRows - 4);
  let bodyLines: string[];
  switch (state.tab) {
    case "dashboard":
      bodyLines = renderDashboardBody(state, safeCols, bodyCap);
      break;
    case "setup":
      bodyLines = renderSetupBody(state, safeCols, bodyCap);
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
  }

  const hintByTab: Record<TuiTab, string> = {
    dashboard: "1-6 Tabs | Tab Next | s Start/Stop | r Restart | t Test Route | c Calibrate | q Quit",
    setup: "1-6 Tabs | ↑/↓ Select | Enter Apply | k Set GEMINI_API_KEY | f Re-scan | q Quit",
    settings: "1-6 Tabs | ↑/↓ Select | Enter Edit/Toggle | S Save | R Save+Restart | u Revert | q Quit",
    models: "1-6 Tabs | ←/→ Tiers/Providers | Enter Edit/Toggle | a Add | S Save | R Save+Restart | q Quit",
    keys: "1-6 Tabs | ↑/↓ Select | Enter Set Key (.env) | x Clear | p Probe Live | q Quit",
    logs: "1-6 Tabs | v Switch Server/Decisions | ↑/↓ Scroll | f Refresh | q Quit",
  };
  const footerLine = `${ANSI.dim} ${hintByTab[state.tab]}${ANSI.reset}`;

  let frame = [
    padAnsi(headerLine, safeCols),
    padAnsi(tabLine, safeCols),
    ...paddedBody,
    padAnsi(statusLine, safeCols),
    padAnsi(footerLine, safeCols),
  ];

  if (state.modal) {
    frame = overlayModal(frame, state.modal, safeCols, safeRows, state.unicode);
  }

  return frame.slice(0, safeRows).map((l) => truncateAnsi(l, safeCols));
}

function collectCandidateOptions(state: TuiState): Array<{
  label: string;
  hint?: string;
  value: string;
}> {
  const out: Array<{ label: string; hint?: string; value: string }> = [];
  const seen = new Set<string>();
  const providersMap = asObj(state.rawConfig.providers);

  for (const [pid, pVal] of Object.entries(providersMap)) {
    const pObj = asObj(pVal);
    for (const model of Object.keys(asObj(pObj.models))) {
      const ref: CandidateRef = {
        provider: pid,
        model,
        ...(pObj.type === "acp" ? { thinkingLevel: "LOW" as ThinkingLevel } : {}),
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

function parseCandidateString(raw: string): CandidateRef | null {
  const trimmed = raw.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash === trimmed.length - 1) return null;
  const provider = trimmed.slice(0, slash).trim();
  const rest = trimmed.slice(slash + 1).trim();
  const at = rest.lastIndexOf("@");
  if (at > 0) {
    const lvl = rest.slice(at + 1).toUpperCase();
    if (
      lvl === "MINIMAL" ||
      lvl === "LOW" ||
      lvl === "MEDIUM" ||
      lvl === "HIGH" ||
      lvl === "XHIGH"
    ) {
      return {
        provider,
        model: rest.slice(0, at),
        thinkingLevel: lvl,
      };
    }
  }
  return { provider, model: rest };
}

/**
 * Launches the interactive full-screen DecisionRouter Terminal UI Control Center.
 */
export async function runControlCenterTui(opts?: {
  configPath?: string;
  initialTab?: TuiTab;
}): Promise<void> {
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

  const refreshRuntimeData = async () => {
    if (polling) return;
    polling = true;
    try {
      const cfg = safeValidatedConfig(state);
      const status = await getDaemonStatus({ configPath: state.configPath });
      state.daemonStatus = status;
      state.logLines = readDaemonLogs({ configPath: state.configPath, lines: 200 });

      const dbPath = path.isAbsolute(cfg.server.dbPath)
        ? cfg.server.dbPath
        : path.join(path.dirname(state.configPath), cfg.server.dbPath);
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

  const refreshDiscovery = async (probeLive: boolean) => {
    try {
      state.discovery = await discoverEnvironment({ probeLive });
      draw();
    } catch {
      // ignore discovery error
    }
  };

  const saveConfigToDisk = (): RouterConfig | null => {
    try {
      const res = saveRawConfig(state.configPath, state.rawConfig);
      state.savedRawConfigJson = JSON.stringify(state.rawConfig);
      state.configExists = true;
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
    fn: () => Promise<void>,
  ) => {
    modalLock = true;
    state.busyMessage = busyMsg;
    draw();
    try {
      await fn();
    } catch (err) {
      setToast(
        "error",
        err instanceof Error ? err.message : String(err),
        6500,
      );
    } finally {
      state.busyMessage = undefined;
      modalLock = false;
      await refreshRuntimeData();
      draw();
    }
  };

  const applySetupPresetToDisk = async (
    presetChoice: "express" | SetupPreset,
    after: "none" | "start" | "calibrate",
  ) => {
    await runAsyncAction("Generating configuration...", async () => {
      if (!state.discovery) {
        state.discovery = await discoverEnvironment({ probeLive: false });
      }
      const answers = buildWizardAnswersForPreset(state, presetChoice);
      const { yaml } = buildConfigFromWizardAnswers(answers);
      const { writeSetupConfig } = await import("./setup.js");
      writeSetupConfig(state.configPath, yaml);
      const reloaded = loadRawConfig(state.configPath);
      state.rawConfig = reloaded.raw;
      state.savedRawConfigJson = JSON.stringify(reloaded.raw);
      state.configExists = true;
      setToast("success", `Saved ${answers.preset} config to ${path.basename(state.configPath)}`);

      if (after === "start") {
        state.busyMessage = "Starting DecisionRouter background daemon...";
        draw();
        const st = await restartDaemon({ configPath: state.configPath });
        setToast(
          "success",
          `Router running at http://${normalizeProbeHost(st.host)}:${st.port} (PID ${st.pid})`,
        );
        state.tab = "dashboard";
      } else if (after === "calibrate") {
        state.busyMessage = "Running 20-probe active calibration...";
        draw();
        const cfg = validateRawConfig(state.rawConfig);
        const store = new DecisionStore(cfg.server.dbPath);
        try {
          const report = await runActiveCalibration({ config: cfg, store });
          const text = formatActiveCalibrationReport(report);
          state.modal = {
            kind: "info",
            id: "calibration-report",
            title: "Active Calibration Report",
            lines: text.split(/\r?\n/),
            scroll: 0,
          };
        } finally {
          store.close();
        }
      }
    });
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
      await runAsyncAction("Running 20-probe active calibration...", async () => {
        const cfg = validateRawConfig(state.rawConfig);
        const store = new DecisionStore(cfg.server.dbPath);
        try {
          const report = await runActiveCalibration({ config: cfg, store });
          state.modal = {
            kind: "info",
            id: "calibration-report",
            title: "Active Calibration Report",
            lines: formatActiveCalibrationReport(report).split(/\r?\n/),
            scroll: 0,
          };
          setToast("success", "Active calibration complete.");
        } finally {
          store.close();
        }
      });
    } else if (actionId === "reset-cal") {
      await runAsyncAction("Resetting calibration state...", async () => {
        const cfg = validateRawConfig(state.rawConfig);
        const store = new DecisionStore(cfg.server.dbPath);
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
      );
      state.modal = {
        kind: "info",
        id: "client-snippets",
        title: "Client Integration Snippets",
        lines: [
          `OpenAI / Cursor Base URL: ${snips.openaiBaseUrl}`,
          `Anthropic / Claude Code:  ${snips.anthropicBaseUrl}`,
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

  const handleModalSubmit = async (
    modal: Extract<TuiModal, { kind: "input" | "select" }>,
    chosenValue?: string,
  ) => {
    state.modal = null;

    if (modal.id === "test-route-prompt") {
      const promptText = (chosenValue ?? "").trim();
      if (!promptText) return;
      await runAsyncAction("Evaluating routing decision...", async () => {
        const cfg = validateRawConfig(state.rawConfig);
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
        };
      });
      return;
    }

    if (modal.id === "env-key-edit" && modal.meta?.key) {
      const envKey = modal.meta.key;
      upsertEnvVars(state.envPath, { [envKey]: chosenValue ?? "" });
      state.envValues = readEnvFile(state.envPath).values;
      setToast(
        "success",
        chosenValue?.trim()
          ? `Saved ${envKey} to ${path.basename(state.envPath)}`
          : `Cleared ${envKey}`,
      );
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
      const parsed = parseCandidateString(chosenValue);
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
      const parsed = parseCandidateString(chosenValue);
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
      return;
    }

    if (modal.id === "custom-provider-step1" && chosenValue) {
      const id = chosenValue.trim();
      if (!id) return;
      state.modal = {
        kind: "select",
        id: "custom-provider-step2",
        title: `Custom Provider (${id}) — Protocol`,
        options: [
          { label: "OpenAI-compatible (/chat/completions)", value: "openai" },
          { label: "Anthropic-compatible (/messages)", value: "anthropic" },
          { label: "Gemini-compatible (/models/*:generateContent)", value: "gemini" },
        ],
        selectedIndex: 0,
        meta: { id },
      };
      draw();
      return;
    }

    if (modal.id === "custom-provider-step2" && modal.meta?.id && chosenValue) {
      const id = modal.meta.id;
      const type = chosenValue as CustomProviderWizardSpec["type"];
      state.modal = {
        kind: "input",
        id: "custom-provider-step3",
        title: `Custom Provider (${id}) — Base URL`,
        value:
          type === "anthropic"
            ? "https://api.anthropic.com/v1"
            : "http://127.0.0.1:8000/v1",
        meta: { id, type },
      };
      draw();
      return;
    }

    if (modal.id === "custom-provider-step3" && modal.meta?.id && chosenValue) {
      state.modal = {
        kind: "input",
        id: "custom-provider-step4",
        title: `Custom Provider (${modal.meta.id}) — API Key Env Var`,
        subtitle: "Env var name (leave blank or 'none' for keyless local endpoint):",
        value: "CUSTOM_API_KEY",
        meta: { ...modal.meta, baseUrl: chosenValue.trim() },
      };
      draw();
      return;
    }

    if (modal.id === "custom-provider-step4" && modal.meta?.id) {
      const rawVar = (chosenValue ?? "").trim();
      state.modal = {
        kind: "input",
        id: "custom-provider-step5",
        title: `Custom Provider (${modal.meta.id}) — Model IDs`,
        subtitle: "Comma-separated model IDs:",
        value: "default-model",
        meta: {
          ...modal.meta,
          apiKeyEnvVar: rawVar.toLowerCase() === "none" ? "" : rawVar,
        },
      };
      draw();
      return;
    }

    if (modal.id === "custom-provider-step5" && modal.meta?.id && chosenValue) {
      const models = chosenValue
        .split(",")
        .map((m) => m.trim())
        .filter(Boolean);
      state.rawConfig = upsertCustomProviderRaw(state.rawConfig, {
        id: modal.meta.id,
        type: modal.meta.type as CustomProviderWizardSpec["type"],
        baseUrl: modal.meta.baseUrl,
        ...(modal.meta.apiKeyEnvVar ? { apiKeyEnvVar: modal.meta.apiKeyEnvVar } : {}),
        models: models.length > 0 ? models : ["default-model"],
      });
      setToast("success", `Added custom provider '${modal.meta.id}' (press [S] to save)`);
      draw();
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
          draw();
          return;
        }
        if (key.name === "enter") {
          await handleModalSubmit(modal, modal.value);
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

      if (modal.kind === "select") {
        if (key.name === "escape") {
          state.modal = null;
          draw();
          return;
        }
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
        return;
      }

      if (modal.kind === "info") {
        if (key.name === "escape" || key.name === "enter" || key.char === "q") {
          state.modal = null;
          draw();
          return;
        }
        if (key.name === "up" || key.char === "k") {
          modal.scroll = Math.max(0, (modal.scroll ?? 0) - 1);
          draw();
          return;
        }
        if (key.name === "down" || key.char === "j") {
          modal.scroll = (modal.scroll ?? 0) + 1;
          draw();
        }
        return;
      }
    }

    // 2. Global shortcuts
    if (key.char === "q" || key.name === "escape") {
      running = false;
      return;
    }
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
      const items = getSetupOptions(state);
      if (key.name === "up") {
        state.setupIndex = (state.setupIndex - 1 + items.length) % items.length;
        draw();
        return;
      }
      if (key.name === "down") {
        state.setupIndex = (state.setupIndex + 1) % items.length;
        draw();
        return;
      }
      if (key.char === "f") {
        await runAsyncAction("Scanning keys, ACP profiles, and local models...", async () => {
          await refreshDiscovery(true);
          setToast("success", "Environment scan complete.");
        });
        return;
      }
      if (key.char === "k") {
        state.modal = {
          kind: "input",
          id: "env-key-edit",
          title: "Set GEMINI_API_KEY in .env",
          subtitle: "Paste Google AI Studio key (leave blank to clear):",
          value: state.envValues.GEMINI_API_KEY ?? "",
          masked: true,
          meta: { key: "GEMINI_API_KEY" },
        };
        draw();
        return;
      }
      if (key.char === "s") {
        await applySetupPresetToDisk(state.setupPreset, "start");
        return;
      }
      if (key.name === "enter") {
        const picked = items[state.setupIndex];
        if (!picked) return;
        if ("preset" in picked && picked.preset) {
          state.setupPreset = picked.preset;
          setToast("info", `Selected preset: ${picked.preset} (choose Save & Start below)`);
          draw();
        } else if (picked.id === "action:set-gemini-key") {
          state.modal = {
            kind: "input",
            id: "env-key-edit",
            title: "Set GEMINI_API_KEY in .env",
            subtitle: "Paste Google AI Studio key (leave blank to clear):",
            value: state.envValues.GEMINI_API_KEY ?? "",
            masked: true,
            meta: { key: "GEMINI_API_KEY" },
          };
          draw();
        } else if (picked.id === "action:save-start") {
          await applySetupPresetToDisk(state.setupPreset, "start");
        } else if (picked.id === "action:save-only") {
          await applySetupPresetToDisk(state.setupPreset, "none");
        } else if (picked.id === "action:save-calibrate") {
          await applySetupPresetToDisk(state.setupPreset, "calibrate");
        }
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
              { label: "gemini-flash", hint: "gemini-2.5-flash-lite / flash", value: "gemini-flash" },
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
          const selIdx = Math.max(
            0,
            options.findIndex((o) => o.value === row.valueText),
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
          state.modal = {
            kind: "input",
            id: "custom-provider-step1",
            title: "Add Custom Provider — Provider ID",
            subtitle: "Short slug (e.g. vllm, azure-prod, local-proxy):",
            value: "custom-openai",
          };
          draw();
          return;
        }
        const prov = providers[state.modelsIndex];
        if (!prov) return;

        if (key.name === "enter" || key.name === "space") {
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
      if (key.name === "up" || key.char === "k") {
        state.keysIndex =
          (state.keysIndex - 1 + MANAGED_ENV_KEYS.length) % MANAGED_ENV_KEYS.length;
        draw();
        return;
      }
      if (key.name === "down" || key.char === "j") {
        state.keysIndex = (state.keysIndex + 1) % MANAGED_ENV_KEYS.length;
        draw();
        return;
      }
      const entry = MANAGED_ENV_KEYS[state.keysIndex];
      if (!entry) return;

      if (key.name === "enter") {
        state.modal = {
          kind: "input",
          id: "env-key-edit",
          title: `Set ${entry.key}`,
          subtitle: `${entry.label} (saved to ${path.basename(state.envPath)}):`,
          value: state.envValues[entry.key] || process.env[entry.key] || "",
          masked: true,
          meta: { key: entry.key },
        };
        draw();
        return;
      }
      if (key.char === "x" || key.name === "delete" || key.name === "backspace") {
        upsertEnvVars(state.envPath, { [entry.key]: "" });
        state.envValues = readEnvFile(state.envPath).values;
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
      eventChain = eventChain.then(async () => {
        for (const k of keys) {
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
      resolveExit();
    },
  });

  draw();
  void refreshRuntimeData();
  void refreshDiscovery(false);

  const timer = setInterval(() => {
    if (!running || state.modal || modalLock) return;
    void refreshRuntimeData();
  }, 2000);
  timer.unref();

  try {
    await exitPromise;
  } finally {
    clearInterval(timer);
    screen.stop();
  }
}
