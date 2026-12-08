import type { RouterConfig } from "../config/schema.js";

/**
 * A provider-aware execution lane that runs its queued model items sequentially
 * while independent lanes execute concurrently.
 */
export interface ModelExecutionLane<T> {
  id: string;
  items: Array<{ item: T; perItemConcurrency: number }>;
}

/**
 * Returns true if the given provider is a single-profile ACP provider whose
 * underlying subprocess / worker cannot safely serve concurrent calls without
 * contention or cold-boot `busy` collisions.
 */
export function isSingleProfileAcpProvider(
  config: RouterConfig,
  providerName: string,
): boolean {
  const p = config.providers[providerName];
  if (!p || p.type !== "acp") return false;
  if (p.acpCommand) return (p.acpProfiles?.length ?? 0) <= 1;
  return (p.acpProfiles?.length ?? 0) === 1;
}

/**
 * Returns the maximum safe profile capacity for an ACP provider, or `null` for
 * standard HTTP API providers.
 */
export function getAcpProfileCapacity(
  config: RouterConfig,
  providerName: string,
): number | null {
  const p = config.providers[providerName];
  if (!p || p.type !== "acp") return null;
  const count = p.acpProfiles?.length ?? 0;
  return count > 1 ? count : 1;
}

/**
 * Partitions model entries into execution lanes so distinct providers (and
 * multi-profile ACP pools) run in parallel across tiers while single-profile
 * ACP providers serialize within a dedicated lane and shared HTTP providers
 * split `concurrency` to avoid rate-limit bursts.
 */
export function buildModelExecutionLanes<T>(
  config: RouterConfig,
  entries: readonly T[],
  getProvider: (entry: T) => string,
  opts: { concurrency: number; parallelModels?: boolean },
): ModelExecutionLane<T>[] {
  if (entries.length === 0) return [];
  const baseConc = Math.max(1, Math.min(8, Math.floor(opts.concurrency || 1)));
  const parallel = opts.parallelModels ?? true;

  if (!parallel || entries.length === 1) {
    return [
      {
        id: "serial",
        items: entries.map((item) => {
          const acpCap = getAcpProfileCapacity(config, getProvider(item));
          return {
            item,
            perItemConcurrency:
              acpCap !== null ? Math.min(baseConc, acpCap) : baseConc,
          };
        }),
      },
    ];
  }

  const countByProvider = new Map<string, number>();
  for (const entry of entries) {
    const prov = getProvider(entry);
    countByProvider.set(prov, (countByProvider.get(prov) ?? 0) + 1);
  }

  const lanes: ModelExecutionLane<T>[] = [];
  const singleAcpLanes = new Map<string, ModelExecutionLane<T>>();
  const multiAcpPools = new Map<
    string,
    { lanes: ModelExecutionLane<T>[]; nextIdx: number }
  >();

  entries.forEach((item, idx) => {
    const prov = getProvider(item);
    const acpCap = getAcpProfileCapacity(config, prov);

    if (acpCap === 1) {
      let lane = singleAcpLanes.get(prov);
      if (!lane) {
        lane = { id: `acp:${prov}`, items: [] };
        singleAcpLanes.set(prov, lane);
        lanes.push(lane);
      }
      lane.items.push({ item, perItemConcurrency: 1 });
      return;
    }

    if (acpCap !== null && acpCap > 1) {
      let pool = multiAcpPools.get(prov);
      if (!pool) {
        const provCount = countByProvider.get(prov) ?? 1;
        const laneCount = Math.max(1, Math.min(provCount, acpCap));
        const perItemConcurrency = Math.max(
          1,
          Math.min(baseConc, Math.floor(acpCap / laneCount)),
        );
        const created: ModelExecutionLane<T>[] = [];
        for (let i = 0; i < laneCount; i++) {
          const lane: ModelExecutionLane<T> = {
            id: `acp:${prov}#${i}`,
            items: [],
          };
          created.push(lane);
          lanes.push(lane);
        }
        pool = { lanes: created, nextIdx: 0 };
        multiAcpPools.set(prov, pool);
        const target = pool.lanes[pool.nextIdx % pool.lanes.length];
        pool.nextIdx += 1;
        target.items.push({ item, perItemConcurrency });
        return;
      }
      const laneCount = pool.lanes.length;
      const perItemConcurrency = Math.max(
        1,
        Math.min(baseConc, Math.floor(acpCap / laneCount)),
      );
      const target = pool.lanes[pool.nextIdx % laneCount];
      pool.nextIdx += 1;
      target.items.push({ item, perItemConcurrency });
      return;
    }

    const provCount = countByProvider.get(prov) ?? 1;
    const perItemConcurrency = Math.max(1, Math.floor(baseConc / provCount));
    lanes.push({
      id: `http:${prov}#${idx}`,
      items: [{ item, perItemConcurrency }],
    });
  });

  return lanes;
}
