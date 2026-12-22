import { describe, expect, it } from 'vitest';
import { xdr } from '@stellar/stellar-sdk';
import { decodeEventSafe, type RawEvent } from './decode.js';
import { Indexer, type CursorStore, type EventSink, type RpcPort } from './indexer.service.js';
import { Projector } from './projector.js';
import type { ActivityRow, BondRow, CommitmentRow, DisputeRow, PoolRow, ReadStore, ReputationTierRow, WalletSignerRow } from './read-model.js';
import { riskOverview } from '../risk/metrics.js';

function makeMemoryStore(): ReadStore & { pools: Map<bigint, PoolRow>; processed: Set<string> } {
  const pools = new Map<bigint, PoolRow>();
  const commitments = new Map<string, CommitmentRow>();
  const disputes = new Map<bigint, DisputeRow>();
  const bonds = new Map<string, BondRow>();
  const reps = new Map<string, ReputationTierRow>();
  const signers = new Map<string, WalletSignerRow>();
  const processed = new Set<string>();
  const activities: ActivityRow[] = [];

  const store: ReadStore & { pools: Map<bigint, PoolRow>; processed: Set<string> } = {
    pools,
    processed,
    async atomically<T>(fn: (s: ReadStore) => Promise<T>): Promise<T> {
      return fn(store);
    },
    async markProcessed(id: string): Promise<boolean> {
      if (processed.has(id)) return true;
      processed.add(id);
      return false;
    },
    async pool(id: bigint) { return pools.get(id); },
    async savePool(p: PoolRow) { pools.set(p.id, p); },
    async commitment(poolId: bigint, member: string) { return commitments.get(`${poolId}:${member}`); },
    async saveCommitment(c: CommitmentRow) { commitments.set(`${c.poolId}:${c.member}`, c); },
    async dispute(id: bigint) { return disputes.get(id); },
    async saveDispute(d: DisputeRow) { disputes.set(d.id, d); },
    async bond(supplier: string) { return bonds.get(supplier); },
    async saveBond(b: BondRow) { bonds.set(b.supplier, b); },
    async reputationTier(subject: string, role: string) { return reps.get(`${subject}:${role}`); },
    async saveReputationTier(r: ReputationTierRow) { reps.set(`${r.subject}:${r.role}`, r); },
    async walletSigner(walletAddress: string, credentialId: string) { return signers.get(`${walletAddress}:${credentialId}`); },
    async saveWalletSigner(w: WalletSignerRow) { signers.set(`${w.walletAddress}:${w.credentialId}`, w); },
    async passkeyByCredentialId() { return undefined; },
    async recordSignerMismatch() {},
    async saveActivity(a: ActivityRow) { activities.push(a); },
  };
  return store;
}

const sym = (s: string) => xdr.ScVal.scvSymbol(s).toXDR('base64');
const u64 = (n: bigint) => xdr.ScVal.scvU64(xdr.Uint64.fromString(n.toString())).toXDR('base64');
const i128 = (n: bigint) => xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: xdr.Int64.fromString('0'), lo: xdr.Uint64.fromString(n.toString()) })).toXDR('base64');
const vec = (items: xdr.ScVal[]) => xdr.ScVal.scvVec(items).toXDR('base64');

describe('Issues #255, #256, #257', () => {
  it('#255: stores acceptedAt, dispatchedAt, settledAt, closedAt and uses closedAt in risk metrics', async () => {
    const store = makeMemoryStore();
    const projector = new Projector(store);
    const t0 = new Date('2026-01-01T00:00:00Z');
    const t1 = new Date('2026-01-02T00:00:00Z');
    const t2 = new Date('2026-01-03T00:00:00Z');
    const t3 = new Date('2026-01-04T00:00:00Z');

    await projector.apply({
      id: 'e1', ledger: 10, closedAt: t0, contractId: 'C1', contract: 'group_buy', event: 'pool_new',
      key: 1n, data: ['ORG', 'SUP', new Uint8Array(32), new Uint8Array(32)],
    });
    await projector.apply({
      id: 'e2', ledger: 11, closedAt: t1, contractId: 'C1', contract: 'group_buy', event: 'accepted',
      key: 1n, data: null,
    });
    await projector.apply({
      id: 'e3', ledger: 12, closedAt: t2, contractId: 'C1', contract: 'group_buy', event: 'dispatch',
      key: 1n, data: null,
    });
    await projector.apply({
      id: 'e4', ledger: 13, closedAt: t3, contractId: 'C1', contract: 'group_buy', event: 'settled',
      key: 1n, data: [100n, 10n, 5n],
    });

    const pool = store.pools.get(1n)!;
    expect(pool.acceptedAt).toEqual(t1);
    expect(pool.dispatchedAt).toEqual(t2);
    expect(pool.settledAt).toEqual(t3);
    expect(pool.closedAt).toEqual(t3);

    const overview = riskOverview(
      [{
        id: '1', state: pool.state, supplier: pool.supplier, organizer: pool.organizer,
        escrow: pool.escrowBalance, gross: 1000n, indexedAt: t0, endedAt: null,
        closedAt: pool.closedAt, settledAt: pool.settledAt,
      }],
      [],
      new Date('2026-01-05T00:00:00Z'),
    );
    expect(overview.dispute7d.deliveredPools).toBe(1);
  });

  it('#256: replaying a ledger range twice is idempotent per event id', async () => {
    const store = makeMemoryStore();
    const projector = new Projector(store);

    const ev1 = {
      id: 'evt-1', ledger: 100, closedAt: new Date('2026-01-01T00:00:00Z'), contractId: 'C1',
      contract: 'group_buy', event: 'pool_new', key: 42n, data: ['ORG', 'SUP', new Uint8Array(32), new Uint8Array(32)],
    };
    const ev2 = {
      id: 'evt-2', ledger: 101, closedAt: new Date('2026-01-01T00:01:00Z'), contractId: 'C1',
      contract: 'group_buy', event: 'committed', key: 42n, data: ['MEM1', 5, 500n],
    };

    expect(await projector.apply(ev1)).toBe(true);
    expect(await projector.apply(ev2)).toBe(true);
    expect(store.pools.get(42n)?.escrowBalance).toBe(500n);

    // Replay the exact same ledger range
    expect(await projector.apply(ev1)).toBe(false);
    expect(await projector.apply(ev2)).toBe(false);
    expect(store.pools.get(42n)?.escrowBalance).toBe(500n);
    expect(store.pools.get(42n)?.totalUnits).toBe(5);
  });

  it('#257: dead-letters malformed events and continues indexing valid events', async () => {
    const store = makeMemoryStore();
    const projector = new Projector(store);
    const deadLetters: Array<{ raw: RawEvent; error: string }> = [];
    const savedRaw: RawEvent[] = [];

    const badRaw: RawEvent = {
      id: 'bad-1', ledger: 200, ledgerClosedAt: '2026-01-01T00:00:00Z', contractId: 'C1',
      topic: [sym('group_buy'), sym('pool_new'), u64(7n)],
      value: 'NOT_VALID_BASE64_XDR!!!',
    };
    const goodRaw: RawEvent = {
      id: 'good-1', ledger: 200, ledgerClosedAt: '2026-01-01T00:00:00Z', contractId: 'C1',
      topic: [sym('group_buy'), sym('pool_new'), u64(7n)],
      value: vec([
        xdr.ScVal.scvString('ORG'),
        xdr.ScVal.scvString('SUP'),
        xdr.ScVal.scvBytes(Buffer.alloc(32)),
        xdr.ScVal.scvBytes(Buffer.alloc(32)),
      ]),
    };

    expect(decodeEventSafe(badRaw).ok).toBe(false);

    let cursorVal: number | undefined = 199;
    const rpc: RpcPort = {
      latestLedger: async () => 200,
      oldestLedger: async () => 100,
      getEvents: async () => [badRaw, goodRaw],
    };
    const cursor: CursorStore = {
      get: async () => cursorVal,
      set: async (l) => { cursorVal = l; },
    };
    const sink: EventSink = {
      saveRaw: async (r) => { savedRaw.push(r); },
      saveDeadLetter: async (raw, error) => { deadLetters.push({ raw, error }); },
    };

    const indexer = new Indexer(rpc, cursor, sink, projector, ['C1'], 199);
    const res = await indexer.tick();

    expect(res.processed).toBe(1);
    expect(deadLetters).toHaveLength(1);
    expect(deadLetters[0].raw.id).toBe('bad-1');
    expect(store.pools.get(7n)?.state).toBe('Open');
    expect(i128(1n)).toBeTruthy();
  });
});
