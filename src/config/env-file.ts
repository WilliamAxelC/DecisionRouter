import fs from "node:fs";
import path from "node:path";

export interface ParsedEnvFile {
  lines: string[];
  values: Record<string, string>;
  eol: "\r\n" | "\n";
}

const ENV_LINE_RE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/;

/**
 * Resolves the `.env` file path adjacent to `configPath` (or in the current working directory).
 */
export function resolveEnvPath(configPath?: string): string {
  if (configPath && configPath.trim()) {
    return path.join(path.dirname(path.resolve(configPath)), ".env");
  }
  return path.resolve(".env");
}

function unquoteEnvValue(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    const inner = trimmed.slice(1, -1);
    if (trimmed.startsWith('"')) {
      return inner
        .replace(/\\n/g, "\n")
        .replace(/\\r/g, "\r")
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, "\\");
    }
    return inner;
  }
  const commentIdx = trimmed.indexOf(" #");
  return (commentIdx >= 0 ? trimmed.slice(0, commentIdx) : trimmed).trim();
}

function formatEnvValue(value: string): string {
  if (!value) return "";
  if (/[\s#"'\r\n]/.test(value)) {
    const escaped = value
      .replace(/\\/g, "\\\\")
      .replace(/"/g, '\\"')
      .replace(/\r/g, "\\r")
      .replace(/\n/g, "\\n");
    return `"${escaped}"`;
  }
  return value;
}

/**
 * Reads an `.env` file preserving lines, comments, line endings, and parsed key/value pairs.
 */
export function readEnvFile(envPath: string): ParsedEnvFile {
  const abs = path.resolve(envPath);
  if (!fs.existsSync(abs)) {
    return { lines: [], values: {}, eol: process.platform === "win32" ? "\r\n" : "\n" };
  }
  const raw = fs.readFileSync(abs, "utf8");
  const eol: "\r\n" | "\n" = raw.includes("\r\n") ? "\r\n" : "\n";
  const lines = raw.length === 0 ? [] : raw.split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  const values: Record<string, string> = {};
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = ENV_LINE_RE.exec(line);
    if (!match) continue;
    const [, key, rawVal] = match;
    values[key] = unquoteEnvValue(rawVal);
  }
  return { lines, values, eol };
}

/**
 * Inserts, updates, or clears `.env` entries while preserving comments and formatting,
 * and updates `targetEnv` (default `process.env`) immediately in memory.
 */
export function upsertEnvVars(
  envPath: string,
  updates: Record<string, string | undefined>,
  targetEnv: Record<string, string | undefined> = process.env,
): ParsedEnvFile {
  const abs = path.resolve(envPath);
  const parsed = readEnvFile(abs);
  const lines = [...parsed.lines];
  const remaining = new Map<string, string>();

  for (const [k, v] of Object.entries(updates)) {
    const key = k.trim();
    if (!key) continue;
    remaining.set(key, v ?? "");
  }

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = ENV_LINE_RE.exec(lines[i]);
    if (!match) continue;
    const existingKey = match[1];
    const matchedUpdateKey = [...remaining.keys()].find(
      (k) => k.toLowerCase() === existingKey.toLowerCase(),
    );
    if (matchedUpdateKey !== undefined) {
      const nextVal = remaining.get(matchedUpdateKey) ?? "";
      lines[i] = `${matchedUpdateKey}=${formatEnvValue(nextVal)}`;
      remaining.delete(matchedUpdateKey);
    }
  }

  for (const [key, val] of remaining.entries()) {
    lines.push(`${key}=${formatEnvValue(val)}`);
  }

  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const content = lines.length > 0 ? lines.join(parsed.eol) + parsed.eol : "";
  const writeOpts: fs.WriteFileOptions =
    process.platform === "win32"
      ? { encoding: "utf8" }
      : { encoding: "utf8", mode: 0o600 };
  fs.writeFileSync(abs, content, writeOpts);
  if (process.platform !== "win32") {
    try {
      fs.chmodSync(abs, 0o600);
    } catch {
      // ignore chmod failures on filesystems that disallow it
    }
  }

  for (const [k, v] of Object.entries(updates)) {
    const key = k.trim();
    if (!key) continue;
    const existingEnvKey = Object.keys(targetEnv).find(
      (ek) => ek.toLowerCase() === key.toLowerCase(),
    );
    if (v && v.trim()) {
      if (existingEnvKey && existingEnvKey !== key) {
        delete targetEnv[existingEnvKey];
      }
      targetEnv[key] = v.trim();
    } else {
      if (existingEnvKey) delete targetEnv[existingEnvKey];
      delete targetEnv[key];
    }
  }

  return readEnvFile(abs);
}

/**
 * Masks an API key or secret token safely for display in terminal or logs.
 */
export function maskSecret(value: string | undefined): string {
  const trimmed = value?.trim() ?? "";
  if (!trimmed) return "(not set)";
  if (trimmed.length <= 8) return "****";
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}
