import dns from "node:dns";
import { serve } from "@hono/node-server";

try {
  dns.setDefaultResultOrder("ipv4first");
} catch {
  // ignore on runtimes without ipv4first support
}
import { loadConfig } from "./config/loader.js";
import type { RouterConfig } from "./config/schema.js";
import { AcpAdapter } from "./providers/acp-adapter.js";
import { getUpstreamAdapter } from "./providers/registry.js";
import { DecisionEngine } from "./router/engine.js";
import { createApp } from "./server.js";
import { DecisionStore } from "./storage/db.js";

export * from "./types/ir.js";
export * from "./config/schema.js";
export * from "./config/loader.js";
export {
  AutoCalibrator,
  computeColdStartPrior,
  estimateModelStrength,
  resolveTierLadder,
} from "./router/auto-calibrator.js";
export {
  BENCHMARK_TASKS,
  HARD_BENCHMARK_TASKS,
  formatBenchmarkMarkdown,
  formatBenchmarkReport,
  parseCandidateKey,
  resolveCompareModels,
  runBenchmarkSuite,
  saveBenchmarkReportFiles,
  selectBenchmarkTasks,
  type ArmPairComparison,
  type ArmTaskRecord,
  type BenchmarkArmSummary,
  type BenchmarkBandSummary,
  type BenchmarkEvalMode,
  type BenchmarkPreset,
  type BenchmarkProgressEvent,
  type BenchmarkSuiteReport,
  type BenchmarkTask,
  type HeadToHeadPairwise,
  type HeadToHeadSummary,
  type ModelArmBreakdown,
  type RoutingAuditSummary,
  type RunBenchmarkSuiteOptions,
  type TheoreticalRouterSummary,
} from "./router/benchmark-suite.js";
export {
  CALIBRATION_PROBES,
  formatActiveCalibrationReport,
  runActiveCalibration,
  stripAcpAnnotations,
  type ActiveCalibrationReport,
  type CalibrationProgressEvent,
  type RunActiveCalibrationOptions,
} from "./router/calibration-suite.js";
export {
  runCandidatePreflight,
  type PreflightProbeResult,
  type PreflightSummary,
} from "./router/preflight.js";
export {
  buildModelExecutionLanes,
  getAcpProfileCapacity,
  isSingleProfileAcpProvider,
  type ModelExecutionLane,
} from "./router/lane-scheduler.js";
export {
  GEMINI_API_CLASSIFIER_REF_MODEL,
  GEMINI_API_CLASSIFIER_REF_MS,
  classifyDecisionEndpointKind,
  computeGeminiApiProjection,
  summarizeClassifierLatency,
  type ClassifierEndpointKind,
  type ClassifierLatencySummary,
  type GeminiApiLatencyProjection,
} from "./router/classifier-metrics.js";
export { DecisionEngine, formatFailoverSummary } from "./router/engine.js";
export { DecisionStore, type CalibrationRecord } from "./storage/db.js";
export { createApp } from "./server.js";
export {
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
  type DiagnosticBundle,
  type SavedReportEntry,
} from "./utils/report-export.js";

export function startRouterServer(overrides?: {
  configPath?: string;
  host?: string;
  port?: number;
  shutdownToken?: string;
}) {
  const loaded = loadConfig(overrides?.configPath);
  const config: RouterConfig = loaded.config;
  if (overrides?.host) config.server.host = overrides.host;
  if (overrides?.port) config.server.port = overrides.port;

  if (loaded.usedFallbackExample) {
    console.warn(
      `[DecisionRouter] Using fallback config: ${loaded.configPath} (create config.yaml to customize)`,
    );
  }

  if (
    config.decisionModel.provider === "gemini" &&
    config.decisionModel.apiKeys.length === 0
  ) {
    console.warn(
      "[DecisionRouter] GEMINI_API_KEY not set — decision engine will run in fast-path + heuristic mode.",
    );
  }

  const store = new DecisionStore(config.server.dbPath);
  const engine = new DecisionEngine(config, store);
  const shutdownToken =
    overrides?.shutdownToken ??
    (process.env.ROUTER_SHUTDOWN_TOKEN?.trim() || undefined);

  let server: ReturnType<typeof serve>;
  let shuttingDown = false;
  let exited = false;

  const finalizeExit = () => {
    if (exited) return;
    exited = true;
    try {
      store.close();
    } catch {
      // ignore close errors on exit
    }
    process.exit(0);
  };

  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const forceTimer = setTimeout(finalizeExit, 500);
    forceTimer.unref();

    try {
      const acpAdapter = getUpstreamAdapter("acp");
      if (acpAdapter instanceof AcpAdapter) {
        acpAdapter.shutdown();
      }
    } catch {
      // ignore adapter shutdown errors
    }

    if (server) {
      server.close(finalizeExit);
      if (
        "closeIdleConnections" in server &&
        typeof server.closeIdleConnections === "function"
      ) {
        server.closeIdleConnections();
      }
    } else {
      finalizeExit();
    }
  };

  const app = createApp({
    config,
    engine,
    store,
    configPath: loaded.configPath,
    ...(shutdownToken ? { shutdownToken, onShutdown: shutdown } : {}),
  });

  server = serve(
    {
      fetch: app.fetch,
      hostname: config.server.host,
      port: config.server.port,
    },
    (info) => {
      const base = `http://${config.server.host}:${info.port}`;
      console.log(`[DecisionRouter] Listening on ${base}`);
      console.log(`[DecisionRouter]   OpenAI endpoint:    ${base}/v1/chat/completions`);
      console.log(`[DecisionRouter]   Anthropic endpoint: ${base}/v1/messages`);
      if (config.server.dashboardEnabled) {
        console.log(`[DecisionRouter]   Dashboard UI:       ${base}/_router`);
      }
    },
  );

  server.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") {
      console.error(
        `[DecisionRouter] Port ${config.server.port} on ${config.server.host} is already in use.`,
      );
    } else {
      console.error(`[DecisionRouter] Server error: ${err.message}`);
    }
    try {
      store.close();
    } catch {
      // ignore
    }
    process.exit(1);
  });

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  if (process.platform === "win32") {
    process.on("SIGBREAK", shutdown);
  }

  return { server, store, engine, config, shutdown };
}
