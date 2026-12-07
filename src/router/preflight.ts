import type { RouterConfig } from "../config/schema.js";
import { parseOpenAIRequest } from "../protocols/openai.js";
import type { UpstreamResult } from "../providers/base.js";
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

async function consumeProbeResult(
  result: UpstreamResult,
  signal?: AbortSignal,
): Promise<void> {
  if (result.kind === "response") return;
  for await (const ev of result.stream) {
    if (signal?.aborted) break;
    if (ev.type === "error") {
      throw new Error(ev.message || "Upstream stream error");
    }
  }
}

/**
 * Probes each unique upstream candidate with a lightweight single call before launching
 * full benchmark or calibration suites so unreachable providers fail fast with root-cause diagnostics.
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

  const resultsByKey = new Map<string, PreflightProbeResult>();
  const concurrency = Math.max(1, Math.min(4, opts.concurrency ?? 2));
  let completed = 0;

  await runWithConcurrency(
    entries,
    concurrency,
    async ([candidateKey, cand]) => {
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

      const defaultTimeout = providerCfg.type === "acp" ? 20_000 : 12_000;
      const effectiveTimeoutMs = Math.min(
        providerCfg.timeoutMs || 15_000,
        opts.timeoutMs ?? defaultTimeout,
      );
      const probeCfg = {
        ...providerCfg,
        timeoutMs: Math.max(200, effectiveTimeoutMs),
      };

      let ok = false;
      let error: string | undefined;
      try {
        const req = {
          ...parseOpenAIRequest(
            {
              model: cand.model,
              messages: [{ role: "user", content: "Reply with ONLY: OK" }],
              temperature: 0,
              max_tokens: 16,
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
        await raceWithAbort(
          consumeProbeResult(upstreamRes, opts.signal),
          opts.signal,
        );
        ok = true;
      } catch (err) {
        if (isAbortError(err)) return;
        error = err instanceof Error ? err.message : String(err);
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
