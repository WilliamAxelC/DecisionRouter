import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  updateClassifierSettings,
  upsertCustomProviderRaw,
  upsertProviderAuthHeadersRaw,
  validateRawConfig,
} from "../src/config/editor.js";
import { loadConfig } from "../src/config/loader.js";
import { RouterConfigSchema } from "../src/config/schema.js";
import {
  buildEffectiveEnv,
  collectCandidateOptions,
  collectProviderTestCandidates,
  collectTierTestCandidates,
  createInitialTuiState,
  formatModelTestBadge,
  formatModelTestReportLines,
  renderTuiFrame,
  type BackgroundJobState,
  type TuiTab,
} from "../src/tui/app.js";
import {
  isUnicodeSupported,
  padAnsi,
  parseRawKeyBuffer,
  renderBar,
  renderBox,
  stripAnsi,
  truncateAnsi,
  visibleLength,
  wrapAnsi,
} from "../src/tui/screen.js";
import { buildConfigFromWizardAnswers, writeSetupConfig } from "../src/tui/setup.js";
import {
  autoPopulateTiersFromDraft,
  buildAcpAgentFromExtraPreset,
  buildConfigFromWizardDraft,
  createSetupWizardState,
  discoverAcpAgentTemplates,
  filterDiscoveredAcpModels,
  getWizardEnabledPool,
  getWizardStepsForSource,
  probeOpenAICompatModels,
  type WizardStep,
} from "../src/tui/setup-wizard.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  }
});

describe("Terminal screen utilities & cross-platform key parser", () => {
  it("handles ANSI truncation, padding, box framing, and Unicode detection", () => {
    const styled = "\x1b[36mHello World From DecisionRouter\x1b[0m";
    expect(stripAnsi(styled)).toBe("Hello World From DecisionRouter");
    expect(visibleLength(styled)).toBe(31);

    const clipped = truncateAnsi(styled, 10);
    expect(visibleLength(clipped)).toBe(10);
    expect(clipped.endsWith("\x1b[0m")).toBe(true);

    const padded = padAnsi("\x1b[32mOK\x1b[0m", 8, "right");
    expect(visibleLength(padded)).toBe(8);
    expect(stripAnsi(padded)).toBe("      OK");

    const box = renderBox("Status", ["Line 1", "A very long line that should clip cleanly"], 30, true);
    expect(box.length).toBe(4);
    for (const line of box) {
      expect(visibleLength(line)).toBe(30);
    }

    const asciiBox = renderBox("ASCII", ["Hello"], 20, false);
    expect(stripAnsi(asciiBox[0])).toContain("+");

    expect(stripAnsi(renderBar(0.5, 10, false))).toBe("#####-----");

    expect(isUnicodeSupported({ WT_SESSION: "1" }, "win32")).toBe(true);
    expect(isUnicodeSupported({ PSModulePath: "C:\\PS" }, "win32")).toBe(true);
    expect(isUnicodeSupported({ NO_UNICODE: "1", WT_SESSION: "1" }, "win32")).toBe(false);
    expect(isUnicodeSupported({ TERM: "dumb" }, "linux")).toBe(false);
  });

  it("normalizes Windows ConPTY, SS3 arrows, backspace, and pasted text", () => {
    const parsedArrows = parseRawKeyBuffer(
      Buffer.from("\x1bOA\x1b[B\x1bOC\x1b[D\x1b[Z\x1b[5~\x1b[6~\x1b[H\x1b[F\x1b[3~"),
    );
    expect(parsedArrows.map((k) => k.name)).toEqual([
      "up",
      "down",
      "right",
      "left",
      "shift-tab",
      "pageup",
      "pagedown",
      "home",
      "end",
      "delete",
    ]);

    const parsedEdits = parseRawKeyBuffer(Buffer.from("\r\n\x08\x7f\t\x1b\x03"));
    expect(parsedEdits.map((k) => k.name)).toEqual([
      "enter",
      "backspace",
      "backspace",
      "tab",
      "escape",
      "ctrl-c",
    ]);

    const pasted = parseRawKeyBuffer(Buffer.from("AIza Key1"));
    expect(pasted.map((k) => k.char).join("")).toBe("AIza Key1");

    const ctrlEdits = parseRawKeyBuffer(Buffer.from("\x15\x17"));
    expect(ctrlEdits.map((k) => k.name)).toEqual(["ctrl-u", "ctrl-w"]);
  });

  it("computes display column widths accurately for wide glyphs and combining marks", () => {
    expect(visibleLength("ok✓")).toBe(3);
    expect(visibleLength("中A")).toBe(3);
    expect(visibleLength("e\u0301")).toBe(1);
    const trunc = truncateAnsi("\x1b[36mHello世界\x1b[0m", 7);
    expect(trunc).toBeTruthy();
    expect(visibleLength(trunc)).toBeLessThanOrEqual(7);
    expect(stripAnsi(trunc)).toBe("Hello…");
  });

  it("wraps long plain and ANSI-styled lines without dropping tokens or overflowing width", () => {
    expect(wrapAnsi("short line", 40)).toEqual(["short line"]);

    const wrappedPlain = wrapAnsi(
      "alpha beta gamma delta-super-long-token-without-spaces-1234567890",
      18,
    );
    expect(wrappedPlain.length).toBeGreaterThan(2);
    for (const line of wrappedPlain) {
      expect(visibleLength(line)).toBeLessThanOrEqual(18);
    }
    expect(stripAnsi(wrappedPlain.join(" "))).toContain("1234567890");

    const styled = `\x1b[31mError from gateway: upstream_token_quota_exceeded_request_id_abcdef123456\x1b[0m`;
    const wrappedStyled = wrapAnsi(styled, 24);
    expect(wrappedStyled.length).toBeGreaterThan(2);
    for (const line of wrappedStyled) {
      expect(visibleLength(line)).toBeLessThanOrEqual(24);
      expect(line.endsWith("\x1b[0m")).toBe(true);
    }
    expect(wrappedStyled[1].startsWith("\x1b[31m")).toBe(true);
    expect(wrappedStyled.map(stripAnsi).join("")).toContain("request_id_abcdef123456");
  });
});

describe("Control Center TUI frame renderer", () => {
  it("opens on setup when config.yaml is missing and renders all tabs & modals within terminal bounds", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dr-tui-"));
    tempDirs.push(dir);
    const missingCfg = path.join(dir, "config.yaml");

    const firstRun = createInitialTuiState({ configPath: missingCfg });
    expect(firstRun.configExists).toBe(false);
    expect(firstRun.tab).toBe("setup");

    // Now create config.yaml and verify default tab is dashboard
    const { yaml } = buildConfigFromWizardAnswers({
      preset: "gemini-free",
      acpProfiles: [],
      defaultProfile: "auto:quality",
      autoCalibrate: true,
      cascadeVerifyEnabled: true,
      allowSelfAnswer: true,
      host: "127.0.0.1",
      port: 4000,
      includeCodingSpecialist: true,
    });
    writeSetupConfig(missingCfg, yaml);

    const state = createInitialTuiState({ configPath: missingCfg, unicode: true });
    expect(state.configExists).toBe(true);
    expect(state.tab).toBe("dashboard");

    const tabs: TuiTab[] = ["dashboard", "setup", "settings", "models", "keys", "logs"];
    const sizes = [
      { cols: 80, rows: 24 },
      { cols: 120, rows: 36 },
    ];

    for (const { cols, rows } of sizes) {
      for (const tab of tabs) {
        state.tab = tab;
        if (tab === "models") {
          state.modelsSubView = "tiers";
          const f1 = renderTuiFrame(state, cols, rows);
          expect(f1.length).toBeLessThanOrEqual(rows);
          for (const line of f1) expect(visibleLength(line)).toBeLessThanOrEqual(cols);

          state.modelsSubView = "providers";
          const f2 = renderTuiFrame(state, cols, rows);
          expect(f2.length).toBeLessThanOrEqual(rows);
          for (const line of f2) expect(visibleLength(line)).toBeLessThanOrEqual(cols);
          expect(f2.map(stripAnsi).join("\n")).toContain("Add Custom API Provider");
        } else {
          const frame = renderTuiFrame(state, cols, rows);
          expect(frame.length).toBeLessThanOrEqual(rows);
          for (const line of frame) {
            expect(visibleLength(line)).toBeLessThanOrEqual(cols);
          }
          if (tab === "keys") {
            expect(frame.map(stripAnsi).join("\n")).toContain("Add Custom API Key");
          }
        }
      }
    }

    // Dynamic custom provider env var appears in [5] Keys (scrollable down to end)
    state.rawConfig = {
      ...state.rawConfig,
      providers: {
        ...(state.rawConfig.providers as Record<string, unknown>),
        "custom-gw": {
          type: "openai",
          baseUrl: "https://gw.example.com/v1",
          apiKey: "${MY_CUSTOM_GATEWAY_KEY:-}",
          models: { "gw-model": {} },
        },
      },
    };
    state.tab = "keys";
    state.keysIndex = 15;
    const keysHuaweiFrame = renderTuiFrame(state, 80, 24);
    expect(keysHuaweiFrame.map(stripAnsi).join("\n")).toContain("HUAWEI_ASCEND_API_KEY");
    state.keysIndex = 17;
    const keysDynamicFrame = renderTuiFrame(state, 80, 24);
    expect(keysDynamicFrame.map(stripAnsi).join("\n")).toContain("MY_CUSTOM_GATEWAY_KEY");

    // Verify modal overlays stay strictly inside 80x24
    state.tab = "keys";
    state.modal = {
      kind: "input",
      id: "env-key-edit",
      title: "Set GEMINI_API_KEY",
      subtitle: "Paste key:",
      value: "secret-api-key-value",
      masked: true,
    };
    const modalFrame = renderTuiFrame(state, 80, 24);
    expect(modalFrame.length).toBeLessThanOrEqual(24);
    const modalText = modalFrame.map(stripAnsi).join("\n");
    expect(modalText).toContain("Set GEMINI_API_KEY");
    expect(modalText).not.toContain("secret-api-key-value");
    for (const line of modalFrame) {
      expect(visibleLength(line)).toBeLessThanOrEqual(80);
    }

    state.modal = {
      kind: "select",
      id: "setting-select",
      title: "Choose Mode",
      options: [
        { label: "gemini-decisions", value: "gemini-decisions" },
        { label: "heuristic-only", value: "heuristic-only" },
      ],
      selectedIndex: 0,
    };
    const selectFrame = renderTuiFrame(state, 80, 24);
    expect(selectFrame.length).toBeLessThanOrEqual(24);
    for (const line of selectFrame) {
      expect(visibleLength(line)).toBeLessThanOrEqual(80);
    }
  });
});

describe("5-step ACP / API / 3-Tier / Classifier Setup Wizard", () => {
  it("adapts steps per source mode, builds validated ACP/Hybrid/API configs without secret leaks", () => {
    expect(getWizardStepsForSource("acp")).toEqual([
      "source",
      "acp",
      "tiers",
      "classifier",
      "review",
    ]);
    expect(getWizardStepsForSource("api")).toEqual([
      "source",
      "api",
      "tiers",
      "classifier",
      "review",
    ]);
    expect(getWizardStepsForSource("hybrid")).toEqual([
      "source",
      "acp",
      "api",
      "tiers",
      "classifier",
      "review",
    ]);

    // 1. ACP-only generic agent (no thinking suffix) + heuristic classifier
    const acpOnly = createSetupWizardState({
      configExists: false,
      discovery: null,
      envValues: {},
      binDir: os.tmpdir(),
      homeDir: os.tmpdir(),
    });
    acpOnly.sourceMode = "acp";
    acpOnly.acpAgents.forEach((a) => {
      a.enabled = a.id === "claude-code-acp";
    });
    const claudeAcp = acpOnly.acpAgents.find((a) => a.id === "claude-code-acp")!;
    claudeAcp.models = ["claude-haiku-4-5", "claude-sonnet-4-6", "claude-opus-4-6"];
    acpOnly.classifierKind = "heuristic";
    autoPopulateTiersFromDraft(acpOnly, true);

    expect(getWizardEnabledPool(acpOnly).every((c) => c.ref.provider === "claude-code-acp")).toBe(true);
    const acpBuilt = buildConfigFromWizardDraft(acpOnly, {});
    expect(RouterConfigSchema.parse(acpBuilt.config)).toBeTruthy();
    expect(acpBuilt.config.providers["claude-code-acp"].acpCommand).toBe(claudeAcp.command);
    expect(acpBuilt.config.providers["claude-code-acp"].acpThinkingSuffix).toBe(false);
    expect(acpBuilt.config.decisionModel.provider).toBe("heuristic");
    expect(acpBuilt.preflight.ok).toBe(true);

    // 2. Hybrid: ACP + Gemini + Custom OpenAI-compat + Ollama classifier
    const hybrid = createSetupWizardState({
      configExists: false,
      discovery: {
        discoveredAt: new Date().toISOString(),
        envKeys: {
          geminiKeyCount: 1,
          geminiKeyNames: ["GEMINI_API_KEY"],
          providers: {},
          hasAnthropic: false,
          hasOpenAI: false,
        },
        acpProfiles: [{ profile: "agy", command: "agy", available: true }],
        acpAvailableModels: [],
        ollamaModels: ["qwen3.5:9b"],
        lmStudioModels: [],
        geminiModelProbes: [],
      },
      envValues: { GEMINI_API_KEY: "AIza-SECRET-DO-NOT-LEAK" },
    });
    hybrid.sourceMode = "hybrid";
    hybrid.acpAgents.find((a) => a.id === "agy")!.enabled = true;
    hybrid.apiProviders.find((p) => p.id === "gemini")!.enabled = true;
    hybrid.apiProviders.push({
      id: "vllm-local",
      label: "Custom vLLM",
      type: "openai",
      enabled: true,
      baseUrl: "http://127.0.0.1:8000/v1",
      envKeyName: "CUSTOM_KEY",
      needsApiKey: true,
      models: ["qwen2.5-coder:32b"],
      liveModels: [],
      custom: true,
    });
    hybrid.classifierKind = "openai-compat";
    hybrid.classifierBaseUrl = "http://127.0.0.1:11434/v1";
    hybrid.classifierModelId = "qwen3.5:9b";
    hybrid.classifierEnvKey = undefined;
    autoPopulateTiersFromDraft(hybrid, true);
    hybrid.tier2 = [{ provider: "vllm-local", model: "qwen2.5-coder:32b" }];

    const hybMissingBuilt = buildConfigFromWizardDraft(hybrid, {
      GEMINI_API_KEY: "AIza-SECRET-DO-NOT-LEAK",
    });
    expect(hybMissingBuilt.preflight.requiredMissingKeys).toContain("CUSTOM_KEY");

    const hybBuilt = buildConfigFromWizardDraft(hybrid, {
      GEMINI_API_KEY: "AIza-SECRET-DO-NOT-LEAK",
      CUSTOM_KEY: "sk-SECRET-CUSTOM",
    });
    expect(hybBuilt.yaml).not.toContain("AIza-SECRET-DO-NOT-LEAK");
    expect(hybBuilt.yaml).not.toContain("sk-SECRET-CUSTOM");
    expect(hybBuilt.yaml).toContain("${GEMINI_API_KEY:-}");
    expect(hybBuilt.yaml).toContain("${CUSTOM_KEY:-}");
    expect(hybBuilt.config.decisionModel.provider).toBe("openai");
    expect(hybBuilt.preflight.requiredMissingKeys).toEqual([]);

    // 3. API-only + Anthropic classifier
    const apiOnly = createSetupWizardState({
      configExists: false,
      discovery: null,
      envValues: { ANTHROPIC_API_KEY: "sk-ant-secret" },
    });
    apiOnly.sourceMode = "api";
    apiOnly.apiProviders.find((p) => p.id === "anthropic")!.enabled = true;
    apiOnly.classifierKind = "anthropic";
    apiOnly.classifierModelId = "claude-haiku-4-5";
    autoPopulateTiersFromDraft(apiOnly, true);

    const apiBuilt = buildConfigFromWizardDraft(apiOnly, {
      ANTHROPIC_API_KEY: "sk-ant-secret",
    });
    expect(apiBuilt.config.decisionModel.provider).toBe("anthropic");
    expect(apiBuilt.preflight.ok).toBe(true);
    expect(apiBuilt.config.tiers.specialists.reasoning).toEqual([]);

    // 4. Legacy `providers.acp` preserves `usesProfiles` & `templateId: "agy"`, and custom Flash model persists
    const legacyAcpWiz = createSetupWizardState({
      configExists: true,
      discovery: null,
      envValues: { GEMINI_API_KEY: "AIza-legacy" },
      rawConfig: {
        providers: {
          acp: { type: "acp", acpProfiles: ["agy", "agy2"], models: { "gemini-4-hydrogen": {} } },
          gemini: { type: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta", models: { "gemini-3.5-flash-lite": {} } },
        },
        decisionModel: {
          provider: "gemini",
          apiKeys: ["${GEMINI_API_KEY:-}"],
          models: [{ id: "gemini-3.5-flash-lite", api: "generateContent", rpm: 15, rpd: 1000 }],
        },
      },
    });
    const legacyAcpAgent = legacyAcpWiz.acpAgents.find((a) => a.id === "acp")!;
    expect(legacyAcpAgent).toBeDefined();
    expect(legacyAcpAgent.usesProfiles).toBe(true);
    expect(legacyAcpAgent.templateId).toBe("agy");
    expect(legacyAcpWiz.classifierKind).toBe("gemini-flash");
    expect(legacyAcpWiz.classifierModelId).toBe("gemini-3.5-flash-lite");
    const legacyRebuilt = buildConfigFromWizardDraft(legacyAcpWiz, { GEMINI_API_KEY: "AIza-legacy" });
    expect(legacyRebuilt.config.decisionModel.models[0].id).toBe("gemini-3.5-flash-lite");
  });

  it("renders all 6 wizard steps and form/checklist modals strictly within 80x24 and 120x36", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dr-wiz-tui-"));
    tempDirs.push(dir);
    const state = createInitialTuiState({
      configPath: path.join(dir, "config.yaml"),
      standaloneSetup: true,
      unicode: true,
    });
    state.wizard.sourceMode = "hybrid";
    state.wizard.acpAgents[0].enabled = true;
    state.wizard.apiProviders[0].enabled = true;
    autoPopulateTiersFromDraft(state.wizard, true);

    const steps: WizardStep[] = ["source", "acp", "api", "tiers", "classifier", "review"];
    for (const { cols, rows } of [
      { cols: 80, rows: 24 },
      { cols: 120, rows: 36 },
    ]) {
      for (const step of steps) {
        state.modal = null;
        state.wizard.step = step;
        const frame = renderTuiFrame(state, cols, rows);
        expect(frame.length).toBeLessThanOrEqual(rows);
        for (const line of frame) {
          expect(visibleLength(line)).toBeLessThanOrEqual(cols);
        }
        const joined = frame.map(stripAnsi).join("\n");
        // Standalone setup omits main 6-tab bar
        expect(joined).not.toContain("[1] Dashboard");
        if (cols >= 112 && step !== "source") {
          expect(joined).toContain("Live Draft Summary");
        }
        if (step === "acp") {
          expect(joined).toContain("Add Custom ACP Agent");
        }
        if (step === "api") {
          expect(joined).toContain("Add Custom API Provider");
        }
        if (step === "review") {
          expect(joined).toContain("[g] Jump Step");
          expect(joined).toContain("(write config.yaml + .bak)");
          expect(joined).toContain("Client Model: auto:quality");
        }
      }
    }

    // Form modal within 80x24
    state.wizard.step = "acp";
    state.modal = {
      kind: "form",
      id: "wizard-acp-form",
      title: "Add Custom ACP Agent",
      subtitle: "Specify any ACP CLI command + args + models",
      fields: [
        { key: "id", label: "Agent ID", value: "claude-code-acp" },
        { key: "command", label: "Command", value: "npx" },
        { key: "args", label: "Args", value: "-y @zed-industries/claude-agent-acp" },
        { key: "models", label: "Models", value: "claude-sonnet-4-6, claude-opus-4-6" },
        { key: "thinkingSuffix", label: "Think Sfx", kind: "enum", options: ["no", "yes"], value: "no" },
      ],
      focusIndex: 1,
      buttonIndex: 0,
    };
    const formFrame = renderTuiFrame(state, 80, 24);
    expect(formFrame.length).toBeLessThanOrEqual(24);
    for (const l of formFrame) expect(visibleLength(l)).toBeLessThanOrEqual(80);
    expect(formFrame.map(stripAnsi).join("\n")).toContain("Add Custom ACP Agent");

    // Checklist modal within 80x24
    state.modal = {
      kind: "checklist",
      id: "wizard-model-checklist",
      title: "Models for ACP 'claude-code-acp'",
      items: [
        { label: "claude-sonnet-4-6", hint: "probed", value: "claude-sonnet-4-6", checked: true },
        { label: "claude-opus-4-6", hint: "probed", value: "claude-opus-4-6", checked: false },
      ],
      selectedIndex: 0,
      allowAddCustom: true,
    };
    const chkFrame = renderTuiFrame(state, 80, 24);
    expect(chkFrame.length).toBeLessThanOrEqual(24);
    for (const l of chkFrame) expect(visibleLength(l)).toBeLessThanOrEqual(80);
    expect(chkFrame.map(stripAnsi).join("\n")).toContain("[x] claude-sonnet-4-6");

    // ACP Env form & API Headers form stay strictly within 80x24
    state.wizard.step = "acp";
    state.modal = {
      kind: "form",
      id: "wizard-acp-env-form",
      title: "ACP Environment Vars: noc-cowork",
      subtitle: "Isolated workspace/secret/PATH vars for this ACP child process",
      fields: [
        { key: "var:QWENPAW_WORKING_DIR", label: "WORKING_DIR", value: "C:\\Users\\demo\\.noccowork" },
        { key: "var:QWENPAW_SECRET_DIR", label: "SECRET_DIR", value: "C:\\Users\\demo\\.noccowork.secret" },
        { key: "__add__", label: "Set/Del Var", value: "" },
      ],
      focusIndex: 0,
      buttonIndex: 0,
    };
    const envFormFrame = renderTuiFrame(state, 80, 24);
    expect(envFormFrame.length).toBeLessThanOrEqual(24);
    for (const l of envFormFrame) expect(visibleLength(l)).toBeLessThanOrEqual(80);

    state.wizard.step = "api";
    state.modal = {
      kind: "form",
      id: "wizard-api-form",
      title: "Add Custom API / Local Provider",
      subtitle: "OpenAI-compat, Anthropic-compat, or Gemini-compat endpoint",
      fields: [
        { key: "id", label: "Provider ID", value: "my-gateway" },
        { key: "type", label: "Protocol", kind: "enum", options: ["openai", "anthropic", "gemini"], value: "openai" },
        { key: "baseUrl", label: "Base URL", value: "https://gw.example.com/v1" },
        { key: "envKeyName", label: "Env Var", value: "MY_GATEWAY_API_KEY" },
        { key: "secretValue", label: "API Key", value: "sk-secret", masked: true },
        { key: "models", label: "Models", value: "gpt-4o-mini, deepseek-chat" },
      ],
      focusIndex: 4,
      buttonIndex: 0,
    };
    const apiFormFrame = renderTuiFrame(state, 80, 24);
    expect(apiFormFrame.length).toBeLessThanOrEqual(24);
    for (const l of apiFormFrame) expect(visibleLength(l)).toBeLessThanOrEqual(80);
    const apiFormText = apiFormFrame.map(stripAnsi).join("\n");
    expect(apiFormText).toContain("Add Custom API / Local Provider");
    expect(apiFormText).not.toContain("sk-secret");

    state.wizard.step = "api";
    state.modal = {
      kind: "form",
      id: "wizard-api-headers-form",
      title: "Auth Header & Params: custom-gw",
      fields: [
        { key: "authHeader", label: "Auth Header", value: "api-key" },
        { key: "authPrefix", label: "Auth Prefix", value: "" },
        { key: "queryParams", label: "QueryParams", value: "api-version=2024-10-21" },
        { key: "headers", label: "Headers", value: "X-Title:DecisionRouter" },
      ],
      focusIndex: 0,
      buttonIndex: 0,
    };
    const hdrFormFrame = renderTuiFrame(state, 80, 24);
    expect(hdrFormFrame.length).toBeLessThanOrEqual(24);
    for (const l of hdrFormFrame) expect(visibleLength(l)).toBeLessThanOrEqual(80);
  });

  it("discovers QwenPaw-family Windows ACP presets cleanly, emits acpEnv & custom API headers, and probes OpenAI-compat /models", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dr-qwenpaw-wiz-"));
    tempDirs.push(dir);
    const progRoot = path.join(dir, "Programs");
    const fakeHome = path.join(dir, "home", "tester");

    for (const folder of ["NOC Cowork", "GDEClaw", "CSIO_CoDev_Studio"]) {
      const scriptsDir = path.join(progRoot, folder, "Scripts");
      fs.mkdirSync(scriptsDir, { recursive: true });
      fs.writeFileSync(path.join(scriptsDir, "qwenpaw.exe"), "");
    }

    const discovered = discoverAcpAgentTemplates({
      homeDir: fakeHome,
      env: { PATH: "" },
      platform: "win32",
      extraSearchRoots: [progRoot],
    });

    const noc = discovered.find((a) => a.id === "noc-cowork")!;
    const gde = discovered.find((a) => a.id === "gdeclaw")!;
    const csio = discovered.find((a) => a.id === "csio-codev")!;
    expect(noc.availability).toBe("bin");
    expect(noc.command).toBe(path.join(progRoot, "NOC Cowork", "Scripts", "qwenpaw.exe"));
    expect(noc.args).toEqual(["acp", "--agent", "default", "--local-diagnostics"]);
    expect(noc.env).toEqual({
      QWENPAW_WORKING_DIR: path.win32.join(fakeHome, ".noccowork"),
      QWENPAW_SECRET_DIR: path.win32.join(fakeHome, ".noccowork.secret"),
      PYTHONNOUSERSITE: "1",
    });
    expect(gde.env.QWENPAW_WORKING_DIR).toBe(path.win32.join(fakeHome, ".gdeclaw"));
    expect(csio.env.QWENPAW_SECRET_DIR).toBe(path.win32.join(fakeHome, ".saworkbench.secret"));

    const kimiPreset = buildAcpAgentFromExtraPreset("kimi", { env: { PATH: "" } })!;
    expect(kimiPreset.command).toBe("kimi");
    expect(kimiPreset.args).toEqual(["acp"]);

    const wiz = createSetupWizardState({
      configExists: false,
      discovery: null,
      envValues: { AZ_KEY: "az-secret-val" },
      binDir: dir,
      homeDir: fakeHome,
    });
    const huaweiAscend = wiz.apiProviders.find((p) => p.id === "huawei-ascend")!;
    expect(huaweiAscend.baseUrl).toBe("http://models.ascend.huawei.com/v1");
    expect(huaweiAscend.envKeyName).toBe("HUAWEI_ASCEND_API_KEY");

    const apiStepState = createInitialTuiState({
      configExists: false,
      discovery: null,
      envValues: {},
      configPath: path.join(dir, "config.yaml"),
      binDir: dir,
    });
    apiStepState.tab = "setup";
    apiStepState.wizard.step = "api";
    apiStepState.wizard.apiIdx = 0;
    const apiStepFrame = renderTuiFrame(apiStepState, 80, 24);
    expect(apiStepFrame.length).toBeLessThanOrEqual(24);
    for (const line of apiStepFrame) expect(visibleLength(line)).toBeLessThanOrEqual(80);
    expect(apiStepFrame.map(stripAnsi).join("\n")).toContain("models.ascend.huawei.com");

    noc.enabled = true;
    wiz.acpAgents.push(noc);
    wiz.apiProviders.push({
      id: "azure-gw",
      label: "Custom Azure",
      type: "openai",
      enabled: true,
      baseUrl: "https://example.openai.azure.com/openai/deployments/gpt-4o",
      envKeyName: "AZ_KEY",
      needsApiKey: true,
      authHeader: "api-key",
      authPrefix: "",
      queryParams: { "api-version": "2024-10-21" },
      headers: { "X-Env": "dev" },
      models: ["gpt-4o"],
      liveModels: [],
      custom: true,
    });
    wiz.sourceMode = "hybrid";
    wiz.tier1 = [{ provider: "azure-gw", model: "gpt-4o" }];
    wiz.tier2 = [{ provider: "noc-cowork", model: "default" }];
    wiz.tier3 = [{ provider: "noc-cowork", model: "default" }];

    const built = buildConfigFromWizardDraft(wiz, { AZ_KEY: "az-secret-val" });
    expect(built.config.providers["noc-cowork"].acpEnv).toEqual(noc.env);
    expect(built.config.providers["azure-gw"].authHeader).toBe("api-key");
    expect(built.config.providers["azure-gw"].authPrefix).toBe("");
    expect(built.config.providers["azure-gw"].queryParams).toEqual({
      "api-version": "2024-10-21",
    });
    expect(built.yaml).not.toContain("az-secret-val");

    // Live /models probe against custom OpenAI-compat HTTP mock
    let sawAuthAndQuery = false;
    const server = http.createServer((req, res) => {
      sawAuthAndQuery =
        req.headers["api-key"] === "gw-key" &&
        Boolean(req.url?.includes("/models?api-version=2024-10-21"));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "qwen3-32b" }, { id: "gpt-4o" }] }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address() as { port: number };
    try {
      const probed = await probeOpenAICompatModels({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        apiKey: "gw-key",
        authHeader: "api-key",
        authPrefix: "",
        queryParams: { "api-version": "2024-10-21" },
        timeoutMs: 3_000,
      });
      expect(probed.ok).toBe(true);
      expect(sawAuthAndQuery).toBe(true);
      expect(probed.models).toEqual(["qwen3-32b", "gpt-4o"]);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

describe("Non-blocking Background Calibration/Benchmark UI & Custom API Helpers", () => {
  it("renders running and completed background jobs cleanly at 80x24, 120x36, and across non-dashboard tabs", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dr-tui-jobs-"));
    tempDirs.push(dir);
    const cfgPath = path.join(dir, "config.yaml");
    const { yaml } = buildConfigFromWizardAnswers({
      preset: "gemini-free",
      acpProfiles: [],
      defaultProfile: "auto:quality",
      autoCalibrate: true,
      cascadeVerifyEnabled: true,
      allowSelfAnswer: true,
      host: "127.0.0.1",
      port: 4000,
      includeCodingSpecialist: true,
    });
    writeSetupConfig(cfgPath, yaml);

    const state = createInitialTuiState({ configPath: cfgPath, unicode: true });
    const runningCal: BackgroundJobState = {
      id: "cal-1",
      kind: "calibration",
      title: "Active Calibration (20 Probes)",
      status: "running",
      phase: "probe",
      completed: 9,
      total: 40,
      passed: 7,
      failed: 2,
      errors: 0,
      currentItem: "gemini/gemini-3.5-flash-lite · std-04 (120ms)",
      startedAtMs: Date.now() - 4000,
      recentEvents: [
        { text: "✓ gemini/gemini-3.5-flash-lite std-04 (standard) 120ms", ok: true },
        { text: "✗ gemini/gemini-3.5-flash-lite cpx-01 (complex) 210ms", ok: false },
      ],
    };
    state.backgroundJob = runningCal;
    state.jobSpinnerFrame = 2;

    for (const { cols, rows } of [
      { cols: 80, rows: 24 },
      { cols: 120, rows: 36 },
    ]) {
      state.tab = "dashboard";
      const dashFrame = renderTuiFrame(state, cols, rows);
      expect(dashFrame.length).toBeLessThanOrEqual(rows);
      for (const line of dashFrame) expect(visibleLength(line)).toBeLessThanOrEqual(cols);
      const dashText = dashFrame.map(stripAnsi).join("\n");
      expect(dashText).toContain("9/40 (23%)");
      expect(dashText).toContain("[v] Details");
      expect(dashText).toContain("[K] Cancel");
      expect(dashText).toContain("Benchmark Suite");
      expect(dashText).toContain("Add Custom API");
      if (cols >= 96) {
        expect(dashText).toContain("Client Mdl: auto:quality");
      } else {
        expect(dashText).toContain("Model:  auto:quality");
      }
      expect(dashText).toContain("Export Debug Bundle");

      // Switching tabs keeps live progress visible in global status bar
      state.tab = "logs";
      const logsFrame = renderTuiFrame(state, cols, rows);
      expect(logsFrame.length).toBeLessThanOrEqual(rows);
      for (const line of logsFrame) expect(visibleLength(line)).toBeLessThanOrEqual(cols);
      expect(logsFrame.map(stripAnsi).join("\n")).toContain("9/40 (23%)");
    }

    // Completed benchmark job summary renders cleanly
    state.tab = "dashboard";
    state.backgroundJob = {
      id: "bench-1",
      kind: "benchmark",
      title: "Benchmark (fast | ab-compare)",
      status: "done",
      phase: "summarize",
      completed: 24,
      total: 24,
      passed: 21,
      failed: 3,
      errors: 0,
      startedAtMs: Date.now() - 6000,
      finishedAtMs: Date.now(),
      summaryLine: "7/8 (87.5%) | avg 140ms | 65% cost saved",
      recentEvents: [],
    };
    const doneFrame = renderTuiFrame(state, 80, 24);
    expect(doneFrame.length).toBeLessThanOrEqual(24);
    for (const line of doneFrame) expect(visibleLength(line)).toBeLessThanOrEqual(80);
    const doneText = doneFrame.map(stripAnsi).join("\n");
    expect(doneText).toContain("DONE");
    expect(doneText).toContain("[v] View Full Report");
    expect(doneText).toContain("[X] Dismiss");

    // Verify Benchmark Config & Custom API Classifier modals fit strictly within 80x24
    state.modal = {
      kind: "form",
      id: "benchmark-config-form",
      title: "Benchmark Suite Configuration",
      subtitle: "fast=8 tasks | balanced=16 tasks | complete=32 tasks (non-blocking)",
      submitLabel: "Run",
      fields: [
        { key: "preset", label: "Preset", kind: "enum", options: ["fast", "balanced", "complete"], value: "fast" },
        { key: "mode", label: "Eval Mode", kind: "enum", options: ["router-only", "ab-compare", "model-compare", "routing-only"], value: "ab-compare" },
        { key: "profile", label: "Profile", kind: "enum", options: ["auto", "auto:quality"], value: "auto:quality" },
        { key: "classifier", label: "Classifier", kind: "enum", options: ["configured", "heuristic-only"], value: "configured" },
        { key: "concurrency", label: "Parallel", kind: "enum", options: ["1", "2", "4"], value: "2" },
        { key: "saveReport", label: "Save Files", kind: "enum", options: ["yes", "no"], value: "yes" },
      ],
      focusIndex: 0,
      buttonIndex: 0,
    };
    const benchForm = renderTuiFrame(state, 80, 24);
    expect(benchForm.length).toBeLessThanOrEqual(24);
    for (const line of benchForm) expect(visibleLength(line)).toBeLessThanOrEqual(80);
    const benchFormText = benchForm.map(stripAnsi).join("\n");
    expect(benchFormText).toContain("[ Run ]");
    expect(benchFormText).toContain("ab-compare");

    state.modal = {
      kind: "form",
      id: "settings-clf-custom-form",
      title: "Custom API Classifier",
      subtitle: "OpenAI-compat, Anthropic-compat, or Gemini-compat decision endpoint",
      fields: [
        { key: "provider", label: "Protocol", kind: "enum", options: ["openai", "anthropic", "gemini"], value: "openai" },
        { key: "baseUrl", label: "Base URL", value: "https://gw.example.com/v1" },
        { key: "modelId", label: "Model ID", value: "qwen3.5:9b" },
        { key: "envKeyName", label: "Env Var", value: "GW_KEY" },
        { key: "secretValue", label: "API Key", value: "secret-val", masked: true },
      ],
      focusIndex: 4,
      buttonIndex: 0,
    };
    const clfForm = renderTuiFrame(state, 80, 24);
    expect(clfForm.length).toBeLessThanOrEqual(24);
    for (const line of clfForm) expect(visibleLength(line)).toBeLessThanOrEqual(80);
    const clfText = clfForm.map(stripAnsi).join("\n");
    expect(clfText).toContain("Custom API Classifier");
    expect(clfText).not.toContain("secret-val");

    // Report info modal advertises export shortcut within 80x24 while help-overlay omits it
    state.modal = {
      kind: "info",
      id: "calibration-report",
      title: "Active Calibration Report",
      lines: ["Model Probe Results:", "  gemini/gemini-2.5-flash: 18/20 (90%)"],
      scroll: 0,
      exportSlug: "calibration-report",
    };
    const reportModalFrame = renderTuiFrame(state, 80, 24);
    expect(reportModalFrame.length).toBeLessThanOrEqual(24);
    for (const line of reportModalFrame) expect(visibleLength(line)).toBeLessThanOrEqual(80);
    expect(reportModalFrame.map(stripAnsi).join("\n")).toContain("e: export .md/.json");

    state.modal = {
      kind: "info",
      id: "help-overlay",
      title: "DecisionRouter Keyboard Shortcuts",
      lines: ["Global Navigation:"],
      scroll: 0,
    };
    const helpFrame = renderTuiFrame(state, 80, 24);
    expect(helpFrame.map(stripAnsi).join("\n")).not.toContain("e: export .md/.json");
  });

  it("preserves custom auth/headers on upsertCustomProviderRaw and configures customApi classifier cleanly", () => {
    let raw: Record<string, unknown> = { providers: {}, decisionModel: {} };
    raw = upsertCustomProviderRaw(raw, {
      id: "my-gw",
      type: "openai",
      baseUrl: "https://gw.example.com/v1",
      apiKeyEnvVar: "MY_GW_KEY",
      models: ["m1"],
    });
    raw = upsertProviderAuthHeadersRaw(raw, "my-gw", {
      authHeader: "api-key",
      authPrefix: "",
      queryParams: { "api-version": "2024-10-21" },
      headers: { "X-Custom": "1" },
    });
    // Editing models/URL via upsertCustomProviderRaw must NOT wipe existing headers/authHeader/authPrefix
    raw = upsertCustomProviderRaw(raw, {
      id: "my-gw",
      type: "openai",
      baseUrl: "https://gw2.example.com/v1",
      apiKeyEnvVar: "MY_GW_KEY",
      models: ["m1", "m2"],
    });
    const prov = (raw.providers as Record<string, Record<string, unknown>>)["my-gw"];
    expect(prov.baseUrl).toBe("https://gw2.example.com/v1");
    expect(prov.authHeader).toBe("api-key");
    expect(prov.authPrefix).toBe("");
    expect(prov.queryParams).toEqual({ "api-version": "2024-10-21" });
    expect(prov.headers).toEqual({ "X-Custom": "1" });

    raw = updateClassifierSettings(raw, {
      customApi: {
        provider: "openai",
        baseUrl: "http://127.0.0.1:11434/v1",
        modelId: "qwen3.5:9b",
      },
    });
    const parsed = RouterConfigSchema.parse(raw);
    expect(parsed.decisionModel.provider).toBe("openai");
    expect(parsed.decisionModel.baseUrl).toBe("http://127.0.0.1:11434/v1");
    expect(parsed.decisionModel.models[0].id).toBe("qwen3.5:9b");
    expect(parsed.decisionModel.apiKeys).toEqual([]);
  });

  it("resolves keys stored only in sibling .env across buildEffectiveEnv, validateRawConfig, and loadConfig", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dr-env-resolve-"));
    tempDirs.push(dir);
    const envVarName = "DR_TEST_ONLY_ENV_KEY_991";
    delete process.env[envVarName];
    fs.writeFileSync(path.join(dir, ".env"), `${envVarName}=secret-from-dotenv\n`, "utf8");
    const cfgPath = path.join(dir, "config.yaml");
    fs.writeFileSync(
      cfgPath,
      [
        "decisionModel:",
        "  provider: gemini",
        "  baseUrl: https://generativelanguage.googleapis.com/v1beta",
        `  apiKeys: ["\${${envVarName}:-}"]`,
        "  models:",
        "    - id: gemini-2.5-flash",
        "providers:",
        "  gw:",
        "    type: openai",
        "    baseUrl: https://example.com/v1",
        `    apiKey: "\${${envVarName}:-}"`,
        "    models:",
        "      m1: {}",
      ].join("\n"),
      "utf8",
    );

    const tuiState = createInitialTuiState({ configPath: cfgPath });
    expect(tuiState.envValues[envVarName]).toBe("secret-from-dotenv");
    const validatedFromTui = validateRawConfig(
      tuiState.rawConfig,
      buildEffectiveEnv(tuiState),
    );
    expect(validatedFromTui.decisionModel.apiKeys).toEqual(["secret-from-dotenv"]);
    expect(validatedFromTui.providers.gw.apiKey).toBe("secret-from-dotenv");

    try {
      const loaded = loadConfig(cfgPath);
      expect(loaded.config.decisionModel.apiKeys).toEqual(["secret-from-dotenv"]);
      expect(loaded.config.providers.gw.apiKey).toBe("secret-from-dotenv");
    } finally {
      delete process.env[envVarName];
    }
  });

  it("filters large QwenPaw ACP catalogs to active and custom configured models cleanly", () => {
    const bigCatalog = [
      ...Array.from({ length: 24 }, (_, i) => ({ modelId: `github-models:m-${i}` })),
      { modelId: "openai:o3" },
      { modelId: "volcengine:doubao-pro" },
      { modelId: "local-gw:qwen4-35b-a3b" },
      { modelId: "custom-gw:DeepSeek-V4-Flash" },
    ];
    const filtered = filterDiscoveredAcpModels(bigCatalog, {
      isQwenPaw: true,
      currentModelId: "local-gw:qwen4-35b-a3b",
    });
    expect(filtered).toEqual([
      "local-gw:qwen4-35b-a3b",
      "custom-gw:DeepSeek-V4-Flash",
    ]);
    expect(filtered).not.toContain("openai:o3");
  });

  it("expands info details modal nearly full terminal width and wraps long log lines cleanly", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dr-tui-wide-modal-"));
    tempDirs.push(dir);
    const cfgPath = path.join(dir, "config.yaml");
    const { yaml } = buildConfigFromWizardAnswers({
      preset: "gemini-free",
      acpProfiles: [],
      defaultProfile: "auto:quality",
      autoCalibrate: false,
      cascadeVerifyEnabled: true,
      allowSelfAnswer: true,
      host: "127.0.0.1",
      port: 4000,
    });
    writeSetupConfig(cfgPath, yaml);

    const state = createInitialTuiState({ configPath: cfgPath, unicode: true });
    const longLogLine =
      "  ! [retry][light-only] frn-08 (frontier) gw/model-fast 412ms err:HTTP 503 service temporarily overloaded at node-east-04 (req-id=req_tail_marker_9981)";
    state.modal = {
      kind: "info",
      id: "job-progress",
      title: "Live Progress — Benchmark",
      lines: [
        "Overview: 12/32 completed",
        longLogLine,
      ],
      scroll: 0,
      exportSlug: "benchmark-report",
    };

    // Wide terminal (170 cols): info modal expands to cols - 4 (166 cols) and renders the full log line untruncated
    const wideFrame = renderTuiFrame(state, 170, 36);
    expect(wideFrame.length).toBeLessThanOrEqual(36);
    for (const line of wideFrame) expect(visibleLength(line)).toBeLessThanOrEqual(170);
    const widePlain = wideFrame.map(stripAnsi);
    const boxTop = widePlain.find((l) => l.includes("Live Progress — Benchmark"));
    expect(boxTop).toBeDefined();
    expect(boxTop!.lastIndexOf("╮") - boxTop!.indexOf("╭") + 1).toBe(166);
    expect(widePlain.some((l) => l.includes(longLogLine.trim()))).toBe(true);
    expect(widePlain.join("\n")).toContain("req_tail_marker_9981");

    // Compact terminal (80x24): long log line wraps cleanly so tail marker remains visible inside <= 80 cols
    const narrowFrame = renderTuiFrame(state, 80, 24);
    expect(narrowFrame.length).toBeLessThanOrEqual(24);
    for (const line of narrowFrame) expect(visibleLength(line)).toBeLessThanOrEqual(80);
    const narrowPlain = narrowFrame.map(stripAnsi).join("\n");
    expect(narrowPlain).toContain("frn-08");
    expect(narrowPlain).toContain("req_tail_marker_9981");
    expect(narrowPlain).toContain("e: export .md/.json");

    // Head-to-head model checklist modal fits strictly within 80x24 and 120x36
    state.modal = {
      kind: "checklist",
      id: "benchmark-model-compare-select",
      title: "Head-to-Head Model Selection",
      subtitle: "Toggle models to compare (Space), [a] add provider/model, Enter to run:",
      items: [
        { label: "gemini/gemini-2.5-flash", hint: "gemini", value: "gemini/gemini-2.5-flash", checked: true },
        { label: "openai/gpt-4.1-mini", hint: "openai", value: "openai/gpt-4.1-mini", checked: true },
      ],
      selectedIndex: 0,
      allowAddCustom: true,
    };
    for (const { cols, rows } of [
      { cols: 80, rows: 24 },
      { cols: 120, rows: 36 },
    ]) {
      const f = renderTuiFrame(state, cols, rows);
      expect(f.length).toBeLessThanOrEqual(rows);
      for (const line of f) expect(visibleLength(line)).toBeLessThanOrEqual(cols);
      const t = f.map(stripAnsi).join("\n");
      expect(t).toContain("Head-to-Head Model Selection");
      expect(t).toContain("gemini/gemini-2.5-flash");
    }

    // [6] Logs -> Recent Decisions surfaces failover fallback summary & HTTP error status within bounds
    state.modal = null;
    state.tab = "logs";
    state.logsView = "decisions";
    state.recentDecisions = [
      {
        createdAtMs: Date.now() - 1000,
        protocol: "openai",
        requestedModel: "auto",
        profile: "auto:quality",
        tier: "standard",
        source: "heuristic",
        reason: "ok",
        selectedProvider: "oa",
        selectedModel: "light-healthy",
        decisionMs: 1.2,
        totalMs: 420,
        cacheSticky: false,
        escalated: false,
        failovers: 1,
        failoverSummary: "oa/broken (503: timeout) -> oa/light-healthy",
        inputTokens: 10,
        outputTokens: 5,
        cachedInputTokens: 0,
        estimatedCostUsd: 0.0001,
        baselineCostUsd: 0.001,
        statusCode: 200,
      },
      {
        createdAtMs: Date.now(),
        protocol: "openai",
        requestedModel: "auto",
        profile: "auto:quality",
        tier: "error",
        source: "error",
        reason: "Upstream error: all models down",
        selectedProvider: "oa",
        selectedModel: "broken",
        decisionMs: 0,
        totalMs: 110,
        cacheSticky: false,
        escalated: false,
        failovers: 0,
        failoverSummary: "all models down",
        inputTokens: 0,
        outputTokens: 0,
        cachedInputTokens: 0,
        estimatedCostUsd: 0,
        baselineCostUsd: 0,
        statusCode: 503,
      },
    ];
    for (const { cols, rows } of [
      { cols: 80, rows: 24 },
      { cols: 140, rows: 36 },
    ]) {
      const f = renderTuiFrame(state, cols, rows);
      expect(f.length).toBeLessThanOrEqual(rows);
      for (const line of f) expect(visibleLength(line)).toBeLessThanOrEqual(cols);
      const t = f.map(stripAnsi).join("\n");
      expect(t).toContain("[FALLBACK x1");
      expect(t).toContain("ERR 503");
    }
  });

  it("collectCandidateOptions only appends @LOW to ACP providers that support thinking suffixes", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dr-cand-opts-"));
    tempDirs.push(dir);
    const cfgPath = path.join(dir, "config.yaml");
    const state = createInitialTuiState(cfgPath);
    state.rawConfig = {
      providers: {
        agy: {
          type: "acp",
          acpProfiles: ["agy"],
          models: { "gemini-4-hydrogen": {} },
        },
        qwenpaw: {
          type: "acp",
          acpCommand: "qwenpaw",
          acpThinkingSuffix: false,
          models: { "qwenpaw:Qwen3.8": {} },
        },
        kimi: {
          type: "acp",
          acpCommand: "kimi",
          models: { "kimi-k2": {} },
        },
        explicitThink: {
          type: "acp",
          acpCommand: "custom-acp",
          acpThinkingSuffix: true,
          models: { "reasoner-x": {} },
        },
      },
    };
    const values = collectCandidateOptions(state).map((o) => o.value);
    expect(values).toContain("agy/gemini-4-hydrogen@LOW");
    expect(values).toContain("qwenpaw/qwenpaw:Qwen3.8");
    expect(values).not.toContain("qwenpaw/qwenpaw:Qwen3.8@LOW");
    expect(values).toContain("kimi/kimi-k2");
    expect(values).not.toContain("kimi/kimi-k2@LOW");
    expect(values).toContain("explicitThink/reasoner-x@LOW");
  });

  it("collects per-tier/provider test candidates, formats model test badges & reports, and renders Models page test hints within bounds", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dr-model-tests-"));
    tempDirs.push(dir);
    const state = createInitialTuiState({
      configPath: path.join(dir, "config.yaml"),
      initialTab: "models",
      unicode: true,
    });
    state.rawConfig = {
      providers: {
        openai: {
          type: "openai",
          baseUrl: "http://127.0.0.1:1/v1",
          apiKey: "k",
          models: {
            "fast-m": {},
            "smart-m": {},
          },
        },
        gemini: {
          type: "gemini",
          baseUrl: "https://generativelanguage.googleapis.com/v1beta",
          apiKey: "g",
          models: {
            "gemini-3.5-flash": {},
          },
        },
      },
      tiers: {
        trivial: [{ provider: "openai", model: "fast-m" }],
        standard: [
          { provider: "openai", model: "fast-m" },
          { provider: "gemini", model: "gemini-3.5-flash" },
        ],
        complex: [{ provider: "openai", model: "smart-m" }],
        frontier: [{ provider: "openai", model: "smart-m" }],
      },
    };

    expect(collectTierTestCandidates(state.rawConfig, "standard")).toEqual([
      { provider: "openai", model: "fast-m" },
      { provider: "gemini", model: "gemini-3.5-flash" },
    ]);
    expect(collectTierTestCandidates(state.rawConfig)).toEqual([
      { provider: "openai", model: "fast-m" },
      { provider: "gemini", model: "gemini-3.5-flash" },
      { provider: "openai", model: "smart-m" },
    ]);
    expect(collectProviderTestCandidates(state.rawConfig, "openai")).toEqual([
      { provider: "openai", model: "fast-m" },
      { provider: "openai", model: "smart-m" },
    ]);
    expect(collectProviderTestCandidates(state.rawConfig)).toHaveLength(3);

    const okRes = {
      candidateKey: "openai/fast-m",
      provider: "openai",
      model: "fast-m",
      ok: true,
      attempts: 1,
      latencyMs: 312.4,
    };
    const failRes = {
      candidateKey: "openai/smart-m",
      provider: "openai",
      model: "smart-m",
      ok: false,
      attempts: 2,
      latencyMs: 910,
      error: "HTTP 503 upstream overloaded",
    };
    state.modelTestResults = {
      "openai/fast-m": okRes,
      "openai/smart-m": failRes,
    };

    expect(stripAnsi(formatModelTestBadge(okRes, true))).toBe("✓ 312ms");
    expect(stripAnsi(formatModelTestBadge(failRes, true))).toBe("✗ FAIL");

    const reportLines = formatModelTestReportLines("Test openai Models", [okRes, failRes]);
    expect(reportLines[0]).toBe("Test openai Models — 1/2 OK");
    expect(reportLines.join("\n")).toContain("✓ OK   openai/fast-m (312ms)");
    expect(reportLines.join("\n")).toContain("✗ FAIL openai/smart-m (910ms) (2 attempts) | HTTP 503 upstream overloaded");

    for (const subView of ["tiers", "providers"] as const) {
      state.modelsSubView = subView;
      for (const { cols, rows } of [
        { cols: 80, rows: 24 },
        { cols: 120, rows: 36 },
      ]) {
        const frame = renderTuiFrame(state, cols, rows);
        expect(frame.length).toBeLessThanOrEqual(rows);
        for (const line of frame) {
          expect(visibleLength(line)).toBeLessThanOrEqual(cols);
        }
        const txt = frame.map(stripAnsi).join("\n");
        if (subView === "tiers") {
          expect(txt).toContain("p: test | T: test all");
          expect(txt).toContain("312ms");
          expect(txt).toContain("FAIL");
        } else {
          expect(txt).toContain("t: test model | T: test all");
          expect(txt).toContain("1/2");
        }
      }
    }
  });
});
