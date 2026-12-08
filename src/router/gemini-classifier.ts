import type { DecisionModelConfig } from "../config/schema.js";
import {
  joinUrl,
  mergeHeadersCaseInsensitive,
  parseRetryAfterMs,
  setHeaderCaseInsensitive,
} from "../providers/base.js";
import type { RoutingTier, SpecialistKind } from "../types/ir.js";
import type { RequestFeatures } from "./features.js";

export interface DecisionSignals {
  errorRisk: number;
  needsReasoning: number;
  difficultyScore: number;
  riskScore: number;
  userIsCorrecting?: number;
  selfAnswerConfidence?: number;
  domain?: SpecialistKind;
  domainConfidence?: number;
}

export interface ClassifierDecision {
  tier: RoutingTier;
  specialist?: SpecialistKind;
  confidence: number;
  reason: string;
  classifierModel: string;
  directAnswer?: string;
  riskScore?: number;
  signals?: DecisionSignals;
}

export interface QuotaBucketStatus {
  model: string;
  keyIndex: number;
  rpmUsed: number;
  rpmLimit: number;
  rpdUsed: number;
  rpdLimit: number;
  cooldownUntilMs: number | null;
  disabled: boolean;
}

interface BucketUsage {
  minuteTimestamps: number[];
  dayKey: string;
  dayCount: number;
  cooldownUntilMs: number | null;
}

const VALID_TIERS = new Set<RoutingTier>([
  "self",
  "trivial",
  "standard",
  "complex",
  "frontier",
  "specialist",
]);

const VALID_SPECIALISTS = new Set<SpecialistKind>([
  "vision",
  "long_context",
  "coding",
  "reasoning",
]);

const BASE_CLASSIFIER_SYSTEM_PROMPT = `You are a fast LLM routing classifier. Pick the cheapest capability tier that will reliably succeed for this single request step.
Tiers:
- "trivial": greetings, simple formatting, short boilerplate, single-line lookups, basic summarization.
- "standard": normal Q&A, straightforward coding edits, single-file helper functions, routine tool calls.
- "complex": multi-file architecture/refactors, subtle debugging, concurrency/stateful logic, careful analysis.
- "frontier": high-stakes system design, deep multi-step planning, hardest bugs, ambiguous critical tasks.
- "specialist": only when a dedicated specialist clearly fits (vision, long_context, coding, reasoning).
Keep "reason" under 80 characters.`;

const SELF_ANSWER_ADDENDUM = `
- "self": ONLY for pure decision, classification, triage, yes/no, label-picking, or tiny deterministic extraction tasks that need NO tools, NO multi-step reasoning, and NO long generation. When choosing "self", you MUST populate "directAnswer" with the exact final answer matching any requested output format.`;

const DIFFICULTY_LEVELS: string[] = [
  "Trivial greeting, label classification, simple lookup, or single-step formatting",
  "Simple fact, basic conversion, or straightforward single-step edit",
  "Moderate multi-step QA, reading comprehension, or simple script",
  "Hard multi-step math, code execution trace, logic puzzle, subtle bug, or tricky domain analysis",
  "Frontier system architecture, distributed consensus, security threat model, or formal proof",
];

function isAuthErrorResponse(status: number, bodyText: string): boolean {
  if (status === 401 || status === 403) return true;
  if (status === 400) {
    return /API_KEY_INVALID|API key not valid|PERMISSION_DENIED/i.test(bodyText);
  }
  return false;
}

export interface DiscreteChoiceQuestion {
  instructions: string;
  options: string[];
  useFinalPrefix: boolean;
}

/**
 * Extracts an explicit finite discrete choice set (2-20 options) from
 * classification, MCQ, boolean, or binary/enum JSON-template prompts so
 * `gemini-decision-1` can answer inline via `choice`.
 */
export function extractDiscreteChoiceQuestion(
  prompt: string,
): DiscreteChoiceQuestion | null {
  if (!prompt || /```/.test(prompt)) {
    return null;
  }

  // Detect explicit enumerated JSON templates: e.g. Return ONLY JSON: {"a":1} or {"a":2}
  const jsonOptionMatches = [...prompt.matchAll(/\{[^{}\n\r]{3,140}\}/g)].map((m) =>
    m[0].trim(),
  );
  if (
    /return\s+only\s+json/i.test(prompt) &&
    jsonOptionMatches.length >= 2 &&
    jsonOptionMatches.length <= 8
  ) {
    const uniqueJson = [...new Set(jsonOptionMatches)];
    if (uniqueJson.length >= 2) {
      return {
        instructions: prompt.replace(/Return\s+ONLY\s+JSON:.*$/is, "").trim().slice(0, 400) ||
          "Choose the exact JSON object matching the policy.",
        options: uniqueJson,
        useFinalPrefix: false,
      };
    }
  }

  if (/return\s+only\s+json/i.test(prompt)) {
    return null;
  }

  const useFinalPrefix = /FINAL:/i.test(prompt);
  const stripped = prompt.replace(/End with ONLY FINAL:[^\n\r]*/i, "").trim();

  const parseOptionTokens = (raw: string): string[] => {
    const cleaned = raw
      .replace(/\s+or\s+/gi, ",")
      .replace(/\s*\/\s*/g, ",");
    const parts = cleaned
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length < 2 || parts.length > 20) return [];
    const valid = parts.every((p) => /^[A-Z][A-Z0-9_-]{0,23}$/.test(p));
    if (!valid) return [];
    return [...new Set(parts)];
  };

  for (const m of stripped.matchAll(/\(([^()]{3,160})\)/g)) {
    const opts = parseOptionTokens(m[1]);
    if (opts.length >= 2) {
      return {
        instructions: stripped.slice(0, 400),
        options: opts,
        useFinalPrefix,
      };
    }
  }

  const inlineMatch = stripped.match(
    /\b(?:as|between|either)?\s*([A-Z][A-Z0-9_-]{1,23}(?:\s*,\s*[A-Z][A-Z0-9_-]{1,23})*(?:\s*,?\s*or\s+[A-Z][A-Z0-9_-]{1,23}))\b/,
  );
  if (inlineMatch) {
    const opts = parseOptionTokens(inlineMatch[1]);
    if (opts.length >= 2) {
      return {
        instructions: stripped.slice(0, 400),
        options: opts,
        useFinalPrefix,
      };
    }
  }

  return null;
}

function parseStructuredClassifierJson(
  rawText: string,
  allowSelfAnswer: boolean,
  classifierModel: string,
): ClassifierDecision | null {
  let cleaned = rawText.trim();
  if (!cleaned) return null;
  if (cleaned.startsWith("```")) {
    cleaned = cleaned
      .replace(/^```(?:json)?\s*\r?\n?/i, "")
      .replace(/\r?\n?```$/i, "")
      .trim();
  }
  const firstBrace = cleaned.indexOf("{");
  const lastBrace = cleaned.lastIndexOf("}");
  if (firstBrace > 0 && lastBrace > firstBrace) {
    cleaned = cleaned.slice(firstBrace, lastBrace + 1);
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(cleaned) as Record<string, unknown>;
  } catch {
    return null;
  }

  let rawTier = String(parsed.tier ?? "").toLowerCase() as RoutingTier;
  if (!VALID_TIERS.has(rawTier)) return null;

  let directAnswer: string | undefined;
  if (rawTier === "self") {
    const candidateAns =
      typeof parsed.directAnswer === "string"
        ? parsed.directAnswer.trim()
        : "";
    if (!allowSelfAnswer || candidateAns.length === 0) {
      rawTier = "trivial";
    } else {
      directAnswer = candidateAns;
    }
  }

  const rawSpec = parsed.specialist
    ? (String(parsed.specialist).toLowerCase() as SpecialistKind)
    : undefined;
  const specialist =
    rawTier === "specialist" && rawSpec && VALID_SPECIALISTS.has(rawSpec)
      ? rawSpec
      : undefined;

  if (rawTier === "specialist" && !specialist) {
    return {
      tier: "complex",
      confidence: Number(parsed.confidence ?? 0.7),
      reason: String(parsed.reason ?? `${classifierModel} specialist fallback`),
      classifierModel,
    };
  }

  return {
    tier: rawTier,
    specialist,
    confidence: Math.min(1, Math.max(0, Number(parsed.confidence ?? 0.8))),
    reason: String(parsed.reason ?? `${classifierModel} classifier`),
    classifierModel,
    ...(directAnswer !== undefined ? { directAnswer } : {}),
  };
}

function buildJsonPromptInstruction(allowSelfAnswer: boolean): string {
  const base = allowSelfAnswer
    ? `${BASE_CLASSIFIER_SYSTEM_PROMPT}${SELF_ANSWER_ADDENDUM}`
    : BASE_CLASSIFIER_SYSTEM_PROMPT;
  const allowed = allowSelfAnswer
    ? '"self"|"trivial"|"standard"|"complex"|"frontier"|"specialist"'
    : '"trivial"|"standard"|"complex"|"frontier"|"specialist"';
  return `${base}\nReturn ONLY raw JSON (no markdown fences) matching:\n{"tier":${allowed},"specialist":"vision"|"long_context"|"coding"|"reasoning" (optional),"confidence":0.0-1.0,"reason":"short reason"${allowSelfAnswer ? ',"directAnswer":"string if self"' : ""}}`;
}

function isLocalClassifierUrl(baseUrl: string): boolean {
  return /^https?:\/\/(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\])(?::\d+)?\b/i.test(
    baseUrl.trim(),
  );
}

function buildClassifierHeaders(
  config: DecisionModelConfig,
  apiKey: string | undefined,
  defaultAuthHeader: string,
  extraHeaders?: Record<string, string>,
): Record<string, string> {
  const headers = mergeHeadersCaseInsensitive(
    { "content-type": "application/json" },
    extraHeaders,
    config.headers,
  );
  if (apiKey) {
    const headerName = (config.authHeader ?? defaultAuthHeader).trim();
    const authPrefix =
      config.authPrefix !== undefined
        ? config.authPrefix
        : headerName.toLowerCase() === "authorization"
          ? "Bearer "
          : "";
    setHeaderCaseInsensitive(headers, headerName, `${authPrefix}${apiKey}`);
  }
  return headers;
}

export class GeminiDecisionClassifier {
  private readonly buckets = new Map<string, BucketUsage>();
  private readonly disabledKeyIndices = new Set<number>();
  private lastError: { message: string; timestampMs: number } | null = null;

  getLastError(): { message: string; timestampMs: number } | null {
    return this.lastError ? { ...this.lastError } : null;
  }

  private recordError(message: string): void {
    this.lastError = {
      message: message.slice(0, 320),
      timestampMs: Date.now(),
    };
  }

  private clearError(): void {
    this.lastError = null;
  }

  private utcDayKey(nowMs: number): string {
    return new Date(nowMs).toISOString().slice(0, 10);
  }

  private cooldownTransientError(
    bucket: BucketUsage,
    config: DecisionModelConfig,
  ): void {
    bucket.cooldownUntilMs = Date.now() + (config.timeoutMs <= 500 ? 1_000 : 20_000);
  }

  private getBucket(model: string, keyIndex: number, nowMs: number): BucketUsage {
    const k = `${keyIndex}:${model}`;
    const today = this.utcDayKey(nowMs);
    let b = this.buckets.get(k);
    if (!b) {
      b = { minuteTimestamps: [], dayKey: today, dayCount: 0, cooldownUntilMs: null };
      this.buckets.set(k, b);
    }
    if (b.dayKey !== today) {
      b.dayKey = today;
      b.dayCount = 0;
    }
    const cutoff = nowMs - 60_000;
    b.minuteTimestamps = b.minuteTimestamps.filter((ts) => ts > cutoff);
    if (b.cooldownUntilMs !== null && nowMs >= b.cooldownUntilMs) {
      b.cooldownUntilMs = null;
    }
    return b;
  }

  private canUseBucket(
    bucket: BucketUsage,
    keyIndex: number,
    rpmLimit: number,
    rpdLimit: number,
  ): boolean {
    if (this.disabledKeyIndices.has(keyIndex)) return false;
    if (bucket.cooldownUntilMs !== null) return false;
    if (bucket.minuteTimestamps.length >= rpmLimit) return false;
    if (bucket.dayCount >= rpdLimit) return false;
    return true;
  }

  private quarantineKey(keyIndex: number, status: number): void {
    if (!this.disabledKeyIndices.has(keyIndex)) {
      this.disabledKeyIndices.add(keyIndex);
      console.warn(
        `[DecisionRouter] Decision key #${keyIndex + 1} quarantined after HTTP ${status} auth error`,
      );
    }
  }

  getQuotaStatus(config: DecisionModelConfig, nowMs = Date.now()): QuotaBucketStatus[] {
    const out: QuotaBucketStatus[] = [];
    const keysCount = Math.max(1, config.apiKeys.length);
    for (const m of config.models) {
      for (let keyIndex = 0; keyIndex < keysCount; keyIndex++) {
        const b = this.getBucket(m.id, keyIndex, nowMs);
        out.push({
          model: m.id,
          keyIndex,
          rpmUsed: b.minuteTimestamps.length,
          rpmLimit: m.rpm,
          rpdUsed: b.dayCount,
          rpdLimit: m.rpd,
          cooldownUntilMs: b.cooldownUntilMs,
          disabled: this.disabledKeyIndices.has(keyIndex),
        });
      }
    }
    return out;
  }

  private async classifyViaDecisionsApi(
    modelEntry: DecisionModelConfig["models"][number],
    apiKey: string,
    keyIdx: number,
    features: RequestFeatures,
    profileName: string,
    config: DecisionModelConfig,
    allowSelfAnswer: boolean,
    bucket: BucketUsage,
  ): Promise<ClassifierDecision | null> {
    const sourcePrompt = features.lastUserText || features.trimmedRecentTurn;
    const discreteChoice = allowSelfAnswer
      ? extractDiscreteChoiceQuestion(sourcePrompt)
      : null;

    const questions: Record<string, unknown> = {
      error_risk: {
        type: "noul",
        instructions:
          "Could a lightweight fast LLM make a subtle math, logic, code-execution, edge-case, or factual mistake on this request?",
      },
      needs_reasoning: {
        type: "noul",
        instructions:
          "Does answering this request accurately require multi-step math, code execution tracing, deductive logic, SQL/regex tracing, or catching a subtle trap?",
      },
      difficulty: {
        type: "score",
        instructions: "Rate the task reasoning difficulty from level 0 (trivial) to level 4 (frontier).",
        criteria: DIFFICULTY_LEVELS,
      },
      domain: {
        type: "choice",
        instructions: "Classify the primary domain of this request.",
        criteria: {
          coding: "Writing, debugging, refactoring, testing, or reviewing source code, scripts, SQL, or shell commands.",
          math_reasoning: "Multi-step mathematical proofs, competition math, formal logic, or algorithmic puzzles.",
          general: "General Q&A, writing, summarization, tool lookup, or everyday chat.",
        },
      },
    };

    if (features.messageCount >= 3 && !features.isToolLoopContinuation) {
      questions.user_is_correcting = {
        type: "noul",
        instructions:
          "Is the latest user message correcting, pushing back on, questioning, or reporting a mistake or failure in the assistant's prior response?",
      };
    }

    if (discreteChoice) {
      const choiceCriteria: Record<string, string> = {};
      for (const opt of discreteChoice.options) {
        choiceCriteria[opt] = `Select ${opt} if ${opt} is the exact correct answer.`;
      }
      questions.self_answer = {
        type: "choice",
        instructions: discreteChoice.instructions,
        criteria: choiceCriteria,
      };
    }

    const inputText = [
      `profile=${profileName} tokens=${features.estimatedTotalTokens} tools=${features.toolCount} images=${features.hasImages} toolLoop=${features.isToolLoopContinuation}`,
      features.trimmedRecentTurn,
    ].join("\n");

    const url = joinUrl(config.baseUrl, "/decisions", config.queryParams);
    const res = await fetch(url, {
      method: "POST",
      headers: buildClassifierHeaders(config, apiKey, "x-goog-api-key"),
      body: JSON.stringify({
        model: `models/${modelEntry.id}`,
        input: inputText,
        questions,
      }),
      signal: AbortSignal.timeout(config.timeoutMs),
    });

    if (!res.ok) {
      const errBody = await res.text().catch(() => "");
      this.recordError(
        `decisions ${modelEntry.id} HTTP ${res.status}: ${errBody.slice(0, 180)}`,
      );
      if (isAuthErrorResponse(res.status, errBody)) {
        this.quarantineKey(keyIdx, res.status);
      } else if (res.status === 429 || res.status >= 500) {
        const retryMs = parseRetryAfterMs(res.headers.get("retry-after"), errBody);
        bucket.cooldownUntilMs = Date.now() + (retryMs ?? 60_000);
      }
      return null;
    }

    const json = (await res.json()) as {
      answers?: {
        error_risk?: { noul?: number; confidence?: number };
        needs_reasoning?: { noul?: number; confidence?: number };
        difficulty?: { score?: number; confidence?: number };
        domain?: { choice?: string; confidence?: number };
        user_is_correcting?: { noul?: number; confidence?: number };
        self_answer?: { choice?: string; confidence?: number };
        route?: { choice?: string; confidence?: number };
      };
    };

    const answers = json.answers;
    if (!answers) return null;

    // Legacy single-choice mock compatibility
    if (!answers.error_risk && answers.route?.choice) {
      let legacyTier = answers.route.choice.toLowerCase() as RoutingTier;
      if (!VALID_TIERS.has(legacyTier)) return null;
      const routeConf = Math.min(1, Math.max(0, Number(answers.route.confidence ?? 0.8)));

      if (legacyTier === "self") {
        const selfAns = answers.self_answer;
        const selfConf = Number(selfAns?.confidence ?? 0);
        if (discreteChoice && selfAns?.choice && selfConf >= 0.5) {
          const formatted = discreteChoice.useFinalPrefix
            ? `FINAL: ${selfAns.choice}`
            : selfAns.choice;
          return {
            tier: "self",
            confidence: routeConf,
            reason: `self (${Math.round(routeConf * 100)}%, ans=${selfAns.choice}@${Math.round(selfConf * 100)}%)`,
            classifierModel: modelEntry.id,
            directAnswer: formatted,
          };
        }
        legacyTier = "trivial";
      }

      return {
        tier: legacyTier,
        confidence: routeConf,
        reason: `${legacyTier} (${Math.round(routeConf * 100)}%)`,
        classifierModel: modelEntry.id,
      };
    }

    // Multi-probe calibrated scoring
    const errorRisk = Number(answers.error_risk?.noul ?? 0.5);
    const needsReasoning = Number(answers.needs_reasoning?.noul ?? 0.5);
    const difficultyScore = Number(answers.difficulty?.score ?? 2.0);
    const userIsCorrecting =
      answers.user_is_correcting?.noul !== undefined
        ? Number(answers.user_is_correcting.noul)
        : undefined;

    const riskScore = Number(
      (
        0.4 * errorRisk +
        0.35 * needsReasoning +
        0.25 * Math.min(1, Math.max(0, difficultyScore / 4))
      ).toFixed(4),
    );

    const selfAns = answers.self_answer;
    const selfConf =
      selfAns?.confidence !== undefined ? Number(selfAns.confidence) : undefined;
    const directAnswer =
      discreteChoice && selfAns?.choice
        ? discreteChoice.useFinalPrefix
          ? `FINAL: ${selfAns.choice}`
          : selfAns.choice
        : undefined;

    const domainAns = answers.domain;
    const domainConf =
      domainAns?.confidence !== undefined ? Number(domainAns.confidence) : undefined;
    let domain: SpecialistKind | undefined;
    if (domainAns?.choice === "coding" && (domainConf ?? 0) >= 0.65) {
      domain = "coding";
    } else if (
      domainAns?.choice === "math_reasoning" &&
      (domainConf ?? 0) >= 0.65
    ) {
      domain = "reasoning";
    }

    const preliminaryTier: RoutingTier =
      riskScore >= 0.78
        ? "frontier"
        : riskScore >= 0.32
          ? "complex"
          : riskScore >= 0.18
            ? "standard"
            : "trivial";

    return {
      tier: preliminaryTier,
      ...(domain ? { specialist: domain } : {}),
      confidence: Math.min(1, Math.max(0, 1 - Math.abs(riskScore - 0.5))),
      reason: `risk=${riskScore.toFixed(2)} (err=${errorRisk.toFixed(2)}, reas=${needsReasoning.toFixed(2)}, diff=${difficultyScore.toFixed(1)}${domain ? `, dom=${domain}` : ""})`,
      classifierModel: modelEntry.id,
      riskScore,
      signals: {
        errorRisk,
        needsReasoning,
        difficultyScore,
        riskScore,
        ...(userIsCorrecting !== undefined ? { userIsCorrecting } : {}),
        ...(selfConf !== undefined ? { selfAnswerConfidence: selfConf } : {}),
        ...(domain ? { domain } : {}),
        ...(domainConf !== undefined ? { domainConfidence: domainConf } : {}),
      },
      ...(directAnswer !== undefined ? { directAnswer } : {}),
    };
  }

  /**
   * Optional post-response sanity verification on a non-streaming draft answer
   * using a single zero-output-token `noul` probe on `gemini-decision-1`.
   */
  async verifyDraftAnswer(
    prompt: string,
    draftAnswer: string,
    config: DecisionModelConfig,
  ): Promise<{ looksWrongProb: number } | null> {
    if (config.apiKeys.length === 0 || config.models.length === 0) {
      return null;
    }

    const nowMs = Date.now();
    for (const modelEntry of config.models) {
      const apiMode =
        modelEntry.api ??
        (modelEntry.id.includes("decision") ? "decisions" : "generateContent");
      if (apiMode !== "decisions") continue;

      for (let keyIdx = 0; keyIdx < config.apiKeys.length; keyIdx++) {
        const apiKey = config.apiKeys[keyIdx];
        if (!apiKey) continue;
        const bucket = this.getBucket(modelEntry.id, keyIdx, nowMs);
        if (!this.canUseBucket(bucket, keyIdx, modelEntry.rpm, modelEntry.rpd)) {
          continue;
        }
        bucket.minuteTimestamps.push(nowMs);
        bucket.dayCount += 1;

        try {
          const url = joinUrl(config.baseUrl, "/decisions", config.queryParams);
          const res = await fetch(url, {
            method: "POST",
            headers: buildClassifierHeaders(config, apiKey, "x-goog-api-key"),
            body: JSON.stringify({
              model: `models/${modelEntry.id}`,
              input: `PROMPT:\n${prompt.slice(0, 1200)}\n\nDRAFT_ANSWER:\n${draftAnswer.slice(0, 800)}`,
              questions: {
                answer_looks_wrong: {
                  type: "noul",
                  instructions:
                    "Does DRAFT_ANSWER appear incorrect, incomplete, contradictory, or fall for an obvious trick given PROMPT?",
                },
              },
            }),
            signal: AbortSignal.timeout(config.timeoutMs),
          });
          if (!res.ok) {
            const errBody = await res.text().catch(() => "");
            this.recordError(
              `verifyDraftAnswer ${modelEntry.id} HTTP ${res.status}: ${errBody.slice(0, 180)}`,
            );
            if (isAuthErrorResponse(res.status, errBody)) {
              this.quarantineKey(keyIdx, res.status);
            }
            continue;
          }
          const json = (await res.json()) as {
            answers?: { answer_looks_wrong?: { noul?: number } };
          };
          const p = json.answers?.answer_looks_wrong?.noul;
          if (typeof p === "number") {
            return { looksWrongProb: p };
          }
        } catch (err) {
          this.recordError(
            `verifyDraftAnswer ${modelEntry.id}: ${err instanceof Error ? err.message : String(err)}`,
          );
          this.cooldownTransientError(bucket, config);
          continue;
        }
      }
    }
    return null;
  }

  async classify(
    features: RequestFeatures,
    profileName: string,
    config: DecisionModelConfig,
    opts?: { allowSelfAnswer?: boolean },
  ): Promise<ClassifierDecision | null> {
    if (config.provider === "heuristic" || config.models.length === 0) {
      return null;
    }

    const allowSelfAnswer = Boolean(opts?.allowSelfAnswer);

    const compactInput = JSON.stringify({
      profile: profileName,
      estimatedTotalTokens: features.estimatedTotalTokens,
      estimatedLastTurnTokens: features.estimatedLastTurnTokens,
      messageCount: features.messageCount,
      hasImages: features.hasImages,
      toolCount: features.toolCount,
      toolNames: features.toolNames.slice(0, 12),
      isToolLoopContinuation: features.isToolLoopContinuation,
      recentTurn: features.trimmedRecentTurn,
    });

    if (config.provider === "openai") {
      return await this.classifyViaOpenAICompat(
        compactInput,
        config,
        allowSelfAnswer,
      );
    }

    if (config.provider === "anthropic") {
      return await this.classifyViaAnthropic(
        compactInput,
        config,
        allowSelfAnswer,
      );
    }

    if (config.apiKeys.length === 0) {
      return null;
    }

    const tierEnum = allowSelfAnswer
      ? ["self", "trivial", "standard", "complex", "frontier", "specialist"]
      : ["trivial", "standard", "complex", "frontier", "specialist"];

    const schemaProperties: Record<string, unknown> = {
      tier: {
        type: "STRING",
        enum: tierEnum,
      },
      specialist: {
        type: "STRING",
        enum: ["vision", "long_context", "coding", "reasoning"],
      },
      confidence: { type: "NUMBER" },
      reason: { type: "STRING" },
    };

    if (allowSelfAnswer) {
      schemaProperties.directAnswer = { type: "STRING" };
    }

    const requestBody = {
      systemInstruction: {
        parts: [
          {
            text: allowSelfAnswer
              ? `${BASE_CLASSIFIER_SYSTEM_PROMPT}${SELF_ANSWER_ADDENDUM}`
              : BASE_CLASSIFIER_SYSTEM_PROMPT,
          },
        ],
      },
      contents: [
        {
          role: "user",
          parts: [{ text: compactInput }],
        },
      ],
      generationConfig: {
        temperature: 0,
        maxOutputTokens: allowSelfAnswer ? 256 : 120,
        responseMimeType: "application/json",
        responseSchema: {
          type: "OBJECT",
          properties: schemaProperties,
          required: ["tier", "confidence", "reason"],
        },
      },
    };

    const nowMs = Date.now();

    for (const modelEntry of config.models) {
      const apiMode =
        modelEntry.api ??
        (modelEntry.id.includes("decision") ? "decisions" : "generateContent");

      for (let keyIdx = 0; keyIdx < config.apiKeys.length; keyIdx++) {
        const apiKey = config.apiKeys[keyIdx];
        if (!apiKey) continue;

        const bucket = this.getBucket(modelEntry.id, keyIdx, nowMs);
        if (!this.canUseBucket(bucket, keyIdx, modelEntry.rpm, modelEntry.rpd)) {
          continue;
        }

        bucket.minuteTimestamps.push(nowMs);
        bucket.dayCount += 1;

        try {
          if (apiMode === "decisions") {
            const dec = await this.classifyViaDecisionsApi(
              modelEntry,
              apiKey,
              keyIdx,
              features,
              profileName,
              config,
              allowSelfAnswer,
              bucket,
            );
            if (dec) {
              this.clearError();
              return dec;
            }
            continue;
          }

          const url = joinUrl(
            config.baseUrl,
            `/models/${encodeURIComponent(modelEntry.id)}:generateContent`,
            config.queryParams,
          );

          const res = await fetch(url, {
            method: "POST",
            headers: buildClassifierHeaders(config, apiKey, "x-goog-api-key"),
            body: JSON.stringify(requestBody),
            signal: AbortSignal.timeout(config.timeoutMs),
          });

          if (!res.ok) {
            const errBody = await res.text().catch(() => "");
            this.recordError(
              `gemini ${modelEntry.id} HTTP ${res.status}: ${errBody.slice(0, 180)}`,
            );
            if (isAuthErrorResponse(res.status, errBody)) {
              this.quarantineKey(keyIdx, res.status);
            } else if (res.status === 429 || res.status >= 500) {
              const retryMs = parseRetryAfterMs(res.headers.get("retry-after"), errBody);
              bucket.cooldownUntilMs = Date.now() + (retryMs ?? 60_000);
            }
            continue;
          }

          const json = (await res.json()) as Record<string, unknown>;
          const candidates = Array.isArray(json.candidates) ? json.candidates : [];
          const first = (candidates[0] ?? {}) as Record<string, unknown>;
          const content = (first.content ?? {}) as Record<string, unknown>;
          const parts = Array.isArray(content.parts) ? content.parts : [];
          const text = parts
            .map((p) =>
              p && typeof p === "object" && "text" in p
                ? String((p as { text: unknown }).text ?? "")
                : "",
            )
            .join("")
            .trim();

          const parsed = parseStructuredClassifierJson(
            text,
            allowSelfAnswer,
            modelEntry.id,
          );
          if (parsed) {
            this.clearError();
            return parsed;
          }
          this.recordError(`gemini ${modelEntry.id} returned unparseable classifier JSON`);
        } catch (err) {
          this.recordError(
            `gemini ${modelEntry.id}: ${err instanceof Error ? err.message : String(err)}`,
          );
          this.cooldownTransientError(bucket, config);
          continue;
        }
      }
    }

    return null;
  }

  private async classifyViaOpenAICompat(
    compactInput: string,
    config: DecisionModelConfig,
    allowSelfAnswer: boolean,
  ): Promise<ClassifierDecision | null> {
    const isLocal = isLocalClassifierUrl(config.baseUrl);
    const keys =
      config.apiKeys.length > 0 ? config.apiKeys : isLocal ? [""] : [];
    if (keys.length === 0) return null;

    const systemPrompt = buildJsonPromptInstruction(allowSelfAnswer);
    const nowMs = Date.now();

    for (const modelEntry of config.models) {
      for (let keyIdx = 0; keyIdx < keys.length; keyIdx++) {
        const apiKey = keys[keyIdx];
        const bucket = this.getBucket(modelEntry.id, keyIdx, nowMs);
        if (!this.canUseBucket(bucket, keyIdx, modelEntry.rpm, modelEntry.rpd)) {
          continue;
        }
        bucket.minuteTimestamps.push(nowMs);
        bucket.dayCount += 1;

        try {
          const url = joinUrl(
            config.baseUrl,
            "/chat/completions",
            config.queryParams,
          );
          const headers = buildClassifierHeaders(
            config,
            apiKey || undefined,
            "authorization",
          );

          const body = {
            model: modelEntry.id,
            temperature: 0,
            max_tokens: allowSelfAnswer ? 256 : 140,
            response_format: { type: "json_object" },
            messages: [
              { role: "system", content: systemPrompt },
              { role: "user", content: compactInput },
            ],
          };

          let res = await fetch(url, {
            method: "POST",
            headers,
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(config.timeoutMs),
          });
          if (res.status === 400) {
            const txt = await res.text().catch(() => "");
            if (/response_format/i.test(txt)) {
              const { response_format: _drop, ...fallbackBody } = body;
              res = await fetch(url, {
                method: "POST",
                headers,
                body: JSON.stringify(fallbackBody),
                signal: AbortSignal.timeout(config.timeoutMs),
              });
            } else {
              this.recordError(
                `openai ${modelEntry.id} HTTP 400: ${txt.slice(0, 180)}`,
              );
              continue;
            }
          }

          if (!res.ok) {
            const errBody = await res.text().catch(() => "");
            this.recordError(
              `openai ${modelEntry.id} HTTP ${res.status}: ${errBody.slice(0, 180)}`,
            );
            if (isAuthErrorResponse(res.status, errBody)) {
              this.quarantineKey(keyIdx, res.status);
            } else if (res.status === 429 || res.status >= 500) {
              const retryMs = parseRetryAfterMs(res.headers.get("retry-after"), errBody);
              bucket.cooldownUntilMs = Date.now() + (retryMs ?? 60_000);
            }
            continue;
          }

          const json = (await res.json()) as {
            choices?: Array<{ message?: { content?: unknown } }>;
          };
          const rawContent = json.choices?.[0]?.message?.content;
          const text =
            typeof rawContent === "string"
              ? rawContent
              : Array.isArray(rawContent)
                ? rawContent
                    .map((p) =>
                      p && typeof p === "object" && "text" in p
                        ? String((p as { text?: unknown }).text ?? "")
                        : "",
                    )
                    .join("")
                : "";

          const parsed = parseStructuredClassifierJson(
            text,
            allowSelfAnswer,
            modelEntry.id,
          );
          if (parsed) {
            this.clearError();
            return parsed;
          }
          this.recordError(`openai ${modelEntry.id} returned unparseable classifier JSON`);
        } catch (err) {
          this.recordError(
            `openai ${modelEntry.id}: ${err instanceof Error ? err.message : String(err)}`,
          );
          this.cooldownTransientError(bucket, config);
          continue;
        }
      }
    }
    return null;
  }

  private async classifyViaAnthropic(
    compactInput: string,
    config: DecisionModelConfig,
    allowSelfAnswer: boolean,
  ): Promise<ClassifierDecision | null> {
    if (config.apiKeys.length === 0) return null;
    const systemPrompt = buildJsonPromptInstruction(allowSelfAnswer);
    const nowMs = Date.now();

    for (const modelEntry of config.models) {
      for (let keyIdx = 0; keyIdx < config.apiKeys.length; keyIdx++) {
        const apiKey = config.apiKeys[keyIdx];
        if (!apiKey) continue;
        const bucket = this.getBucket(modelEntry.id, keyIdx, nowMs);
        if (!this.canUseBucket(bucket, keyIdx, modelEntry.rpm, modelEntry.rpd)) {
          continue;
        }
        bucket.minuteTimestamps.push(nowMs);
        bucket.dayCount += 1;

        try {
          const url = joinUrl(config.baseUrl, "/messages", config.queryParams);
          const res = await fetch(url, {
            method: "POST",
            headers: buildClassifierHeaders(config, apiKey, "x-api-key", {
              "anthropic-version": "2023-06-01",
            }),
            body: JSON.stringify({
              model: modelEntry.id,
              max_tokens: allowSelfAnswer ? 256 : 140,
              temperature: 0,
              system: systemPrompt,
              messages: [{ role: "user", content: compactInput }],
            }),
            signal: AbortSignal.timeout(config.timeoutMs),
          });

          if (!res.ok) {
            const errBody = await res.text().catch(() => "");
            this.recordError(
              `anthropic ${modelEntry.id} HTTP ${res.status}: ${errBody.slice(0, 180)}`,
            );
            if (isAuthErrorResponse(res.status, errBody)) {
              this.quarantineKey(keyIdx, res.status);
            } else if (res.status === 429 || res.status >= 500) {
              const retryMs = parseRetryAfterMs(res.headers.get("retry-after"), errBody);
              bucket.cooldownUntilMs = Date.now() + (retryMs ?? 60_000);
            }
            continue;
          }

          const json = (await res.json()) as {
            content?: Array<{ type?: string; text?: string }>;
          };
          const text = (json.content ?? [])
            .filter((b) => b.type === "text" && typeof b.text === "string")
            .map((b) => b.text ?? "")
            .join("");

          const parsed = parseStructuredClassifierJson(
            text,
            allowSelfAnswer,
            modelEntry.id,
          );
          if (parsed) {
            this.clearError();
            return parsed;
          }
          this.recordError(`anthropic ${modelEntry.id} returned unparseable classifier JSON`);
        } catch (err) {
          this.recordError(
            `anthropic ${modelEntry.id}: ${err instanceof Error ? err.message : String(err)}`,
          );
          this.cooldownTransientError(bucket, config);
          continue;
        }
      }
    }
    return null;
  }
}
