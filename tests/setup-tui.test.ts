import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config/loader.js";
import { RouterConfigSchema } from "../src/config/schema.js";
import { AutoCalibrator } from "../src/router/auto-calibrator.js";
import {
  buildConfigFromWizardAnswers,
  discoverEnvironment,
  renderSetupPreview,
  runSetupTui,
  writeSetupConfig,
  type SetupWizardAnswers,
} from "../src/tui/setup.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Setup TUI config generation, preview, backup, and non-interactive flow", () => {
  it("generates schema-valid configs across hybrid-3tier, acp-3tier, gemini-free, and custom presets", () => {
    const presets: SetupWizardAnswers["preset"][] = [
      "hybrid-3tier",
      "acp-3tier",
      "gemini-free",
      "custom",
    ];

    for (const preset of presets) {
      const answers: SetupWizardAnswers = {
        preset,
        acpProfiles: ["agy", "agy2"],
        defaultProfile: "auto:quality",
        autoCalibrate: true,
        cascadeVerifyEnabled: true,
        allowSelfAnswer: true,
        host: "127.0.0.1",
        port: 4000,
        includeCodingSpecialist: true,
        customTiers:
          preset === "custom"
            ? {
                tier1: { provider: "gemini", model: "gemini-3-flash-preview" },
                tier2: { provider: "acp", model: "gemini-4-hydrogen", thinkingLevel: "MEDIUM" },
                tier3: { provider: "acp", model: "gemini-4-neon", thinkingLevel: "HIGH" },
              }
            : undefined,
      };

      const { config, yaml } = buildConfigFromWizardAnswers(answers);
      expect(() => RouterConfigSchema.parse(config)).not.toThrow();
      expect(yaml).toContain(`Preset: ${preset}`);

      const cal = new AutoCalibrator(config);
      const eff = cal.getEffectiveThresholds("auto:quality", config.profiles["auto:quality"]);
      expect(eff.highRiskThreshold).toBeGreaterThanOrEqual(0.15);
      expect(eff.frontierRiskThreshold).toBe(0.78);

      if (preset === "hybrid-3tier") {
        expect(config.tiers.standard[0].model).toBe("gemini-3.5-flash-lite");
        expect(config.tiers.complex[0]).toMatchObject({
          provider: "acp",
          model: "gemini-4-hydrogen",
          thinkingLevel: "LOW",
        });
        expect(config.tiers.frontier[0]).toMatchObject({
          provider: "acp",
          model: "gemini-4-neon",
          thinkingLevel: "HIGH",
        });
        expect(config.tiers.specialists.coding[0]).toMatchObject({
          provider: "acp",
          model: "claude-opus-5-5",
          thinkingLevel: "HIGH",
        });
        expect(config.providers.acp?.acpProfiles).toEqual(["agy", "agy2"]);
      } else if (preset === "acp-3tier") {
        expect(config.tiers.standard[0].provider).toBe("acp");
        expect(config.tiers.complex[0].thinkingLevel).toBe("MEDIUM");
      } else if (preset === "gemini-free") {
        expect(config.providers.acp).toBeUndefined();
        expect(config.tiers.complex[0].model).toBe("gemini-3-flash-preview");
      } else {
        expect(config.tiers.standard[0].model).toBe("gemini-3-flash-preview");
        expect(config.tiers.complex[0].thinkingLevel).toBe("MEDIUM");
      }
    }
  });

  it("renders preview, writes config with .bak backup, and runs non-interactive setup end-to-end", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dr-setup-tui-"));
    tempDirs.push(dir);

    const binDir = path.join(dir, "bin");
    const agy2Profile = path.join(dir, ".gemini", "profiles", "agy2");
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(agy2Profile, { recursive: true });
    fs.writeFileSync(path.join(binDir, "agy"), "#!/bin/sh\n", { mode: 0o755 });
    fs.writeFileSync(path.join(binDir, "agy2.bin"), "#!/bin/sh\n", { mode: 0o755 });

    const disc = await discoverEnvironment({
      probeLive: false,
      binDir,
      homeDir: dir,
      env: { GEMINI_API_KEY: "dummy-test-key" },
    });
    expect(disc.envKeys.geminiKeyCount).toBe(1);
    expect(disc.acpProfiles.find((p) => p.profile === "agy")?.available).toBe(true);
    expect(disc.acpProfiles.find((p) => p.profile === "agy2")?.available).toBe(true);
    expect(disc.acpProfiles.find((p) => p.profile === "agy5")?.available).toBe(false);

    const targetYaml = path.join(dir, "config.yaml");
    fs.writeFileSync(targetYaml, "old: true\n", "utf8");

    const { config, yaml } = buildConfigFromWizardAnswers({
      preset: "hybrid-3tier",
      acpProfiles: ["agy", "agy2"],
      defaultProfile: "auto:quality",
      autoCalibrate: true,
      cascadeVerifyEnabled: true,
      allowSelfAnswer: true,
      host: "127.0.0.1",
      port: 4123,
      includeCodingSpecialist: true,
    });
    const preview = renderSetupPreview(config, {
      preset: "hybrid-3tier",
      acpProfiles: ["agy", "agy2"],
      defaultProfile: "auto:quality",
      autoCalibrate: true,
      cascadeVerifyEnabled: true,
      allowSelfAnswer: true,
      host: "127.0.0.1",
      port: 4123,
      includeCodingSpecialist: true,
    });
    expect(preview).toContain("hybrid-3tier");
    expect(preview).toContain("gemini-3.5-flash-lite");
    expect(preview).toContain("claude-opus-5-5@HIGH");

    const writeRes = writeSetupConfig(targetYaml, yaml);
    expect(writeRes.backupPath).toBe(`${targetYaml}.bak`);
    expect(fs.readFileSync(writeRes.backupPath!, "utf8")).toBe("old: true\n");

    const loaded = loadConfig(targetYaml);
    expect(loaded.config.server.port).toBe(4123);
    expect(loaded.config.tiers.specialists.coding[0].model).toBe("claude-opus-5-5");

    const smokeTarget = path.join(dir, "smoke.yaml");
    const tuiRes = await runSetupTui({
      configPath: smokeTarget,
      nonInteractive: true,
      preset: "hybrid-3tier",
      probeLive: false,
      binDir,
      homeDir: dir,
      env: { GEMINI_API_KEY: "dummy-test-key" },
    });
    expect(tuiRes.cancelled).toBe(false);
    expect(tuiRes.writtenPath).toBe(smokeTarget);
    const loadedSmoke = loadConfig(smokeTarget);
    expect(loadedSmoke.config.providers.acp?.acpProfiles).toEqual(["agy", "agy2"]);
  });
});
