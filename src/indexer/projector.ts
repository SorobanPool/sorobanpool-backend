import type { DecodedEvent } from './decode.js';
import { activityFromEvent, type BondRow, type PoolRow, type PoolState, type ReadStore, type SignerMismatchReason } from './read-model.js';
import { credentialIdFromEventKey } from '../wallets/smart-wallet.js';
import type { PoolPreviewCache } from '../pools/preview-cache.js';

const COMMIT_EVENTS: ReadonlySet<string> = new Set([
  'group_buy.committed',
  'group_buy.commit_up',
]);

type Handler = (ev: DecodedEvent, s: ReadStore) => Promise<void>;

const asBig = (v: unknown): bigint => BigInt(v as bigint | number | string);
const asNum = (v: unknown): number => Number(v);
const minBig = (a: bigint, b: bigint): bigint => (a < b ? a : b);
const tuple = (v: unknown): unknown[] => v as unknown[];

async function mustPool(s: ReadStore, key: unknown): Promise<PoolRow> {
  const p = await s.pool(asBig(key));
  if (!p) throw new Error(`event for unknown pool ${String(key)}`);
  return p;
}

const setState = (state: PoolState, patch?: (p: PoolRow, ev: DecodedEvent) => Partial<PoolRow>): Handler => async (ev, s) => {
  const p = await mustPool(s, ev.key);
  await s.savePool({ ...p, state, ...patch?.(p, ev) });
};

export const HANDLERS: Record<string, Handler> = {
  'group_buy.pool_new': async (ev, s) => {
    const [organizer, supplier, offerHash, hubHash] = tuple(ev.data);
    const hex = (b: unknown) => Buffer.from(b as Uint8Array).toString('hex');
    await s.savePool({
      id: asBig(ev.key), organizer: String(organizer), supplier: String(supplier),
      offerHash: hex(offerHash), hubHash: hex(hubHash), state: 'Open', totalUnits: 0,
      receivedUnits: null, currentTierIdx: 0, finalUnitPrice: 0n, escrowBalance: 0n, frozenAmount: 0n,
      advancePaid: 0n, filledAt: null, acceptedAt: null, dispatchedAt: null, deliveredAt: null, settledAt: null, closedAt: null,
      pickedUnits: 0, supplierNet: 0n, platformFee: 0n, organizerFee: 0n, endedAt: null, allocationPending: false, refundsPushed: false, lastEventLedger: ev.ledger,
    });
  },
  'group_buy.committed': commit,
  'group_buy.commit_up': commit,
  'group_buy.withdrawn': async (ev, s) => {
    const [member, refund] = tuple(ev.data);
    const p = await mustPool(s, ev.key);
    const c = await s.commitment(p.id, String(member));
    if (!c) throw new Error('withdrawal for unknown commitment');
    await s.savePool({ ...p, totalUnits: p.totalUnits - c.units, escrowBalance: p.escrowBalance - asBig(refund) });
    await s.saveCommitment({ ...c, units: 0, paid: 0n });
  },
  'group_buy.tier_up': async (ev, s) => {
    const p = await mustPool(s, ev.key);
    await s.savePool({ ...p, currentTierIdx: asNum(tuple(ev.data)[0]) });
  },
  'group_buy.filled': async (ev, s) => {
    const [total, price] = tuple(ev.data);
    const p = await mustPool(s, ev.key);
    await s.savePool({ ...p, state: 'Filled', totalUnits: asNum(total), finalUnitPrice: asBig(price), filledAt: ev.closedAt });
  },
  'group_buy.expired': setState('Expired', (_, ev) => ({ endedAt: ev.closedAt, closedAt: ev.closedAt })),
  'group_buy.cancelled': setState('Cancelled', (_, ev) => ({ endedAt: ev.closedAt, closedAt: ev.closedAt })),
  'group_buy.accepted': setState('Accepted', (_, ev) => ({ acceptedAt: ev.closedAt })),
  'group_buy.rejected': setState('Failed', (_, ev) => ({ endedAt: ev.closedAt, closedAt: ev.closedAt })),
  'group_buy.failed': setState('Failed', (_, ev) => ({ endedAt: ev.closedAt, closedAt: ev.closedAt })),
  'group_buy.dispatch': setState('Dispatched', (_, ev) => ({ dispatchedAt: ev.closedAt })),
  'group_buy.advance': async (ev, s) => {
    const p = await mustPool(s, ev.key);
    const a = asBig(ev.data);
    await s.savePool({ ...p, advancePaid: a, escrowBalance: p.escrowBalance - a });
  },
  'group_buy.delivered': async (ev, s) => {
    const p = await mustPool(s, ev.key);
    const received = asNum(tuple(ev.data)[0]);
    await s.savePool({
      ...p, state: 'Delivered', receivedUnits: received, deliveredAt: ev.closedAt,
      allocationPending: received < p.totalUnits,
    });
  },
  'group_buy.shortfall': async () => {}, // implied by delivered.receivedUnits < totalUnits
  'group_buy.alloc_ok': async (ev, s) => {
    const p = await mustPool(s, ev.key);
    await s.savePool({ ...p, allocationPending: false });
  },
  'group_buy.pickup': async (ev, s) => {
    const p = await mustPool(s, ev.key);
    const c = await s.commitment(p.id, String(ev.data));
    if (c && !c.pickedUp) {
      await s.saveCommitment({ ...c, pickedUp: true });
      await s.savePool({ ...p, pickedUnits: p.pickedUnits + c.units });
    }
  },
  'group_buy.settled': async (ev, s) => {
    const [supplierNet, platform, organizer] = tuple(ev.data).map(asBig) as [bigint, bigint, bigint];
    const p = await mustPool(s, ev.key);
    await s.savePool({
      ...p, state: 'Settled', escrowBalance: p.escrowBalance - supplierNet - platform - organizer,
      supplierNet: p.supplierNet + supplierNet, platformFee: p.platformFee + platform, organizerFee: p.organizerFee + organizer, endedAt: ev.closedAt, settledAt: ev.closedAt, closedAt: ev.closedAt,
    });
  },
  'group_buy.refund': async (ev, s) => {
    const [member, amount] = tuple(ev.data);
    const p = await mustPool(s, ev.key);
    const c = await s.commitment(p.id, String(member));
    if (c) await s.saveCommitment({ ...c, refundClaimed: c.refundClaimed + asBig(amount) });
    await s.savePool({ ...p, escrowBalance: p.escrowBalance - asBig(amount) });
  },
  'disputes.d_open': async (ev, s) => {
    const [poolId, opener, amount] = tuple(ev.data);
    await s.saveDispute({
      id: asBig(ev.key), poolId: asBig(poolId), opener: String(opener), claimedAmount: asBig(amount),
      openedAt: ev.closedAt, state: 'OPEN', evidenceCount: 0, closedAt: null,
    });
    const p = await mustPool(s, poolId);
    await s.savePool({ ...p, frozenAmount: p.frozenAmount + asBig(amount) });
  },
  'disputes.d_evid': async (ev, s) => {
    const d = await s.dispute(asBig(ev.key));
    if (!d) throw new Error('evidence for unknown dispute');
    await s.saveDispute({ ...d, evidenceCount: d.evidenceCount + 1 });
  },
  'disputes.d_resolve': async (ev, s) => {
    const [arbiter, hash] = tuple(ev.data);
    const d = await s.dispute(asBig(ev.key));
    if (!d) throw new Error('resolution for unknown dispute');
    await s.saveDispute({ ...d, state: 'RESOLVED', closedAt: ev.closedAt, arbiter: String(arbiter), reasoningHash: Buffer.from(hash as Uint8Array).toString('hex') });
    await releaseFrozen(s, d.poolId, d.claimedAmount);
  },
  'disputes.d_timeout': async (ev, s) => {
    const d = await s.dispute(asBig(ev.key));
    if (!d) throw new Error('timeout for unknown dispute');
    await s.saveDispute({ ...d, state: 'TIMED_OUT', closedAt: ev.closedAt });
    await releaseFrozen(s, d.poolId, d.claimedAmount);
  },
  'bond.deposit': async (ev, s) => {
    const b = await bondOf(s, String(ev.key));
    await s.saveBond({ ...b, total: b.total + asBig(ev.data), lastEventLedger: ev.ledger });
  },
  'bond.withdraw': async (ev, s) => {
    const b = await bondOf(s, String(ev.key));
    const total = b.total - asBig(ev.data);
    await s.saveBond({ ...b, total, reserved: minBig(b.reserved, total), lastEventLedger: ev.ledger });
  },
  'bond.slashed': async (ev, s) => {
    const b = await bondOf(s, String(ev.key));
    const amounts = Array.isArray(ev.data) ? ev.data : [ev.data];
    const requested = asBig(amounts[0]);
    // Contracts may emit (requested, actual); a single amount means the bond covered all of it, up to its balance.
    const actual = amounts.length > 1 ? asBig(amounts[1]) : (requested > b.total ? b.total : requested);
    const total = b.total - actual;
    await s.saveBond({
      ...b, total, reserved: minBig(b.reserved, total),
      slashRequested: b.slashRequested + requested, slashActual: b.slashActual + actual, lastEventLedger: ev.ledger,
    });
  },
  'wallet.key_add': (ev, s) => projectSignerChange(ev, s, true),
  'wallet.key_rm': (ev, s) => projectSignerChange(ev, s, false),
  'rep.rep_upd': async (ev, s) => {
    const [role, , tier] = tuple(ev.data);
    const subject = String(ev.key);
    const r = repRole(role);
    const current = await s.reputationTier(subject, r);
    // Idempotent and order-safe (#262): an event from an older ledger (a replay or backfill) never rolls the tier back.
    if (current && current.lastEventLedger > ev.ledger) return;
    await s.saveReputationTier({ subject, role: r, tier: asNum(tier), lastEventLedger: ev.ledger, updatedAt: ev.closedAt });
  },
};

/** Events that are recorded in ChainEvent but intentionally do not change a read model. */
export const IGNORED_EVENTS: ReadonlySet<string> = new Set([
  'config.params', 'config.paused', 'config.unpaused', 'config.upgraded',
  'registry.user_reg', 'registry.user_att', 'registry.user_rev', 'registry.user_sus', 'registry.user_uns',
]);

/**
 * Registry roles reach events either as a symbol (`trader`) or as a unit enum variant (`["Trader"]`). Stored rows use
 * the registry spelling (`Trader`), which is what commit caps and supplier profile reads look up.
 */
export function repRole(v: unknown): string {
  const raw = String(Array.isArray(v) ? v[0] : v);
  return raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase();
}

async function commit(ev: DecodedEvent, s: ReadStore): Promise<void> {
  const [member, units, amount] = tuple(ev.data);
  const p = await mustPool(s, ev.key);
  const m = String(member);
  const c = (await s.commitment(p.id, m)) ?? { poolId: p.id, member: m, units: 0, paid: 0n, refundClaimed: 0n, pickedUp: false };
  await s.saveCommitment({ ...c, units: c.units + asNum(units), paid: c.paid + asBig(amount) });
  await s.savePool({ ...p, totalUnits: p.totalUnits + asNum(units), escrowBalance: p.escrowBalance + asBig(amount) });
}

async function releaseFrozen(s: ReadStore, poolId: bigint, amount: bigint): Promise<void> {
  const p = await s.pool(poolId);
  if (p) await s.savePool({ ...p, frozenAmount: p.frozenAmount - amount });
}

async function bondOf(s: ReadStore, supplier: string): Promise<BondRow> {
  return (await s.bond(supplier)) ?? { supplier, total: 0n, reserved: 0n, slashRequested: 0n, slashActual: 0n, lastEventLedger: 0 };
}

export class Projector {
  constructor(
    private readonly store: ReadStore,
    private readonly previewCache?: PoolPreviewCache,
  ) {}

  /** Applies one event idempotently and atomically: a failing handler leaves no trace (not even the processed mark). */
  async apply(ev: DecodedEvent): Promise<boolean> {
    const name = `${ev.contract}.${ev.event}`;
    const handler = HANDLERS[name];
    if (!handler) {
      if (IGNORED_EVENTS.has(name)) return false;
      throw new Error(`no projector handler for ${name}`);
    }
    const applied = await this.store.atomically(async (s) => {
      if (await s.markProcessed(ev.id, { ledger: ev.ledger, contract: ev.contract, topic: ev.event })) return false;
      await handler(ev, s);
      const p = ev.contract === 'group_buy' ? await s.pool(BigInt(ev.key as bigint)) : undefined;
      if (p) {
        await s.savePool({ ...p, lastEventLedger: Math.max(p.lastEventLedger, ev.ledger) });
        const activity = activityFromEvent(ev);
        if (activity) await s.saveActivity({ ...activity, poolId: p.id });
      }
      return true;
    });
    if (applied && this.previewCache && COMMIT_EVENTS.has(name)) {
      this.previewCache.evictPool(BigInt(ev.key as bigint));
    }
    return applied;
  }
}

/** Every event name the decoder can process: projected by a handler or deliberately ignored (#261). */
export const KNOWN_EVENTS: ReadonlySet<string> = new Set([...Object.keys(HANDLERS), ...IGNORED_EVENTS]);
