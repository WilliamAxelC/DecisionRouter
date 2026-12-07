import type { RouterConfig } from "../config/schema.js";
import { parseOpenAIRequest } from "../protocols/openai.js";
import { UpstreamError, type UpstreamResult } from "../providers/base.js";
import {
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

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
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
      throw new Error(ev.message || "Upstream stream error");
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
 * concurrent probes do not contend on cold boot (`busy`), and HTTP APIs retry once on 429/504.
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
    const effectiveTimeoutMs = Math.min(
      providerCfg.timeoutMs || defaultTimeout,
      opts.timeoutMs ?? defaultTimeout,
    );
    const probeCfg = {
      ...providerCfg,
      timeoutMs: Math.max(200, effectiveTimeoutMs),
    };

    const sendOnce = async () => {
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
      const adapter = getUpstreamAdapter(probeCfg.type);
      const upstreamRes = await raceWithAbort(
        adapter.send(req, cand.provider, probeCfg, cand.model),
        opts.signal,
      );
      await raceWithAbort(consumeProbeResult(upstreamRes, opts.signal), opts.signal);
    };

    let ok = false;
    let error: string | undefined;
    const maxAttempts = probeCfg.type === "acp" ? 1 : 2;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        await sendOnce();
        ok = true;
        error = undefined;
        break;
      } catch (err) {
        if (isAbortError(err)) return;
        error = err instanceof Error ? err.message : String(err);
        const canRetry =
          attempt + 1 < maxAttempts &&
          probeCfg.type !== "acp" &&
          err instanceof UpstreamError &&
          (err.status === 429 || err.status === 504);
        if (canRetry) {
          const waitMs = Math.min(err.retryAfterMs ?? 1_500, 5_000);
          await sleepAbortable(waitMs, opts.signal);
          if (opts.signal?.aborted) return;
          continue;
        }
        break;
      }
    }

    if (opts.signal?.aborted) return;
    const latencyMs = Number((performance.now() - t0).toFixed(1));
    const res: PreflightProbeResult = {
      candidateKey,
      provider: cand.provider,
      model: cand.model,
      ok,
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
