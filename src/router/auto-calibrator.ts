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

export function estimateModelStrength(
  config: RouterConfig,
  cand?: CandidateRef,
): { strength: number; known: boolean } {
  if (!cand) return { strength: 0.5, known: false };
  const effortMult = effortFactor(cand.thinkingLevel);
  const outputPer1M =
    config.providers[cand.provider]?.models?.[cand.model]?.outputPer1M;

  let base = 0.6;
  let known = false;

  if (typeof outputPer1M === "number" && outputPer1M > 0) {
    base = clamp(0.15 + 0.55 * Math.log10(outputPer1M + 1), 0.15, 1.0);
    known = true;
  } else if (/(?:\bflash-lite\b|\bnano\b|(?<!o4-)\bmini\b|\b8b\b)/i.test(cand.model)) {
    base = 0.35;
    known = true;
  } else if (/\b(?:flash|haiku|small)\b/i.test(cand.model)) {
    base = 0.5;
    known = true;
  } else if (
    /(?:\bsonn?et\b|\bpro\b|\bhydrogen\b|\bcarbon\b|\bargon\b|\bgpt-4\.1\b|\bo4-mini\b)/i.test(cand.model)
  ) {
    base = 0.85;
    known = true;
  } else if (/\b(?:opus|neon)\b/i.test(cand.model)) {
    base = 1.0;
    known = true;
  }

  return { strength: base * effortMult, known };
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

  const lightEst = estimateModelStrength(config, lightCand);
  const smartEst = estimateModelStrength(config, smartCand);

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
  } else if (lightEst.known && smartEst.known) {
    estimatedRatio = Math.min(
      1,
      lightEst.strength / Math.max(0.05, smartEst.strength),
    );
  }

  const excess = Math.max(0, Math.min(1, (estimatedRatio - 0.55) / 0.45));
  const rawPrior = opts?.disableUpwardColdStart
    ? baseThreshold
    : baseThreshold +
      excess * 0.58 * Math.max(0, maxThreshold - baseThreshold);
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
        Math.max(0.08, profile.autoCalibrateMinThreshold * 0.6),
      );
      const maxThreshold = round4(
        Math.max(minThreshold, Math.max(0.2, highThreshold - 0.06)),
      );
      const baseThreshold = round4(
        clamp(
          Math.max(0.12, profile.highRiskThreshold * 0.55),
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
    const alpha = 0.08 * w;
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
    } else if (
      rec.ewmaFailureRate < rec.targetFailureRate * 1.25 &&
      (params.riskScore === undefined ||
        params.riskScore >= rec.effectiveThreshold - 0.25)
    ) {
      const headroom = Math.max(
        0.1,
        1 - rec.ewmaFailureRate / Math.max(0.005, rec.targetFailureRate * 1.25),
      );
      const bump = Math.min(0.02, w * 0.018 * headroom);
      rec.effectiveThreshold = round4(
        clamp(rec.effectiveThreshold + bump, minT, maxT),
      );
    }

    rec.updatedAtMs = params.nowMs ?? Date.now();
    this.store?.upsertCalibrationState(rec);
    return rec;
  }

  getSnapshot(): CalibrationRecord[] {
    return [...this.states.values()].sort(
      (a, b) => b.updatedAtMs - a.updatedAtMs,
    );
  }
}
