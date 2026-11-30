import type { DatabaseSync } from "node:sqlite";
import {
  AcpError,
  formatCanonicalRequestAsAcpPrompt,
  parseAcpToolCallsFromText,
  resolveAcpModelId,
  runAcpPrompt,
} from "../../src/providers/acp-adapter.js";
import type { ThinkingLevel } from "../../src/types/ir.js";
import {
  buildCanonicalRequestForTask,
  type LiveGenerationOutput,
} from "./resilient-client.js";
import type { HardBenchTask, HardBenchToolCall } from "./types.js";

export type AcpCallResult =
  | { ok: true; keyIdx: number; profile: string; output: LiveGenerationOutput }
  | {
      ok: false;
      keyIdx: number;
      profile: string;
      status: number;
      errorMessage: string;
      delayMs: number;
    };

/**
 * Concurrency-bounded, per-profile cooldown pool for running hard-suite tasks
 * over local Antigravity ACP profiles (`agy`, `agy2`, `agy3`, `agy5`, ...).
 */
export class ResilientAcpPool {
  readonly profiles: string[];
  readonly maxConcurrency: number;
  private readonly busy = new Set<string>();
  private readonly cooldownUntilMs = new Map<string, number>();
  private readonly consecutiveErrors = new Map<string, number>();
  private readonly quarantined = new Set<string>();
  private rrIdx = 0;

  constructor(
    private readonly db: DatabaseSync,
    profiles: string[],
    maxConcurrency?: number,
  ) {
    const clean = profiles.map((p) => p.trim()).filter(Boolean);
    this.profiles = clean.length > 0 ? clean : ["agy"];
    const target = maxConcurrency ?? this.profiles.length;
    this.maxConcurrency = Math.max(1, Math.min(4, target));

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS api_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts_ms INTEGER NOT NULL,
        model TEXT NOT NULL,
        key_idx INTEGER NOT NULL,
        event_type TEXT NOT NULL,
        http_status INTEGER NOT NULL,
        detail TEXT NOT NULL
      );
    `);
  }

  private recordEvent(
    model: string,
    keyIdx: number,
    eventType: string,
    httpStatus: number,
    detail: string,
  ): void {
    this.db
      .prepare(
        `INSERT INTO api_events (ts_ms, model, key_idx, event_type, http_status, detail) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(Date.now(), `acp:${model}`, keyIdx, eventType, httpStatus, detail.slice(0, 300));
  }

  getAvailableProfile(nowMs = Date.now()): {
    profile?: string;
    nextReadyAtMs: number;
    allQuarantined: boolean;
    activeCount: number;
    maxConcurrency: number;
  } {
    const activeCount = this.busy.size;
    const allQuarantined = this.profiles.every((p) => this.quarantined.has(p));
    if (allQuarantined) {
      return {
        profile: undefined,
        nextReadyAtMs: nowMs + 365 * 86_400_000,
        allQuarantined: true,
        activeCount,
        maxConcurrency: this.maxConcurrency,
      };
    }

    if (activeCount >= this.maxConcurrency) {
      return {
        profile: undefined,
        nextReadyAtMs: nowMs + 250,
        allQuarantined: false,
        activeCount,
        maxConcurrency: this.maxConcurrency,
      };
    }

    let earliestCool = Number.POSITIVE_INFINITY;
    for (let offset = 0; offset < this.profiles.length; offset++) {
      const idx = (this.rrIdx + offset) % this.profiles.length;
      const p = this.profiles[idx];
      if (this.quarantined.has(p) || this.busy.has(p)) continue;
      const readyAt = this.cooldownUntilMs.get(p) ?? 0;
      if (readyAt <= nowMs) {
        this.rrIdx = (idx + 1) % this.profiles.length;
        return {
          profile: p,
          nextReadyAtMs: nowMs,
          allQuarantined: false,
          activeCount,
          maxConcurrency: this.maxConcurrency,
        };
      }
      earliestCool = Math.min(earliestCool, readyAt);
    }

    return {
      profile: undefined,
      nextReadyAtMs: Number.isFinite(earliestCool) ? earliestCool : nowMs + 250,
      allQuarantined: false,
      activeCount,
      maxConcurrency: this.maxConcurrency,
    };
  }

  private markFailure(
    profile: string,
    keyIdx: number,
    model: string,
    status: number,
    message: string,
    retryAfterMs?: number,
  ): number {
    const nextErr = (this.consecutiveErrors.get(profile) ?? 0) + 1;
    this.consecutiveErrors.set(profile, nextErr);

    if (status === 401 || status === 403) {
      this.quarantined.add(profile);
      const delayMs = 365 * 86_400_000;
      this.cooldownUntilMs.set(profile, Date.now() + delayMs);
      this.recordEvent(
        model,
        keyIdx,
        `acp_auth_quarantine_${status}`,
        status,
        `${profile}: ${message}`,
      );
      return delayMs;
    }

    let delayMs: number;
    if (status === 429 && retryAfterMs && retryAfterMs > 0) {
      delayMs = Math.max(60_000, Math.min(retryAfterMs, 12 * 3_600_000));
    } else {
      // Exponential backoff: 30s -> 60s -> 120s -> 300s (+ up to 5s jitter)
      const baseMs = Math.min(300_000, 30_000 * Math.pow(2, Math.min(nextErr - 1, 3)));
      const jitterMs = Math.floor(Math.random() * 5_000);
      delayMs = baseMs + jitterMs;
    }
    this.cooldownUntilMs.set(profile, Date.now() + delayMs);
    const eventType =
      status === 429
        ? "acp_rate_limited_429"
        : status === 503
          ? "acp_transient_503"
          : status === 504
            ? "acp_timeout_504"
            : `acp_error_${status}`;
    this.recordEvent(
      model,
      keyIdx,
      eventType,
      status,
      `${profile} err#${nextErr} backoff=${Math.round(delayMs / 1000)}s ${message}`,
    );
    return delayMs;
  }

  async callGenerateContent(
    model: string,
    task: HardBenchTask,
    timeoutMs = 300_000,
    thinkingLevel?: ThinkingLevel,
    preferredProfile?: string,
  ): Promise<AcpCallResult> {
    const nowMs = Date.now();
    let profile: string | undefined;

    if (
      preferredProfile &&
      this.profiles.includes(preferredProfile) &&
      !this.quarantined.has(preferredProfile) &&
      !this.busy.has(preferredProfile) &&
      (this.cooldownUntilMs.get(preferredProfile) ?? 0) <= nowMs &&
      this.busy.size < this.maxConcurrency
    ) {
      profile = preferredProfile;
    } else {
      profile = this.getAvailableProfile(nowMs).profile;
    }

    if (!profile) {
      return {
        ok: false,
        keyIdx: -1,
        profile: preferredProfile ?? "none",
        status: 429,
        errorMessage: "No ACP profile currently available",
        delayMs: 250,
      };
    }

    const keyIdx = this.profiles.indexOf(profile);
    this.busy.add(profile);

    try {
      const modelId = resolveAcpModelId(model, thinkingLevel);
      const canonicalReq = buildCanonicalRequestForTask(
        task,
        model,
        false,
        thinkingLevel,
      );
      const prompt = formatCanonicalRequestAsAcpPrompt(canonicalReq, {
        noTools: true,
      });

      const res = await runAcpPrompt({
        profile,
        modelId,
        prompt,
        timeoutMs,
        dangerouslySkipPermissions: false,
      });

      let toolCalls: HardBenchToolCall[] = [];
      if (task.tools && task.tools.length > 0) {
        toolCalls = parseAcpToolCallsFromText(
          res.text,
          task.tools.map((t) => t.name),
        );
      }

      this.consecutiveErrors.set(profile, 0);
      this.cooldownUntilMs.delete(profile);
      this.recordEvent(
        model,
        keyIdx,
        "acp_success_200",
        200,
        `${profile} ok ${Math.round(res.latencyMs)}ms`,
      );

      return {
        ok: true,
        keyIdx,
        profile,
        output: {
          text: res.text,
          thinkingText: res.thinkingText,
          toolCalls,
          finishReason: res.stopReason,
          latencyMs: res.latencyMs,
          promptTokens: res.promptTokens,
          outputTokens: res.outputTokens,
          thinkingTokens: res.thinkingTokens,
          httpStatus: 200,
        },
      };
    } catch (err) {
      const status = err instanceof AcpError ? err.status : 500;
      const retryAfterMs = err instanceof AcpError ? err.retryAfterMs : undefined;
      const msg = err instanceof Error ? err.message : String(err);
      const delayMs = this.markFailure(profile, keyIdx, model, status, msg, retryAfterMs);
      return {
        ok: false,
        keyIdx,
        profile,
        status,
        errorMessage: msg.slice(0, 220),
        delayMs,
      };
    } finally {
      this.busy.delete(profile);
    }
  }
}
