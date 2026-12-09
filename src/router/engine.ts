import type { ProfileConfig, RouterConfig } from "../config/schema.js";
import {
  computeRetryDelayMs,
  getRetryAfterMs,
  isRetryableError,
  sleepAbortable,
  UpstreamError,
  type UpstreamResult,
} from "../providers/base.js";
import { CircuitBreaker } from "../providers/circuit-breaker.js";
import {
  clearAcpTransientCooldowns,
  getUpstreamAdapter,
} from "../providers/registry.js";
import type { DecisionStore } from "../storage/db.js";
import type {
  BaseTier,
  CandidateRef,
  CanonicalRequest,
  CanonicalStreamEvent,
  FailoverEvent,
  RoutingDecision,
  RoutingTier,
  SpecialistKind,
  ThinkingLevel,
} from "../types/ir.js";
import {
  AutoCalibrator,
  type CalibrationBoundary,
  type EffectiveThresholds,
} from "./auto-calibrator.js";
import { verifyResponseStructurally } from "./cascade.js";
import { extractFeatures, type RequestFeatures } from "./features.js";
import {
  GeminiDecisionClassifier,
  type ClassifierDecision,
  type DecisionSignals,
} from "./gemini-classifier.js";
import { classifyHeuristically } from "./heuristics.js";
import {
  maxTierByRank,
  SessionStore,
  shouldStayCacheSticky,
  tierRank,
  type SessionState,
} from "./session-store.js";

const TIER_ORDER: BaseTier[] = ["trivial", "standard", "complex", "frontier"];

interface CachedDecisionEntry {
  tier: RoutingTier;
  specialist?: SpecialistKind;
  reason: string;
  directAnswer?: string;
  classifierModel?: string;
  riskScore?: number;
  signals?: DecisionSignals;
  expiresAt: number;
}

function globToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

function clampTier(tier: BaseTier, minTier: BaseTier, maxTier: BaseTier): BaseTier {
  const idx = TIER_ORDER.indexOf(tier);
  const minIdx = TIER_ORDER.indexOf(minTier);
  const maxIdx = TIER_ORDER.indexOf(maxTier);
  return TIER_ORDER[Math.min(Math.max(idx, minIdx), maxIdx)];
}

function bumpTierUp(
  tier: RoutingTier,
  maxTier: BaseTier,
  minEscalatedTier?: BaseTier,
): BaseTier {
  const maxIdx = TIER_ORDER.indexOf(maxTier);
  let bumpedIdx: number;
  if (tier === "specialist") {
    bumpedIdx = maxIdx;
  } else if (tier === "self") {
    bumpedIdx = Math.min(1, maxIdx);
  } else {
    const idx = TIER_ORDER.indexOf(tier);
    bumpedIdx = Math.min(idx + 1, maxIdx);
  }
  if (minEscalatedTier) {
    const minIdx = TIER_ORDER.indexOf(minEscalatedTier);
    bumpedIdx = Math.min(Math.max(bumpedIdx, minIdx), maxIdx);
  }
  return TIER_ORDER[bumpedIdx];
}

function mapRiskScoreToTier(
  riskScore: number,
  standardThreshold: number,
  highThreshold: number,
  frontierThreshold: number,
): BaseTier {
  if (riskScore >= frontierThreshold) return "frontier";
  if (riskScore >= highThreshold) return "complex";
  if (riskScore >= standardThreshold) return "standard";
  return "trivial";
}

function calibrationBoundaryForTier(
  tier: RoutingTier,
  cal: Pick<EffectiveThresholds, "standardState" | "frontierState">,
): CalibrationBoundary | null {
  if (tier === "trivial") return cal.standardState ? "standard" : "high";
  if (tier === "standard") return "high";
  if (tier === "complex" && cal.frontierState) return "frontier";
  return null;
}

async function* createSelfAnswerStream(
  decision: RoutingDecision,
  inputTokens: number,
  outputTokens: number,
): AsyncGenerator<CanonicalStreamEvent> {
  const id = `self_${Date.now()}`;
  yield {
    type: "message_start",
    id,
    model: decision.selectedModel,
    inputTokens,
    cachedInputTokens: 0,
  };
  if (decision.selfAnswer && decision.selfAnswer.length > 0) {
    yield {
      type: "text_delta",
      text: decision.selfAnswer,
    };
  }
  yield {
    type: "message_delta",
    stopReason: "end_turn",
    usage: {
      inputTokens,
      outputTokens,
      cachedInputTokens: 0,
    },
  };
  yield { type: "message_stop" };
}

export interface ExecutionOutcome {
  decision: RoutingDecision;
  result: UpstreamResult;
}

export interface DecisionPlan {
  decision: RoutingDecision;
  candidates: CandidateRef[];
  features: RequestFeatures;
  profile: ProfileConfig;
  session?: SessionState;
}

export function formatFailoverSummary(
  events: FailoverEvent[] | undefined,
  winner?: string,
  maxLen = 240,
): string | undefined {
  if (!events || events.length === 0) return undefined;
  const target = winner || events.at(-1)?.to;
  const targetSuffix = target ? ` -> ${target}` : "";
  const availForParts = Math.max(24, maxLen - targetSuffix.length);
  const perEventErrBudget = Math.max(
    16,
    Math.min(80, Math.floor(availForParts / Math.max(1, events.length)) - 28),
  );
  const parts = events.map((e) => {
    const cleanErr = e.error.replace(/\s+/g, " ").trim().slice(0, perEventErrBudget);
    return `${e.from} (${e.status ?? "err"}: ${cleanErr})`;
  });
  const joined = parts.join(" -> ");
  if (joined.length <= availForParts) {
    return `${joined}${targetSuffix}`;
  }
  const cut = Math.max(1, availForParts - 3);
  return `${joined.slice(0, cut)}...${targetSuffix}`;
}

export class DecisionEngine {
  readonly sessions = new SessionStore();
  readonly classifier = new GeminiDecisionClassifier();
  readonly breaker: CircuitBreaker;
  readonly calibrator: AutoCalibrator;
  private readonly decisionCache = new Map<string, CachedDecisionEntry>();

  constructor(private readonly config: RouterConfig, store?: DecisionStore) {
    this.breaker = new CircuitBreaker(
      config.circuitBreaker.failureThreshold,
      config.circuitBreaker.cooldownSec,
    );
    this.calibrator = new AutoCalibrator(config, store);
  }

  private resolveProfile(requestedModel: string): {
    mode: "passthrough" | "routed";
    directCandidate?: CandidateRef;
    profileName: string;
    profile: ProfileConfig;
  } {
    const defaultProfile =
      this.config.profiles.auto ?? Object.values(this.config.profiles)[0];

    if (requestedModel.startsWith("direct/")) {
      const rest = requestedModel.slice("direct/".length);
      const slash = rest.indexOf("/");
      if (slash > 0) {
        return {
          mode: "passthrough",
          directCandidate: {
            provider: rest.slice(0, slash),
            model: rest.slice(slash + 1),
          },
          profileName: "direct",
          profile: defaultProfile,
        };
      }
    }

    if (this.config.profiles[requestedModel]) {
      return {
        mode: "routed",
        profileName: requestedModel,
        profile: this.config.profiles[requestedModel],
      };
    }

    for (const rule of this.config.intercepts) {
      if (globToRegex(rule.pattern).test(requestedModel)) {
        const targetProfile = this.config.profiles[rule.profile] ?? defaultProfile;
        return {
          mode: "routed",
          profileName: rule.profile,
          profile: targetProfile,
        };
      }
    }

    const directSlash = requestedModel.indexOf("/");
    if (directSlash > 0) {
      const p = requestedModel.slice(0, directSlash);
      const m = requestedModel.slice(directSlash + 1);
      if (this.config.providers[p]) {
        return {
          mode: "passthrough",
          directCandidate: { provider: p, model: m },
          profileName: "direct",
          profile: defaultProfile,
        };
      }
    }

    for (const [providerName, providerCfg] of Object.entries(this.config.providers)) {
      if (providerCfg.models[requestedModel]) {
        return {
          mode: "passthrough",
          directCandidate: { provider: providerName, model: requestedModel },
          profileName: "direct",
          profile: defaultProfile,
        };
      }
    }

    return {
      mode: "routed",
      profileName: "auto",
      profile: defaultProfile,
    };
  }

  private filterCandidatesByCapabilities(
    candidates: CandidateRef[],
    features: RequestFeatures,
  ): CandidateRef[] {
    return candidates.filter((cand) => {
      const providerCfg = this.config.providers[cand.provider];
      if (!providerCfg) return false;
      const modelCfg = providerCfg.models[cand.model];
      if (!modelCfg) return true;
      if (features.hasImages && !modelCfg.supportsVision) return false;
      if (features.toolCount > 0 && !modelCfg.supportsTools) return false;
      if (features.estimatedTotalTokens > modelCfg.contextWindow) return false;
      return true;
    });
  }

  private getTierCandidates(
    tier: RoutingTier,
    specialist: SpecialistKind | undefined,
    features: RequestFeatures,
  ): CandidateRef[] {
    let baseList: CandidateRef[] = [];
    if (tier === "specialist" && specialist) {
      baseList = [
        ...this.config.tiers.specialists[specialist],
        ...this.config.tiers.complex,
        ...this.config.tiers.frontier,
        ...this.config.tiers.standard,
        ...this.config.tiers.trivial,
      ];
    } else {
      const safeTier: BaseTier =
        tier === "specialist" ? "complex" : tier === "self" ? "trivial" : tier;
      const idx = TIER_ORDER.indexOf(safeTier);
      baseList = [...this.config.tiers[safeTier]];
      // Full cross-tier fallback chain: try all higher tiers upward first, then lower tiers downward as survival fallback
      for (let up = idx + 1; up < TIER_ORDER.length; up++) {
        baseList.push(...this.config.tiers[TIER_ORDER[up]]);
      }
      for (let down = idx - 1; down >= 0; down--) {
        baseList.push(...this.config.tiers[TIER_ORDER[down]]);
      }
    }

    const seen = new Set<string>();
    const deduped: CandidateRef[] = [];
    for (const c of baseList) {
      const key = `${c.provider}/${c.model}${c.thinkingLevel ? `@${c.thinkingLevel}` : ""}`;
      if (!seen.has(key)) {
        seen.add(key);
        deduped.push(c);
      }
    }

    const capable = this.filterCandidatesByCapabilities(deduped, features);
    const list = capable.length > 0 ? capable : deduped;

    const healthy = list.filter((c) => this.breaker.isAvailable(c.provider, c.model));
    const tripped = list.filter((c) => !this.breaker.isAvailable(c.provider, c.model));
    return [...healthy, ...tripped];
  }

  async decide(req: CanonicalRequest): Promise<DecisionPlan> {
    const startMs = performance.now();
    const features = extractFeatures(req, this.config.decisionModel.maxContextChars);
    const resolved = this.resolveProfile(req.requestedModel);
    const sessionId = req.headers["x-router-session"] || features.prefixHash;

    // Header override: X-Router-Model: provider/model
    const headerModel = req.headers["x-router-model"];
    if (headerModel) {
      const slash = headerModel.indexOf("/");
      if (slash > 0) {
        const provider = headerModel.slice(0, slash);
        const model = headerModel.slice(slash + 1);
        return {
          decision: {
            profile: resolved.profileName,
            tier: "standard",
            source: "header",
            reason: `X-Router-Model override (${headerModel})`,
            decisionMs: Math.round((performance.now() - startMs) * 100) / 100,
            cacheSticky: false,
            escalated: false,
            selfHandled: false,
            failovers: 0,
            selectedProvider: provider,
            selectedModel: model,
            sessionId,
            estimatedInputTokens: features.estimatedTotalTokens,
          },
          candidates: [{ provider, model }],
          features,
          profile: resolved.profile,
        };
      }
    }

    // Direct passthrough
    if (resolved.mode === "passthrough" && resolved.directCandidate) {
      const c = resolved.directCandidate;
      return {
        decision: {
          profile: resolved.profileName,
          tier: "standard",
          source: "passthrough",
          reason: `Direct passthrough (${c.provider}/${c.model})`,
          decisionMs: Math.round((performance.now() - startMs) * 100) / 100,
          cacheSticky: false,
          escalated: false,
          selfHandled: false,
          failovers: 0,
          selectedProvider: c.provider,
          selectedModel: c.model,
          sessionId,
          estimatedInputTokens: features.estimatedTotalTokens,
        },
        candidates: [c],
        features,
        profile: resolved.profile,
      };
    }

    const profile = resolved.profile;
    const session = this.sessions.get(sessionId, profile.cacheTtlSec);
    const cal = this.calibrator.getEffectiveThresholds(resolved.profileName, profile);

    const recordPrevLightSession = (failed: boolean): void => {
      if (!session || session.lastLightOutcomeRecorded) return;
      const boundary = calibrationBoundaryForTier(session.lastTier, cal);
      if (!boundary) return;
      this.calibrator.recordLightOutcome({
        profileName: session.lastProfile ?? resolved.profileName,
        profile,
        boundary,
        riskScore: session.lastRiskScore,
        failed,
        weight: 1.0,
      });
      session.lastLightOutcomeRecorded = true;
    };

    // Header override: X-Router-Tier
    const headerTier = req.headers["x-router-tier"]?.toLowerCase();
    if (
      headerTier === "trivial" ||
      headerTier === "standard" ||
      headerTier === "complex" ||
      headerTier === "frontier"
    ) {
      const candidates = this.getTierCandidates(headerTier, undefined, features);
      const chosen = candidates[0];
      return {
        decision: {
          profile: resolved.profileName,
          tier: headerTier,
          source: "header",
          reason: `X-Router-Tier override (${headerTier})`,
          decisionMs: Math.round((performance.now() - startMs) * 100) / 100,
          cacheSticky: false,
          escalated: false,
          selfHandled: false,
          failovers: 0,
          selectedProvider: chosen.provider,
          selectedModel: chosen.model,
          ...(chosen.thinkingLevel ? { thinkingLevel: chosen.thinkingLevel } : {}),
          sessionId,
          estimatedInputTokens: features.estimatedTotalTokens,
        },
        candidates,
        features,
        profile,
        session,
      };
    }

    // Deterministic pre-call escalation check
    const shouldEscalate =
      profile.escalationEnabled &&
      (features.consecutiveToolErrors >= 2 ||
        features.repeatedToolLoop ||
        features.editFailOscillation ||
        features.userCorrectionSignal);

    if (shouldEscalate) {
      recordPrevLightSession(true);
      const baseTier = session?.lastTier ?? profile.defaultTier;
      const escalatedTier = bumpTierUp(
        baseTier,
        profile.maxTier,
        features.userCorrectionSignal || features.editFailOscillation
          ? "complex"
          : undefined,
      );
      const candidates = this.getTierCandidates(escalatedTier, undefined, features);
      const chosen = candidates[0];
      const reasons: string[] = [];
      if (features.consecutiveToolErrors >= 2) {
        reasons.push(`${features.consecutiveToolErrors} consecutive tool errors`);
      }
      if (features.repeatedToolLoop) reasons.push("repeated tool loop");
      if (features.editFailOscillation) reasons.push("edit-fail oscillation");
      if (features.userCorrectionSignal) reasons.push("user correction");

      return {
        decision: {
          profile: resolved.profileName,
          tier: escalatedTier,
          source: "escalation",
          reason: `Escalated to ${escalatedTier}: ${reasons.join(", ")}`,
          decisionMs: Math.round((performance.now() - startMs) * 100) / 100,
          cacheSticky: false,
          escalated: true,
          selfHandled: false,
          failovers: 0,
          selectedProvider: chosen.provider,
          selectedModel: chosen.model,
          ...(chosen.thinkingLevel ? { thinkingLevel: chosen.thinkingLevel } : {}),
          sessionId,
          estimatedInputTokens: features.estimatedTotalTokens,
        },
        candidates,
        features,
        profile,
        session,
      };
    }

    // Hard capability check (vision / huge context)
    if (features.hasImages || features.estimatedTotalTokens >= 80_000) {
      const cap = classifyHeuristically(features, profile);
      const candidates = this.getTierCandidates(cap.tier, cap.specialist, features);
      const chosen = candidates[0];
      return {
        decision: {
          profile: resolved.profileName,
          tier: cap.tier,
          specialist: cap.specialist,
          source: "capability",
          reason: cap.reason,
          decisionMs: Math.round((performance.now() - startMs) * 100) / 100,
          cacheSticky: false,
          escalated: false,
          selfHandled: false,
          failovers: 0,
          selectedProvider: chosen.provider,
          selectedModel: chosen.model,
          ...(chosen.thinkingLevel ? { thinkingLevel: chosen.thinkingLevel } : {}),
          sessionId,
          estimatedInputTokens: features.estimatedTotalTokens,
        },
        candidates,
        features,
        profile,
        session,
      };
    }

    // <1ms Pre-gate for unmistakable trivial greetings/pings on fresh sessions
    if (features.isTrivialPing && !session) {
      const trivialTier = clampTier("trivial", profile.minTier, profile.maxTier);
      const candidates = this.getTierCandidates(trivialTier, undefined, features);
      const chosen = candidates[0];
      return {
        decision: {
          profile: resolved.profileName,
          tier: trivialTier,
          source: "pre_gate",
          reason: "Pre-gate trivial greeting/ping (<1ms)",
          decisionMs: Math.round((performance.now() - startMs) * 100) / 100,
          cacheSticky: false,
          escalated: false,
          selfHandled: false,
          failovers: 0,
          selectedProvider: chosen.provider,
          selectedModel: chosen.model,
          ...(chosen.thinkingLevel ? { thinkingLevel: chosen.thinkingLevel } : {}),
          sessionId,
          estimatedInputTokens: features.estimatedTotalTokens,
        },
        candidates,
        features,
        profile,
        session,
      };
    }

    // Fast-path: active mid-tool-loop continuation stays cache-sticky without burning decision RPM
    if (
      features.isToolLoopContinuation &&
      profile.cacheStickyEnabled &&
      session &&
      session.lastProvider !== "decision-model" &&
      this.breaker.isAvailable(session.lastProvider, session.lastModel)
    ) {
      const stickyCand: CandidateRef = {
        provider: session.lastProvider,
        model: session.lastModel,
      };
      const fallbacks = this.getTierCandidates(session.lastTier, undefined, features).filter(
        (c) => !(c.provider === stickyCand.provider && c.model === stickyCand.model),
      );
      return {
        decision: {
          profile: resolved.profileName,
          tier: session.lastTier,
          source: "cache_sticky",
          reason: `Mid-loop cache-sticky on ${stickyCand.provider}/${stickyCand.model}`,
          decisionMs: Math.round((performance.now() - startMs) * 100) / 100,
          cacheSticky: true,
          escalated: false,
          selfHandled: false,
          failovers: 0,
          selectedProvider: stickyCand.provider,
          selectedModel: stickyCand.model,
          sessionId,
          estimatedInputTokens: features.estimatedTotalTokens,
        },
        candidates: [stickyCand, ...fallbacks],
        features,
        profile,
        session,
      };
    }

    // Compute any session floor from sticky escalation lock or short-follow-up context-trap inertia
    let floorTier: BaseTier | undefined;
    let floorReason = "";
    if (
      session &&
      session.escalationFloorTier &&
      session.escalationFloorTurnsLeft > 0
    ) {
      floorTier = session.escalationFloorTier;
      floorReason = `sticky escalation floor (${floorTier})`;
    }
    if (
      profile.contextInertiaEnabled &&
      session &&
      features.isShortReferentialFollowUp &&
      tierRank(session.peakTaskTier) >= tierRank("complex")
    ) {
      const inertiaTier: BaseTier =
        session.peakTaskTier === "frontier" ? "frontier" : "complex";
      if (!floorTier || tierRank(inertiaTier) > tierRank(floorTier)) {
        floorTier = inertiaTier;
        floorReason = `context-inertia from ${session.peakTaskTier}`;
      }
    }

    // Layer 1 (Gemini multi-probe) / decision cache / Layer 2 (heuristic)
    let chosenTier: RoutingTier;
    let specialist: SpecialistKind | undefined;
    let source: RoutingDecision["source"];
    let reason: string;
    let directAnswer: string | undefined;
    let classifierModel: string | undefined;
    let riskScore: number | undefined;
    let signals: DecisionSignals | undefined;
    let escalated = false;

    const canSelfAnswer =
      this.config.decisionModel.allowSelfAnswer &&
      profile.allowSelfAnswer &&
      !floorTier &&
      features.toolCount === 0 &&
      !features.hasImages &&
      !features.isToolLoopContinuation &&
      features.estimatedTotalTokens <=
        this.config.decisionModel.selfAnswerMaxInputTokens;

    const nowMs = Date.now();
    const cached = this.decisionCache.get(features.decisionCacheKey);
    if (
      cached &&
      cached.expiresAt > nowMs &&
      (cached.tier !== "self" || canSelfAnswer)
    ) {
      chosenTier = cached.tier;
      specialist = cached.specialist;
      source = cached.tier === "self" ? "self_answer" : "decision_cache";
      reason = cached.reason;
      directAnswer = cached.directAnswer;
      classifierModel = cached.classifierModel;
      riskScore = cached.riskScore;
      signals = cached.signals;
    } else {
      const geminiResult: ClassifierDecision | null =
        await this.classifier.classify(
          features,
          resolved.profileName,
          this.config.decisionModel,
          { allowSelfAnswer: canSelfAnswer },
        );
      if (geminiResult) {
        chosenTier = geminiResult.tier;
        specialist = geminiResult.specialist;
        directAnswer = geminiResult.directAnswer;
        classifierModel = geminiResult.classifierModel;
        riskScore = geminiResult.riskScore;
        signals = geminiResult.signals;
        source = "gemini";
        reason = `${geminiResult.classifierModel}: ${geminiResult.reason}`;
      } else {
        const heuristic = classifyHeuristically(features, profile);
        chosenTier = heuristic.tier;
        specialist = heuristic.specialist;
        source = "heuristic";
        reason = heuristic.reason;
      }

      if (
        this.config.decisionModel.cacheTtlSec > 0 &&
        !signals?.userIsCorrecting
      ) {
        this.decisionCache.set(features.decisionCacheKey, {
          tier: chosenTier,
          specialist,
          reason,
          directAnswer,
          classifierModel,
          riskScore,
          signals,
          expiresAt: nowMs + this.config.decisionModel.cacheTtlSec * 1000,
        });
      }
    }

    // Subtle user pushback detected via gemini-decision-1 `user_is_correcting` noul probe
    if (
      profile.escalationEnabled &&
      signals?.userIsCorrecting !== undefined &&
      signals.userIsCorrecting >= 0.65
    ) {
      recordPrevLightSession(true);
      const baseTier = session?.lastTier ?? profile.defaultTier;
      chosenTier = bumpTierUp(baseTier, profile.maxTier, "complex");
      escalated = true;
      source = "escalation";
      directAnswer = undefined;
      reason = `Escalated via subtle pushback (${Math.round(signals.userIsCorrecting * 100)}%)`;
    } else if (riskScore !== undefined && signals) {
      // Multi-probe risk thresholding + dual-gated "self" tier
      const selfConfOk =
        (signals.selfAnswerConfidence ?? 0) >= profile.selfConfidenceMin;
      const selfRiskOk = riskScore < profile.selfMaxRisk;

      if (canSelfAnswer && directAnswer && selfConfOk && selfRiskOk) {
        chosenTier = "self";
        specialist = undefined;
        source = "self_answer";
        reason = `${classifierModel ?? "gemini-decision-1"}: self (risk=${riskScore.toFixed(2)}, ansConf=${Math.round((signals.selfAnswerConfidence ?? 0) * 100)}%)`;
      } else {
        chosenTier = mapRiskScoreToTier(
          riskScore,
          cal.standardRiskThreshold,
          cal.highRiskThreshold,
          cal.frontierRiskThreshold,
        );
        directAnswer = undefined;
        if (
          specialist &&
          (chosenTier === "complex" || chosenTier === "frontier") &&
          profile.maxTier !== "trivial" &&
          profile.maxTier !== "standard" &&
          this.config.tiers.specialists[specialist].length > 0
        ) {
          const specPrimary = this.config.tiers.specialists[specialist][0];
          const tierPrimary = this.config.tiers[chosenTier][0];
          const isDistinctOverride =
            !tierPrimary ||
            specPrimary.provider !== tierPrimary.provider ||
            specPrimary.model !== tierPrimary.model ||
            (specPrimary.thinkingLevel ?? undefined) !==
              (tierPrimary.thinkingLevel ?? undefined);
          if (isDistinctOverride) {
            chosenTier = "specialist";
          } else {
            specialist = undefined;
          }
        } else {
          specialist = undefined;
        }
      }
    } else if (chosenTier === "self" && directAnswer && canSelfAnswer) {
      source = "self_answer";
    }

    if (!escalated) {
      recordPrevLightSession(false);
    }

    // Inline self-answer short-circuit (0 upstream hops)
    if (
      chosenTier === "self" &&
      !floorTier &&
      !escalated &&
      directAnswer !== undefined &&
      directAnswer.length > 0
    ) {
      return {
        decision: {
          profile: resolved.profileName,
          tier: "self",
          source: "self_answer",
          reason,
          decisionMs: Math.round((performance.now() - startMs) * 100) / 100,
          cacheSticky: false,
          escalated: false,
          riskScore,
          selfHandled: true,
          selfAnswer: directAnswer,
          failovers: 0,
          selectedProvider: "decision-model",
          selectedModel:
            classifierModel ??
            this.config.decisionModel.models[0]?.id ??
            "gemini-decision-1",
          sessionId,
          estimatedInputTokens: features.estimatedTotalTokens,
        },
        candidates: [],
        features,
        profile,
        session,
      };
    }

    if (chosenTier === "self") {
      chosenTier = "trivial";
    }

    if (chosenTier !== "specialist") {
      specialist = undefined;
      chosenTier = clampTier(chosenTier, profile.minTier, profile.maxTier);
    }

    // Enforce active session floor (sticky escalation lock or short-follow-up context inertia)
    if (floorTier && tierRank(chosenTier) < tierRank(floorTier)) {
      chosenTier = clampTier(floorTier, profile.minTier, profile.maxTier);
      reason = `${floorReason} -> ${chosenTier} (${reason})`;
    }

    let candidates = this.getTierCandidates(chosenTier, specialist, features);
    let primary = candidates[0];
    let cacheSticky = false;

    // Cache-stickiness downgrade guard on new user turns when prefix cache is warm
    if (
      !escalated &&
      primary &&
      session &&
      session.lastProvider !== "decision-model" &&
      tierRank(chosenTier) <= tierRank(session.lastTier)
    ) {
      const stickyCheck = shouldStayCacheSticky(
        session,
        primary.provider,
        primary.model,
        chosenTier,
        features,
        this.config,
        profile,
      );
      if (
        stickyCheck.staySticky &&
        this.breaker.isAvailable(session.lastProvider, session.lastModel) &&
        !(
          primary.provider === session.lastProvider &&
          primary.model === session.lastModel
        )
      ) {
        const stickyCand: CandidateRef = {
          provider: session.lastProvider,
          model: session.lastModel,
        };
        candidates = [
          stickyCand,
          ...candidates.filter(
            (c) => !(c.provider === stickyCand.provider && c.model === stickyCand.model),
          ),
        ];
        primary = stickyCand;
        cacheSticky = true;
        source = "cache_sticky";
        reason = stickyCheck.reason;
        chosenTier = session.lastTier;
      }
    }

    if (!primary) {
      throw new Error(
        `No candidate models configured for tier "${chosenTier}" (profile "${resolved.profileName}")`,
      );
    }

    return {
      decision: {
        profile: resolved.profileName,
        tier: chosenTier,
        specialist,
        source,
        reason,
        decisionMs: Math.round((performance.now() - startMs) * 100) / 100,
        cacheSticky,
        escalated,
        riskScore,
        ...(cal.standardState
          ? { effectiveStandardThreshold: cal.standardRiskThreshold }
          : {}),
        effectiveRiskThreshold: cal.highRiskThreshold,
        ...(cal.frontierState
          ? { effectiveFrontierThreshold: cal.frontierRiskThreshold }
          : {}),
        selfHandled: false,
        failovers: 0,
        selectedProvider: primary.provider,
        selectedModel: primary.model,
        ...(primary.thinkingLevel ? { thinkingLevel: primary.thinkingLevel } : {}),
        sessionId,
        estimatedInputTokens: features.estimatedTotalTokens,
      },
      candidates,
      features,
      profile,
      session,
    };
  }

  private async dispatchCandidates(
    req: CanonicalRequest,
    candidates: CandidateRef[],
  ): Promise<{
    result: UpstreamResult;
    provider: string;
    model: string;
    thinkingLevel?: ThinkingLevel;
    failovers: number;
    failoverEvents: FailoverEvent[];
  }> {
    let lastError: unknown;
    let failovers = 0;
    const failoverEvents: FailoverEvent[] = [];
    const attemptErrors: string[] = [];
    const candLabel = (c: CandidateRef) =>
      `${c.provider}/${c.model}${c.thinkingLevel ? `@${c.thinkingLevel}` : ""}`;
    const findNextCandidateLabel = (
      fromIdx: number,
      failedAcp: Set<string>,
    ): string | undefined => {
      for (let j = fromIdx + 1; j < candidates.length; j++) {
        const next = candidates[j];
        const cfg = this.config.providers[next.provider];
        if (cfg?.type === "acp" && failedAcp.has(next.provider)) continue;
        return candLabel(next);
      }
      return undefined;
    };
    const recordFailoverEvent = (ev: FailoverEvent) => {
      const dup = failoverEvents.some(
        (x) => x.from === ev.from && x.status === ev.status && x.error === ev.error,
      );
      if (!dup) failoverEvents.push(ev);
    };
    const maxRounds =
      candidates.length <= 1
        ? 0
        : Math.max(
            0,
            ...candidates.map(
              (c) => this.config.providers[c.provider]?.maxRetries ?? 2,
            ),
          );
    const baseDelayMs = Math.max(
      200,
      Math.min(
        ...candidates.map(
          (c) => this.config.providers[c.provider]?.retryBaseDelayMs ?? 500,
        ),
      ),
    );
    const maxTimeoutMs = Math.max(
      200,
      ...candidates.map(
        (c) => this.config.providers[c.provider]?.timeoutMs ?? 60_000,
      ),
    );
    const totalBudgetMs =
      candidates.length <= 1 || maxTimeoutMs <= 500
        ? maxTimeoutMs
        : maxTimeoutMs * (1 + maxRounds);
    const startedAtMs = Date.now();

    for (let round = 0; round <= maxRounds; round++) {
      const failedAcpProviders = new Set<string>();
      let roundSawRetryable = false;
      let roundRetryAfterMs: number | undefined;

      for (let i = 0; i < candidates.length; i++) {
        const candidate = candidates[i];
        const fromLabel = candLabel(candidate);
        const providerCfg = this.config.providers[candidate.provider];
        if (!providerCfg) {
          const msg = `Provider "${candidate.provider}" is not configured`;
          lastError = new UpstreamError({
            status: 500,
            retryable: true,
            provider: candidate.provider,
            model: candidate.model,
            message: msg,
          });
          attemptErrors.push(`${fromLabel}: ${msg}`);
          const nextLabel = findNextCandidateLabel(i, failedAcpProviders);
          recordFailoverEvent({
            from: fromLabel,
            status: 500,
            error: msg,
            ...(nextLabel ? { to: nextLabel } : {}),
          });
          console.warn(
            `[DecisionRouter] [failover] ${fromLabel} failed (500: ${msg}) -> ${nextLabel ? `falling back to ${nextLabel}` : "no further candidate in round"}`,
          );
          roundSawRetryable = true;
          if (i < candidates.length - 1) {
            failovers += 1;
          }
          continue;
        }

        if (providerCfg.type === "acp" && failedAcpProviders.has(candidate.provider)) {
          if (i < candidates.length - 1) {
            failovers += 1;
          }
          continue;
        }

        const adapter = getUpstreamAdapter(providerCfg.type);
        const upstreamReq = candidate.thinkingLevel
          ? { ...req, thinkingLevel: candidate.thinkingLevel }
          : req;
        // When multiple candidates exist, failover immediately on Round 0 before sleeping between rounds
        const effectiveProviderCfg =
          candidates.length > 1 ? { ...providerCfg, maxRetries: 0 } : providerCfg;

        try {
          const result = await adapter.send(
            upstreamReq,
            candidate.provider,
            effectiveProviderCfg,
            candidate.model,
          );
          this.breaker.recordSuccess(candidate.provider, candidate.model);
          if (failovers > 0) {
            if (failoverEvents.length > 0) {
              failoverEvents[failoverEvents.length - 1].to = fromLabel;
            }
            console.warn(
              `[DecisionRouter] [failover] recovered on ${fromLabel} after ${failovers} failover(s)`,
            );
          }
          return {
            result,
            provider: candidate.provider,
            model: candidate.model,
            thinkingLevel: candidate.thinkingLevel,
            failovers,
            failoverEvents,
          };
        } catch (err) {
          lastError = err;
          const msg = err instanceof Error ? err.message : String(err);
          const shortMsg = msg.replace(/\s+/g, " ").trim().slice(0, 140);
          const status = err instanceof UpstreamError ? err.status : 500;
          const retryable =
            err instanceof UpstreamError ? err.retryable : isRetryableError(err);
          const retryAfterMs = getRetryAfterMs(err);
          const errLine = `${fromLabel}: ${msg}`;
          if (!attemptErrors.includes(errLine)) {
            attemptErrors.push(errLine);
          }
          if (retryable) {
            roundSawRetryable = true;
            if (
              retryAfterMs !== undefined &&
              (roundRetryAfterMs === undefined || retryAfterMs < roundRetryAfterMs)
            ) {
              roundRetryAfterMs = retryAfterMs;
            }
          }
          this.breaker.recordFailure(
            candidate.provider,
            candidate.model,
            msg,
            Date.now(),
            { isRateLimit: status === 429, retryAfterMs },
          );

          const isAcpPoolExhaustion =
            (providerCfg.acpProfiles.length > 0 && !providerCfg.acpCommand) ||
            /All ACP profiles|Failed to spawn ACP|ACP process exited|ACP initialize timed out/i.test(
              msg,
            );
          if (providerCfg.type === "acp" && isAcpPoolExhaustion) {
            failedAcpProviders.add(candidate.provider);
          }

          const nextLabel = findNextCandidateLabel(i, failedAcpProviders);
          recordFailoverEvent({
            from: fromLabel,
            status,
            error: shortMsg,
            ...(nextLabel ? { to: nextLabel } : {}),
          });
          console.warn(
            `[DecisionRouter] [failover] ${fromLabel} failed (${status}: ${shortMsg}) -> ${nextLabel ? `falling back to ${nextLabel}` : "no further candidate in round"}`,
          );

          const hasMoreCandidates = i < candidates.length - 1;
          if (!retryable && !hasMoreCandidates && !roundSawRetryable) {
            console.error(
              `[DecisionRouter] [error] all ${candidates.length} candidate(s) failed: ${attemptErrors.join(" | ")}`,
            );
            if (attemptErrors.length > 1) {
              throw new UpstreamError({
                status,
                retryable,
                provider: candidate.provider,
                model: candidate.model,
                message: `All candidates failed: ${attemptErrors.join(" | ")}`,
              });
            }
            throw err;
          }
          if (hasMoreCandidates) {
            failovers += 1;
          }
        }
      }

      if (!roundSawRetryable || round >= maxRounds) {
        break;
      }

      const remainingBudgetMs = totalBudgetMs - (Date.now() - startedAtMs);
      const delayMs = computeRetryDelayMs({
        attempt: round,
        baseDelayMs,
        retryAfterMs: roundRetryAfterMs,
        remainingBudgetMs,
      });
      if (delayMs === null) {
        break;
      }
      for (const c of candidates) {
        if (this.config.providers[c.provider]?.type === "acp") {
          clearAcpTransientCooldowns(c.provider);
        }
      }
      await sleepAbortable(delayMs);
    }

    const lastMsg =
      attemptErrors.length > 1
        ? `All candidates failed: ${attemptErrors.join(" | ")}`
        : attemptErrors.length === 1
          ? attemptErrors[0]
          : lastError instanceof Error
            ? lastError.message
            : "All upstream candidates failed";
    console.error(
      `[DecisionRouter] [error] all ${candidates.length} candidate(s) failed: ${lastMsg}`,
    );
    if (lastError instanceof UpstreamError) {
      throw new UpstreamError({
        status: lastError.status,
        retryable: lastError.retryable,
        provider: lastError.provider,
        model: lastError.model,
        message: lastMsg,
      });
    }
    throw new Error(lastMsg);
  }

  private updateSessionState(
    decision: RoutingDecision,
    features: RequestFeatures,
    profile: ProfileConfig,
    prevSession?: SessionState,
    lightOutcomeRecorded = false,
  ): void {
    const prevPeak = prevSession?.peakTaskTier ?? decision.tier;
    const peakTaskTier = maxTierByRank(prevPeak, decision.tier);

    let escalationFloorTier = prevSession?.escalationFloorTier;
    let escalationFloorTurnsLeft = prevSession?.escalationFloorTurnsLeft ?? 0;

    if (decision.escalated && profile.escalationLockTurns > 0) {
      const floorCandidate: BaseTier =
        decision.tier === "frontier"
          ? "frontier"
          : decision.tier === "complex" || decision.tier === "specialist"
            ? "complex"
            : "standard";
      escalationFloorTier = floorCandidate;
      escalationFloorTurnsLeft = profile.escalationLockTurns;
    } else if (escalationFloorTurnsLeft > 0) {
      escalationFloorTurnsLeft -= 1;
      if (escalationFloorTurnsLeft === 0) {
        escalationFloorTier = undefined;
      }
    }

    const consecutiveCleanToolSteps = features.isToolLoopContinuation
      ? (prevSession?.consecutiveCleanToolSteps ?? 0) + 1
      : 0;

    this.sessions.upsert({
      sessionId: decision.sessionId,
      lastProvider: decision.selectedProvider,
      lastModel: decision.selectedModel,
      lastTier: decision.tier,
      peakTaskTier,
      escalationFloorTier,
      escalationFloorTurnsLeft,
      consecutiveCleanToolSteps,
      lastUpdatedAt: Date.now(),
      estimatedCachedTokens: features.estimatedTotalTokens,
      lastRiskScore: decision.riskScore,
      lastProfile: decision.profile,
      lastLightOutcomeRecorded: lightOutcomeRecorded,
    });
  }

  async execute(req: CanonicalRequest): Promise<ExecutionOutcome> {
    const plan = await this.decide(req);
    return this.executePlan(req, plan);
  }

  async executePlan(
    req: CanonicalRequest,
    plan: DecisionPlan,
  ): Promise<ExecutionOutcome> {
    const { decision, candidates, features, profile, session } = plan;

    if (decision.selfHandled && decision.selfAnswer !== undefined) {
      const outTokens = Math.max(1, Math.ceil(decision.selfAnswer.length / 4));
      this.updateSessionState(decision, features, profile, session, true);

      if (req.stream) {
        return {
          decision,
          result: {
            kind: "stream",
            stream: createSelfAnswerStream(
              decision,
              features.estimatedTotalTokens,
              outTokens,
            ),
          },
        };
      }

      return {
        decision,
        result: {
          kind: "response",
          response: {
            id: `self_${Date.now()}`,
            model: decision.selectedModel,
            content: [{ type: "text", text: decision.selfAnswer }],
            stopReason: "end_turn",
            usage: {
              inputTokens: features.estimatedTotalTokens,
              outputTokens: outTokens,
              cachedInputTokens: 0,
            },
          },
        },
      };
    }

    const firstPass = await this.dispatchCandidates(req, candidates);
    const firstPassSummary = formatFailoverSummary(
      firstPass.failoverEvents,
      `${firstPass.provider}/${firstPass.model}`,
    );
    let finalDecision: RoutingDecision = {
      ...decision,
      selectedProvider: firstPass.provider,
      selectedModel: firstPass.model,
      ...(firstPass.thinkingLevel ? { thinkingLevel: firstPass.thinkingLevel } : {}),
      failovers: firstPass.failovers,
      ...(firstPass.failoverEvents.length > 0
        ? { failoverEvents: firstPass.failoverEvents }
        : {}),
      ...(firstPassSummary
        ? { reason: `${decision.reason} [fallback: ${firstPassSummary}]` }
        : {}),
    };
    let finalResult = firstPass.result;
    let lightOutcomeRecorded = false;

    const calForVerify = this.calibrator.getEffectiveThresholds(
      decision.profile,
      profile,
    );
    const verifyBoundary = calibrationBoundaryForTier(decision.tier, calForVerify);
    const canVerifyTier =
      verifyBoundary !== null &&
      (verifyBoundary !== "frontier" || profile.maxTier === "frontier");

    // Non-streaming Cascade Verification Retry when a calibrated tier outputs malformed/truncated/empty response
    if (
      !req.stream &&
      finalResult.kind === "response" &&
      profile.cascadeVerifyEnabled &&
      decision.source !== "passthrough" &&
      canVerifyTier &&
      verifyBoundary
    ) {
      let cascadeReason: string | undefined;
      const structCheck = verifyResponseStructurally(req, finalResult.response);
      if (!structCheck.ok) {
        cascadeReason = structCheck.reason;
      } else if (profile.cascadeDecisionVerify) {
        const draftText = finalResult.response.content
          .filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
          .map((b) => b.text)
          .join("\n");
        const decCheck = await this.classifier.verifyDraftAnswer(
          features.lastUserText || features.trimmedRecentTurn,
          draftText,
          this.config.decisionModel,
        );
        if (decCheck && decCheck.looksWrongProb >= 0.72) {
          cascadeReason = `decision-1 flagged draft (${Math.round(decCheck.looksWrongProb * 100)}%)`;
        }
      }

      if (cascadeReason) {
        this.calibrator.recordLightOutcome({
          profileName: decision.profile,
          profile,
          boundary: verifyBoundary,
          riskScore: decision.riskScore,
          failed: true,
          weight: 1.0,
        });
        lightOutcomeRecorded = true;

        const minCascadeTier: BaseTier =
          decision.tier === "complex"
            ? "frontier"
            : decision.tier === "trivial" && calForVerify.standardState
              ? "standard"
              : "complex";
        const upgradeTier = bumpTierUp(
          decision.tier,
          profile.maxTier,
          minCascadeTier,
        );
        const upgradeCandidates = this.getTierCandidates(
          upgradeTier,
          undefined,
          features,
        ).filter(
          (c) =>
            !(
              c.provider === firstPass.provider &&
              c.model === firstPass.model &&
              c.thinkingLevel === firstPass.thinkingLevel
            ),
        );

        if (upgradeCandidates.length > 0) {
          try {
            const secondPass = await this.dispatchCandidates(req, upgradeCandidates);
            const mergedEvents = [
              ...(firstPass.failoverEvents ?? []),
              ...(secondPass.failoverEvents ?? []),
            ];
            const secondSummary = formatFailoverSummary(
              secondPass.failoverEvents,
              `${secondPass.provider}/${secondPass.model}`,
            );
            finalDecision = {
              ...finalDecision,
              tier: upgradeTier,
              source: "escalation",
              escalated: true,
              cascadeRetried: true,
              reason: `Cascade retry (${cascadeReason}) -> ${upgradeTier}${secondSummary ? ` [fallback: ${secondSummary}]` : ""}`,
              selectedProvider: secondPass.provider,
              selectedModel: secondPass.model,
              ...(secondPass.thinkingLevel ? { thinkingLevel: secondPass.thinkingLevel } : {}),
              failovers: firstPass.failovers + secondPass.failovers,
              ...(mergedEvents.length > 0 ? { failoverEvents: mergedEvents } : {}),
            };
            finalResult = secondPass.result;
          } catch (cascadeErr) {
            console.warn(
              `[DecisionRouter] [cascade] upgrade to ${upgradeTier} failed (${cascadeErr instanceof Error ? cascadeErr.message : String(cascadeErr)}), keeping first-pass response`,
            );
          }
        }
      } else if (decision.riskScore !== undefined) {
        this.calibrator.recordLightOutcome({
          profileName: decision.profile,
          profile,
          boundary: verifyBoundary,
          riskScore: decision.riskScore,
          failed: false,
          weight: 0.5,
        });
      }
    }

    this.updateSessionState(
      finalDecision,
      features,
      profile,
      session,
      lightOutcomeRecorded,
    );
    return { decision: finalDecision, result: finalResult };
  }
}
