export const GEMINI_API_CLASSIFIER_REF_MODEL = "gemini/gemini-decision-1";
export const GEMINI_API_CLASSIFIER_REF_MS = 420;

export type ClassifierEndpointKind =
  | "local"
  | "custom-api"
  | "gemini"
  | "heuristic";

export interface GeminiApiLatencyProjection {
  referenceModel: string;
  referenceLatencyMs: number;
  currentClassifierAvgMs: number;
  currentClassifierP50Ms: number;
  currentClassifierP95Ms: number;
  decisionDeltaAvgMs: number;
  decisionDeltaP50Ms: number;
  decisionSpeedupAvg: number | null;
  decisionSpeedupP50: number | null;
  projectedTotalTimeSavedMs: number;
  currentRouterAvgMs?: number;
  projectedRouterAvgMs?: number;
  currentRouterP50Ms?: number;
  projectedRouterP50Ms?: number;
  endToEndAvgSavedMs?: number;
  endToEndAvgImprovementPct?: number;
  endToEndP50SavedMs?: number;
  endToEndP50ImprovementPct?: number;
  note: string;
}

export interface ClassifierLatencySummary {
  provider: string;
  model: string;
  endpointKind: ClassifierEndpointKind;
  calls: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  minMs: number;
  maxMs: number;
  totalMs: number;
  geminiApiProjection?: GeminiApiLatencyProjection;
}

export function calcPercentile(
  values: readonly number[],
  pct: number,
  decimals = 2,
): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  if (pct === 50) {
    const mid = Math.floor(sorted.length / 2);
    const val =
      sorted.length % 2 === 1
        ? sorted[mid]
        : (sorted[mid - 1] + sorted[mid]) / 2;
    return Number(val.toFixed(decimals));
  }
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((pct / 100) * sorted.length) - 1),
  );
  return Number(sorted[idx].toFixed(decimals));
}

function isPrivateOrLocalHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (!h) return false;
  if (
    h === "localhost" ||
    h === "127.0.0.1" ||
    h === "0.0.0.0" ||
    h === "::1" ||
    h.endsWith(".local") ||
    h.endsWith(".internal")
  ) {
    return true;
  }
  if (/^10\./.test(h) || /^192\.168\./.test(h)) return true;
  const m172 = h.match(/^172\.(\d+)\./);
  if (m172) {
    const second = Number(m172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  return false;
}

export function classifyDecisionEndpointKind(
  provider: string,
  baseUrl?: string,
): ClassifierEndpointKind {
  if (provider === "heuristic") return "heuristic";
  if (provider === "gemini") return "gemini";
  const raw = (baseUrl ?? "").trim();
  if (raw) {
    try {
      const parsed = new URL(raw);
      if (isPrivateOrLocalHost(parsed.hostname)) return "local";
    } catch {
      if (
        /(?:^|\/\/)(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+)(?::\d+)?\b/i.test(
          raw,
        )
      ) {
        return "local";
      }
    }
  }
  return "custom-api";
}

export function isLiveClassifierSource(source: string | undefined): boolean {
  return Boolean(
    source &&
      source !== "heuristic" &&
      source !== "cache" &&
      source !== "cache_sticky" &&
      source !== "direct" &&
      source !== "pre_gate",
  );
}

export function computeGeminiApiProjection(opts: {
  endpointKind: ClassifierEndpointKind;
  classifiedLatenciesMs: readonly number[];
  routerValidRecords?: ReadonlyArray<{
    latencyMs: number;
    decisionMs: number;
    isLiveClassifier: boolean;
  }>;
  referenceLatencyMs?: number;
}): GeminiApiLatencyProjection | undefined {
  if (
    opts.endpointKind === "gemini" ||
    opts.endpointKind === "heuristic" ||
    opts.classifiedLatenciesMs.length === 0
  ) {
    return undefined;
  }

  const refMs =
    opts.referenceLatencyMs && opts.referenceLatencyMs > 0
      ? opts.referenceLatencyMs
      : GEMINI_API_CLASSIFIER_REF_MS;
  const avg = Number(
    (
      opts.classifiedLatenciesMs.reduce((a, b) => a + b, 0) /
      opts.classifiedLatenciesMs.length
    ).toFixed(2),
  );
  const p50 = calcPercentile(opts.classifiedLatenciesMs, 50, 2);
  const p95 = calcPercentile(opts.classifiedLatenciesMs, 95, 2);
  const decisionDeltaAvgMs = Number((avg - refMs).toFixed(1));
  const decisionDeltaP50Ms = Number((p50 - refMs).toFixed(1));
  const decisionSpeedupAvg =
    refMs > 0 ? Number((avg / refMs).toFixed(2)) : null;
  const decisionSpeedupP50 =
    refMs > 0 ? Number((p50 / refMs).toFixed(2)) : null;
  const projectedTotalTimeSavedMs = Number(
    opts.classifiedLatenciesMs.reduce((s, v) => s + (v - refMs), 0).toFixed(1),
  );

  let e2eFields: Partial<GeminiApiLatencyProjection> = {};
  if (opts.routerValidRecords && opts.routerValidRecords.length > 0) {
    const currentLats = opts.routerValidRecords.map((r) => r.latencyMs);
    const projectedLats = opts.routerValidRecords.map((r) =>
      r.isLiveClassifier
        ? Math.max(0, r.latencyMs - r.decisionMs + refMs)
        : r.latencyMs,
    );
    const curAvg = Number(
      (
        currentLats.reduce((a, b) => a + b, 0) / currentLats.length
      ).toFixed(1),
    );
    const projAvg = Number(
      (
        projectedLats.reduce((a, b) => a + b, 0) / projectedLats.length
      ).toFixed(1),
    );
    const curP50 = calcPercentile(currentLats, 50, 1);
    const projP50 = calcPercentile(projectedLats, 50, 1);
    const avgSaved = Number((curAvg - projAvg).toFixed(1));
    const p50Saved = Number((curP50 - projP50).toFixed(1));
    e2eFields = {
      currentRouterAvgMs: curAvg,
      projectedRouterAvgMs: projAvg,
      currentRouterP50Ms: curP50,
      projectedRouterP50Ms: projP50,
      endToEndAvgSavedMs: avgSaved,
      endToEndAvgImprovementPct:
        curAvg > 0 ? Number(((avgSaved / curAvg) * 100).toFixed(1)) : 0,
      endToEndP50SavedMs: p50Saved,
      endToEndP50ImprovementPct:
        curP50 > 0 ? Number(((p50Saved / curP50) * 100).toFixed(1)) : 0,
    };
  }

  let note: string;
  if (decisionDeltaP50Ms > 0) {
    const e2eNote =
      e2eFields.endToEndP50ImprovementPct !== undefined
        ? `, ${e2eFields.endToEndP50ImprovementPct >= 0 ? "+" : ""}${e2eFields.endToEndP50ImprovementPct}% faster E2E`
        : "";
    note = `Gemini API (~${refMs}ms) is ~${decisionSpeedupP50}x faster at classification (-${decisionDeltaP50Ms}ms/task med${e2eNote})`;
  } else if (decisionDeltaP50Ms < 0) {
    const fasterFactor = Number((refMs / Math.max(0.1, p50)).toFixed(2));
    note = `Current ${opts.endpointKind} classifier (${p50}ms med) is already ${fasterFactor}x faster than Gemini API (~${refMs}ms; Gemini would add +${Math.abs(decisionDeltaP50Ms)}ms/task)`;
  } else {
    note = `Current ${opts.endpointKind} classifier matches Gemini API reference latency (~${refMs}ms)`;
  }

  return {
    referenceModel: GEMINI_API_CLASSIFIER_REF_MODEL,
    referenceLatencyMs: refMs,
    currentClassifierAvgMs: avg,
    currentClassifierP50Ms: p50,
    currentClassifierP95Ms: p95,
    decisionDeltaAvgMs,
    decisionDeltaP50Ms,
    decisionSpeedupAvg,
    decisionSpeedupP50,
    projectedTotalTimeSavedMs,
    ...e2eFields,
    note,
  };
}

export function summarizeClassifierLatency(opts: {
  provider: string;
  model: string;
  baseUrl?: string;
  latenciesMs: readonly number[];
  routerValidRecords?: ReadonlyArray<{
    latencyMs: number;
    decisionMs: number;
    isLiveClassifier: boolean;
  }>;
  referenceLatencyMs?: number;
}): ClassifierLatencySummary | undefined {
  if (opts.latenciesMs.length === 0) return undefined;
  const endpointKind = classifyDecisionEndpointKind(opts.provider, opts.baseUrl);
  const totalMs = Number(
    opts.latenciesMs.reduce((a, b) => a + b, 0).toFixed(1),
  );
  const avgMs = Number((totalMs / opts.latenciesMs.length).toFixed(2));
  const p50Ms = calcPercentile(opts.latenciesMs, 50, 2);
  const p95Ms = calcPercentile(opts.latenciesMs, 95, 2);
  const minMs = Number(Math.min(...opts.latenciesMs).toFixed(2));
  const maxMs = Number(Math.max(...opts.latenciesMs).toFixed(2));
  const geminiApiProjection = computeGeminiApiProjection({
    endpointKind,
    classifiedLatenciesMs: opts.latenciesMs,
    routerValidRecords: opts.routerValidRecords,
    referenceLatencyMs: opts.referenceLatencyMs,
  });

  return {
    provider: opts.provider,
    model: opts.model,
    endpointKind,
    calls: opts.latenciesMs.length,
    avgMs,
    p50Ms,
    p95Ms,
    minMs,
    maxMs,
    totalMs,
    ...(geminiApiProjection ? { geminiApiProjection } : {}),
  };
}
