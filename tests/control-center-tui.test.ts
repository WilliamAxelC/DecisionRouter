import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
