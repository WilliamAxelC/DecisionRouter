import type { ProfileConfig, RouterConfig } from "../config/schema.js";
import type { CalibrationRecord, DecisionStore } from "../storage/db.js";
import type { CandidateRef, ThinkingLevel } from "../types/ir.js";

const EFFORT_MULTIPLIERS: Record<ThinkingLevel, number> = {
  MINIMAL: 0.72,
  LOW: 0.84,
  MEDIUM: 0.92,
  HIGH: 0.97,
  XHIGH: 1.0,
};

const DEFAULT_EFFORT_MULTIPLIER = 0.94;

export type CalibrationBoundary = "standard" | "high" | "frontier";

export interface TierLadderOverride {
  trivialCand?: CandidateRef;
  lightCand?: CandidateRef;
  smartCand?: CandidateRef;
  frontierCand?: CandidateRef;
}

export interface TierPairInfo {
  lightCand?: CandidateRef;
  smartCand?: CandidateRef;
  lightKey: string;
  smartKey: string;
}

export type StrengthEstimateSource =
  | "explicit"
  | "pricing"
  | "params"
  | "family"
  | "unknown";

export interface ModelStrengthEstimate {
  strength: number;
  known: boolean;
  source: StrengthEstimateSource;
}

export interface CalibrationSample {
  riskScore: number;
  lightPassed: boolean;
  smartPassed?: boolean;
}

export interface TierLadder {
  highPair: TierPairInfo;
  standardPair?: TierPairInfo;
  frontierPair?: TierPairInfo;
}

export interface EffectiveThresholds {
  standardRiskThreshold: number;
  highRiskThreshold: number;
  frontierRiskThreshold: number;
  state: CalibrationRecord;
  standardState?: CalibrationRecord;
  frontierState?: CalibrationRecord;
}

function clamp(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

function round4(val: number): number {
  return Number(val.toFixed(4));
}

function effortFactor(level?: ThinkingLevel): number {
  return level ? EFFORT_MULTIPLIERS[level] : DEFAULT_EFFORT_MULTIPLIER;
}

export function formatCandidateKey(cand?: CandidateRef): string {
  if (!cand) return "none";
  return `${cand.provider}/${cand.model}${cand.thinkingLevel ? `@${cand.thinkingLevel}` : ""}`;
}

function makePairInfo(lightCand?: CandidateRef, smartCand?: CandidateRef): TierPairInfo {
  return {
    lightCand,
    smartCand,
    lightKey: formatCandidateKey(lightCand),
    smartKey: formatCandidateKey(smartCand),
  };
}

export function resolveProfileModelPair(config: RouterConfig): TierPairInfo {
  const lightCand = config.tiers.standard[0] ?? config.tiers.trivial[0];
  const smartCand = config.tiers.complex[0] ?? config.tiers.frontier[0];
  return makePairInfo(lightCand, smartCand);
}

/**
 * Resolves the active tier ladder from config: `highPair` always exists, while
 * `standardPair` (trivial=>standard) and `frontierPair` (complex=>frontier)
 * are populated only when adjacent rungs point to distinct provider/model@effort pairs.
 */
export function resolveTierLadder(config: RouterConfig): TierLadder {
  const trivial0 = config.tiers.trivial[0];
  const standard0 = config.tiers.standard[0];
  const complex0 = config.tiers.complex[0];
  const frontier0 = config.tiers.frontier[0];

  const highPair = makePairInfo(standard0 ?? trivial0, complex0 ?? frontier0);
  const standardPair =
    trivial0 &&
    standard0 &&
    formatCandidateKey(trivial0) !== formatCandidateKey(standard0)
      ? makePairInfo(trivial0, standard0)
      : undefined;
  const frontierPair =
    complex0 &&
    frontier0 &&
    formatCandidateKey(complex0) !== formatCandidateKey(frontier0)
      ? makePairInfo(complex0, frontier0)
      : undefined;

  return { highPair, standardPair, frontierPair };
}

function parseModelParamsBillions(modelName: string): number | null {
  // Active-parameter MoE (e.g. qwen3-30b-a3b, qwen3-235b-a22b, deepseek-v3-671b-a37b)
  const moeActive = modelName.match(
    /(?:^|[^a-z0-9])(\d+(?:\.\d+)?)b[-_.:/\s]+a(\d+(?:\.\d+)?)b(?=$|[^a-z0-9])/i,
  );
  if (moeActive) {
    const totalB = Number(moeActive[1]);
    const activeB = Number(moeActive[2]);
    if (totalB >= 0.5 && totalB <= 2000 && activeB > 0 && activeB <= totalB) {
      return Math.sqrt(totalB * activeB);
    }
  }

  // Expert-count MoE (e.g. mixtral-8x7b, mixtral-8x22b)
  const moeExperts = modelName.match(
    /(?:^|[^a-z0-9])(\d+)x(\d+(?:\.\d+)?)b(?=$|[^a-z0-9])/i,
  );
  if (moeExperts) {
    const experts = Number(moeExperts[1]);
    const expertB = Number(moeExperts[2]);
    if (experts >= 2 && experts <= 64 && expertB >= 0.5 && expertB <= 500) {
      const totalB = experts * expertB;
      const activeB = Math.min(totalB, 2 * expertB);
      return Math.sqrt(totalB * activeB);
    }
  }

  // Dense parameter count (e.g. qwen3.5 9b, qwen3.5:9b, llama-3.3-70b, deepseek-r1-distill-qwen-7b)
  const dense = modelName.match(
    /(?:^|[^a-z0-9])(\d+(?:\.\d+)?)b(?=$|[^a-z0-9])/i,
  );
  if (dense) {
    const b = Number(dense[1]);
    if (b >= 0.5 && b <= 2000) {
      return b;
    }
  }

  return null;
}

const FAMILY_STRENGTH_RULES: Array<[RegExp, number]> = [
  // DeepSeek family (must precede generic "flash" / "lite" rules)
  [/deepseek[-_. /]?v4(?:\.\d+)?[-_. /]?(?:flash|lite|chat|turbo)\b/i, 0.84],
  [/deepseek[-_. /]?(?:v4(?:\.\d+)?|r2)\b/i, 0.94],
  [/deepseek[-_. /]?(?:r1|reasoner)\b/i, 0.88],
  [/deepseek[-_. /]?(?:v3(?:\.\d+)?|chat)\b/i, 0.82],
  [/deepseek[-_. /]?v2(?:\.\d+)?\b/i, 0.68],

  // Qwen family (runs after param-count extraction, so 9b/32b/72b already scored by params)
  [/\bqwen.*max\b|\bqwq\b/i, 0.85],
  [/\bqwen.*(?:turbo|flash|lite)\b/i, 0.5],
  [/\bqwen.*coder\b/i, 0.72],
  [/\bqwen[-_. /]?(?:plus|(?:3\.[5-9]|[4-9])(?:\.\d+)?)\b/i, 0.68],
  [/\bqwen[-_. /]?(?:3(?![.\d])|2\.5)\b/i, 0.58],

  // Gemini family
  [/gemini.*flash-lite\b/i, 0.35],
  [/gemini.*flash\b/i, 0.52],
  [/gemini.*(?:pro|hydrogen|carbon|argon)\b/i, 0.85],
  [/gemini.*(?:ultra|neon)\b/i, 1.0],

  // OpenAI / Claude / other open & commercial families
  [/\bo[134]-mini\b/i, 0.78],
  [/\bgpt-(?:4o|4\.1|5)[-_. /]?mini\b/i, 0.42],
  [/(?:\bflash-lite\b|\bnano\b|\btiny\b|\bmicro\b|(?<!o[134]-)\bmini\b)/i, 0.35],
  [/\bhaiku\b/i, 0.48],
  [/(?:\bflash\b|\bsmall\b|\bphi-[34](?:\.\d+)?\b|\bgemma\b|\bmistral-small\b|\bmistral-nemo\b)/i, 0.5],
  [/(?:\bmistral-medium\b|\bglm-4-air\b|\bcommand-r-plus\b)/i, 0.65],
  [/(?:\bkimi-k2\b|\bglm-(?:4\.[5-9]|5)\b|\bgrok-[34]\b|\bminimax-m[12]\b|\bmistral-large\b|\bcommand-a\b)/i, 0.8],
  [
    /(?:\bsonn?et\b|\bpro\b|\bhydrogen\b|\bcarbon\b|\bargon\b|\bgpt-4\.1\b|\bgpt-4o\b|\bgpt-5(?!-(?:mini|nano))\b)/i,
    0.85,
  ],
  [/(?:\bopus\b|\bneon\b|\bultra\b|\bo[134](?!-mini)\b)/i, 1.0],
];

function estimateModelStrengthByMode(
  config: RouterConfig,
  cand: CandidateRef | undefined,
  allowPricing: boolean,
): ModelStrengthEstimate {
  if (!cand) return { strength: 0.5, known: false, source: "unknown" };
  const effortMult = effortFactor(cand.thinkingLevel);
  const modelCfg = config.providers[cand.provider]?.models?.[cand.model];

  if (typeof modelCfg?.capabilityScore === "number") {
    return {
      strength: clamp(modelCfg.capabilityScore, 0.05, 1) * effortMult,
      known: true,
      source: "explicit",
    };
  }

  const paramB = parseModelParamsBillions(cand.model);
  if (paramB !== null) {
    const base = clamp(0.05 + 0.31 * Math.log10(paramB), 0.14, 0.95);
    return { strength: base * effortMult, known: true, source: "params" };
  }

  for (const [pattern, base] of FAMILY_STRENGTH_RULES) {
    if (pattern.test(cand.model)) {
      return { strength: base * effortMult, known: true, source: "family" };
    }
  }

  const outputPer1M = modelCfg?.outputPer1M;
  if (allowPricing && typeof outputPer1M === "number" && outputPer1M > 0) {
    const base = clamp(0.15 + 0.55 * Math.log10(outputPer1M + 1), 0.15, 1.0);
    return { strength: base * effortMult, known: true, source: "pricing" };
  }

  return { strength: 0.6 * effortMult, known: false, source: "unknown" };
}

export function estimateModelStrength(
  config: RouterConfig,
  cand?: CandidateRef,
): ModelStrengthEstimate {
  return estimateModelStrengthByMode(config, cand, true);
}

export function computeColdStartPrior(
  config: RouterConfig,
  profile: ProfileConfig,
  lightCand?: CandidateRef,
  smartCand?: CandidateRef,
  opts?: {
    baseThreshold?: number;
    minThreshold?: number;
    maxThreshold?: number;
    disableUpwardColdStart?: boolean;
  },
): { priorThreshold: number; targetFailureRate: number; estimatedRatio: number } {
  const targetFailureRate =
    profile.autoCalibrateTargetFailureRate ??
    (profile.highRiskThreshold <= 0.35
      ? 0.04
      : profile.highRiskThreshold <= 0.55
        ? 0.07
        : 0.1);

  const baseThreshold = opts?.baseThreshold ?? profile.highRiskThreshold;
  const minThreshold = opts?.minThreshold ?? profile.autoCalibrateMinThreshold;
  const maxThreshold = Math.max(
    minThreshold,
    opts?.maxThreshold ?? profile.autoCalibrateMaxThreshold,
  );

  const lightCfg = lightCand
    ? config.providers[lightCand.provider]?.models?.[lightCand.model]
    : undefined;
  const smartCfg = smartCand
    ? config.providers[smartCand.provider]?.models?.[smartCand.model]
    : undefined;

  let estimatedRatio = 0.5;
  if (
    lightCand &&
    smartCand &&
    lightCand.provider === smartCand.provider &&
    lightCand.model === smartCand.model
  ) {
    estimatedRatio = Math.min(
      1,
      effortFactor(lightCand.thinkingLevel) /
        effortFactor(smartCand.thinkingLevel),
    );
  } else if (
    typeof lightCfg?.capabilityScore === "number" &&
    typeof smartCfg?.capabilityScore === "number"
  ) {
    const lightS =
      clamp(lightCfg.capabilityScore, 0.05, 1) *
      effortFactor(lightCand?.thinkingLevel);
    const smartS =
      clamp(smartCfg.capabilityScore, 0.05, 1) *
      effortFactor(smartCand?.thinkingLevel);
    if (lightS <= smartS * 1.05) {
      estimatedRatio = clamp(lightS / Math.max(0.05, smartS), 0.1, 1.0);
    }
  } else if (
    lightCand &&
    smartCand &&
    lightCand.provider === smartCand.provider &&
    typeof lightCfg?.outputPer1M === "number" &&
    lightCfg.outputPer1M > 0 &&
    typeof smartCfg?.outputPer1M === "number" &&
    smartCfg.outputPer1M > 0 &&
    lightCfg.outputPer1M <= smartCfg.outputPer1M
  ) {
    const lightEst = estimateModelStrengthByMode(config, lightCand, true);
    const smartEst = estimateModelStrengthByMode(config, smartCand, true);
    if (lightEst.strength <= smartEst.strength * 1.05) {
      estimatedRatio = clamp(
        lightEst.strength / Math.max(0.05, smartEst.strength),
        0.1,
        1.0,
      );
    }
  } else {
    // Compare cross-provider or free/local pairs on normalized capability scale (no mixed $/token distortion)
    const lightEst = estimateModelStrengthByMode(config, lightCand, false);
    const smartEst = estimateModelStrengthByMode(config, smartCand, false);
    if (
      lightEst.known &&
      smartEst.known &&
      lightEst.strength <= smartEst.strength * 1.05
    ) {
      estimatedRatio = clamp(
        lightEst.strength / Math.max(0.05, smartEst.strength),
        0.1,
        1.0,
      );
    }
  }

  let rawPrior = baseThreshold;
  if (estimatedRatio > 0.55 && !opts?.disableUpwardColdStart) {
    const excess = clamp((estimatedRatio - 0.55) / 0.45, 0, 1);
    rawPrior =
      baseThreshold + excess * 0.58 * Math.max(0, maxThreshold - baseThreshold);
  } else if (estimatedRatio < 0.45) {
    const deficit = clamp((0.45 - estimatedRatio) / 0.35, 0, 1);
    rawPrior =
      baseThreshold - deficit * 0.55 * Math.max(0, baseThreshold - minThreshold);
  }
  const priorThreshold = clamp(rawPrior, minThreshold, maxThreshold);

  return {
    priorThreshold: round4(priorThreshold),
    targetFailureRate,
    estimatedRatio: Number(estimatedRatio.toFixed(3)),
  };
}

/**
 * Per-(profile, boundary, lightModel, smartModel) risk threshold calibrator combining
 * capability-gap cold-start priors with asymmetric online updates across 2-tier and
 * multi-rung (3-tier / 4-tier) model ladders.
 */
export class AutoCalibrator {
  private readonly states = new Map<string, CalibrationRecord>();

  constructor(
    private readonly config: RouterConfig,
    private readonly store?: DecisionStore,
  ) {
    if (store) {
      for (const rec of store.loadCalibrationStates()) {
        this.states.set(rec.pairKey, rec);
      }
    }
  }

  private resolveLadder(overridePair?: TierLadderOverride): TierLadder {
    if (!overridePair) {
      return resolveTierLadder(this.config);
    }

    const highLight = overridePair.lightCand ?? overridePair.trivialCand;
    const highSmart = overridePair.smartCand ?? overridePair.frontierCand;
    const highPair = makePairInfo(highLight, highSmart);

    const standardPair =
      overridePair.trivialCand &&
      overridePair.lightCand &&
      formatCandidateKey(overridePair.trivialCand) !==
        formatCandidateKey(overridePair.lightCand)
        ? makePairInfo(overridePair.trivialCand, overridePair.lightCand)
        : undefined;

    const frontierPair =
      overridePair.smartCand &&
      overridePair.frontierCand &&
      formatCandidateKey(overridePair.smartCand) !==
        formatCandidateKey(overridePair.frontierCand)
        ? makePairInfo(overridePair.smartCand, overridePair.frontierCand)
        : undefined;

    return { highPair, standardPair, frontierPair };
  }

  private getBoundaryBounds(
    boundary: CalibrationBoundary,
    profile: ProfileConfig,
    highThreshold: number,
  ): { baseThreshold: number; minThreshold: number; maxThreshold: number } {
    if (boundary === "standard") {
      const minThreshold = round4(
        Math.max(0.05, profile.autoCalibrateMinThreshold * 0.5),
      );
      const maxThreshold = round4(
        Math.max(minThreshold, highThreshold - 0.06),
      );
      const baseThreshold = round4(
        clamp(
          Math.max(0.1, profile.highRiskThreshold * 0.55),
          minThreshold,
          maxThreshold,
        ),
      );
      return { baseThreshold, minThreshold, maxThreshold };
    }

    if (boundary === "frontier") {
      const minThreshold = round4(
        Math.max(profile.autoCalibrateMinThreshold + 0.1, highThreshold + 0.08),
      );
      const maxThreshold = round4(
        Math.max(
          minThreshold,
          Math.min(
            0.95,
            Math.max(
              profile.frontierRiskThreshold,
              profile.autoCalibrateMaxThreshold + 0.07,
            ),
          ),
        ),
      );
      const baseThreshold = round4(
        clamp(profile.frontierRiskThreshold, minThreshold, maxThreshold),
      );
      return { baseThreshold, minThreshold, maxThreshold };
    }

    return {
      baseThreshold: profile.highRiskThreshold,
      minThreshold: profile.autoCalibrateMinThreshold,
      maxThreshold: Math.max(
        profile.autoCalibrateMinThreshold,
        profile.autoCalibrateMaxThreshold,
      ),
    };
  }

  private getOrCreateBoundaryState(
    profileName: string,
    profile: ProfileConfig,
    boundary: CalibrationBoundary,
    pair: TierPairInfo,
    highThresholdRef: number,
  ): CalibrationRecord {
    const pairPrefix =
      boundary === "high" ? profileName : `${profileName}@${boundary}`;
    const pairKey = `${pairPrefix}::${pair.lightKey}=>${pair.smartKey}`;
    let rec = this.states.get(pairKey);
    if (!rec) {
      const bounds = this.getBoundaryBounds(boundary, profile, highThresholdRef);
      const { priorThreshold, targetFailureRate } = computeColdStartPrior(
        this.config,
        profile,
        pair.lightCand,
        pair.smartCand,
        {
          ...bounds,
          disableUpwardColdStart: boundary === "frontier",
        },
      );
      rec = {
        pairKey,
        profile: profileName,
        lightKey: pair.lightKey,
        smartKey: pair.smartKey,
        baseThreshold: bounds.baseThreshold,
        priorThreshold,
        effectiveThreshold: priorThreshold,
        targetFailureRate,
        ewmaFailureRate: targetFailureRate,
        lightSamples: 0,
        lightFailures: 0,
        updatedAtMs: Date.now(),
      };
      this.states.set(pairKey, rec);
      this.store?.upsertCalibrationState(rec);
    }
    return rec;
  }

  getEffectiveThresholds(
    profileName: string,
    profile: ProfileConfig,
    overridePair?: TierLadderOverride,
  ): EffectiveThresholds {
    const ladder = this.resolveLadder(overridePair);
    const highPair = ladder.highPair;
    const highPairKey = `${profileName}::${highPair.lightKey}=>${highPair.smartKey}`;

    if (!profile.autoCalibrate) {
      const staticRecord: CalibrationRecord = {
        pairKey: highPairKey,
        profile: profileName,
        lightKey: highPair.lightKey,
        smartKey: highPair.smartKey,
        baseThreshold: profile.highRiskThreshold,
        priorThreshold: profile.highRiskThreshold,
        effectiveThreshold: profile.highRiskThreshold,
        targetFailureRate: profile.autoCalibrateTargetFailureRate ?? 0.03,
        ewmaFailureRate: 0,
        lightSamples: 0,
        lightFailures: 0,
        updatedAtMs: Date.now(),
      };
      return {
        standardRiskThreshold: round4(profile.highRiskThreshold * 0.55),
        highRiskThreshold: profile.highRiskThreshold,
        frontierRiskThreshold: profile.frontierRiskThreshold,
        state: staticRecord,
      };
    }

    const highState = this.getOrCreateBoundaryState(
      profileName,
      profile,
      "high",
      highPair,
      profile.highRiskThreshold,
    );
    const highT = highState.effectiveThreshold;

    let standardState: CalibrationRecord | undefined;
    let standardRiskThreshold = round4(highT * 0.55);
    if (ladder.standardPair) {
      standardState = this.getOrCreateBoundaryState(
        profileName,
        profile,
        "standard",
        ladder.standardPair,
        highT,
      );
      standardRiskThreshold = round4(
        Math.min(standardState.effectiveThreshold, Math.max(0.05, highT - 0.06)),
      );
    }

    let frontierState: CalibrationRecord | undefined;
    let frontierRiskThreshold = round4(
      Math.max(profile.frontierRiskThreshold, Math.min(0.95, highT + 0.15)),
    );
    if (ladder.frontierPair) {
      frontierState = this.getOrCreateBoundaryState(
        profileName,
        profile,
        "frontier",
        ladder.frontierPair,
        highT,
      );
      frontierRiskThreshold = round4(
        Math.min(0.95, Math.max(frontierState.effectiveThreshold, highT + 0.08)),
      );
    }

    return {
      standardRiskThreshold,
      highRiskThreshold: highT,
      frontierRiskThreshold,
      state: highState,
      ...(standardState ? { standardState } : {}),
      ...(frontierState ? { frontierState } : {}),
    };
  }

  recordLightOutcome(params: {
    profileName: string;
    profile: ProfileConfig;
    boundary?: CalibrationBoundary;
    riskScore?: number;
    failed: boolean;
    weight?: number;
    nowMs?: number;
    overridePair?: TierLadderOverride;
  }): CalibrationRecord | null {
    if (!params.profile.autoCalibrate) return null;

    const boundary: CalibrationBoundary = params.boundary ?? "high";
    const thresh = this.getEffectiveThresholds(
      params.profileName,
      params.profile,
      params.overridePair,
    );
    const rec =
      boundary === "standard"
        ? thresh.standardState
        : boundary === "frontier"
          ? thresh.frontierState
          : thresh.state;
    if (!rec) return null;

    const w = clamp(params.weight ?? 1, 0.1, 1);
    const alpha =
      Math.min(0.25, Math.max(0.08, 1.5 / (rec.lightSamples + 4))) * w;
    rec.lightSamples += 1;
    if (params.failed) {
      rec.lightFailures += 1;
    }
    rec.ewmaFailureRate = round4(
      (1 - alpha) * rec.ewmaFailureRate + alpha * (params.failed ? 1 : 0),
    );

    const { minThreshold: minT, maxThreshold: maxT } = this.getBoundaryBounds(
      boundary,
      params.profile,
      thresh.highRiskThreshold,
    );

    if (params.failed) {
      // If the sample's risk already sits comfortably above the active threshold,
      // new traffic at that risk will already bypass this rung (EWMA still updates).
      if (
        params.riskScore === undefined ||
        params.riskScore <= rec.effectiveThreshold + 0.03
      ) {
        const lr = 1 / (1 + 0.02 * rec.lightSamples);
        let drop: number;
        if (
          params.riskScore !== undefined &&
          params.riskScore < rec.effectiveThreshold
        ) {
          const rawDrop =
            (rec.effectiveThreshold - (params.riskScore - 0.04)) * 0.35 * lr;
          drop = clamp(rawDrop, 0.015, 0.06);
        } else {
          drop = Math.max(0.015, 0.03 * lr);
        }
        rec.effectiveThreshold = round4(
          clamp(rec.effectiveThreshold - drop * w, minT, maxT),
        );
      }
    } else if (
      rec.ewmaFailureRate < rec.targetFailureRate * 1.25 &&
      (params.riskScore === undefined ||
        params.riskScore >= rec.effectiveThreshold - 0.25)
    ) {
      const headroom = Math.max(
        0.1,
        1 - rec.ewmaFailureRate / Math.max(0.005, rec.targetFailureRate * 1.25),
      );
      const baseStep =
        rec.lightSamples <= 15 && rec.lightFailures === 0 ? 0.024 : 0.018;
      const bump = Math.min(0.025, w * baseStep * headroom);
      rec.effectiveThreshold = round4(
        clamp(rec.effectiveThreshold + bump, minT, maxT),
      );
    }

    rec.updatedAtMs = params.nowMs ?? Date.now();
    this.store?.upsertCalibrationState(rec);
    return rec;
  }

  /**
   * Solves for the empirical risk threshold on a single boundary from paired
   * (riskScore, lightPassed, smartPassed) calibration samples.
   */
  calibrateBoundaryFromSamples(params: {
    profileName: string;
    profile: ProfileConfig;
    boundary?: CalibrationBoundary;
    samples: CalibrationSample[];
    nowMs?: number;
    overridePair?: TierLadderOverride;
  }): CalibrationRecord | null {
    if (!params.profile.autoCalibrate || params.samples.length === 0) {
      return null;
    }

    const boundary: CalibrationBoundary = params.boundary ?? "high";
    const thresh = this.getEffectiveThresholds(
      params.profileName,
      params.profile,
      params.overridePair,
    );
    const rec =
      boundary === "standard"
        ? thresh.standardState
        : boundary === "frontier"
          ? thresh.frontierState
          : thresh.state;
    if (!rec) return null;

    const { minThreshold: minT, maxThreshold: maxT } = this.getBoundaryBounds(
      boundary,
      params.profile,
      thresh.highRiskThreshold,
    );

    const cleanSamples = params.samples.map((s) => ({
      riskScore: clamp(s.riskScore, 0, 1),
      lightPassed: s.lightPassed,
      smartPassed: s.smartPassed ?? true,
    }));
    const isRegret = (s: { lightPassed: boolean; smartPassed: boolean }) =>
      !s.lightPassed && s.smartPassed;

    const candidateSet = new Set<number>([minT, maxT]);
    const minStep = Math.round(minT * 100);
    const maxStep = Math.round(maxT * 100);
    for (let step = minStep; step <= maxStep; step++) {
      candidateSet.add(round4(clamp(step / 100, minT, maxT)));
    }
    for (const s of cleanSamples) {
      candidateSet.add(round4(clamp(s.riskScore, minT, maxT)));
      candidateSet.add(round4(clamp(s.riskScore + 1e-4, minT, maxT)));
    }
    const candidates = [...candidateSet].sort((a, b) => a - b);

    const maxLightRegretRate = Math.max(rec.targetFailureRate * 1.5, 0.08);
    let bestSafeT: number | null = null;
    let bestSafeCount = -1;

    for (const t of candidates) {
      const lightBucket = cleanSamples.filter((s) => s.riskScore < t);
      if (lightBucket.length === 0) continue;
      const regretsInLight = lightBucket.filter(isRegret).length;
      const totalRegretRate = regretsInLight / cleanSamples.length;
      const lightRegretRate = regretsInLight / lightBucket.length;
      if (
        totalRegretRate <= rec.targetFailureRate &&
        lightRegretRate <= maxLightRegretRate
      ) {
        if (
          lightBucket.length > bestSafeCount ||
          (lightBucket.length === bestSafeCount &&
            (bestSafeT === null || t > bestSafeT))
        ) {
          bestSafeCount = lightBucket.length;
          bestSafeT = t;
        }
      }
    }

    const maxObservedRisk = Math.max(...cleanSamples.map((s) => s.riskScore));
    const allRegrets = cleanSamples.filter(isRegret);
    let solvedThreshold: number;

    if (bestSafeT !== null) {
      const safePasses = cleanSamples.filter(
        (s) => s.riskScore < bestSafeT && s.lightPassed,
      );
      const regretsAbove = cleanSamples.filter(
        (s) => s.riskScore >= bestSafeT && isRegret(s),
      );
      const highestSafePass =
        safePasses.length > 0
          ? Math.max(...safePasses.map((s) => s.riskScore))
          : undefined;
      const lowestRegretAbove =
        regretsAbove.length > 0
          ? Math.min(...regretsAbove.map((s) => s.riskScore))
          : undefined;

      if (highestSafePass !== undefined && lowestRegretAbove !== undefined) {
        solvedThreshold = clamp((highestSafePass + lowestRegretAbove) / 2, minT, maxT);
      } else if (lowestRegretAbove === undefined) {
        solvedThreshold = clamp(
          Math.max(highestSafePass ?? rec.baseThreshold, maxObservedRisk) + 0.05,
          minT,
          maxT,
        );
      } else {
        solvedThreshold = clamp(lowestRegretAbove - 0.05, minT, maxT);
      }
    } else if (allRegrets.length > 0) {
      const lowestRegret = Math.min(...allRegrets.map((s) => s.riskScore));
      solvedThreshold = clamp(lowestRegret - 0.05, minT, maxT);
    } else {
      solvedThreshold = clamp(
        Math.max(rec.baseThreshold, maxObservedRisk) + 0.05,
        minT,
        maxT,
      );
    }

    const finalThreshold = round4(solvedThreshold);
    const lightSubset = cleanSamples.filter((s) => s.riskScore < finalThreshold);
    const totalRegrets = allRegrets.length;
    const bucketFailures = lightSubset.filter(isRegret).length;

    rec.effectiveThreshold = finalThreshold;
    rec.lightSamples += cleanSamples.length;
    rec.lightFailures += lightSubset.length > 0 ? bucketFailures : totalRegrets;
    rec.ewmaFailureRate = round4(
      lightSubset.length > 0
        ? bucketFailures / lightSubset.length
        : totalRegrets / cleanSamples.length,
    );
    rec.updatedAtMs = params.nowMs ?? Date.now();
    this.store?.upsertCalibrationState(rec);
    return rec;
  }

  reset(profileName?: string): number {
    let removed = 0;
    for (const [key, rec] of this.states.entries()) {
      if (!profileName || rec.profile === profileName) {
        this.states.delete(key);
        removed += 1;
      }
    }
    const storeRemoved = this.store?.resetCalibrationStates(profileName) ?? 0;
    return Math.max(removed, storeRemoved);
  }

  getSnapshot(): CalibrationRecord[] {
    return [...this.states.values()].sort(
      (a, b) => b.updatedAtMs - a.updatedAtMs,
    );
  }
}
