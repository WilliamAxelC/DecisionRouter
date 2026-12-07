import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadConfig } from "../config/loader.js";
import { killProcessTree } from "../providers/acp-adapter.js";

export interface DaemonPidMeta {
  pid: number;
  host: string;
  port: number;
  configPath: string;
  startedAtMs: number;
  logPath: string;
  shutdownToken: string;
}

export interface DaemonStatus {
  state: "running" | "starting" | "stopped";
  managed: boolean;
  external: boolean;
  pid?: number;
  host: string;
  port: number;
  configPath: string;
  runtimeDir: string;
  logPath: string;
  startedAtMs?: number;
  uptimeSec?: number;
  health?: Record<string, unknown>;
}

export interface DaemonCommandOptions {
  configPath?: string;
  host?: string;
  port?: number;
  stateDir?: string;
  entryScript?: string;
  readyTimeoutMs?: number;
}

export interface DaemonStopResult {
  stopped: boolean;
  wasRunning: boolean;
  method: "http" | "signal" | "taskkill" | "none";
  detail: string;
}

export interface ClientSnippetSet {
  baseUrl: string;
  openaiBaseUrl: string;
  anthropicBaseUrl: string;
  dashboardUrl: string;
  defaultModel: string;
  powershell: string;
  cmd: string;
  bash: string;
}

const MAX_LOG_BYTES = 5 * 1024 * 1024;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function normalizeProbeHost(host: string): string {
  const trimmed = host.trim();
  if (
    !trimmed ||
    trimmed === "0.0.0.0" ||
    trimmed === "::" ||
    trimmed === "::0" ||
    trimmed === "[::]"
  ) {
    return "127.0.0.1";
  }
  return trimmed;
}

/**
 * Resolves the runtime state directory (`router.pid.json` and `router.log`).
 */
export function resolveRuntimeDir(
  configPath?: string,
  stateDirOverride?: string,
): string {
  if (stateDirOverride && stateDirOverride.trim()) {
    return path.resolve(stateDirOverride);
  }
  const baseDir =
    configPath && configPath.trim()
      ? path.dirname(path.resolve(configPath))
      : process.cwd();
  return path.join(baseDir, "data", "runtime");
}

function getRuntimePaths(configPath?: string, stateDirOverride?: string) {
  const runtimeDir = resolveRuntimeDir(configPath, stateDirOverride);
  return {
    runtimeDir,
    pidPath: path.join(runtimeDir, "router.pid.json"),
    logPath: path.join(runtimeDir, "router.log"),
  };
}

/**
 * Checks whether a process ID currently exists across Windows and POSIX.
 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

export function readPidMeta(pidPath: string): DaemonPidMeta | null {
  try {
    if (!fs.existsSync(pidPath)) return null;
    const raw = fs.readFileSync(pidPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<DaemonPidMeta>;
    if (
      typeof parsed.pid !== "number" ||
      typeof parsed.port !== "number" ||
      typeof parsed.host !== "string"
    ) {
      return null;
    }
    return {
      pid: parsed.pid,
      host: parsed.host,
      port: parsed.port,
      configPath: parsed.configPath ?? "",
      startedAtMs: parsed.startedAtMs ?? Date.now(),
      logPath: parsed.logPath ?? "",
      shutdownToken: parsed.shutdownToken ?? "",
    };
  } catch {
    return null;
  }
}

function removePidFile(pidPath: string): void {
  try {
    if (fs.existsSync(pidPath)) {
      fs.rmSync(pidPath, { force: true, maxRetries: 5, retryDelay: 50 });
    }
  } catch {
    // ignore cleanup error
  }
}

function writePidMeta(pidPath: string, meta: DaemonPidMeta): void {
  fs.mkdirSync(path.dirname(pidPath), { recursive: true });
  const writeOpts: fs.WriteFileOptions =
    process.platform === "win32"
      ? { encoding: "utf8" }
      : { encoding: "utf8", mode: 0o600 };
  fs.writeFileSync(pidPath, JSON.stringify(meta, null, 2), writeOpts);
}

/**
 * Probes `GET /health` on the router HTTP server.
 */
export async function probeHealth(
  host: string,
  port: number,
  timeoutMs = 800,
): Promise<{ ok: boolean; data?: Record<string, unknown> }> {
  const probeHost = normalizeProbeHost(host);
  try {
    const res = await fetch(`http://${probeHost}:${port}/health`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ok: false };
    const data = (await res.json()) as Record<string, unknown>;
    if (data?.service === "decision-router" && data?.ok === true) {
      return { ok: true, data };
    }
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

function resolveSpawnInvocation(
  cliArgs: string[],
  entryScript?: string,
): { command: string; args: string[] } {
  const currentExt = path.extname(fileURLToPath(import.meta.url));
  const defaultEntry = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    currentExt === ".ts" ? "../cli.ts" : "../cli.js",
  );
  const resolvedEntry = entryScript ? path.resolve(entryScript) : defaultEntry;

  if (resolvedEntry.endsWith(".ts")) {
    let tsxImport = "tsx";
    try {
      const req = createRequire(import.meta.url);
      tsxImport = pathToFileURL(req.resolve("tsx")).href;
    } catch {
      try {
        tsxImport = import.meta.resolve("tsx");
      } catch {
        tsxImport = "tsx";
      }
    }
    return {
      command: process.execPath,
      args: ["--import", tsxImport, resolvedEntry, ...cliArgs],
    };
  }

  return {
    command: process.execPath,
    args: [resolvedEntry, ...cliArgs],
  };
}

/**
 * Inspects managed PID state + live `/health` probe. Auto-cleans stale PID files.
 */
export async function getDaemonStatus(
  opts?: DaemonCommandOptions,
): Promise<DaemonStatus> {
  let host = opts?.host ?? "127.0.0.1";
  let port = opts?.port ?? 4000;
  let resolvedConfigPath = path.resolve(opts?.configPath ?? "config.yaml");

  try {
    const loaded = loadConfig(opts?.configPath);
    resolvedConfigPath = loaded.configPath;
    if (!opts?.host) host = loaded.config.server.host;
    if (!opts?.port) port = loaded.config.server.port;
  } catch {
    // Allow status checks even when config.yaml does not exist yet
  }

  const { runtimeDir, pidPath, logPath } = getRuntimePaths(
    opts?.configPath,
    opts?.stateDir,
  );
  const meta = readPidMeta(pidPath);

  if (meta) {
    if (isPidAlive(meta.pid)) {
      const targetHost = opts?.host ?? meta.host;
      const targetPort = opts?.port ?? meta.port;
      const health = await probeHealth(targetHost, targetPort, 800);
      return {
        state: health.ok ? "running" : "starting",
        managed: true,
        external: false,
        pid: meta.pid,
        host: targetHost,
        port: targetPort,
        configPath: meta.configPath || resolvedConfigPath,
        runtimeDir,
        logPath: meta.logPath || logPath,
        startedAtMs: meta.startedAtMs,
        uptimeSec: Math.max(0, Math.floor((Date.now() - meta.startedAtMs) / 1000)),
        ...(health.data ? { health: health.data } : {}),
      };
    }
    removePidFile(pidPath);
  }

  const extHealth = await probeHealth(host, port, 600);
  if (extHealth.ok) {
    return {
      state: "running",
      managed: false,
      external: true,
      host,
      port,
      configPath: resolvedConfigPath,
      runtimeDir,
      logPath,
      health: extHealth.data,
    };
  }

  return {
    state: "stopped",
    managed: false,
    external: false,
    host,
    port,
    configPath: resolvedConfigPath,
    runtimeDir,
    logPath,
  };
}

/**
 * Starts the router proxy as a detached background process across Windows and POSIX,
 * waiting until `/health` responds or throwing with recent log lines on failure.
 */
export async function startDaemon(
  opts?: DaemonCommandOptions,
): Promise<DaemonStatus> {
  const loaded = loadConfig(opts?.configPath);
  const host = opts?.host ?? loaded.config.server.host;
  const port = opts?.port ?? loaded.config.server.port;

  const existing = await getDaemonStatus({
    configPath: opts?.configPath,
    host,
    port,
    stateDir: opts?.stateDir,
  });
  if (existing.state === "running") {
    if (existing.external) {
      throw new Error(
        `Another DecisionRouter instance is already running at http://${normalizeProbeHost(host)}:${port} (not managed by this daemon PID file).`,
      );
    }
    return existing;
  }

  const { runtimeDir, pidPath, logPath } = getRuntimePaths(
    opts?.configPath,
    opts?.stateDir,
  );
  fs.mkdirSync(runtimeDir, { recursive: true });

  // Rotate log if oversized
  try {
    if (fs.existsSync(logPath) && fs.statSync(logPath).size > MAX_LOG_BYTES) {
      const prevLog = `${logPath}.prev`;
      fs.rmSync(prevLog, { force: true });
      fs.renameSync(logPath, prevLog);
    }
  } catch {
    // ignore log rotation error
  }

  const shutdownToken = crypto.randomBytes(24).toString("hex");
  const cliArgs = [
    "start",
    "--config",
    loaded.configPath,
    "--host",
    host,
    "--port",
    String(port),
  ];
  const invocation = resolveSpawnInvocation(cliArgs, opts?.entryScript);
  const workingDir =
    opts?.configPath && opts.configPath.trim()
      ? path.dirname(path.resolve(opts.configPath))
      : process.cwd();

  const logFd = fs.openSync(logPath, "a");
  let childPid: number | undefined;
  try {
    const child = spawn(invocation.command, invocation.args, {
      cwd: workingDir,
      detached: true,
      windowsHide: true,
      stdio: ["ignore", logFd, logFd],
      env: {
        ...process.env,
        ROUTER_SHUTDOWN_TOKEN: shutdownToken,
      },
    });
    childPid = child.pid;
    child.unref();
  } finally {
    // Always close parent file descriptor immediately (critical on Windows)
    fs.closeSync(logFd);
  }

  if (!childPid) {
    throw new Error("Failed to spawn DecisionRouter daemon process.");
  }

  const meta: DaemonPidMeta = {
    pid: childPid,
    host,
    port,
    configPath: loaded.configPath,
    startedAtMs: Date.now(),
    logPath,
    shutdownToken,
  };
  writePidMeta(pidPath, meta);

  const timeoutMs = opts?.readyTimeoutMs ?? 10_000;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(childPid)) {
      removePidFile(pidPath);
      const tail = readDaemonLogs({
        configPath: opts?.configPath,
        stateDir: opts?.stateDir,
        lines: 20,
      }).join("\n");
      throw new Error(
        `DecisionRouter daemon exited immediately.${tail ? `\nRecent logs:\n${tail}` : ""}`,
      );
    }
    const health = await probeHealth(host, port, 600);
    if (health.ok) {
      return {
        state: "running",
        managed: true,
        external: false,
        pid: childPid,
        host,
        port,
        configPath: loaded.configPath,
        runtimeDir,
        logPath,
        startedAtMs: meta.startedAtMs,
        uptimeSec: 0,
        health: health.data,
      };
    }
    await sleep(150);
  }

  const tail = readDaemonLogs({
    configPath: opts?.configPath,
    stateDir: opts?.stateDir,
    lines: 20,
  }).join("\n");
  killProcessTree(childPid);
  removePidFile(pidPath);
  throw new Error(
    `Timed out waiting ${timeoutMs}ms for DecisionRouter daemon health check on ${host}:${port}.${tail ? `\nRecent logs:\n${tail}` : ""}`,
  );
}

/**
 * Stops the background daemon gracefully via tokenized HTTP shutdown, falling back
 * to OS process tree termination (`taskkill /T /F` on Windows, `SIGTERM`/`SIGKILL` on POSIX).
 */
export async function stopDaemon(
  opts?: DaemonCommandOptions & { timeoutMs?: number },
): Promise<DaemonStopResult> {
  const { pidPath } = getRuntimePaths(opts?.configPath, opts?.stateDir);
  const meta = readPidMeta(pidPath);

  if (!meta) {
    return {
      stopped: true,
      wasRunning: false,
      method: "none",
      detail: "No managed DecisionRouter daemon PID file found.",
    };
  }

  if (!isPidAlive(meta.pid)) {
    removePidFile(pidPath);
    return {
      stopped: true,
      wasRunning: false,
      method: "none",
      detail: `Cleaned stale PID file (process ${meta.pid} was no longer running).`,
    };
  }

  // 1. Attempt graceful HTTP shutdown first
  if (meta.shutdownToken) {
    const probeHost = normalizeProbeHost(meta.host);
    try {
      const res = await fetch(
        `http://${probeHost}:${meta.port}/_router/api/shutdown`,
        {
          method: "POST",
          headers: {
            "x-router-shutdown-token": meta.shutdownToken,
          },
          signal: AbortSignal.timeout(1500),
        },
      );
      if (res.ok) {
        const httpDeadline = Date.now() + (opts?.timeoutMs ?? 2500);
        while (Date.now() < httpDeadline) {
          if (!isPidAlive(meta.pid)) {
            removePidFile(pidPath);
            return {
              stopped: true,
              wasRunning: true,
              method: "http",
              detail: `Stopped daemon (PID ${meta.pid}) gracefully via shutdown endpoint.`,
            };
          }
          await sleep(100);
        }
      }
    } catch {
      // Fall back to OS termination
    }
  }

  // 2. Fallback to OS process tree kill
  killProcessTree(meta.pid);
  const killDeadline = Date.now() + 3000;
  while (Date.now() < killDeadline) {
    if (!isPidAlive(meta.pid)) {
      removePidFile(pidPath);
      const method = process.platform === "win32" ? "taskkill" : "signal";
      return {
        stopped: true,
        wasRunning: true,
        method,
        detail: `Stopped daemon (PID ${meta.pid}) via ${method}.`,
      };
    }
    await sleep(100);
  }

  return {
    stopped: false,
    wasRunning: true,
    method: process.platform === "win32" ? "taskkill" : "signal",
    detail: `Process ${meta.pid} did not exit within timeout.`,
  };
}

/**
 * Stops (if running) and starts the background daemon.
 */
export async function restartDaemon(
  opts?: DaemonCommandOptions,
): Promise<DaemonStatus> {
  await stopDaemon(opts);
  return await startDaemon(opts);
}

/**
 * Reads the last N lines of the daemon log file.
 */
export function readDaemonLogs(opts?: {
  configPath?: string;
  stateDir?: string;
  lines?: number;
}): string[] {
  const { logPath } = getRuntimePaths(opts?.configPath, opts?.stateDir);
  if (!fs.existsSync(logPath)) return [];
  try {
    const raw = fs.readFileSync(logPath, "utf8");
    const split = raw.split(/\r?\n/);
    if (split.length > 0 && split[split.length - 1] === "") {
      split.pop();
    }
    const maxLines = Math.max(1, opts?.lines ?? 50);
    return split.slice(-maxLines);
  } catch {
    return [];
  }
}

/**
 * Opens an `http://` or `https://` URL in the user's default OS browser safely.
 */
export function openUrlInBrowser(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }
  const safeUrl = parsed.toString();
  if (/[&|<>^%"'\r\n\s]/.test(safeUrl)) {
    return false;
  }

  try {
    if (process.platform === "win32") {
      const child = spawn("cmd", ["/c", "start", "", safeUrl], {
        detached: true,
        windowsHide: true,
        stdio: "ignore",
      });
      child.on("error", () => {});
      child.unref();
      return true;
    }
    const opener = process.platform === "darwin" ? "open" : "xdg-open";
    const child = spawn(opener, [safeUrl], {
      detached: true,
      stdio: "ignore",
    });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * Builds copy-paste client environment snippets for Windows PowerShell, CMD, and Bash.
 */
export function buildClientSnippets(
  host: string,
  port: number,
  hasAuthToken: boolean,
  defaultModel = "auto",
): ClientSnippetSet {
  const connectHost = normalizeProbeHost(host);
  const baseUrl = `http://${connectHost}:${port}`;
  const token = hasAuthToken ? "<YOUR_ROUTER_AUTH_TOKEN>" : "local";

  return {
    baseUrl,
    openaiBaseUrl: `${baseUrl}/v1`,
    anthropicBaseUrl: baseUrl,
    dashboardUrl: `${baseUrl}/_router`,
    defaultModel,
    powershell: [
      `$env:ANTHROPIC_BASE_URL="${baseUrl}"`,
      `$env:ANTHROPIC_AUTH_TOKEN="${token}"`,
      `$env:ANTHROPIC_MODEL="${defaultModel}"`,
      `$env:OPENAI_BASE_URL="${baseUrl}/v1"`,
      `$env:OPENAI_API_KEY="${token}"`,
      `$env:OPENAI_MODEL="${defaultModel}"`,
    ].join("\n"),
    cmd: [
      `set ANTHROPIC_BASE_URL=${baseUrl}`,
      `set ANTHROPIC_AUTH_TOKEN=${token}`,
      `set ANTHROPIC_MODEL=${defaultModel}`,
      `set OPENAI_BASE_URL=${baseUrl}/v1`,
      `set OPENAI_API_KEY=${token}`,
      `set OPENAI_MODEL=${defaultModel}`,
    ].join("\n"),
    bash: [
      `export ANTHROPIC_BASE_URL="${baseUrl}"`,
      `export ANTHROPIC_AUTH_TOKEN="${token}"`,
      `export ANTHROPIC_MODEL="${defaultModel}"`,
      `export OPENAI_BASE_URL="${baseUrl}/v1"`,
      `export OPENAI_API_KEY="${token}"`,
      `export OPENAI_MODEL="${defaultModel}"`,
    ].join("\n"),
  };
}
