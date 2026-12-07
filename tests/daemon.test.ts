import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildClientSnippets,
  getDaemonStatus,
  isPidAlive,
  readDaemonLogs,
  resolveRuntimeDir,
  restartDaemon,
  startDaemon,
  stopDaemon,
} from "../src/runtime/daemon.js";
import { buildConfigFromWizardAnswers, writeSetupConfig } from "../src/tui/setup.js";

const tempDirs: string[] = [];
const daemonConfigs: string[] = [];

async function getFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

afterEach(async () => {
  for (const cfg of daemonConfigs.splice(0)) {
    try {
      await stopDaemon({ configPath: cfg });
    } catch {
      // ignore cleanup failures
    }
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

describe("Cross-platform daemon manager", () => {
  it("starts, inspects health/logs, restarts, and gracefully stops background daemon", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dr-daemon-"));
    tempDirs.push(dir);
    const port = await getFreePort();

    const { yaml } = buildConfigFromWizardAnswers({
      preset: "gemini-free",
      acpProfiles: [],
      defaultProfile: "auto",
      autoCalibrate: true,
      cascadeVerifyEnabled: true,
      allowSelfAnswer: false,
      host: "127.0.0.1",
      port,
      includeCodingSpecialist: false,
      classifierMode: "heuristic-only",
    });

    const cfgPath = path.join(dir, "config.yaml");
    writeSetupConfig(cfgPath, yaml);
    daemonConfigs.push(cfgPath);

    const initial = await getDaemonStatus({ configPath: cfgPath });
    expect(initial.state).toBe("stopped");
    expect(initial.managed).toBe(false);

    const started = await startDaemon({
      configPath: cfgPath,
      host: "127.0.0.1",
      port,
      readyTimeoutMs: 15_000,
    });
    expect(started.state).toBe("running");
    expect(started.managed).toBe(true);
    expect(typeof started.pid).toBe("number");
    expect(isPidAlive(started.pid!)).toBe(true);

    const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as { ok?: boolean; service?: string };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.service).toBe("decision-router");

    const modelsRes = await fetch(`http://127.0.0.1:${port}/v1/models`);
    expect(modelsRes.status).toBe(200);

    const logs = readDaemonLogs({ configPath: cfgPath, lines: 30 });
    expect(logs.join("\n")).toContain("[DecisionRouter] Listening on");

    const restarted = await restartDaemon({
      configPath: cfgPath,
      host: "127.0.0.1",
      port,
      readyTimeoutMs: 15_000,
    });
    expect(restarted.state).toBe("running");
    expect(restarted.pid).toBeDefined();
    expect(restarted.pid).not.toBe(started.pid);
    expect(isPidAlive(restarted.pid!)).toBe(true);

    const stopped = await stopDaemon({ configPath: cfgPath });
    expect(stopped.stopped).toBe(true);
    expect(stopped.wasRunning).toBe(true);
    expect(stopped.method).toBe("http");
    expect(isPidAlive(restarted.pid!)).toBe(false);

    const finalStatus = await getDaemonStatus({ configPath: cfgPath });
    expect(finalStatus.state).toBe("stopped");
  }, 30_000);

  it("cleans up stale PID files and formats cross-platform client snippets", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dr-daemon-stale-"));
    tempDirs.push(dir);
    const port = await getFreePort();
    const cfgPath = path.join(dir, "config.yaml");
    const runtimeDir = resolveRuntimeDir(cfgPath);
    fs.mkdirSync(runtimeDir, { recursive: true });

    const pidPath = path.join(runtimeDir, "router.pid.json");
    fs.writeFileSync(
      pidPath,
      JSON.stringify({
        pid: 2147483000,
        host: "127.0.0.1",
        port,
        configPath: cfgPath,
        startedAtMs: Date.now(),
        logPath: path.join(runtimeDir, "router.log"),
        shutdownToken: "stale-token",
      }),
      "utf8",
    );

    const status = await getDaemonStatus({ configPath: cfgPath, port });
    expect(status.state).toBe("stopped");
    expect(fs.existsSync(pidPath)).toBe(false);

    const stopEmpty = await stopDaemon({ configPath: cfgPath });
    expect(stopEmpty.stopped).toBe(true);
    expect(stopEmpty.wasRunning).toBe(false);

    const snippets = buildClientSnippets("0.0.0.0", 4000, true, "auto:quality");
    expect(snippets.openaiBaseUrl).toBe("http://127.0.0.1:4000/v1");
    expect(snippets.defaultModel).toBe("auto:quality");
    expect(snippets.powershell).toContain('$env:ANTHROPIC_BASE_URL="http://127.0.0.1:4000"');
    expect(snippets.powershell).toContain('$env:ANTHROPIC_MODEL="auto:quality"');
    expect(snippets.powershell).toContain('$env:OPENAI_MODEL="auto:quality"');
    expect(snippets.cmd).toContain("set ANTHROPIC_BASE_URL=http://127.0.0.1:4000");
    expect(snippets.cmd).toContain("set OPENAI_MODEL=auto:quality");
    expect(snippets.bash).toContain('export ANTHROPIC_BASE_URL="http://127.0.0.1:4000"');
    expect(snippets.bash).toContain('export OPENAI_MODEL="auto:quality"');
  });
});
