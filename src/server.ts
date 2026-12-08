import crypto from "node:crypto";
import path from "node:path";
import { Hono, type Context } from "hono";
import { estimateCostUsd, parseModelRef } from "./config/loader.js";
import type { RouterConfig } from "./config/schema.js";
import { renderDashboardHtml } from "./dashboard/ui.js";
import {
  formatAnthropicResponse,
  formatAnthropicStream,
  parseAnthropicRequest,
} from "./protocols/anthropic.js";
import {
  formatOpenAIResponse,
  formatOpenAIStream,
  parseOpenAIRequest,
} from "./protocols/openai.js";
import { AcpAdapter } from "./providers/acp-adapter.js";
import { UpstreamError } from "./providers/base.js";
import { getUpstreamAdapter } from "./providers/registry.js";
import { DecisionEngine, formatFailoverSummary } from "./router/engine.js";
import { readDaemonLogs } from "./runtime/daemon.js";
import type { DecisionStore } from "./storage/db.js";
import type {
  CanonicalRequest,
  CanonicalStreamEvent,
  RoutingDecision,
  TokenUsage,
} from "./types/ir.js";
import {
  buildDiagnosticBundle,
  formatDecisionsCsv,
  formatDiagnosticMarkdown,
  listSavedReports,
  readSavedReportFile,
} from "./utils/report-export.js";

export interface AppDependencies {
  config: RouterConfig;
  engine: DecisionEngine;
  store: DecisionStore;
  configPath?: string;
  baseDir?: string;
  shutdownToken?: string;
  onShutdown?: () => void;
}

/**
 * Strips CR/LF, non-ASCII/non-printable characters, and truncates for safe HTTP header values.
 */
export function sanitizeHeaderValue(value: string, maxLen = 120): string {
  const cleaned = value.replace(/[\r\n]+/g, " ").replace(/[^\x20-\x7E]/g, "");
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 3)}...` : cleaned;
}

function buildRouterHeaders(decision: RoutingDecision): Record<string, string> {
  const failedFrom =
    decision.failoverEvents && decision.failoverEvents.length > 0
      ? [...new Set(decision.failoverEvents.map((e) => e.from))].join(",")
      : undefined;
  const failoverDetails = formatFailoverSummary(
    decision.failoverEvents,
    `${decision.selectedProvider}/${decision.selectedModel}`,
    200,
  );
  return {
    "X-Router-Model": sanitizeHeaderValue(
      `${decision.selectedProvider}/${decision.selectedModel}`,
    ),
    ...(decision.thinkingLevel
      ? { "X-Router-Thinking-Level": sanitizeHeaderValue(decision.thinkingLevel) }
      : {}),
    "X-Router-Tier": sanitizeHeaderValue(
      decision.specialist
        ? `${decision.tier}:${decision.specialist}`
        : decision.tier,
    ),
    "X-Router-Profile": sanitizeHeaderValue(decision.profile),
    "X-Router-Source": sanitizeHeaderValue(decision.source),
    "X-Router-Reason": sanitizeHeaderValue(decision.reason, 120),
    "X-Router-Decision-Ms": String(decision.decisionMs),
    "X-Router-Cache-Sticky": String(decision.cacheSticky),
    "X-Router-Escalated": String(decision.escalated),
    "X-Router-Cascade-Retried": String(Boolean(decision.cascadeRetried)),
    "X-Router-Self-Handled": String(decision.selfHandled),
    ...(decision.riskScore !== undefined
      ? { "X-Router-Risk-Score": String(decision.riskScore) }
      : {}),
    ...(decision.effectiveStandardThreshold !== undefined
      ? { "X-Router-Standard-Threshold": String(decision.effectiveStandardThreshold) }
      : {}),
    ...(decision.effectiveRiskThreshold !== undefined
      ? { "X-Router-Risk-Threshold": String(decision.effectiveRiskThreshold) }
      : {}),
    ...(decision.effectiveFrontierThreshold !== undefined
      ? { "X-Router-Frontier-Threshold": String(decision.effectiveFrontierThreshold) }
      : {}),
    "X-Router-Failovers": String(decision.failovers),
    ...(failedFrom
      ? { "X-Router-Failover-From": sanitizeHeaderValue(failedFrom, 180) }
      : {}),
    ...(failoverDetails
      ? { "X-Router-Failover-Details": sanitizeHeaderValue(failoverDetails, 200) }
      : {}),
  };
}

function recordUsageToStore(
  store: DecisionStore,
  config: RouterConfig,
  req: CanonicalRequest,
  decision: RoutingDecision,
  usage: TokenUsage,
  totalMs: number,
  statusCode = 200,
): void {
  const effectiveUsage: TokenUsage = {
    inputTokens: usage.inputTokens || decision.estimatedInputTokens,
    outputTokens: usage.outputTokens,
    cachedInputTokens: usage.cachedInputTokens ?? 0,
  };

  const estimatedCostUsd = estimateCostUsd(
    config,
    decision.selectedProvider,
    decision.selectedModel,
    effectiveUsage,
  );

  const profile =
    config.profiles[decision.profile] ?? Object.values(config.profiles)[0];
  const baselineRef = parseModelRef(
    profile?.baselineModel ?? "anthropic/claude-opus-4-6",
  );
  const baselineCostUsd = estimateCostUsd(
    config,
    baselineRef.provider,
    baselineRef.model,
    effectiveUsage,
  );

  const failoverSummary = formatFailoverSummary(
    decision.failoverEvents,
    `${decision.selectedProvider}/${decision.selectedModel}`,
  );

  store.record({
    createdAtMs: Date.now(),
    protocol: req.protocol,
    requestedModel: req.requestedModel,
    profile: decision.profile,
    tier: decision.tier,
    specialist: decision.specialist,
    source: decision.source,
    reason: decision.reason,
    selectedProvider: decision.selectedProvider,
    selectedModel: decision.selectedModel,
    decisionMs: decision.decisionMs,
    totalMs: Math.round(totalMs * 100) / 100,
    cacheSticky: decision.cacheSticky,
    escalated: decision.escalated,
    selfHandled: decision.selfHandled,
    failovers: decision.failovers,
    ...(failoverSummary ? { failoverSummary } : {}),
    inputTokens: effectiveUsage.inputTokens,
    outputTokens: effectiveUsage.outputTokens,
    cachedInputTokens: effectiveUsage.cachedInputTokens ?? 0,
    estimatedCostUsd,
    baselineCostUsd,
    statusCode,
  });
}

async function* tapStreamUsage(
  events: AsyncIterable<CanonicalStreamEvent>,
  onComplete: (usage: TokenUsage) => void,
): AsyncGenerator<CanonicalStreamEvent> {
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;

  try {
    for await (const ev of events) {
      if (ev.type === "message_start") {
        if (ev.inputTokens) inputTokens = ev.inputTokens;
        if (ev.cachedInputTokens) cachedInputTokens = ev.cachedInputTokens;
      } else if (ev.type === "message_delta" && ev.usage) {
        if (ev.usage.inputTokens) inputTokens = ev.usage.inputTokens;
        if (ev.usage.outputTokens) outputTokens = ev.usage.outputTokens;
        if (ev.usage.cachedInputTokens !== undefined) {
          cachedInputTokens = ev.usage.cachedInputTokens;
        }
      }
      yield ev;
    }
  } finally {
    onComplete({ inputTokens, outputTokens, cachedInputTokens });
  }
}

function timingSafeTokenEqual(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const a = crypto.createHash("sha256").update(provided).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

export function createApp(deps: AppDependencies): Hono {
  const { config, engine, store } = deps;
  const app = new Hono();

  // Optional bearer/x-api-key authentication (exempts /health and tokenized shutdown)
  app.use("*", async (c, next) => {
    if (
      c.req.path === "/health" ||
      c.req.path === "/_router/api/shutdown" ||
      !config.server.authToken
    ) {
      return next();
    }
    const authHeader = c.req.header("authorization") ?? "";
    const apiKeyHeader = c.req.header("x-api-key") ?? "";
    const bearer = authHeader.toLowerCase().startsWith("bearer ")
      ? authHeader.slice(7).trim()
      : "";
    if (
      timingSafeTokenEqual(bearer, config.server.authToken) ||
      timingSafeTokenEqual(apiKeyHeader, config.server.authToken)
    ) {
      return next();
    }
    return c.json({ error: { message: "Unauthorized", type: "auth_error" } }, 401);
  });

  app.get("/health", (c) => {
    return c.json({
      ok: true,
      service: "decision-router",
      geminiKeysConfigured: config.decisionModel.apiKeys.length,
    });
  });

  app.get("/v1/models", (c) => {
    const now = Math.floor(Date.now() / 1000);
    const data: Array<Record<string, unknown>> = [];

    for (const profileName of Object.keys(config.profiles)) {
      data.push({
        id: profileName,
        object: "model",
        created: now,
        owned_by: "decision-router",
      });
    }

    for (const [providerName, providerCfg] of Object.entries(config.providers)) {
      for (const modelName of Object.keys(providerCfg.models)) {
        data.push({
          id: `direct/${providerName}/${modelName}`,
          object: "model",
          created: now,
          owned_by: providerName,
        });
      }
    }

    return c.json({ object: "list", data });
  });

  async function handleLlmRequest(
    protocol: "openai" | "anthropic",
    c: Context,
  ) {
    const startMs = performance.now();
    let body: Record<string, unknown>;
    try {
      body = (await c.req.json()) as Record<string, unknown>;
    } catch {
      return c.json(
        { error: { message: "Invalid JSON request body", type: "invalid_request_error" } },
        400,
      );
    }

    const headers = c.req.header();
    const canonicalReq =
      protocol === "openai"
        ? parseOpenAIRequest(body, headers)
        : parseAnthropicRequest(body, headers);

    try {
      const { decision, result } = await engine.execute(canonicalReq);
      const routerHeaders = buildRouterHeaders(decision);
      const displayModel = `${decision.selectedProvider}/${decision.selectedModel}`;

      if (result.kind === "stream") {
        const tapped = tapStreamUsage(result.stream, (usage) => {
          recordUsageToStore(
            store,
            config,
            canonicalReq,
            decision,
            usage,
            performance.now() - startMs,
            200,
          );
        });

        const byteStream =
          protocol === "openai"
            ? formatOpenAIStream(tapped, displayModel)
            : formatAnthropicStream(tapped, displayModel);

        return new Response(byteStream, {
          status: 200,
          headers: {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache, no-transform",
            connection: "keep-alive",
            ...routerHeaders,
          },
        });
      }

      recordUsageToStore(
        store,
        config,
        canonicalReq,
        decision,
        result.response.usage,
        performance.now() - startMs,
        200,
      );

      const formatted =
        protocol === "openai"
          ? formatOpenAIResponse(result.response, displayModel)
          : formatAnthropicResponse(result.response, displayModel);

      return c.json(formatted, 200, routerHeaders);
    } catch (err) {
      const status =
        err instanceof UpstreamError ? err.status : 500;
      const message =
        err instanceof Error ? err.message : "Internal router error";
      const totalMs = Math.round((performance.now() - startMs) * 100) / 100;
      console.error(
        `[DecisionRouter] [request-failed] ${protocol} model=${canonicalReq.requestedModel} status=${status}: ${message}`,
      );
      try {
        const defProfile = Object.keys(config.profiles)[0] ?? "auto";
        store.record({
          createdAtMs: Date.now(),
          protocol: canonicalReq.protocol,
          requestedModel: canonicalReq.requestedModel,
          profile: defProfile,
          tier: "error",
          source: "error",
          reason: `Upstream error: ${message.slice(0, 220)}`,
          selectedProvider: err instanceof UpstreamError ? err.provider : "router",
          selectedModel:
            err instanceof UpstreamError ? err.model : canonicalReq.requestedModel,
          decisionMs: 0,
          totalMs,
          cacheSticky: false,
          escalated: false,
          selfHandled: false,
          failovers: 0,
          failoverSummary: message.slice(0, 240),
          inputTokens: 0,
          outputTokens: 0,
          cachedInputTokens: 0,
          estimatedCostUsd: 0,
          baselineCostUsd: 0,
          statusCode: status,
        });
      } catch {
        // Ignore DB logging errors so the upstream error response still returns cleanly
      }
      return c.json(
        {
          error: {
            message,
            type: err instanceof UpstreamError ? "upstream_error" : "router_error",
          },
        },
        status as 400 | 401 | 403 | 404 | 429 | 500 | 502 | 503 | 504,
      );
    }
  }

  app.post("/v1/chat/completions", (c) => handleLlmRequest("openai", c));
  app.post("/v1/messages", (c) => handleLlmRequest("anthropic", c));

  if (deps.shutdownToken && deps.onShutdown) {
    app.post("/_router/api/shutdown", (c) => {
      const provided = c.req.header("x-router-shutdown-token") ?? "";
      if (!timingSafeTokenEqual(provided, deps.shutdownToken!)) {
        return c.json(
          { error: { message: "Unauthorized", type: "auth_error" } },
          401,
        );
      }
      const timer = setTimeout(() => {
        deps.onShutdown?.();
      }, 25);
      timer.unref();
      return c.json({ ok: true, shuttingDown: true });
    });
  }

  if (config.server.dashboardEnabled) {
    const reportsBaseDir =
      deps.baseDir ??
      (deps.configPath
        ? path.dirname(path.resolve(deps.configPath))
        : process.cwd());

    const buildLiveStatusSnapshot = () => {
      const acpAdapter = getUpstreamAdapter("acp");
      return {
        geminiQuota: engine.classifier.getQuotaStatus(config.decisionModel),
        classifierLastError: engine.classifier.getLastError(),
        circuitBreakers: engine.breaker.getSnapshot(),
        calibration: engine.calibrator.getSnapshot(),
        acpProfiles:
          acpAdapter instanceof AcpAdapter ? acpAdapter.getProfileStatus() : [],
      };
    };

    app.get("/_router", (c) => c.html(renderDashboardHtml()));

    app.get("/_router/api/stats", (c) => {
      const hoursParam = Number(c.req.query("hours") ?? 24);
      const hours = Number.isFinite(hoursParam) && hoursParam > 0 ? hoursParam : 24;
      return c.json(store.getStats(hours));
    });

    app.get("/_router/api/recent", (c) => {
      const limitParam = Number(c.req.query("limit") ?? 50);
      const limit =
        Number.isFinite(limitParam) && limitParam > 0
          ? Math.min(limitParam, 200)
          : 50;
      return c.json({ items: store.getRecentDecisions(limit) });
    });

    app.get("/_router/api/status", (c) => {
      return c.json(buildLiveStatusSnapshot());
    });

    app.get("/_router/api/export", (c) => {
      const rawScope = (c.req.query("scope") ?? "bundle").toLowerCase();
      const scope =
        rawScope === "stats" ||
        rawScope === "decisions" ||
        rawScope === "status" ||
        rawScope === "calibration"
          ? rawScope
          : "bundle";
      const rawFormat = (c.req.query("format") ?? "json").toLowerCase();
      const format =
        rawFormat === "md" || rawFormat === "csv" ? rawFormat : "json";
      const hoursParam = Number(c.req.query("hours") ?? 24);
      const hours = Number.isFinite(hoursParam) && hoursParam > 0 ? hoursParam : 24;
      const limitParam = Number(c.req.query("limit") ?? 200);
      const limit =
        Number.isFinite(limitParam) && limitParam > 0
          ? Math.min(limitParam, 1000)
          : 200;
      const download = c.req.query("download") === "1";

      const stats = store.getStats(hours);
      const recentDecisions = store.getRecentDecisions(limit);
      const statusSnapshot = buildLiveStatusSnapshot();
      const daemonLogs = deps.configPath
        ? readDaemonLogs({ configPath: deps.configPath, lines: 200 })
        : [];
      const bundle = buildDiagnosticBundle({
        config,
        stats,
        recentDecisions,
        calibration: statusSnapshot.calibration,
        status: statusSnapshot,
        daemonLogs,
      });

      const payload =
        scope === "stats"
          ? stats
          : scope === "decisions"
            ? recentDecisions
            : scope === "status"
              ? statusSnapshot
              : scope === "calibration"
                ? statusSnapshot.calibration
                : bundle;

      const filename = `decision-router-${scope}.${format}`;
      const dispHeader: Record<string, string> = download
        ? { "content-disposition": `attachment; filename="${filename}"` }
        : {};

      if (format === "csv") {
        return c.body(formatDecisionsCsv(recentDecisions), 200, {
          "content-type": "text/csv; charset=utf-8",
          ...dispHeader,
        });
      }
      if (format === "md") {
        const md =
          scope === "bundle"
            ? formatDiagnosticMarkdown(bundle)
            : [
                `# DecisionRouter Export (${scope})`,
                "",
                `- **Generated:** ${bundle.generatedAt}`,
                "",
                "```json",
                JSON.stringify(payload, null, 2),
                "```",
                "",
              ].join("\n");
        return c.body(md, 200, {
          "content-type": "text/markdown; charset=utf-8",
          ...dispHeader,
        });
      }
      return c.body(JSON.stringify(payload, null, 2), 200, {
        "content-type": "application/json; charset=utf-8",
        ...dispHeader,
      });
    });

    app.get("/_router/api/reports", (c) => {
      return c.json({ reports: listSavedReports(reportsBaseDir) });
    });

    app.get("/_router/api/reports/:category/:name", (c) => {
      const file = readSavedReportFile(
        reportsBaseDir,
        c.req.param("category"),
        c.req.param("name"),
      );
      if (!file) {
        return c.json(
          { error: { message: "Report not found", type: "not_found" } },
          404,
        );
      }
      const download = c.req.query("download") === "1";
      return c.body(file.content, 200, {
        "content-type": file.contentType,
        ...(download
          ? { "content-disposition": `attachment; filename="${file.filename}"` }
          : {}),
      });
    });
  }

  return app;
}
