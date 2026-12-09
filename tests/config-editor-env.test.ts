import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
} from "../src/config/editor.js";
import {
  maskSecret,
  readEnvFile,
  resolveEnvPath,
  upsertEnvVars,
} from "../src/config/env-file.js";

const tempDirs: string[] = [];
const savedEnv: Map<string, string | undefined> = new Map();

function saveEnvKey(key: string): void {
  if (!savedEnv.has(key)) {
    savedEnv.set(key, process.env[key]);
  }
}

afterEach(() => {
  for (const [k, v] of savedEnv.entries()) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  savedEnv.clear();
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  }
});

describe("Cross-platform .env manager", () => {
  it("reads CRLF/LF env files, preserves comments, updates in place, and masks secrets", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dr-env-"));
    tempDirs.push(dir);

    const cfgPath = path.join(dir, "config.yaml");
    const envPath = resolveEnvPath(cfgPath);
    expect(envPath).toBe(path.join(dir, ".env"));

    fs.writeFileSync(
      envPath,
      "# Header comment\r\nGEMINI_API_KEY=old-gem-key\r\nexport OPENAI_API_KEY=\"oa-quoted-12345\"\r\n",
      "utf8",
    );

    const initial = readEnvFile(envPath);
    expect(initial.eol).toBe("\r\n");
    expect(initial.values.GEMINI_API_KEY).toBe("old-gem-key");
    expect(initial.values.OPENAI_API_KEY).toBe("oa-quoted-12345");

    saveEnvKey("GEMINI_API_KEY");
    saveEnvKey("DEEPSEEK_API_KEY");
    saveEnvKey("OPENAI_API_KEY");

    const updated = upsertEnvVars(envPath, {
      GEMINI_API_KEY: "AIzaSyTestKey12345678",
      DEEPSEEK_API_KEY: "ds-secret value",
      OPENAI_API_KEY: "",
    });

    expect(updated.values.GEMINI_API_KEY).toBe("AIzaSyTestKey12345678");
    expect(updated.values.DEEPSEEK_API_KEY).toBe("ds-secret value");
    expect(updated.values.OPENAI_API_KEY).toBe("");
    expect(process.env.GEMINI_API_KEY).toBe("AIzaSyTestKey12345678");
    expect(process.env.DEEPSEEK_API_KEY).toBe("ds-secret value");
    expect(process.env.OPENAI_API_KEY).toBeUndefined();

    const diskText = fs.readFileSync(envPath, "utf8");
    expect(diskText).toContain("# Header comment\r\n");
    expect(diskText).toContain('DEEPSEEK_API_KEY="ds-secret value"\r\n');

    expect(maskSecret("")).toBe("(not set)");
    expect(maskSecret("short")).toBe("****");
    expect(maskSecret("AIzaSyTestKey12345678")).toBe("AIza...5678");
  });

  it("creates a missing .env file automatically", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dr-env-new-"));
    tempDirs.push(dir);
    const envPath = path.join(dir, "nested", ".env");

    saveEnvKey("GROQ_API_KEY");
    upsertEnvVars(envPath, { GROQ_API_KEY: "gsk_1234567890" });
    expect(fs.existsSync(envPath)).toBe(true);
    expect(readEnvFile(envPath).values.GROQ_API_KEY).toBe("gsk_1234567890");
  });
});

describe("Raw YAML config editor", () => {
  it("preserves ${ENV_VAR:-} placeholders on save, creates .bak backup, and mutates settings cleanly", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dr-editor-"));
    tempDirs.push(dir);

    const cfgPath = path.join(dir, "config.yaml");
    saveEnvKey("GEMINI_API_KEY");
    process.env.GEMINI_API_KEY = "SUPER_SECRET_SHOULD_NOT_LEAK_TO_YAML";

    const missing = loadRawConfig(cfgPath);
    expect(missing.exists).toBe(false);

    let raw = missing.raw;
    raw = updateServerSettings(raw, { host: "127.0.0.1", port: 4444, dashboardEnabled: false });
    raw = updateClassifierSettings(raw, { mode: "gemini-decisions", timeoutMs: 3500, allowSelfAnswer: true });
    raw = updateProfileSettings(raw, "auto", { highRiskThreshold: 0.28, autoCalibrate: false });
    raw = updateCircuitBreakerSettings(raw, { failureThreshold: 4, cooldownSec: 45 });
    raw = toggleCatalogProvider(raw, "deepseek", true);
    raw = upsertCustomProviderRaw(raw, {
      id: "local-vllm",
      type: "openai",
      baseUrl: "http://127.0.0.1:8000/v1",
      models: ["qwen3-8b"],
    });
    raw = updateTierCandidates(raw, "standard", [
      { provider: "local-vllm", model: "qwen3-8b" },
      { provider: "deepseek", model: "deepseek-chat" },
    ]);
    raw = updateTierCandidates(raw, "specialists.coding", [
      { provider: "deepseek", model: "deepseek-reasoner" },
    ]);
    raw = setInterceptRules(raw, [{ pattern: "claude-*", profile: "auto:coding" }]);

    const saved1 = saveRawConfig(cfgPath, raw);
    expect(saved1.config.server.port).toBe(4444);
    expect(saved1.config.server.dashboardEnabled).toBe(false);
    expect(saved1.config.decisionModel.apiKeys).toEqual(["SUPER_SECRET_SHOULD_NOT_LEAK_TO_YAML"]);
    expect(saved1.config.profiles.auto.highRiskThreshold).toBe(0.28);
    expect(saved1.config.profiles.auto.autoCalibrate).toBe(false);
    expect(saved1.config.circuitBreaker.failureThreshold).toBe(4);
    expect(saved1.config.tiers.standard[0]).toMatchObject({ provider: "local-vllm", model: "qwen3-8b" });
    expect(saved1.config.tiers.specialists.coding[0]).toMatchObject({ provider: "deepseek", model: "deepseek-reasoner" });
    expect(saved1.config.intercepts).toEqual([{ pattern: "claude-*", profile: "auto:coding" }]);

    // Verify raw secret did NOT get written to disk, placeholder remains intact
    const yamlText = fs.readFileSync(cfgPath, "utf8");
    expect(yamlText).not.toContain("SUPER_SECRET_SHOULD_NOT_LEAK_TO_YAML");
    expect(yamlText).toContain("${GEMINI_API_KEY:-}");
    expect(yamlText).toContain("${DEEPSEEK_API_KEY:-}");

    // Second save creates .bak backup
    const raw2 = updateServerSettings(raw, { port: 4445 });
    const saved2 = saveRawConfig(cfgPath, raw2);
    expect(saved2.backupPath).toBe(`${cfgPath}.bak`);

    // gemini-flash classifier mode uses current 3.5-flash-lite / 3.5-flash models (not retired 2.5)
    const flashRaw = updateClassifierSettings(raw2, { mode: "gemini-flash" });
    const flashDm = flashRaw.decisionModel as { models?: Array<{ id?: string }> };
    expect(flashDm.models?.map((m) => m.id)).toEqual([
      "gemini-3.5-flash-lite",
      "gemini-3.5-flash",
    ]);
    expect(fs.readFileSync(saved2.backupPath!, "utf8")).toContain("port: 4444");

    // Validation errors on out-of-range settings
    expect(() => updateServerSettings(raw, { port: 70000 })).toThrow(/Invalid port/);
    expect(() =>
      saveRawConfig(cfgPath, updateProfileSettings(raw, "auto", { highRiskThreshold: 1.5 })),
    ).toThrow();
  });
});
