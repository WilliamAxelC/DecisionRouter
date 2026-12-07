import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RouterConfigSchema } from "../src/config/schema.js";
import { DecisionEngine } from "../src/router/engine.js";
import { createApp } from "../src/server.js";
import { DecisionStore } from "../src/storage/db.js";
import {
  buildDiagnosticBundle,
  exportDiagnosticBundleToFiles,
  exportReportToFiles,
  formatCalibrationMarkdown,
  formatDecisionsCsv,
  formatDiagnosticMarkdown,
  listSavedReports,
  readSavedReportFile,
  redactLogLines,
  sanitizeConfigForExport,
} from "../src/utils/report-export.js";

const tempDirs: string[] = [];
const storesToClose: DecisionStore[] = [];

afterEach(() => {
  for (const st of storesToClose.splice(0)) {
    st.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  }
});

describe("Report Export, Secret Redaction & Web Dashboard Export API", () => {
  it("redacts secrets in config and logs while formatting CSV and Markdown cleanly", () => {
    const cfg = RouterConfigSchema.parse({
      server: { authToken: "super-secret-router-token" },
      decisionModel: {
        provider: "gemini",
        apiKeys: ["AIzaSySecretDecisionKey12345"],
        headers: { "x-api-key": "dm-header-secret", "x-app": "DecisionRouter" },
        queryParams: { key: "qp-secret", api_version: "v1" },
      },
      providers: {
        custom: {
          type: "openai",
          baseUrl: "https://gw.example.com/v1",
          apiKey: "sk-live-provider-key-999999",
          apiKeys: ["sk-live-rot-2"],
          headers: { Authorization: "Bearer my-hdr-tok", "X-Env": "prod" },
          queryParams: { api_key: "qp-api-key", region: "us-east" },
          acpEnv: { QWENPAW_SECRET_KEY: "secret-acp", QWENPAW_DIR: "/tmp/safe" },
          models: { "gpt-4o": {} },
        },
      },
    });

    const sanitized = sanitizeConfigForExport(cfg);
    const serialized = JSON.stringify(sanitized);
    expect(serialized).not.toContain("super-secret-router-token");
    expect(serialized).not.toContain("AIzaSySecretDecisionKey12345");
    expect(serialized).not.toContain("dm-header-secret");
    expect(serialized).not.toContain("qp-secret");
    expect(serialized).not.toContain("sk-live-provider-key-999999");
    expect(serialized).not.toContain("sk-live-rot-2");
    expect(serialized).not.toContain("my-hdr-tok");
    expect(serialized).not.toContain("qp-api-key");
    expect(serialized).not.toContain("secret-acp");
    expect(serialized).toContain("DecisionRouter");
    expect(serialized).toContain("/tmp/safe");

    const redactedLogs = redactLogLines([
      "POST /v1/chat Authorization: Bearer topSecretJwt123",
      "Using sk-proj-abc123456789 and AIzaSyAbCdEfGhIjKlMnOp",
      "GET https://api.example.com?key=leakedQueryKey&ok=1",
    ]);
    const joinedLogs = redactedLogs.join("\n");
    expect(joinedLogs).not.toContain("topSecretJwt123");
    expect(joinedLogs).not.toContain("abc123456789");
    expect(joinedLogs).not.toContain("AbCdEfGhIjKlMnOp");
    expect(joinedLogs).not.toContain("leakedQueryKey");
    expect(joinedLogs).toContain("[REDACTED]");

    const csv = formatDecisionsCsv([
      {
        id: 1,
        createdAtMs: 1_760_000_000_000,
        protocol: "openai",
        requestedModel: "auto:quality",
        profile: "auto:quality",
        tier: "standard",
        source: "heuristic",
        reason: 'contains, "quotes"\nand newline',
        selectedProvider: "gemini",
        selectedModel: "gemini-2.5-flash",
        decisionMs: 1.5,
        totalMs: 120.4,
        cacheSticky: false,
        escalated: false,
        selfHandled: false,
        failovers: 0,
        inputTokens: 100,
        outputTokens: 25,
        cachedInputTokens: 0,
        estimatedCostUsd: 0.00012,
        baselineCostUsd: 0.005,
        statusCode: 200,
      },
    ]);
    expect(csv.startsWith("id,timestamp,protocol,")).toBe(true);
    expect(csv).toContain('"contains, ""quotes""\nand newline"');

    const calMd = formatCalibrationMarkdown({
      probesEvaluated: 20,
      usedClassifier: false,
      dryRun: false,
      models: [
        {
          candidateKey: "gemini/gemini-2.5-flash",
          roles: ["high.light"],
          passed: 15,
          total: 20,
          errors: 0,
          accuracyPct: 75,
          avgLatencyMs: 210,
          byBand: {
            trivial: { passed: 5, total: 5 },
            standard: { passed: 5, total: 5 },
            complex: { passed: 4, total: 5 },
            frontier: { passed: 1, total: 5 },
          },
        },
      ],
      profiles: [
        {
          profile: "auto",
          before: { highRiskThreshold: 0.32, frontierRiskThreshold: 0.78 },
          after: { highRiskThreshold: 0.55, frontierRiskThreshold: 0.78 },
          boundaries: [],
          skippedBoundaries: [{ boundary: "frontier", reason: "same model" }],
        },
      ],
    });
    expect(calMd).toContain("## Model Probe Results");
    expect(calMd).toContain("gemini/gemini-2.5-flash");
    expect(calMd).toContain("Skipped Boundaries");
  });

  it("writes exports/bundles safely, blocks path traversal, and serves dashboard export & report routes", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dr-export-"));
    tempDirs.push(dir);

    const cfg = RouterConfigSchema.parse({
      server: { dashboardEnabled: true },
      providers: {
        gemini: {
          type: "gemini",
          baseUrl: "https://example.invalid",
          apiKey: "AIzaSyTopSecretKey999999",
          models: { "gemini-2.5-flash": {} },
        },
      },
    });
    const store = new DecisionStore(":memory:");
    storesToClose.push(store);
    store.record({
      createdAtMs: Date.now(),
      protocol: "openai",
      requestedModel: "auto:quality",
      profile: "auto:quality",
      tier: "standard",
      source: "heuristic",
      reason: "standard prompt",
      selectedProvider: "gemini",
      selectedModel: "gemini-2.5-flash",
      decisionMs: 1.2,
      totalMs: 95,
      cacheSticky: false,
      escalated: false,
      selfHandled: false,
      failovers: 0,
      inputTokens: 50,
      outputTokens: 20,
      cachedInputTokens: 0,
      estimatedCostUsd: 0.0001,
      baselineCostUsd: 0.002,
      statusCode: 200,
    });

    const engine = new DecisionEngine(cfg, store);
    const app = createApp({ config: cfg, engine, store, baseDir: dir });

    // 1. TUI/helper exports create .md, .json, .csv under data/exports/
    const single = exportReportToFiles({
      baseDir: dir,
      slug: "Test Route!",
      title: "Test Route",
      lines: ["\x1b[32mOK\x1b[0m line"],
      jsonData: { ok: true },
    });
    expect(fs.existsSync(single.markdownPath)).toBe(true);
    expect(fs.existsSync(single.jsonPath!)).toBe(true);
    expect(fs.readFileSync(single.markdownPath, "utf8")).not.toContain("\x1b[");

    const bundle = buildDiagnosticBundle({
      config: cfg,
      stats: store.getStats(24),
      recentDecisions: store.getRecentDecisions(50),
      calibration: store.loadCalibrationStates(),
      daemonLogs: ["Authorization: Bearer secretToken999"],
    });
    expect(formatDiagnosticMarkdown(bundle)).toContain("## Routing Summary");
    const bundleFiles = exportDiagnosticBundleToFiles(dir, bundle);
    expect(fs.existsSync(bundleFiles.markdownPath)).toBe(true);
    expect(fs.existsSync(bundleFiles.jsonPath)).toBe(true);
    expect(fs.existsSync(bundleFiles.csvPath)).toBe(true);

    // 2. Path traversal / bad category guards
    fs.writeFileSync(path.join(dir, "secret.txt"), "top-secret", "utf8");
    expect(readSavedReportFile(dir, "exports", "../secret.txt")).toBeNull();
    expect(readSavedReportFile(dir, "other", "foo.md")).toBeNull();
    expect(readSavedReportFile(dir, "exports", "foo.exe")).toBeNull();

    // 3. Dashboard HTML includes export buttons & Saved Reports card
    const htmlRes = await app.request("/_router");
    expect(htmlRes.status).toBe(200);
    const html = await htmlRes.text();
    expect(html).toContain("Export Debug (JSON)");
    expect(html).toContain("Export Decisions (CSV)");
    expect(html).toContain("Saved Reports &amp; Exports");

    // 4. Web /_router/api/export (JSON, MD, CSV + redaction + attachment)
    const expJsonRes = await app.request("/_router/api/export?scope=bundle&format=json&download=1");
    expect(expJsonRes.status).toBe(200);
    expect(expJsonRes.headers.get("content-disposition")).toContain("decision-router-bundle.json");
    const expJsonText = await expJsonRes.text();
    expect(expJsonText).not.toContain("AIzaSyTopSecretKey999999");

    const expMdRes = await app.request("/_router/api/export?scope=bundle&format=md");
    expect(expMdRes.status).toBe(200);
    expect(expMdRes.headers.get("content-type")).toContain("text/markdown");
    expect(await expMdRes.text()).toContain("# DecisionRouter Diagnostic Debug Bundle");

    const expCsvRes = await app.request("/_router/api/export?scope=decisions&format=csv&download=1");
    expect(expCsvRes.status).toBe(200);
    expect(expCsvRes.headers.get("content-disposition")).toContain("decision-router-decisions.csv");
    expect(await expCsvRes.text()).toContain("gemini-2.5-flash");

    // 5. Web /_router/api/reports listing & safe file download
    const listRes = await app.request("/_router/api/reports");
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as { reports: ReturnType<typeof listSavedReports> };
    expect(listed.reports.length).toBeGreaterThanOrEqual(4);
    const first = listed.reports[0];

    const fileRes = await app.request(
      `/_router/api/reports/${first.category}/${first.name}?download=1`,
    );
    expect(fileRes.status).toBe(200);
    expect(fileRes.headers.get("content-disposition")).toContain(first.name);

    const traversalRes = await app.request("/_router/api/reports/exports/..%2Fsecret.txt");
    expect(traversalRes.status).toBe(404);
  });
});
