import type { RouterConfig } from "../config/schema.js";
import { parseOpenAIRequest } from "../protocols/openai.js";
import {
  isRetryableError,
  retryWithBackoff,
  UpstreamError,
  type UpstreamResult,
} from "../providers/base.js";
import {
  clearAcpTransientCooldowns,
  getUpstreamAdapter,
  resetAcpAdapterState,
} from "../providers/registry.js";
import type { CandidateRef } from "../types/ir.js";
import { formatCandidateKey } from "./auto-calibrator.js";
import { isAbortError, raceWithAbort, runWithConcurrency } from "./calibration-suite.js";

export interface PreflightProbeResult {
  candidateKey: string;
  provider: string;
  model: string;
  ok: boolean;
  attempts?: number;
  latencyMs: number;
  error?: string;
}

export interface PreflightSummary {
  checked: number;
  reachable: number;
  unreachable: number;
  allUnreachable: boolean;
  results: PreflightProbeResult[];
}

export interface RunCandidatePreflightOptions {
  config: RouterConfig;
  candidates: CandidateRef[];
  concurrency?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (ev: {
    completed: number;
    total: number;
    result: PreflightProbeResult;
  }) => void;
}

async function consumeProbeResult(
  result: UpstreamResult,
  signal?: AbortSignal,
): Promise<void> {
  if (result.kind === "response") {
    const blocks = result.response.content;
    const hasContent = blocks.some(
      (b) =>
        (b.type === "text" && b.text.trim().length > 0) ||
        (b.type === "thinking" && b.thinking.trim().length > 0) ||
        b.type === "tool_use",
    );
    if (!hasContent) {
      throw new UpstreamError({
        status: 502,
        retryable: true,
        provider: "preflight",
        model: result.response.model,
        message: "Upstream returned empty response (0 content blocks)",
      });
    }
    return;
  }

  let hasContent = false;
  for await (const ev of result.stream) {
    if (signal?.aborted) break;
    if (ev.type === "error") {
      throw new UpstreamError({
        status: 502,
        retryable: true,
        provider: "preflight",
        model: "stream",
        message: ev.message || "Upstream stream error",
      });
    }
    if (
      (ev.type === "text_delta" && ev.text.trim().length > 0) ||
      (ev.type === "thinking_delta" && ev.thinking.trim().length > 0) ||
      ev.type === "tool_use_start"
    ) {
      hasContent = true;
    }
  }
  if (!signal?.aborted && !hasContent) {
    throw new UpstreamError({
      status: 502,
      retryable: true,
      provider: "preflight",
      model: "stream",
      message: "Upstream stream returned empty response (0 content chunks)",
    });
  }
}

/**
 * Probes each unique upstream candidate with a lightweight single call before launching
 * full benchmark or calibration suites. Single-profile ACP providers are serialized so
 * concurrent probes do not contend on cold boot (`busy`), and transient failures
 * retry with exponential backoff across both HTTP APIs and ACP models.
 */
export async function runCandidatePreflight(
  opts: RunCandidatePreflightOptions,
): Promise<PreflightSummary> {
  const uniqueMap = new Map<string, CandidateRef>();
  for (const cand of opts.candidates) {
    if (!cand) continue;
    const key = formatCandidateKey(cand);
    if (!uniqueMap.has(key)) {
      uniqueMap.set(key, cand);
    }
  }

  const entries = [...uniqueMap.entries()];
  const resetProviders = new Set<string>();
  for (const [, cand] of entries) {
    const provCfg = opts.config.providers[cand.provider];
    if (provCfg?.type === "acp" && !resetProviders.has(cand.provider)) {
      resetProviders.add(cand.provider);
      resetAcpAdapterState(cand.provider);
    }
  }

  // Group single-profile ACP providers together so probes run sequentially per provider,
  // avoiding busy-wait collisions during 20s+ workspace cold boots.
  const buckets: Array<Array<[string, CandidateRef]>> = [];
  const acpBuckets = new Map<string, Array<[string, CandidateRef]>>();
  for (const entry of entries) {
    const [, cand] = entry;
    const provCfg = opts.config.providers[cand.provider];
    if (provCfg?.type === "acp" && provCfg.acpProfiles.length <= 1) {
      let bucket = acpBuckets.get(cand.provider);
      if (!bucket) {
        bucket = [];
        acpBuckets.set(cand.provider, bucket);
        buckets.push(bucket);
      }
      bucket.push(entry);
    } else {
      buckets.push([entry]);
    }
  }

  const resultsByKey = new Map<string, PreflightProbeResult>();
  const concurrency = Math.max(1, Math.min(4, opts.concurrency ?? 2));
  let completed = 0;

  const probeOne = async ([candidateKey, cand]: [string, CandidateRef]) => {
    if (opts.signal?.aborted) return;
    const t0 = performance.now();
    const providerCfg = opts.config.providers[cand.provider];
    if (!providerCfg) {
      const res: PreflightProbeResult = {
        candidateKey,
        provider: cand.provider,
        model: cand.model,
        ok: false,
        latencyMs: 0,
        error: `Provider "${cand.provider}" is not configured`,
      };
      resultsByKey.set(candidateKey, res);
      completed += 1;
      opts.onProgress?.({ completed, total: entries.length, result: res });
      return;
    }

    const defaultTimeout = providerCfg.type === "acp" ? 60_000 : 20_000;
    const effectiveTimeoutMs = Math.max(
      200,
      Math.min(
        providerCfg.timeoutMs || defaultTimeout,
        opts.timeoutMs ?? defaultTimeout,
      ),
    );
    const probeCfg = {
      ...providerCfg,
      timeoutMs: effectiveTimeoutMs,
      maxRetries: 0,
    };

    const sendOnce = async (attemptTimeoutMs: number) => {
      const cfg =
        attemptTimeoutMs < probeCfg.timeoutMs
          ? { ...probeCfg, timeoutMs: Math.max(200, attemptTimeoutMs) }
          : probeCfg;
      const req = {
        ...parseOpenAIRequest(
          {
            model: cand.model,
            messages: [{ role: "user", content: "Reply with ONLY: OK" }],
            temperature: 0,
            max_tokens: 64,
          },
          { "x-router-session": `preflight-${cand.provider}-${cand.model}` },
        ),
        ...(cand.thinkingLevel ? { thinkingLevel: cand.thinkingLevel } : {}),
      };
      const adapter = getUpstreamAdapter(cfg.type);
      const upstreamRes = await raceWithAbort(
        adapter.send(req, cand.provider, cfg, cand.model),
        opts.signal,
      );
      await raceWithAbort(consumeProbeResult(upstreamRes, opts.signal), opts.signal);
    };

    const maxRetries = Math.max(1, providerCfg.maxRetries ?? 2);
    const baseDelayMs = providerCfg.retryBaseDelayMs ?? 500;
    const totalBudgetMs =
      effectiveTimeoutMs <= 500
        ? effectiveTimeoutMs
        : effectiveTimeoutMs * (1 + maxRetries);

    let ok = false;
    let error: string | undefined;
    let attempts = 0;

    try {
      await retryWithBackoff(
        async (_attempt, remainingBudgetMs) => {
          attempts += 1;
          await sendOnce(Math.min(effectiveTimeoutMs, remainingBudgetMs));
        },
        {
          maxRetries,
          baseDelayMs,
          totalBudgetMs,
          signal: opts.signal,
          shouldRetry: (err) => isRetryableError(err),
          onRetry: () => {
            if (probeCfg.type === "acp") {
              clearAcpTransientCooldowns(cand.provider);
            }
          },
        },
      );
      ok = true;
    } catch (err) {
      if (isAbortError(err) || opts.signal?.aborted) return;
      error = err instanceof Error ? err.message : String(err);
    }

    if (opts.signal?.aborted) return;
    const latencyMs = Number((performance.now() - t0).toFixed(1));
    const res: PreflightProbeResult = {
      candidateKey,
      provider: cand.provider,
      model: cand.model,
      ok,
      attempts,
      latencyMs,
      ...(error ? { error } : {}),
    };
    resultsByKey.set(candidateKey, res);
    completed += 1;
    opts.onProgress?.({ completed, total: entries.length, result: res });
  };

  await runWithConcurrency(
    buckets,
    concurrency,
    async (bucket) => {
      for (const entry of bucket) {
        if (opts.signal?.aborted) return;
        await probeOne(entry);
      }
    },
    opts.signal,
  );

  const results = entries
    .map(([key]) => resultsByKey.get(key))
    .filter((r): r is PreflightProbeResult => Boolean(r));
  const reachable = results.filter((r) => r.ok).length;
  const unreachable = results.length - reachable;

  return {
    checked: results.length,
    reachable,
    unreachable,
    allUnreachable: results.length > 0 && reachable === 0,
    results,
  };
}
