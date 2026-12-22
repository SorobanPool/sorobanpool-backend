/** Risk numbers for the admin console (brief 8.4) and the alert thresholds (brief 12.3). Pure: tested without a database. */
export const FAILURE_RATE_ALERT = 0.05; // failure rate over 7 days
export const DISPUTE_RATE_ALERT = 0.08; // dispute rate over 7 days
export const PAIR_MIN_POOLS = 3; // a pair needs at least this many pools to be worth flagging
export const PAIR_SHARE_ALERT = 0.6; // share of one organizer's pools that go to a single supplier

/**
 * Address reuse thresholds (#301).
 * ADDRESS_REUSE_MIN_POOLS: a pairing must appear in at least this many pools to be worth flagging.
 * ADDRESS_REUSE_SHARE_ALERT: fraction of one address's pools that share a counterpart address.
 */
export const ADDRESS_REUSE_MIN_POOLS = 3;
export const ADDRESS_REUSE_SHARE_ALERT = 0.6;

export interface PoolFact {
  id: string;
  state: string;
  supplier: string;
  organizer: string;
  category?: string;
  nigerianState?: string;
  /** What the pool holds in escrow now (stroops). */
  escrow: bigint;
  /** Value delivered: received units x final price (stroops); 0 until delivered. */
  gross: bigint;
  /** Total pool value in stroops, used for organizer-supplier concentration. */
  volume?: bigint;
  /** When we first saw it, and when it ended (settled/failed/expired/cancelled), if it has. */
  indexedAt: Date;
  endedAt: Date | null;
  deliveredAt?: Date | null;
  closedAt?: Date | null;
  acceptedAt?: Date | null;
  dispatchedAt?: Date | null;
  settledAt?: Date | null;
}

export interface DisputeFact {
  poolId: string;
  supplier: string;
  openedAt: Date;
}

export interface Flag {
  kind: 'FAILURE_RATE' | 'DISPUTE_RATE' | 'PAIR_CONCENTRATION' | 'ADDRESS_REUSE';
  message: string;
  subject?: string;
}

/**
 * Input for the address-reuse detector (#301). Each entry represents one pool's on-chain addresses.
 * Using raw addresses (not userId) mirrors how wash trading would appear on-chain.
 */
export interface AddressReuseFact {
  poolId: string;
  organizerAddress: string;
  memberAddress: string;
}

/**
 * A tight organizer+member pairing that appears across many pools.
 * - `pools`: number of pools this pair appears in together.
 * - `shareOfOrganizer`: fraction of all pools the organizer participated in that contain this member.
 * - `shareOfMember`: fraction of all pools the member participated in that contain this organizer.
 */
export interface AddressReusePairing {
  organizerAddress: string;
  memberAddress: string;
  pools: number;
  shareOfOrganizer: number;
  shareOfMember: number;
}

export interface RiskOverview {
  gmv: bigint;
  escrowHeld: bigint;
  poolsByState: Record<string, number>;
  failureRate7d: number;
  dispute7d: { disputes: number; deliveredPools: number; rate: number };
  bySupplier: { supplier: string; pools: number; disputes: number; disputeRate: number }[];
  pairs: { organizer: string; supplier: string; pools: number; shareOfOrganizer: number; volume: bigint }[];
  flags: Flag[];
  /** Rapid organizer+member address pairings that meet the reuse threshold (#301). */
  addressReusePairings: AddressReusePairing[];
}

export type RiskSlice = 'supplier' | 'category' | 'state';

export interface RiskRates {
  slice: RiskSlice;
  values: {
    value: string;
    failedPools7d: number;
    completedPools7d: number;
    failureRate7d: number;
    disputedPools7d: number;
    deliveredPools7d: number;
    disputeRate7d: number;
    failedPools30d: number;
    completedPools30d: number;
    failureRate30d: number;
    disputedPools30d: number;
    deliveredPools30d: number;
    disputeRate30d: number;
  }[];
}

const FAILED = new Set(['Failed', 'Expired', 'Cancelled']);
const DELIVERED = new Set(['Delivered', 'Settled']);
const DAY = 86_400_000;
const ratio = (a: number, b: number): number => (b === 0 ? 0 : a / b);

/**
 * Individual components that make up the supplier risk score (#300).
 * Each component is independently meaningful; the final score is their weighted combination.
 *
 * Formula:
 *   score = 0.5 × disputeRate7d + 0.5 × failureRate7d
 *
 * Both inputs are fractions in [0, 1]. The resulting score is in [0, 1].
 * Components are ordered deterministically (supplier ascending) so the admin table is stable.
 */
export interface RiskScoreComponents {
  supplier: string;
  /** Fraction of delivered pools that attracted a dispute in the last 7 days (disputes ÷ delivered). */
  disputeRate7d: number;
  /** Fraction of completed pools (settled + failed) that ended in failure in the last 7 days. */
  failureRate7d: number;
  /** Number of delivered pools the supplier had in the last 7 days (denominator for disputeRate7d). */
  deliveredPools7d: number;
  /** Number of completed pools the supplier had in the last 7 days (denominator for failureRate7d). */
  completedPools7d: number;
  /** Composite score: 0.5 × disputeRate7d + 0.5 × failureRate7d. */
  score: number;
}

/**
 * Returns per-supplier risk score components over the last 7 days (#300).
 * Results are sorted by supplier address so the admin table order is stable across renders.
 */
export function riskScoreComponents(pools: readonly PoolFact[], disputes: readonly DisputeFact[], now: Date): RiskScoreComponents[] {
  const since = now.getTime() - 7 * DAY;

  const perSupplier = new Map<string, { delivered: number; failed: number; completed: number; disputed: number }>();
  const disputesByPool = new Map<string, DisputeFact[]>();
  for (const d of disputes) {
    const list = disputesByPool.get(d.poolId) ?? [];
    list.push(d);
    disputesByPool.set(d.poolId, list);
  }

  for (const pool of pools) {
    const entry = perSupplier.get(pool.supplier) ?? { delivered: 0, failed: 0, completed: 0, disputed: 0 };
    const closedAt = pool.closedAt ?? pool.endedAt;
    const endedInWindow = closedAt !== null && closedAt.getTime() >= since;
    const deliveredAt = pool.deliveredAt ?? (DELIVERED.has(pool.state) ? (pool.settledAt ?? closedAt ?? pool.indexedAt) : null);
    const deliveredInWindow = deliveredAt !== null && deliveredAt.getTime() >= since;
    const isFailed = FAILED.has(pool.state);
    const isCompleted = isFailed || pool.state === 'Settled';
    const isDelivered = DELIVERED.has(pool.state);
    const hasDispute = (disputesByPool.get(pool.id) ?? []).some((d) => d.openedAt.getTime() >= since);

    if (endedInWindow && isCompleted) entry.completed++;
    if (endedInWindow && isFailed) entry.failed++;
    if (deliveredInWindow && isDelivered) entry.delivered++;
    if (deliveredInWindow && isDelivered && hasDispute) entry.disputed++;
    perSupplier.set(pool.supplier, entry);
  }

  return [...perSupplier.entries()]
    .map(([supplier, v]) => {
      const disputeRate7d = ratio(v.disputed, v.delivered);
      const failureRate7d = ratio(v.failed, v.completed);
      return {
        supplier,
        disputeRate7d,
        failureRate7d,
        deliveredPools7d: v.delivered,
        completedPools7d: v.completed,
        score: 0.5 * disputeRate7d + 0.5 * failureRate7d,
      };
    })
    .sort((a, b) => a.supplier.localeCompare(b.supplier));
}

/**
 * Detects rapid organizer and member address reuse across pools (#301).
 * Returns all pairings that appear in at least `minimumPools` pools and where
 * the pair's share of either the organizer's or the member's total pools meets `threshold`.
 * Results are ordered by pool count descending, then by organizer and member addresses ascending.
 */
export function detectAddressReuse(
  facts: readonly AddressReuseFact[],
  threshold = ADDRESS_REUSE_SHARE_ALERT,
  minimumPools = ADDRESS_REUSE_MIN_POOLS,
): AddressReusePairing[] {
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) throw new RangeError('threshold must be between 0 and 1');

  const perOrganizer = new Map<string, number>();
  const perMember = new Map<string, number>();
  const pairCounts = new Map<string, { organizerAddress: string; memberAddress: string; pools: number }>();

  for (const f of facts) {
    perOrganizer.set(f.organizerAddress, (perOrganizer.get(f.organizerAddress) ?? 0) + 1);
    perMember.set(f.memberAddress, (perMember.get(f.memberAddress) ?? 0) + 1);
    const key = `${f.organizerAddress}\x00${f.memberAddress}`;
    const pair = pairCounts.get(key) ?? { organizerAddress: f.organizerAddress, memberAddress: f.memberAddress, pools: 0 };
    pair.pools++;
    pairCounts.set(key, pair);
  }

  return [...pairCounts.values()]
    .map((pair) => ({
      ...pair,
      shareOfOrganizer: ratio(pair.pools, perOrganizer.get(pair.organizerAddress) ?? 0),
      shareOfMember: ratio(pair.pools, perMember.get(pair.memberAddress) ?? 0),
    }))
    .filter((pair) => pair.pools >= minimumPools && (pair.shareOfOrganizer >= threshold || pair.shareOfMember >= threshold))
    .sort((a, b) => b.pools - a.pools || a.organizerAddress.localeCompare(b.organizerAddress) || a.memberAddress.localeCompare(b.memberAddress));
}


function sliceValue(pool: PoolFact, slice: RiskSlice): string {
  if (slice === 'supplier') return pool.supplier;
  if (slice === 'category') return pool.category ?? 'Uncategorized';
  return pool.nigerianState ?? 'Unknown';
}

/** Failure and dispute rates for each requested slice over matching 7- and 30-day windows. */
export function riskRates(pools: readonly PoolFact[], disputes: readonly DisputeFact[], now: Date, slice: RiskSlice): RiskRates {
  const grouped = new Map<string, {
    failedPools7d: number; completedPools7d: number; disputedPools7d: number; deliveredPools7d: number;
    failedPools30d: number; completedPools30d: number; disputedPools30d: number; deliveredPools30d: number;
  }>();
  const disputesByPool = new Map<string, DisputeFact[]>();
  for (const dispute of disputes) {
    const poolDisputes = disputesByPool.get(dispute.poolId) ?? [];
    poolDisputes.push(dispute);
    disputesByPool.set(dispute.poolId, poolDisputes);
  }

  for (const pool of pools) {
    const value = sliceValue(pool, slice);
    const totals = grouped.get(value) ?? {
      failedPools7d: 0, completedPools7d: 0, disputedPools7d: 0, deliveredPools7d: 0,
      failedPools30d: 0, completedPools30d: 0, disputedPools30d: 0, deliveredPools30d: 0,
    };
    for (const days of [7, 30] as const) {
      const since = now.getTime() - days * DAY;
      const closedAt = pool.closedAt ?? pool.endedAt;
      const endedInWindow = closedAt !== null && closedAt.getTime() >= since;
      const deliveredAt = pool.deliveredAt ?? (DELIVERED.has(pool.state) ? (pool.settledAt ?? closedAt ?? pool.indexedAt) : null);
      const deliveredInWindow = deliveredAt !== null && deliveredAt.getTime() >= since;
      const isFailed = FAILED.has(pool.state);
      const isCompleted = isFailed || pool.state === 'Settled';
      const isDelivered = DELIVERED.has(pool.state);
      const disputesInWindow = (disputesByPool.get(pool.id) ?? []).some((d) => d.openedAt.getTime() >= since);
      if (days === 7) {
        if (endedInWindow && isCompleted) totals.completedPools7d++;
        if (endedInWindow && isFailed) totals.failedPools7d++;
        if (deliveredInWindow && isDelivered) totals.deliveredPools7d++;
        if (deliveredInWindow && isDelivered && disputesInWindow) totals.disputedPools7d++;
      } else {
        if (endedInWindow && isCompleted) totals.completedPools30d++;
        if (endedInWindow && isFailed) totals.failedPools30d++;
        if (deliveredInWindow && isDelivered) totals.deliveredPools30d++;
        if (deliveredInWindow && isDelivered && disputesInWindow) totals.disputedPools30d++;
      }
    }
    grouped.set(value, totals);
  }

  return {
    slice,
    values: [...grouped.entries()].map(([value, n]) => ({
      value,
      ...n,
      failureRate7d: ratio(n.failedPools7d, n.completedPools7d),
      disputeRate7d: ratio(n.disputedPools7d, n.deliveredPools7d),
      failureRate30d: ratio(n.failedPools30d, n.completedPools30d),
      disputeRate30d: ratio(n.disputedPools30d, n.deliveredPools30d),
    })).sort((a, b) => a.value.localeCompare(b.value)),
  };
}

function organizerSupplierPairs(pools: readonly PoolFact[]) {
  const perOrganizer = new Map<string, number>();
  const grouped = new Map<string, { organizer: string; supplier: string; pools: number; volume: bigint }>();
  for (const pool of pools) {
    perOrganizer.set(pool.organizer, (perOrganizer.get(pool.organizer) ?? 0) + 1);
    const key = `${pool.organizer}|${pool.supplier}`;
    const pair = grouped.get(key) ?? { organizer: pool.organizer, supplier: pool.supplier, pools: 0, volume: 0n };
    pair.pools++;
    pair.volume += pool.volume ?? pool.gross;
    grouped.set(key, pair);
  }
  return [...grouped.values()]
    .map((pair) => ({ ...pair, shareOfOrganizer: ratio(pair.pools, perOrganizer.get(pair.organizer) ?? 0) }))
    .sort((a, b) => b.pools - a.pools || a.organizer.localeCompare(b.organizer) || a.supplier.localeCompare(b.supplier));
}

/** Returns organizer-supplier pairs that meet the configurable share threshold and minimum evidence count. */
export function pairConcentration(
  pools: readonly PoolFact[],
  threshold = PAIR_SHARE_ALERT,
  minimumPools = PAIR_MIN_POOLS,
) {
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) throw new RangeError('threshold must be between 0 and 1');
  return organizerSupplierPairs(pools).filter((pair) => pair.pools >= minimumPools && pair.shareOfOrganizer >= threshold);
}

export function riskOverview(pools: readonly PoolFact[], disputes: readonly DisputeFact[], now: Date, pairShareThreshold = PAIR_SHARE_ALERT): RiskOverview {
  const since = now.getTime() - 7 * DAY;
  const poolsByState: Record<string, number> = {};
  for (const p of pools) poolsByState[p.state] = (poolsByState[p.state] ?? 0) + 1;

  const ended7d = pools.filter((p) => {
    const closed = p.closedAt ?? p.endedAt;
    return closed && closed.getTime() >= since && (FAILED.has(p.state) || p.state === 'Settled');
  });
  const failed7d = ended7d.filter((p) => FAILED.has(p.state)).length;
  const failureRate7d = ratio(failed7d, ended7d.length);

  const delivered = pools.filter((p) => DELIVERED.has(p.state));
  const disputes7d = disputes.filter((d) => d.openedAt.getTime() >= since);
  const dispute7d = { disputes: disputes7d.length, deliveredPools: delivered.length, rate: ratio(disputes7d.length, delivered.length) };

  const sup = new Map<string, { pools: number; disputes: number }>();
  for (const p of delivered) sup.set(p.supplier, { pools: (sup.get(p.supplier)?.pools ?? 0) + 1, disputes: sup.get(p.supplier)?.disputes ?? 0 });
  for (const d of disputes) {
    const e = sup.get(d.supplier);
    if (e) e.disputes++;
  }
  const bySupplier = [...sup.entries()].map(([supplier, v]) => ({ supplier, ...v, disputeRate: ratio(v.disputes, v.pools) })).sort((a, b) => b.disputeRate - a.disputeRate || b.pools - a.pools);

  const pairs = organizerSupplierPairs(pools);

  // Build address-reuse facts from pool organizer+supplier addresses for wash-trading detection (#301).
  const reuseFacts: AddressReuseFact[] = pools.map((p) => ({ poolId: p.id, organizerAddress: p.organizer, memberAddress: p.supplier }));
  const addressReusePairings = detectAddressReuse(reuseFacts, ADDRESS_REUSE_SHARE_ALERT, ADDRESS_REUSE_MIN_POOLS);

  const flags: Flag[] = [];
  if (ended7d.length > 0 && failureRate7d > FAILURE_RATE_ALERT) flags.push({ kind: 'FAILURE_RATE', message: `Pool failure rate is ${(failureRate7d * 100).toFixed(1)}% over 7 days (limit ${FAILURE_RATE_ALERT * 100}%)` });
  if (delivered.length > 0 && dispute7d.rate > DISPUTE_RATE_ALERT) flags.push({ kind: 'DISPUTE_RATE', message: `Dispute rate is ${(dispute7d.rate * 100).toFixed(1)}% over 7 days (limit ${DISPUTE_RATE_ALERT * 100}%)` });
  for (const x of pairs) {
    if (x.pools >= PAIR_MIN_POOLS && x.shareOfOrganizer >= pairShareThreshold) flags.push({
      kind: 'PAIR_CONCENTRATION', subject: `${x.organizer}|${x.supplier}`,
      message: `${x.pools} pools (${Math.round(x.shareOfOrganizer * 100)}% of this organizer's) go to one supplier: review for collusion`,
    });
  }
  for (const r of addressReusePairings) {
    flags.push({
      kind: 'ADDRESS_REUSE', subject: `${r.organizerAddress}|${r.memberAddress}`,
      message: `Address pair appears in ${r.pools} pool(s): organizer share ${Math.round(r.shareOfOrganizer * 100)}%, member share ${Math.round(r.shareOfMember * 100)}%`,
    });
  }

  return {
    gmv: pools.reduce((s, p) => s + p.gross, 0n),
    escrowHeld: pools.reduce((s, p) => s + p.escrow, 0n),
    poolsByState, failureRate7d, dispute7d, bySupplier, pairs, flags, addressReusePairings,
  };
}
