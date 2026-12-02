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

export function resolveProfileModelPair(config: RouterConfig): {
  lightCand?: CandidateRef;
  smartCand?: CandidateRef;
  lightKey: string;
  smartKey: string;
} {
  const lightCand = config.tiers.standard[0] ?? config.tiers.trivial[0];
  const smartCand = config.tiers.complex[0] ?? config.tiers.frontier[0];
  return {
    lightCand,
    smartCand,
    lightKey: formatCandidateKey(lightCand),
    smartKey: formatCandidateKey(smartCand),
  };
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
  } else if (/(?:flash-lite|nano|mini|8b)/i.test(cand.model)) {
    base = 0.35;
    known = true;
  } else if (/(?:flash|haiku|small)/i.test(cand.model)) {
    base = 0.5;
    known = true;
  } else if (
    /(?:sonnet|pro|hydrogen|carbon|argon|gpt-4\.1\b|o4-mini)/i.test(cand.model)
  ) {
    base = 0.85;
    known = true;
  } else if (/(?:opus|neon)/i.test(cand.model)) {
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
): { priorThreshold: number; targetFailureRate: number; estimatedRatio: number } {
  const targetFailureRate =
    profile.autoCalibrateTargetFailureRate ??
    (profile.highRiskThreshold <= 0.35
      ? 0.04
      : profile.highRiskThreshold <= 0.55
        ? 0.07
        : 0.1);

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
  const rawPrior =
    profile.highRiskThreshold +
    excess * 0.58 * Math.max(0, profile.autoCalibrateMaxThreshold - profile.highRiskThreshold);
  const priorThreshold = clamp(
    rawPrior,
    profile.autoCalibrateMinThreshold,
    profile.autoCalibrateMaxThreshold,
  );

  return {
    priorThreshold: round4(priorThreshold),
    targetFailureRate,
    estimatedRatio: Number(estimatedRatio.toFixed(3)),
  };
}

/**
 * Per-(profile, lightModel, smartModel) risk threshold calibrator combining a capability-gap
 * cold-start prior with asymmetric online updates from light-tier escalations and clean turns.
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

  private resolvePair(overridePair?: {
    lightCand?: CandidateRef;
    smartCand?: CandidateRef;
  }) {
    if (overridePair) {
      return {
        lightCand: overridePair.lightCand,
        smartCand: overridePair.smartCand,
        lightKey: formatCandidateKey(overridePair.lightCand),
        smartKey: formatCandidateKey(overridePair.smartCand),
      };
    }
    return resolveProfileModelPair(this.config);
  }

  getEffectiveThresholds(
    profileName: string,
    profile: ProfileConfig,
    overridePair?: { lightCand?: CandidateRef; smartCand?: CandidateRef },
  ): {
    highRiskThreshold: number;
    frontierRiskThreshold: number;
    state: CalibrationRecord;
  } {
    const pair = this.resolvePair(overridePair);
    const pairKey = `${profileName}::${pair.lightKey}=>${pair.smartKey}`;

    if (!profile.autoCalibrate) {
      const staticRecord: CalibrationRecord = {
        pairKey,
        profile: profileName,
        lightKey: pair.lightKey,
        smartKey: pair.smartKey,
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
        highRiskThreshold: profile.highRiskThreshold,
        frontierRiskThreshold: profile.frontierRiskThreshold,
        state: staticRecord,
      };
    }

    let rec = this.states.get(pairKey);
    if (!rec) {
      const { priorThreshold, targetFailureRate } = computeColdStartPrior(
        this.config,
        profile,
        pair.lightCand,
        pair.smartCand,
      );
      rec = {
        pairKey,
        profile: profileName,
        lightKey: pair.lightKey,
        smartKey: pair.smartKey,
        baseThreshold: profile.highRiskThreshold,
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

    const effectiveFrontier = round4(
      Math.max(
        profile.frontierRiskThreshold,
        Math.min(0.95, rec.effectiveThreshold + 0.15),
      ),
    );
    return {
      highRiskThreshold: rec.effectiveThreshold,
      frontierRiskThreshold: effectiveFrontier,
      state: rec,
    };
  }

  recordLightOutcome(params: {
    profileName: string;
    profile: ProfileConfig;
    riskScore?: number;
    failed: boolean;
    weight?: number;
    nowMs?: number;
    overridePair?: { lightCand?: CandidateRef; smartCand?: CandidateRef };
  }): CalibrationRecord | null {
    if (!params.profile.autoCalibrate) return null;

    const { state: rec } = this.getEffectiveThresholds(
      params.profileName,
      params.profile,
      params.overridePair,
    );

    const w = clamp(params.weight ?? 1, 0.1, 1);
    const alpha = 0.08 * w;
    rec.lightSamples += 1;
    if (params.failed) {
      rec.lightFailures += 1;
    }
    rec.ewmaFailureRate = round4(
      (1 - alpha) * rec.ewmaFailureRate + alpha * (params.failed ? 1 : 0),
    );

    const minT = params.profile.autoCalibrateMinThreshold;
    const maxT = params.profile.autoCalibrateMaxThreshold;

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
