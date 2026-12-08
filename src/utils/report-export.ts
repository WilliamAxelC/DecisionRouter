import fs from "node:fs";
import path from "node:path";
import type { RouterConfig } from "../config/schema.js";
import type { ActiveCalibrationReport } from "../router/calibration-suite.js";
import type { DaemonStatus } from "../runtime/daemon.js";
import type {
  CalibrationRecord,
  DecisionLogRecord,
  RouterStatsSummary,
} from "../storage/db.js";
import { stripAnsi } from "../tui/screen.js";

const SENSITIVE_KEY_RE = /key|token|secret|auth|pass|cookie/i;

function redactStringRecord(
  rec: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!rec) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(rec)) {
    out[k] = v && SENSITIVE_KEY_RE.test(k) ? "[REDACTED]" : v;
  }
  return out;
}

/**
 * Returns a deep-cloned config safe for debug export with all tokens, keys,
 * and sensitive headers/queryParams/acpEnv entries replaced by `[REDACTED]`.
 */
export function sanitizeConfigForExport(
  config: RouterConfig,
): Record<string, unknown> {
  const clone = structuredClone(config) as unknown as Record<string, unknown>;
  const server = clone.server as Record<string, unknown> | undefined;
  if (server && typeof server.authToken === "string" && server.authToken) {
    server.authToken = "[REDACTED]";
  }

  const dm = clone.decisionModel as Record<string, unknown> | undefined;
  if (dm) {
    if (Array.isArray(dm.apiKeys)) {
      dm.apiKeys = dm.apiKeys.map((k) => (k ? "[REDACTED]" : ""));
    }
    if (dm.headers && typeof dm.headers === "object") {
      dm.headers = redactStringRecord(dm.headers as Record<string, string>);
    }
    if (dm.queryParams && typeof dm.queryParams === "object") {
      dm.queryParams = redactStringRecord(
        dm.queryParams as Record<string, string>,
      );
    }
  }

  const providers = clone.providers as
    | Record<string, Record<string, unknown>>
    | undefined;
  if (providers && typeof providers === "object") {
    for (const prov of Object.values(providers)) {
      if (!prov || typeof prov !== "object") continue;
      if (typeof prov.apiKey === "string" && prov.apiKey) {
        prov.apiKey = "[REDACTED]";
      }
      if (Array.isArray(prov.apiKeys)) {
        prov.apiKeys = prov.apiKeys.map((k) => (k ? "[REDACTED]" : ""));
      }
      if (prov.headers && typeof prov.headers === "object") {
        prov.headers = redactStringRecord(prov.headers as Record<string, string>);
      }
      if (prov.queryParams && typeof prov.queryParams === "object") {
        prov.queryParams = redactStringRecord(
          prov.queryParams as Record<string, string>,
        );
      }
      if (prov.acpEnv && typeof prov.acpEnv === "object") {
        prov.acpEnv = redactStringRecord(prov.acpEnv as Record<string, string>);
      }
    }
  }
  return clone;
}

/**
 * Scrubs Bearer tokens, OpenAI/Gemini API keys, and sensitive query/header values from logs.
 */
export function redactLogLines(lines: string[]): string[] {
  return lines.map((line) =>
    line
      .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]")
      .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "sk-[REDACTED]")
      .replace(/\bAIza[A-Za-z0-9_-]{12,}/g, "AIza[REDACTED]")
      .replace(
        /([?&](?:key|api_key|token|auth|secret|access_token)=)[^&\s"']+/gi,
        "$1[REDACTED]",
      )
      .replace(
        /((?:authorization|x-api-key|api-key|x-goog-api-key)\s*[:=]\s*["']?)[^\s"',;]+/gi,
        "$1[REDACTED]",
      ),
  );
}

/**
 * Formats an ActiveCalibrationReport as clean Markdown tables.
 */
export function formatCalibrationMarkdown(
  report: ActiveCalibrationReport,
): string {
  const classifierLabel = report.usedClassifier
    ? (report.classifierProvider ?? "gemini")
    : "fallback-prior";
  const md: string[] = [
    "# DecisionRouter Active Calibration Report",
    "",
    `- **Probes Evaluated:** ${report.probesEvaluated}`,
    `- **Classifier:** \`${classifierLabel}\``,
    `- **Dry Run:** ${report.dryRun}`,
    `- **Cancelled:** ${Boolean(report.cancelled)}`,
    ...(report.abortedReason ? [`- **Status / Abort Reason:** \`${report.abortedReason}\``] : []),
    "",
  ];

  if (report.preflight && report.preflight.unreachable > 0) {
    md.push("## Preflight Health Check", "");
    md.push("| Candidate | Status | Latency | Error |");
    md.push("|---|---|---:|---|");
    for (const r of report.preflight.results) {
      md.push(
        `| \`${r.candidateKey}\` | ${r.ok ? "OK" : "FAIL"} | ${r.latencyMs} ms | ${r.error ?? "-"} |`,
      );
    }
    md.push("");
  }

  if (report.models.length > 0) {
    md.push("## Model Probe Results", "");
    md.push(
      "| Candidate | Roles | Passed (Valid) | Accuracy | Avg Latency | Infra Errors | Bands | Last Error |",
    );
    md.push("|---|---|---:|---:|---:|---:|---|---|");
    for (const m of report.models) {
      const validDenom = m.validTasks ?? m.total;
      const accStr = m.accuracyPct === null ? "n/a" : `${m.accuracyPct}%`;
      const bands = (["trivial", "standard", "complex", "frontier"] as const)
        .map((b) => `${b}=${m.byBand[b].passed}/${m.byBand[b].total}`)
        .join(", ");
      md.push(
        `| \`${m.candidateKey}\` | ${m.roles.join(", ")} | ${m.preflightFailed ? "0/0 (preflight fail)" : `${m.passed}/${validDenom}`} | ${accStr} | ${m.avgLatencyMs} ms | ${m.errors} | ${bands} | ${m.lastError ?? "-"} |`,
      );
    }
    md.push("");
  }

  if (report.classifierLatency) {
    const cl = report.classifierLatency;
    const kindTag =
      cl.endpointKind !== "gemini" && cl.endpointKind !== "heuristic"
        ? ` [${cl.endpointKind}]`
        : "";
    md.push("## Decision Model Latency", "");
    md.push(
      `- **Classifier (\`${cl.provider}/${cl.model}\`${kindTag}):** Calls=${cl.calls} | Med **${cl.p50Ms} ms** (Avg ${cl.avgMs} ms, p95 ${cl.p95Ms} ms, range ${cl.minMs}–${cl.maxMs} ms)`,
    );
    if (cl.geminiApiProjection) {
      const g = cl.geminiApiProjection;
      md.push(
        `- **Theoretical Gemini API Comparison (\`${g.referenceModel}\` @ ~${g.referenceLatencyMs} ms ref):** Decision **${g.currentClassifierP50Ms} ms -> ${g.referenceLatencyMs} ms** med (${g.decisionDeltaP50Ms >= 0 ? `-${g.decisionDeltaP50Ms}` : `+${Math.abs(g.decisionDeltaP50Ms)}`} ms/task, **${g.decisionSpeedupP50}x**) | Total Saved **${(g.projectedTotalTimeSavedMs / 1000).toFixed(2)}s** — ${g.note}`,
      );
    }
    md.push("");
  }

  if (report.profiles.length > 0) {
    md.push("## Profile Thresholds", "");
    md.push("| Profile | Before | After | Updated Boundaries |");
    md.push("|---|---|---|---|");
    const fmtThr = (t: {
      standardRiskThreshold?: number;
      highRiskThreshold: number;
      frontierRiskThreshold?: number;
    }) =>
      [
        t.standardRiskThreshold !== undefined
          ? `std=${t.standardRiskThreshold.toFixed(2)}`
          : null,
        `high=${t.highRiskThreshold.toFixed(2)}`,
        t.frontierRiskThreshold !== undefined
          ? `frn=${t.frontierRiskThreshold.toFixed(2)}`
          : null,
      ]
        .filter(Boolean)
        .join(", ");

    for (const p of report.profiles) {
      const bounds =
        p.boundaries.length > 0
          ? p.boundaries
              .map(
                (b) =>
                  `${b.lightKey}->${b.smartKey} (${b.effectiveThreshold.toFixed(2)})`,
              )
              .join("; ")
          : "-";
      md.push(
        `| \`${p.profile}\` | ${fmtThr(p.before)} | ${fmtThr(p.after)} | ${bounds} |`,
      );
    }
    md.push("");

    const skipped = report.profiles.flatMap((p) =>
      p.skippedBoundaries.map((s) => `- **${p.profile}** (${s.boundary}): ${s.reason}`),
    );
    if (skipped.length > 0) {
      md.push("### Skipped Boundaries", "", ...skipped, "");
    }
  }

  return md.join("\n");
}

function escapeCsvCell(val: unknown): string {
  const s = String(val ?? "");
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

/**
 * Formats SQLite decision records as RFC-4180 CSV for spreadsheet / script debugging.
 */
export function formatDecisionsCsv(decisions: DecisionLogRecord[]): string {
  const header = [
    "id",
    "timestamp",
    "protocol",
    "requestedModel",
    "profile",
    "tier",
    "specialist",
    "source",
    "selectedProvider",
    "selectedModel",
    "decisionMs",
    "totalMs",
    "cacheSticky",
    "escalated",
    "selfHandled",
    "failovers",
    "failoverSummary",
    "inputTokens",
    "outputTokens",
    "cachedInputTokens",
    "estimatedCostUsd",
    "baselineCostUsd",
    "statusCode",
    "reason",
  ].join(",");

  const rows = decisions.map((d) =>
    [
      d.id ?? "",
      new Date(d.createdAtMs).toISOString(),
      d.protocol,
      d.requestedModel,
      d.profile,
      d.tier,
      d.specialist ?? "",
      d.source,
      d.selectedProvider,
      d.selectedModel,
      d.decisionMs,
      d.totalMs,
      d.cacheSticky,
      d.escalated,
      Boolean(d.selfHandled),
      d.failovers,
      d.failoverSummary ?? "",
      d.inputTokens,
      d.outputTokens,
      d.cachedInputTokens,
      d.estimatedCostUsd,
      d.baselineCostUsd,
      d.statusCode,
      d.reason,
    ]
      .map(escapeCsvCell)
      .join(","),
  );

  return [header, ...rows].join("\n") + "\n";
}

export interface DiagnosticBundle {
  generatedAt: string;
  runtime: {
    nodeVersion: string;
    platform: NodeJS.Platform;
    arch: string;
  };
  config: Record<string, unknown>;
  daemonStatus?: DaemonStatus | Record<string, unknown>;
  stats: RouterStatsSummary | null;
  recentDecisions: DecisionLogRecord[];
  calibration: CalibrationRecord[];
  status?: {
    geminiQuota?: unknown[];
    classifierLastError?: { message: string; timestampMs: number } | null;
    circuitBreakers?: unknown[];
    calibration?: CalibrationRecord[];
    acpProfiles?: unknown[];
  };
  daemonLogs: string[];
  lastJob?: unknown;
}

/**
 * Assembles a secret-safe diagnostic snapshot for debugging TUI, daemon, or proxy issues.
 */
export function buildDiagnosticBundle(opts: {
  config: RouterConfig;
  daemonStatus?: DaemonStatus | Record<string, unknown>;
  stats?: RouterStatsSummary | null;
  recentDecisions?: DecisionLogRecord[];
  calibration?: CalibrationRecord[];
  status?: DiagnosticBundle["status"];
  daemonLogs?: string[];
  lastJob?: unknown;
}): DiagnosticBundle {
  return {
    generatedAt: new Date().toISOString(),
    runtime: {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
    },
    config: sanitizeConfigForExport(opts.config),
    ...(opts.daemonStatus ? { daemonStatus: opts.daemonStatus } : {}),
    stats: opts.stats ?? null,
    recentDecisions: opts.recentDecisions ?? [],
    calibration: opts.calibration ?? [],
    ...(opts.status ? { status: opts.status } : {}),
    daemonLogs: redactLogLines(opts.daemonLogs ?? []),
    ...(opts.lastJob !== undefined ? { lastJob: opts.lastJob } : {}),
  };
}

/**
 * Formats a DiagnosticBundle as a readable Markdown report.
 */
export function formatDiagnosticMarkdown(bundle: DiagnosticBundle): string {
  const md: string[] = [
    "# DecisionRouter Diagnostic Debug Bundle",
    "",
    `- **Generated:** ${bundle.generatedAt}`,
    `- **Runtime:** Node ${bundle.runtime.nodeVersion} (${bundle.runtime.platform}/${bundle.runtime.arch})`,
  ];

  if (bundle.daemonStatus && typeof bundle.daemonStatus === "object") {
    const ds = bundle.daemonStatus as Record<string, unknown>;
    md.push(
      `- **Daemon:** ${String(ds.state ?? "unknown")} (host=${String(ds.host ?? "-")}, port=${String(ds.port ?? "-")}, pid=${String(ds.pid ?? "-")})`,
    );
  }
  md.push("");

  if (bundle.stats) {
    const s = bundle.stats;
    md.push("## Routing Summary", "");
    md.push(
      `- **Window:** ${s.windowHours}h | **Requests:** ${s.totalRequests}`,
      `- **Cost:** $${s.totalCostUsd.toFixed(5)} vs baseline $${s.baselineCostUsd.toFixed(5)} (**${s.savingsPct.toFixed(1)}% saved**)`,
      `- **Latency:** avg decision ${s.avgDecisionMs.toFixed(1)} ms | avg total ${s.avgTotalMs.toFixed(1)} ms`,
      `- **Flags:** cacheSticky=${s.cacheStickyCount} | escalated=${s.escalatedCount} | selfHandled=${s.selfHandledCount} | failovers=${s.failoverCount}`,
      "",
    );

    if (s.byModel.length > 0) {
      md.push("### Model Breakdown", "");
      md.push("| Model | Requests | Cost (USD) | Avg Total (ms) |");
      md.push("|---|---:|---:|---:|");
      for (const m of s.byModel) {
        md.push(
          `| \`${m.model}\` | ${m.count} | $${m.costUsd.toFixed(5)} | ${m.avgMs.toFixed(1)} |`,
        );
      }
      md.push("");
    }
  }

  if (bundle.calibration.length > 0) {
    md.push("## AutoCalibrator State", "");
    md.push(
      "| Pair | Profile | Prior | Effective | EWMA Fail | Samples |",
    );
    md.push("|---|---|---:|---:|---:|---:|");
    for (const c of bundle.calibration) {
      md.push(
        `| \`${c.pairKey}\` | \`${c.profile}\` | ${c.priorThreshold.toFixed(3)} | ${c.effectiveThreshold.toFixed(3)} | ${(c.ewmaFailureRate * 100).toFixed(1)}% | ${c.lightSamples} |`,
      );
    }
    md.push("");
  }

  if (bundle.status?.classifierLastError) {
    const ce = bundle.status.classifierLastError;
    md.push(
      "## Classifier Diagnostics",
      "",
      `- **Last Error (${new Date(ce.timestampMs).toISOString()}):** ${ce.message}`,
      "",
    );
  }

  if (bundle.status?.circuitBreakers && bundle.status.circuitBreakers.length > 0) {
    md.push("## Circuit Breakers", "");
    md.push("```json", JSON.stringify(bundle.status.circuitBreakers, null, 2), "```", "");
  }

  if (bundle.recentDecisions.length > 0) {
    md.push(`## Recent Routing Decisions (${bundle.recentDecisions.length})`, "");
    md.push(
      "| Time | Proto | Req Model | Status | Tier | Selected | Source | Failovers | Dec (ms) | Total (ms) | Cost (USD) | Reason |",
    );
    md.push("|---|---|---|---|---|---|---|---:|---:|---:|---:|---|");
    for (const d of bundle.recentDecisions.slice(0, 60)) {
      const combinedReason =
        d.failoverSummary && !d.reason.includes(d.failoverSummary)
          ? `${d.reason} [fallback: ${d.failoverSummary}]`
          : d.reason;
      const safeReason = combinedReason.replace(/\|/g, "/").replace(/\r?\n/g, " ").slice(0, 140);
      md.push(
        `| ${new Date(d.createdAtMs).toISOString()} | ${d.protocol} | \`${d.requestedModel}\` | ${d.statusCode} | ${d.tier}${d.specialist ? `:${d.specialist}` : ""} | \`${d.selectedProvider}/${d.selectedModel}\` | ${d.source} | ${d.failovers} | ${d.decisionMs.toFixed(1)} | ${d.totalMs.toFixed(1)} | $${d.estimatedCostUsd.toFixed(5)} | ${safeReason} |`,
      );
    }
    const failoversOrErrors = bundle.recentDecisions.filter(
      (d) => d.failovers > 0 || d.statusCode >= 400,
    );
    if (failoversOrErrors.length > 0) {
      md.push("", "### Failovers & Request Failures", "");
      for (const d of failoversOrErrors.slice(0, 30)) {
        md.push(
          `- ${new Date(d.createdAtMs).toISOString()} [${d.statusCode}] \`${d.selectedProvider}/${d.selectedModel}\` (failovers=${d.failovers}): ${d.failoverSummary ?? d.reason}`,
        );
      }
    }
    md.push("");
  }

  if (bundle.daemonLogs.length > 0) {
    md.push(`## Redacted Daemon Logs (last ${Math.min(100, bundle.daemonLogs.length)} lines)`, "");
    md.push("```text", ...bundle.daemonLogs.slice(-100), "```", "");
  }

  md.push("## Sanitized Configuration", "");
  md.push("```json", JSON.stringify(bundle.config, null, 2), "```", "");

  return md.join("\n");
}

function sanitizeSlug(slug: string): string {
  return (
    slug
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "report"
  );
}

/**
 * Exports any report (TUI info modal, calibration, logs, etc.) into `<baseDir>/data/exports/`
 * as `.md` and optionally `.json` and `.csv`.
 */
export function exportReportToFiles(opts: {
  baseDir: string;
  slug: string;
  title: string;
  lines?: string[];
  markdown?: string;
  jsonData?: unknown;
  csvData?: string;
}): {
  dir: string;
  markdownPath: string;
  jsonPath?: string;
  csvPath?: string;
} {
  const dir = path.join(opts.baseDir, "data", "exports");
  fs.mkdirSync(dir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  const stem = `${sanitizeSlug(opts.slug)}-${ts}`;

  const mdContent =
    opts.markdown ??
    [
      `# ${opts.title}`,
      "",
      `- **Exported:** ${new Date().toISOString()}`,
      "",
      "```text",
      ...(opts.lines ?? []).map((l) => stripAnsi(l)),
      "```",
      "",
    ].join("\n");

  const markdownPath = path.join(dir, `${stem}.md`);
  fs.writeFileSync(markdownPath, mdContent, "utf8");

  let jsonPath: string | undefined;
  if (opts.jsonData !== undefined) {
    jsonPath = path.join(dir, `${stem}.json`);
    fs.writeFileSync(jsonPath, JSON.stringify(opts.jsonData, null, 2), "utf8");
  }

  let csvPath: string | undefined;
  if (opts.csvData !== undefined) {
    csvPath = path.join(dir, `${stem}.csv`);
    fs.writeFileSync(csvPath, opts.csvData, "utf8");
  }

  return {
    dir,
    markdownPath,
    ...(jsonPath ? { jsonPath } : {}),
    ...(csvPath ? { csvPath } : {}),
  };
}

/**
 * Exports a full DiagnosticBundle to `.md`, `.json`, and `.csv` under `<baseDir>/data/exports/`.
 */
export function exportDiagnosticBundleToFiles(
  baseDir: string,
  bundle: DiagnosticBundle,
): {
  dir: string;
  markdownPath: string;
  jsonPath: string;
  csvPath: string;
} {
  const res = exportReportToFiles({
    baseDir,
    slug: "debug-bundle",
    title: "DecisionRouter Diagnostic Debug Bundle",
    markdown: formatDiagnosticMarkdown(bundle),
    jsonData: bundle,
    csvData: formatDecisionsCsv(bundle.recentDecisions),
  });
  return {
    dir: res.dir,
    markdownPath: res.markdownPath,
    jsonPath: res.jsonPath!,
    csvPath: res.csvPath!,
  };
}

export interface SavedReportEntry {
  category: "benchmarks" | "exports";
  name: string;
  ext: string;
  sizeBytes: number;
  updatedAtMs: number;
}

const ALLOWED_REPORT_NAME_RE = /^[a-zA-Z0-9._-]+\.(md|json|csv)$/;

/**
 * Lists saved `.md`, `.json`, and `.csv` artifacts in `data/benchmarks` and `data/exports`.
 */
export function listSavedReports(baseDir: string): SavedReportEntry[] {
  const out: SavedReportEntry[] = [];
  for (const category of ["exports", "benchmarks"] as const) {
    const dir = path.join(baseDir, "data", category);
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !ALLOWED_REPORT_NAME_RE.test(entry.name)) {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      const st = fs.statSync(fullPath);
      out.push({
        category,
        name: entry.name,
        ext: path.extname(entry.name).slice(1),
        sizeBytes: st.size,
        updatedAtMs: Math.round(st.mtimeMs),
      });
    }
  }
  out.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  return out;
}

/**
 * Safely reads a saved report artifact from `data/benchmarks` or `data/exports`.
 * Rejects path traversal, invalid categories, and non-report extensions.
 */
export function readSavedReportFile(
  baseDir: string,
  category: string,
  name: string,
): { content: string; contentType: string; filename: string } | null {
  if (category !== "benchmarks" && category !== "exports") {
    return null;
  }
  if (
    !ALLOWED_REPORT_NAME_RE.test(name) ||
    name.includes("..") ||
    name.includes("/") ||
    name.includes("\\")
  ) {
    return null;
  }
  const targetDir = path.resolve(baseDir, "data", category);
  const resolved = path.resolve(targetDir, name);
  if (!resolved.startsWith(targetDir + path.sep)) {
    return null;
  }
  if (!fs.existsSync(resolved)) {
    return null;
  }
  const stat = fs.statSync(resolved);
  if (!stat.isFile()) {
    return null;
  }
  const ext = path.extname(name).toLowerCase();
  const contentType =
    ext === ".json"
      ? "application/json; charset=utf-8"
      : ext === ".csv"
        ? "text/csv; charset=utf-8"
        : "text/markdown; charset=utf-8";
  return {
    content: fs.readFileSync(resolved, "utf8"),
    contentType,
    filename: name,
  };
}
