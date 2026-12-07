#!/usr/bin/env node
import { loadConfig } from "./config/loader.js";
import { parseOpenAIRequest } from "./protocols/openai.js";
import { AutoCalibrator } from "./router/auto-calibrator.js";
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
import { runSetupTui, type SetupPreset } from "./tui/setup.js";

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
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("-")) {
          flags[arg.slice(2)] = next;
          i += 1;
        } else {
          flags[arg.slice(2)] = "true";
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
  decision-router calibrate [--config path] [--profile auto|all] [--concurrency 2] [--no-classifier] [--dry-run] [--reset] [--json]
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
      const report = await runActiveCalibration({
        config: loaded.config,
        store,
        profileNames,
        concurrency: Number.isFinite(parsedConc) ? parsedConc : 2,
        useClassifier: flags["no-classifier"] !== "true",
        dryRun: flags["dry-run"] === "true",
      });
      if (flags.json === "true") {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(formatActiveCalibrationReport(report));
      }
    } finally {
      store.close();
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
