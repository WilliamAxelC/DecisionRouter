import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RouterConfigSchema } from "../src/config/schema.js";
import {
  createInitialTuiState,
  renderTuiFrame,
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
} from "../src/tui/screen.js";
import { buildConfigFromWizardAnswers, writeSetupConfig } from "../src/tui/setup.js";
import {
  autoPopulateTiersFromDraft,
  buildAcpAgentFromExtraPreset,
  buildConfigFromWizardDraft,
  createSetupWizardState,
  discoverAcpAgentTemplates,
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
    expect(visibleLength(trunc)).toBeLessThanOrEqual(7);
    expect(stripAnsi(trunc)).toBe("Hello…");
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
        } else {
          const frame = renderTuiFrame(state, cols, rows);
          expect(frame.length).toBeLessThanOrEqual(rows);
          for (const line of frame) {
            expect(visibleLength(line)).toBeLessThanOrEqual(cols);
          }
        }
      }
    }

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
        if (step === "review") {
          expect(joined).toContain("[g] Jump Step");
          expect(joined).toContain("(write config.yaml + .bak)");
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
    expect(noc.args).toEqual(["acp", "--agent", "default"]);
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
