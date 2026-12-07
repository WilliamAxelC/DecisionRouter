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

  constructor(opts: {
    status: number;
    retryable: boolean;
    provider: string;
    model: string;
    message: string;
  }) {
    super(opts.message);
    this.name = "UpstreamError";
    this.status = opts.status;
    this.retryable = opts.retryable;
    this.provider = opts.provider;
    this.model = opts.model;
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

/**
 * Executes an upstream HTTP POST with automatic round-robin API key selection
 * and 429/401/403 key-pool failover (while supporting keyless local endpoints).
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

  for (let offset = 0; offset < total; offset++) {
    const key = attempts[(startIdx + offset) % total];
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...opts.extraHeaders,
      ...opts.providerConfig.headers,
    };
    if (key) {
      headers[headerName] = `${authPrefix}${key}`;
    }

    let res: Response;
    try {
      res = await fetch(opts.url, {
        method: "POST",
        headers,
        body: JSON.stringify(opts.body),
        signal: AbortSignal.timeout(opts.providerConfig.timeoutMs),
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
    const shouldRotateKey =
      offset < total - 1 &&
      (res.status === 429 || res.status === 401 || res.status === 403);
    if (shouldRotateKey) {
      continue;
    }

    throw new UpstreamError({
      status: res.status,
      retryable: isRetryableStatus(res.status),
      provider: opts.providerName,
      model: opts.model,
      message: `${opts.providerName} (${opts.model}) returned HTTP ${res.status}: ${errText.slice(0, 300)}`,
    });
  }

  throw new UpstreamError({
    status: 502,
    retryable: true,
    provider: opts.providerName,
    model: opts.model,
    message: `${opts.providerName} exhausted all configured API keys`,
  });
}
