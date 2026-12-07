import { getProviderApiKeys } from "../config/loader.js";
import type { ProviderConfig } from "../config/schema.js";
import type {
  CanonicalRequest,
  CanonicalResponse,
  CanonicalStreamEvent,
} from "../types/ir.js";

export type UpstreamResult =
  | { kind: "response"; response: CanonicalResponse }
  | { kind: "stream"; stream: AsyncIterable<CanonicalStreamEvent> };

export class UpstreamError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  readonly provider: string;
  readonly model: string;
  readonly retryAfterMs?: number;

  constructor(opts: {
    status: number;
    retryable: boolean;
    provider: string;
    model: string;
    message: string;
    retryAfterMs?: number;
  }) {
    super(opts.message);
    this.name = "UpstreamError";
    this.status = opts.status;
    this.retryable = opts.retryable;
    this.provider = opts.provider;
    this.model = opts.model;
    this.retryAfterMs = opts.retryAfterMs;
  }
}

export interface UpstreamAdapter {
  send(
    req: CanonicalRequest,
    providerName: string,
    providerConfig: ProviderConfig,
    model: string,
  ): Promise<UpstreamResult>;
}

export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

export function joinUrl(
  baseUrl: string,
  suffix: string,
  queryParams?: Record<string, string>,
): string {
  const [basePathPart, baseQueryPart = ""] = baseUrl.split("?", 2);
  const [suffixPathPart, suffixQueryPart = ""] = suffix.split("?", 2);

  const trimmedBase = basePathPart.replace(/\/+$/, "");
  const trimmedSuffix = suffixPathPart.replace(/^\/+/, "");
  const fullPath = trimmedSuffix ? `${trimmedBase}/${trimmedSuffix}` : trimmedBase;

  const params = new URLSearchParams();
  for (const part of [baseQueryPart, suffixQueryPart]) {
    if (!part) continue;
    for (const [k, v] of new URLSearchParams(part).entries()) {
      params.set(k, v);
    }
  }
  if (queryParams) {
    for (const [k, v] of Object.entries(queryParams)) {
      if (v !== undefined && v !== "") {
        params.set(k, v);
      }
    }
  }

  const qs = params.toString();
  return qs ? `${fullPath}?${qs}` : fullPath;
}

const keyCursors = new Map<string, number>();
const providerRpmWindows = new Map<string, number[]>();

/**
 * Clears in-memory sliding-window RPM rate limiters (primarily for isolated tests).
 */
export function resetProviderRateLimiters(): void {
  providerRpmWindows.clear();
}

/**
 * Sets a header key case-insensitively (replacing any prior differently-cased key).
 */
export function setHeaderCaseInsensitive(
  headers: Record<string, string>,
  key: string,
  value: string,
): void {
  const lower = key.toLowerCase();
  for (const existing of Object.keys(headers)) {
    if (existing.toLowerCase() === lower && existing !== key) {
      delete headers[existing];
    }
  }
  headers[key] = value;
}

/**
 * Merges header maps left-to-right while preventing case-insensitive duplicates.
 */
export function mergeHeadersCaseInsensitive(
  ...maps: Array<Record<string, string> | undefined>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of maps) {
    if (!m) continue;
    for (const [k, v] of Object.entries(m)) {
      if (v === undefined) continue;
      setHeaderCaseInsensitive(out, k, v);
    }
  }
  return out;
}

/**
 * Parses `Retry-After` headers and gateway quota messages (e.g., `maximum 20 requests in 1 minutes`).
 */
export function parseRetryAfterMs(
  retryAfterHeader: string | null | undefined,
  errBody?: string,
): number | undefined {
  if (retryAfterHeader) {
    const trimmed = retryAfterHeader.trim();
    const asNum = Number(trimmed);
    if (Number.isFinite(asNum) && asNum >= 0) {
      return Math.round(asNum * 1000);
    }
    const asDate = Date.parse(trimmed);
    if (Number.isFinite(asDate)) {
      const diff = asDate - Date.now();
      if (diff > 0) return diff;
    }
  }

  if (errBody) {
    const secMatch = errBody.match(
      /(?:try again|retry(?:\s+after)?|wait)\s+(?:in\s+)?(\d+(?:\.\d+)?)\s*(?:s|sec|secs|second|seconds)\b/i,
    );
    if (secMatch) {
      return Math.round(Number(secMatch[1]) * 1000);
    }
    const minWindow = errBody.match(
      /maximum\s+(\d+)\s+requests?\s+in\s+(\d+)\s+min/i,
    );
    if (minWindow) {
      const reqs = Math.max(1, Number(minWindow[1]));
      const mins = Math.max(1, Number(minWindow[2]));
      return Math.max(500, Math.ceil((mins * 60_000) / reqs));
    }
  }
  return undefined;
}

export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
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

/**
 * Enforces a client-side 60-second sliding-window RPM cap per provider when configured.
 */
export async function waitForProviderRpmSlot(
  providerName: string,
  rpmLimit: number | undefined,
  maxWaitMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (!rpmLimit || rpmLimit <= 0) return;
  const deadline = Date.now() + Math.max(0, maxWaitMs);

  while (!signal?.aborted) {
    const now = Date.now();
    const cutoff = now - 60_000;
    let stamps = providerRpmWindows.get(providerName);
    if (!stamps) {
      stamps = [];
      providerRpmWindows.set(providerName, stamps);
    }
    const recent = stamps.filter((ts) => ts > cutoff);
    if (recent.length < rpmLimit) {
      recent.push(now);
      providerRpmWindows.set(providerName, recent);
      return;
    }
    providerRpmWindows.set(providerName, recent);

    const oldest = recent[0];
    const waitMs = Math.max(10, oldest + 60_000 - now + 15);
    if (now + waitMs > deadline) {
      // Do not stall past request timeout budget; let upstream enforce if overloaded.
      recent.push(now);
      return;
    }
    await sleepAbortable(waitMs, signal);
  }
}

function classifyInlineErrorStatus(
  errObj: Record<string, unknown>,
  rawText: string,
): number {
  const numCode = Number(errObj.status ?? errObj.code);
  if (numCode === 401 || numCode === 403 || numCode === 429 || numCode === 503) {
    return numCode;
  }
  if (/401|403|unauthorized|invalid api key|authentication/i.test(rawText)) {
    return 401;
  }
  if (/429|rate limit|too many requests|quota/i.test(rawText)) {
    return 429;
  }
  if (/503|unavailable|no available channel|overloaded/i.test(rawText)) {
    return 503;
  }
  return 502;
}

/**
 * Safely parses an HTTP JSON response into an object, converting HTML gateways, malformed JSON,
 * and silent HTTP 200 `{ error }` payloads into descriptive `UpstreamError` instances.
 */
export async function parseJsonUpstreamResponse(
  res: Response,
  ctx: {
    provider: string;
    model: string;
    url: string;
    expectKeys?: string[];
  },
): Promise<Record<string, unknown>> {
  const contentType = res.headers.get("content-type") ?? "";
  let rawText = "";
  try {
    rawText = await res.text();
  } catch (err) {
    throw new UpstreamError({
      status: 502,
      retryable: true,
      provider: ctx.provider,
      model: ctx.model,
      message: `${ctx.provider} (${ctx.model}) failed reading response body from ${ctx.url}: ${err instanceof Error ? err.message : String(err)}`,
    });
  }

  const trimmed = rawText.trim();
  const isHtml =
    /text\/html/i.test(contentType) ||
    /^\s*(?:<!doctype\b|<html\b)/i.test(trimmed);
  if (isHtml) {
    throw new UpstreamError({
      status: 502,
      retryable: false,
      provider: ctx.provider,
      model: ctx.model,
      message: `${ctx.provider} (${ctx.model}) returned HTML (${res.status} ${contentType || "unknown"} at ${ctx.url}; check /v1 baseUrl or proxy/SSO gate): ${trimmed.slice(0, 140)}`,
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new UpstreamError({
      status: 502,
      retryable: false,
      provider: ctx.provider,
      model: ctx.model,
      message: `${ctx.provider} (${ctx.model}) returned non-JSON (${res.status} ${contentType || "unknown"} at ${ctx.url}): ${trimmed.slice(0, 160)}`,
    });
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new UpstreamError({
      status: 502,
      retryable: false,
      provider: ctx.provider,
      model: ctx.model,
      message: `${ctx.provider} (${ctx.model}) returned invalid JSON object at ${ctx.url}`,
    });
  }

  const json = parsed as Record<string, unknown>;
  const hasExpectedData = ctx.expectKeys?.some((k) => {
    const val = json[k];
    return Array.isArray(val) ? val.length > 0 : val !== undefined && val !== null;
  });

  if (
    (json.error !== undefined && json.error !== null && !hasExpectedData) ||
    json.type === "error"
  ) {
    const errRec =
      json.error && typeof json.error === "object"
        ? (json.error as Record<string, unknown>)
        : json;
    const msg =
      typeof errRec.message === "string"
        ? errRec.message
        : typeof json.error === "string"
          ? json.error
          : JSON.stringify(errRec).slice(0, 240);
    const status = classifyInlineErrorStatus(errRec, `${msg} ${trimmed}`);
    const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"), trimmed);
    throw new UpstreamError({
      status,
      retryable: isRetryableStatus(status),
      provider: ctx.provider,
      model: ctx.model,
      message: `${ctx.provider} (${ctx.model}) returned inline HTTP ${res.status} error: ${msg}`,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    });
  }

  return json;
}

/**
 * Executes an upstream HTTP POST with automatic round-robin API key selection,
 * client-side RPM pacing, and 429/503 Retry-After backoff before failing over.
 */
export async function fetchWithProviderKeys(opts: {
  url: string;
  body: Record<string, unknown>;
  providerName: string;
  providerConfig: ProviderConfig;
  model: string;
  defaultAuthHeader: string;
  extraHeaders?: Record<string, string>;
}): Promise<Response> {
  const keys = getProviderApiKeys(opts.providerConfig);
  const attempts: Array<string | undefined> = keys.length > 0 ? keys : [undefined];
  const total = attempts.length;
  const startIdx = total > 1 ? (keyCursors.get(opts.providerName) ?? 0) % total : 0;
  if (total > 1) {
    keyCursors.set(opts.providerName, (startIdx + 1) % total);
  }

  const headerName = (opts.providerConfig.authHeader ?? opts.defaultAuthHeader).trim();
  const authPrefix =
    opts.providerConfig.authPrefix !== undefined
      ? opts.providerConfig.authPrefix
      : headerName.toLowerCase() === "authorization"
        ? "Bearer "
        : "";

  const effectiveRpm =
    opts.providerConfig.rateLimitPerMin ??
    opts.providerConfig.rpm ??
    opts.providerConfig.models[opts.model]?.rpm;

  const totalBudgetMs = Math.max(1_000, opts.providerConfig.timeoutMs);
  const startedAtMs = Date.now();
  const maxRateRetries = 2;
  let rateRetries = 0;

  while (true) {
    let lastRetryableErr: UpstreamError | undefined;

    for (let offset = 0; offset < total; offset++) {
      const remainingMs = totalBudgetMs - (Date.now() - startedAtMs);
      if (effectiveRpm) {
        await waitForProviderRpmSlot(
          opts.providerName,
          effectiveRpm,
          Math.max(0, Math.min(remainingMs, 15_000)),
        );
      }

      const key = attempts[(startIdx + offset) % total];
      const headers = mergeHeadersCaseInsensitive(
        { "content-type": "application/json" },
        opts.extraHeaders,
        opts.providerConfig.headers,
      );
      if (key) {
        setHeaderCaseInsensitive(headers, headerName, `${authPrefix}${key}`);
      }

      const attemptTimeoutMs = Math.max(
        500,
        Math.min(opts.providerConfig.timeoutMs, totalBudgetMs - (Date.now() - startedAtMs)),
      );

      let res: Response;
      try {
        res = await fetch(opts.url, {
          method: "POST",
          headers,
          body: JSON.stringify(opts.body),
          signal: AbortSignal.timeout(attemptTimeoutMs),
        });
      } catch (err) {
        throw new UpstreamError({
          status: 504,
          retryable: true,
          provider: opts.providerName,
          model: opts.model,
          message: `Network/timeout error calling ${opts.providerName}: ${err instanceof Error ? err.message : String(err)}`,
        });
      }

      if (res.ok) {
        return res;
      }

      const errText = await res.text().catch(() => "");
      const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"), errText);
      const shouldRotateKey =
        offset < total - 1 &&
        (res.status === 429 || res.status === 401 || res.status === 403);
      if (shouldRotateKey) {
        continue;
      }

      const upErr = new UpstreamError({
        status: res.status,
        retryable: isRetryableStatus(res.status),
        provider: opts.providerName,
        model: opts.model,
        message: `${opts.providerName} (${opts.model}) returned HTTP ${res.status}: ${errText.slice(0, 300)}`,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      });

      if (res.status === 429) {
        lastRetryableErr = upErr;
        break;
      }

      throw upErr;
    }

    if (!lastRetryableErr) {
      throw new UpstreamError({
        status: 502,
        retryable: true,
        provider: opts.providerName,
        model: opts.model,
        message: `${opts.providerName} exhausted all configured API keys`,
      });
    }

    const elapsedMs = Date.now() - startedAtMs;
    const remainingBudgetMs = totalBudgetMs - elapsedMs;
    if (rateRetries < maxRateRetries && remainingBudgetMs > 600) {
      const baseBackoff =
        lastRetryableErr.retryAfterMs ?? 1000 * Math.pow(2, rateRetries);
      const jitter = Math.floor(Math.random() * 150);
      const delayMs = Math.min(
        Math.max(150, baseBackoff + jitter),
        Math.min(15_000, remainingBudgetMs - 400),
      );
      if (delayMs > 0) {
        rateRetries += 1;
        await sleepAbortable(delayMs);
        continue;
      }
    }

    throw lastRetryableErr;
  }
}
