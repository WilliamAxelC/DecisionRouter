#!/usr/bin/env node
import dns from "node:dns";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

try {
  dns.setDefaultResultOrder("ipv4first");
} catch {
  // ignore on runtimes without ipv4first support
}
import { loadConfig } from "./config/loader.js";
import { parseOpenAIRequest } from "./protocols/openai.js";
import {
  probeAcpAgentModels,
  resolveAcpSpawnSpec,
} from "./providers/acp-adapter.js";
import { AutoCalibrator } from "./router/auto-calibrator.js";
import {
  formatBenchmarkReport,
  parseCandidateKey,
  runBenchmarkSuite,
  saveBenchmarkReportFiles,
  type BenchmarkEvalMode,
  type BenchmarkPreset,
} from "./router/benchmark-suite.js";
import {
  formatActiveCalibrationReport,
  runActiveCalibration,
} from "./router/calibration-suite.js";
import { DecisionEngine } from "./router/engine.js";
import {
  getDaemonStatus,
  normalizeProbeHost,
  readDaemonLogs,
  restartDaemon,
  startDaemon,
  stopDaemon,
} from "./runtime/daemon.js";
import { startRouterServer } from "./index.js";
import { DecisionStore } from "./storage/db.js";
import { runControlCenterTui } from "./tui/app.js";
import {
  buildAcpAgentFromExtraPreset,
  EXTRA_ACP_AGENT_PRESETS,
} from "./tui/setup-wizard.js";
import { runSetupTui, type SetupPreset } from "./tui/setup.js";
import {
  buildDiagnosticBundle,
  exportDiagnosticBundleToFiles,
  formatDecisionsCsv,
  formatDiagnosticMarkdown,
} from "./utils/report-export.js";

const BOOLEAN_CLI_FLAGS = new Set([
  "daemon",
  "follow",
  "help",
  "json",
  "non-interactive",
  "no-probe",
  "no-classifier",
  "dry-run",
  "reset",
  "all",
  "save",
  "no-save",
  "skip-preflight",
  "sequential",
]);

function parseArgs(argv: string[]) {
  const positional: string[] = [];
  const flags: Record<string, string> = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-d") {
      flags.daemon = "true";
      continue;
    }
    if (arg === "-f") {
      flags.follow = "true";
      continue;
    }
    if (arg === "-h") {
      flags.help = "true";
      continue;
    }
    if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx !== -1) {
        flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (!BOOLEAN_CLI_FLAGS.has(key) && next !== undefined && !next.startsWith("-")) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = "true";
        }
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function printUsage(): void {
  console.log(`DecisionRouter CLI

Usage:
  decision-router                       Open Control Center TUI (on TTY) or start foreground proxy
  decision-router ui [--config path]    Open full-screen Terminal UI Control Center
  decision-router start [--config path] [--port 4000] [--host 127.0.0.1] [--daemon|-d]
  decision-router stop [--config path]
  decision-router restart [--config path] [--port 4000] [--host 127.0.0.1]
  decision-router status [--config path] [--json]
  decision-router logs [--config path] [--lines 50] [--follow|-f]
  decision-router setup [--config config.yaml] [--non-interactive] [--preset hybrid-3tier|local-cloud|multi-api|acp-3tier|gemini-free|custom]
  decision-router calibrate [--config path] [--profile auto|all] [--concurrency 2] [--sequential] [--no-classifier] [--skip-preflight] [--dry-run] [--reset] [--json]
  decision-router benchmark [--config path] [--preset fast|balanced|complete|hard] [--mode router-only|ab-compare|model-compare|routing-only] [--models p/m1,p/m2] [--profile auto] [--concurrency 2] [--sequential] [--no-classifier] [--skip-preflight] [--save|--no-save] [--json]
  decision-router probe-acp [preset|command|--all] [--args "..."] [--working-dir path] [--secret-dir path] [--cwd path] [--runtime-provider openai-env] [--timeout ms] [--json]
  decision-router export [--config path] [--format bundle|json|md|csv] [--hours 24] [--limit 200] [--out path] [--json]
  decision-router stats [--hours 24] [--db path] [--config path]
  decision-router test-route "<prompt>" [--profile auto] [--config path]`);
}

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const rawCommand = positional[0];
  const command =
    rawCommand ??
    (process.stdin.isTTY && process.stdout.isTTY ? "ui" : "start");

  if (command === "help" || flags.help === "true") {
    printUsage();
    return;
  }

  if (command === "ui" || command === "tui") {
    await runControlCenterTui({ configPath: flags.config });
    return;
  }

  if (command === "start") {
    const port = flags.port ? Number(flags.port) : undefined;
    const validPort =
      port !== undefined && Number.isFinite(port) ? port : undefined;
    if (flags.daemon === "true") {
      const status = await startDaemon({
        configPath: flags.config,
        host: flags.host,
        port: validPort,
      });
      const base = `http://${normalizeProbeHost(status.host)}:${status.port}`;
      console.log(
        `[DecisionRouter] Started background daemon (PID ${status.pid})`,
      );
      console.log(`[DecisionRouter]   OpenAI endpoint:    ${base}/v1`);
      console.log(`[DecisionRouter]   Anthropic endpoint: ${base}`);
      console.log(`[DecisionRouter]   Dashboard UI:       ${base}/_router`);
      console.log(`[DecisionRouter]   Log file:           ${status.logPath}`);
      return;
    }
    startRouterServer({
      configPath: flags.config,
      host: flags.host,
      port: validPort,
    });
    return;
  }

  if (command === "stop") {
    const res = await stopDaemon({ configPath: flags.config });
    console.log(`[DecisionRouter] ${res.detail}`);
    if (!res.stopped) process.exit(1);
    return;
  }

  if (command === "restart") {
    const port = flags.port ? Number(flags.port) : undefined;
    const validPort =
      port !== undefined && Number.isFinite(port) ? port : undefined;
    const status = await restartDaemon({
      configPath: flags.config,
      host: flags.host,
      port: validPort,
    });
    const base = `http://${normalizeProbeHost(status.host)}:${status.port}`;
    console.log(
      `[DecisionRouter] Restarted background daemon (PID ${status.pid}) at ${base}`,
    );
    return;
  }

  if (command === "status") {
    const status = await getDaemonStatus({ configPath: flags.config });
    if (flags.json === "true") {
      console.log(JSON.stringify(status, null, 2));
      return;
    }
    const base = `http://${normalizeProbeHost(status.host)}:${status.port}`;
    console.log(`DecisionRouter Status: ${status.state.toUpperCase()}`);
    if (status.pid) console.log(`  PID:       ${status.pid}`);
    console.log(`  Managed:   ${status.managed ? "yes" : status.external ? "external" : "no"}`);
    console.log(`  Endpoint:  ${base}`);
    console.log(`  Config:    ${status.configPath}`);
    console.log(`  Log file:  ${status.logPath}`);
    if (status.uptimeSec !== undefined) {
      console.log(`  Uptime:    ${status.uptimeSec}s`);
    }
    return;
  }

  if (command === "logs") {
    const linesCount = flags.lines ? Number(flags.lines) : 50;
    const maxLines =
      Number.isFinite(linesCount) && linesCount > 0 ? linesCount : 50;
    const initial = readDaemonLogs({
      configPath: flags.config,
      lines: maxLines,
    });
    if (initial.length === 0) {
      console.log("(no daemon logs found yet)");
    } else {
      console.log(initial.join("\n"));
    }

    if (flags.follow === "true") {
      let lastPrintedCount = readDaemonLogs({
        configPath: flags.config,
        lines: 100_000,
      }).length;
      await new Promise<void>((resolve) => {
        const interval = setInterval(() => {
          const all = readDaemonLogs({
            configPath: flags.config,
            lines: 100_000,
          });
          if (all.length < lastPrintedCount) {
            lastPrintedCount = 0;
          }
          if (all.length > lastPrintedCount) {
            console.log(all.slice(lastPrintedCount).join("\n"));
            lastPrintedCount = all.length;
          }
        }, 700);
        const stopFollow = () => {
          clearInterval(interval);
          resolve();
        };
        process.once("SIGINT", stopFollow);
        process.once("SIGTERM", stopFollow);
        if (process.platform === "win32") {
          process.once("SIGBREAK", stopFollow);
        }
      });
    }
    return;
  }

  if (command === "setup") {
    const rawPreset = flags.preset;
    const validPreset: SetupPreset | undefined =
      rawPreset === "hybrid-3tier" ||
      rawPreset === "local-cloud" ||
      rawPreset === "multi-api" ||
      rawPreset === "acp-3tier" ||
      rawPreset === "gemini-free" ||
      rawPreset === "custom"
        ? rawPreset
        : undefined;
    await runSetupTui({
      configPath: flags.config,
      nonInteractive: flags["non-interactive"] === "true",
      preset: validPreset,
      probeLive: flags["no-probe"] !== "true",
    });
    return;
  }

  if (command === "calibrate") {
    const loaded = loadConfig(flags.config);
    const store = new DecisionStore(loaded.config.server.dbPath);
    try {
      const profileArg = flags.profile?.trim();
      const profileNames =
        profileArg === "all"
          ? Object.keys(loaded.config.profiles)
          : profileArg
            ? profileArg
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean)
            : undefined;

      if (flags.reset === "true") {
        const calibrator = new AutoCalibrator(loaded.config, store);
        const removed =
          profileNames && profileArg !== "all"
            ? profileNames.reduce((acc, p) => acc + calibrator.reset(p), 0)
            : calibrator.reset();
        if (flags.json === "true") {
          console.log(JSON.stringify({ reset: true, removed }, null, 2));
        } else {
          console.log(
            `Reset ${removed} persisted AutoCalibrator record(s).`,
          );
        }
        return;
      }

      const parsedConc = flags.concurrency ? Number(flags.concurrency) : 2;
      const ac = new AbortController();
      const onSigint = () => {
        ac.abort();
        if (flags.json !== "true") {
          process.stderr.write("\n[calibrate] Cancelling...\n");
        }
      };
      process.once("SIGINT", onSigint);
      let wroteProgress = false;
      try {
        const report = await runActiveCalibration({
          config: loaded.config,
          store,
          profileNames,
          concurrency: Number.isFinite(parsedConc) ? parsedConc : 2,
          parallelModels: flags.sequential !== "true",
          useClassifier: flags["no-classifier"] !== "true",
          dryRun: flags["dry-run"] === "true",
          skipPreflight: flags["skip-preflight"] === "true",
          signal: ac.signal,
          onProgress:
            flags.json === "true"
              ? undefined
              : (ev) => {
                  const pct = ev.total > 0 ? Math.round((ev.completed / ev.total) * 100) : 0;
                  const detail = ev.candidateKey
                    ? `${ev.candidateKey} ${ev.probeId ?? ""}`
                    : (ev.probeId ?? "");
                  const line = `[calibrate:${ev.phase}] ${ev.completed}/${ev.total} (${pct}%)${detail ? ` ${detail}` : ""}`;
                  if (process.stderr.isTTY) {
                    process.stderr.write(`\r\x1b[K${line}`);
                    wroteProgress = true;
                  } else if (ev.completed === 1 || ev.completed === ev.total || ev.completed % 5 === 0) {
                    process.stderr.write(`${line}\n`);
                  }
                },
        });
        if (wroteProgress && process.stderr.isTTY) {
          process.stderr.write("\r\x1b[K");
        }
        if (flags.json === "true") {
          console.log(JSON.stringify(report, null, 2));
        } else {
          console.log(formatActiveCalibrationReport(report));
        }
      } finally {
        process.removeListener("SIGINT", onSigint);
      }
    } finally {
      store.close();
    }
    return;
  }

  if (command === "benchmark") {
    const rawPreset = (flags.preset ?? "fast").trim();
    if (
      rawPreset !== "fast" &&
      rawPreset !== "balanced" &&
      rawPreset !== "complete" &&
      rawPreset !== "hard"
    ) {
      console.error(
        `Error: invalid --preset '${rawPreset}'. Expected fast, balanced, complete, or hard.`,
      );
      process.exit(1);
    }
    const rawMode = (flags.mode ?? "router-only").trim();
    if (
      rawMode !== "router-only" &&
      rawMode !== "ab-compare" &&
      rawMode !== "routing-only" &&
      rawMode !== "model-compare"
    ) {
      console.error(
        `Error: invalid --mode '${rawMode}'. Expected router-only, ab-compare, model-compare, or routing-only.`,
      );
      process.exit(1);
    }
    const preset: BenchmarkPreset = rawPreset;
    const mode: BenchmarkEvalMode = rawMode;
    const loaded = loadConfig(flags.config);
    const compareModels = flags.models
      ? flags.models
          .split(",")
          .map((s) => parseCandidateKey(s))
          .filter((c): c is NonNullable<typeof c> => Boolean(c))
      : undefined;
    const parsedConc = flags.concurrency ? Number(flags.concurrency) : 2;
    const shouldSave =
      flags["no-save"] !== "true" && (flags.save === "true" || flags.json !== "true");

    const ac = new AbortController();
    const onSigint = () => {
      ac.abort();
      if (flags.json !== "true") {
        process.stderr.write("\n[benchmark] Cancelling...\n");
      }
    };
    process.once("SIGINT", onSigint);
    let wroteProgress = false;
    try {
      const report = await runBenchmarkSuite({
        config: loaded.config,
        preset,
        mode,
        profileName: flags.profile?.trim() || undefined,
        useClassifier: flags["no-classifier"] !== "true",
        concurrency: Number.isFinite(parsedConc) && parsedConc > 0 ? parsedConc : 2,
        parallelModels: flags.sequential !== "true",
        skipPreflight: flags["skip-preflight"] === "true",
        ...(compareModels && compareModels.length > 0 ? { compareModels } : {}),
        signal: ac.signal,
        onProgress:
          flags.json === "true"
            ? undefined
            : (ev) => {
                const pct = ev.total > 0 ? Math.round((ev.completed / ev.total) * 100) : 0;
                const detail = ev.taskId
                  ? `${ev.arm ?? ev.phase} ${ev.taskId}${ev.selectedModel ? ` (${ev.selectedModel})` : ""}`
                  : ev.phase;
                const line = `[benchmark:${ev.phase}] ${ev.completed}/${ev.total} (${pct}%) ${detail}`;
                if (process.stderr.isTTY) {
                  process.stderr.write(`\r\x1b[K${line}`);
                  wroteProgress = true;
                } else if (ev.completed === 1 || ev.completed === ev.total || ev.completed % 4 === 0) {
                  process.stderr.write(`${line}\n`);
                }
              },
      });
      if (wroteProgress && process.stderr.isTTY) {
        process.stderr.write("\r\x1b[K");
      }

      const saved =
        shouldSave &&
        (report.arms.decisionRouter ||
          (report.arms.models && report.arms.models.length > 0) ||
          report.routingAudit ||
          report.preflight)
          ? saveBenchmarkReportFiles(report, path.dirname(loaded.configPath))
          : undefined;

      if (flags.json === "true") {
        console.log(JSON.stringify(saved ? { ...report, saved } : report, null, 2));
      } else {
        console.log(formatBenchmarkReport(report));
        if (saved) {
          console.log("");
          console.log(`Saved Markdown: ${saved.markdownPath}`);
          console.log(`Saved JSON:     ${saved.jsonPath}`);
        }
      }
    } finally {
      process.removeListener("SIGINT", onSigint);
    }
    return;
  }

  if (command === "probe-acp") {
    const rawTarget = positional[1]?.trim();
    const probeAll = flags.all === "true";
    const parsedTimeout = flags.timeout ? Number(flags.timeout) : undefined;
    const timeoutMs =
      parsedTimeout !== undefined && Number.isFinite(parsedTimeout) && parsedTimeout > 0
        ? parsedTimeout
        : undefined;
    const cwd = flags.cwd ? path.resolve(flags.cwd) : os.tmpdir();
    const runtimeProvider =
      flags["runtime-provider"] === "true"
        ? "openai-env"
        : flags["runtime-provider"]?.trim() || undefined;

    interface ProbeTarget {
      target: string;
      label: string;
      command: string;
      args: string[];
      extraEnv: Record<string, string>;
      foundOnDisk?: boolean;
    }

    const targets: ProbeTarget[] = [];
    const presetIds = new Set(EXTRA_ACP_AGENT_PRESETS.map((p) => p.id));
    const qwenPawFamily = new Set(["noc-cowork", "gdeclaw", "csio-codev", "qwenpaw"]);

    const makeArgsAndEnv = (baseArgs: string[], baseEnv: Record<string, string>) => {
      const args = flags.args
        ? flags.args.trim().split(/\s+/).filter(Boolean)
        : [...baseArgs];
      if (runtimeProvider && !args.includes("--runtime-provider")) {
        args.push("--runtime-provider", runtimeProvider);
      }
      const extraEnv: Record<string, string> = { ...baseEnv };
      if (flags["working-dir"]) extraEnv.QWENPAW_WORKING_DIR = flags["working-dir"];
      if (flags["secret-dir"]) extraEnv.QWENPAW_SECRET_DIR = flags["secret-dir"];
      return { args, extraEnv };
    };

    const pushPresetTarget = (presetId: string, onlyIfInstalledOrFamily: boolean): boolean => {
      const built = buildAcpAgentFromExtraPreset(presetId);
      if (!built) return false;
      const isInstalled = built.availability === "bin";
      if (onlyIfInstalledOrFamily && !qwenPawFamily.has(presetId) && !isInstalled) {
        return false;
      }
      const { args, extraEnv } = makeArgsAndEnv(built.args, built.env);
      targets.push({
        target: presetId,
        label: built.label,
        command: built.command,
        args,
        extraEnv,
        foundOnDisk: isInstalled,
      });
      return true;
    };

    if (probeAll) {
      for (const preset of EXTRA_ACP_AGENT_PRESETS) {
        pushPresetTarget(preset.id, true);
      }
    } else if (rawTarget && presetIds.has(rawTarget)) {
      pushPresetTarget(rawTarget, false);
    } else if (rawTarget) {
      const { args, extraEnv } = makeArgsAndEnv([], {});
      targets.push({
        target: rawTarget,
        label: rawTarget,
        command: rawTarget,
        args,
        extraEnv,
      });
    } else {
      console.error(
        `Error: specify an ACP preset (${EXTRA_ACP_AGENT_PRESETS.map((p) => p.id).join(", ")}), a command path, or --all.`,
      );
      printUsage();
      process.exit(1);
    }

    const outputs: Array<Record<string, unknown>> = [];
    let anySucceeded = false;

    for (const t of targets) {
      const spec = resolveAcpSpawnSpec(t.command, t.args);
      const res = await probeAcpAgentModels({
        command: t.command,
        args: t.args,
        cwd,
        extraEnv: t.extraEnv,
        timeoutMs,
      });
      if (res.ok) anySucceeded = true;
      const entry = {
        target: t.target,
        label: t.label,
        command: t.command,
        args: t.args,
        effectiveCommand: spec.command,
        effectiveArgs: spec.args,
        ...(t.foundOnDisk !== undefined ? { foundOnDisk: t.foundOnDisk } : {}),
        extraEnv: t.extraEnv,
        ...res,
      };
      outputs.push(entry);

      if (flags.json !== "true") {
        const agentStr = res.agentInfo?.name
          ? `${res.agentInfo.name}${res.agentInfo.version ? ` ${res.agentInfo.version}` : ""}`
          : t.target;
        console.log(`=== ACP Probe: ${t.label} (${t.target}) ===`);
        console.log(`  Command:  ${t.command} ${t.args.join(" ")}`.trim());
        if (spec.bypassedPipLauncher || res.bypassedPipLauncher) {
          console.log(`  Spawn:    ${spec.command} ${spec.args.join(" ")} (pip launcher bypassed)`);
        }
        if (Object.keys(t.extraEnv).length > 0) {
          console.log(`  Env:      ${JSON.stringify(t.extraEnv)}`);
        }
        if (res.ok) {
          console.log(`  Status:   OK (${agentStr}) in ${res.latencyMs}ms`);
          console.log(`  Current:  ${res.currentModelId ?? "(none)"}`);
          if (res.models.length > 0) {
            console.log(`  Models (${res.models.length}):`);
            for (const m of res.models) {
              console.log(`    - ${m.modelId}${m.name ? ` (${m.name})` : ""}`);
            }
          } else {
            console.log(
              "  Models (0): bare agent reports no configured active model; configure providers/active_model in the agent config or pass --runtime-provider openai-env.",
            );
          }
        } else {
          console.log(`  Status:   FAILED in ${res.latencyMs}ms -> ${res.error ?? "unknown error"}`);
        }
      }
    }

    if (flags.json === "true") {
      console.log(JSON.stringify(targets.length === 1 ? outputs[0] : { results: outputs }, null, 2));
    }

    if (!probeAll && !anySucceeded) {
      process.exit(1);
    }
    if (probeAll && !anySucceeded && targets.some((t) => t.foundOnDisk)) {
      process.exit(1);
    }
    return;
  }

  if (command === "export") {
    const rawFormat = (flags.format ?? "bundle").toLowerCase();
    if (
      rawFormat !== "bundle" &&
      rawFormat !== "json" &&
      rawFormat !== "md" &&
      rawFormat !== "csv"
    ) {
      console.error(
        `Error: invalid --format '${rawFormat}'. Expected bundle, json, md, or csv.`,
      );
      process.exit(1);
    }
    const loaded = loadConfig(flags.config);
    const baseDir = path.dirname(loaded.configPath);
    const dbPath = path.isAbsolute(loaded.config.server.dbPath)
      ? loaded.config.server.dbPath
      : path.join(baseDir, loaded.config.server.dbPath);
    const hours = flags.hours ? Number(flags.hours) : 24;
    const limit = flags.limit ? Number(flags.limit) : 200;
    const safeHours = Number.isFinite(hours) && hours > 0 ? hours : 24;
    const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.min(limit, 2000) : 200;

    let stats = null;
    let recentDecisions: ReturnType<DecisionStore["getRecentDecisions"]> = [];
    let calibration: ReturnType<DecisionStore["loadCalibrationStates"]> = [];
    if (fs.existsSync(dbPath)) {
      const store = new DecisionStore(dbPath);
      try {
        stats = store.getStats(safeHours);
        recentDecisions = store.getRecentDecisions(safeLimit);
        calibration = store.loadCalibrationStates();
      } finally {
        store.close();
      }
    }

    const daemonStatus = await getDaemonStatus({ configPath: loaded.configPath });
    const daemonLogs = readDaemonLogs({ configPath: loaded.configPath, lines: 200 });
    const bundle = buildDiagnosticBundle({
      config: loaded.config,
      daemonStatus,
      stats,
      recentDecisions,
      calibration,
      daemonLogs,
    });

    if (flags.out) {
      const outPath = path.resolve(flags.out);
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      const content =
        rawFormat === "md" || outPath.endsWith(".md")
          ? formatDiagnosticMarkdown(bundle)
          : rawFormat === "csv" || outPath.endsWith(".csv")
            ? formatDecisionsCsv(recentDecisions)
            : JSON.stringify(bundle, null, 2);
      fs.writeFileSync(outPath, content, "utf8");
      if (flags.json === "true") {
        console.log(JSON.stringify({ exported: outPath }, null, 2));
      } else {
        console.log(`Exported diagnostic report: ${outPath}`);
      }
      return;
    }

    if (rawFormat === "json") {
      console.log(JSON.stringify(bundle, null, 2));
      return;
    }
    if (rawFormat === "md") {
      console.log(formatDiagnosticMarkdown(bundle));
      return;
    }
    if (rawFormat === "csv") {
      process.stdout.write(formatDecisionsCsv(recentDecisions));
      return;
    }

    const saved = exportDiagnosticBundleToFiles(baseDir, bundle);
    if (flags.json === "true") {
      console.log(JSON.stringify(saved, null, 2));
    } else {
      console.log(`Exported DecisionRouter debug bundle to ${saved.dir}:`);
      console.log(`  Markdown: ${saved.markdownPath}`);
      console.log(`  JSON:     ${saved.jsonPath}`);
      console.log(`  CSV:      ${saved.csvPath}`);
    }
    return;
  }

  if (command === "stats") {
    let dbPath = flags.db;
    if (!dbPath) {
      const loaded = loadConfig(flags.config);
      dbPath = loaded.config.server.dbPath;
    }
    const hours = flags.hours ? Number(flags.hours) : 24;
    const store = new DecisionStore(dbPath);
    try {
      const stats = store.getStats(Number.isFinite(hours) ? hours : 24);
      const calibration = store.loadCalibrationStates();
      console.log(JSON.stringify({ ...stats, calibration }, null, 2));
    } finally {
      store.close();
    }
    return;
  }

  if (command === "test-route") {
    const prompt = positional.slice(1).join(" ").trim();
    if (!prompt) {
      console.error('Error: provide a prompt, e.g. decision-router test-route "Fix the bug"');
      process.exit(1);
    }
    const profile = flags.profile ?? "auto";
    const loaded = loadConfig(flags.config);
    const engine = new DecisionEngine(loaded.config);
    const req = parseOpenAIRequest({
      model: profile,
      messages: [{ role: "user", content: prompt }],
    });
    const plan = await engine.decide(req);
    console.log(
      JSON.stringify(
        {
          decision: plan.decision,
          candidates: plan.candidates,
          features: {
            estimatedTotalTokens: plan.features.estimatedTotalTokens,
            hasImages: plan.features.hasImages,
            toolCount: plan.features.toolCount,
            isToolLoopContinuation: plan.features.isToolLoopContinuation,
            consecutiveToolErrors: plan.features.consecutiveToolErrors,
            repeatedToolLoop: plan.features.repeatedToolLoop,
            userCorrectionSignal: plan.features.userCorrectionSignal,
          },
        },
        null,
        2,
      ),
    );
    return;
  }

  console.error(`Unknown command: ${command}`);
  printUsage();
  process.exit(1);
}

main().catch((err) => {
  console.error("[DecisionRouter] Fatal error:", err);
  process.exit(1);
});
