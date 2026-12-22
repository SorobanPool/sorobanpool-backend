import { scValToNative, xdr } from '@stellar/stellar-sdk';

/** A raw event as returned by Soroban RPC `getEvents` (topics and value are base64 XDR). */
export interface RawEvent {
  id: string;
  ledger: number;
  /** ISO time the ledger closed (from getEvents). */
  ledgerClosedAt: string;
  contractId: string;
  topic: string[];
  value: string;
}

export interface DecodedEvent {
  id: string;
  ledger: number;
  closedAt: Date;
  contractId: string;
  /** Contract symbol, e.g. group_buy. */
  contract: string;
  /** Event symbol, e.g. committed. */
  event: string;
  /** Third topic: pool id (bigint), dispute id, address or symbol. */
  key: unknown;
  data: unknown;
}

const native = (b64: string): unknown => scValToNative(xdr.ScVal.fromXDR(b64, 'base64'));

export function decodeEvent(raw: RawEvent): DecodedEvent | null {
  if (raw.topic.length < 3) return null; // not one of ours
  const [contract, event, key] = raw.topic.map(native);
  if (typeof contract !== 'string' || typeof event !== 'string') return null;
  return { id: raw.id, ledger: raw.ledger, closedAt: new Date(raw.ledgerClosedAt), contractId: raw.contractId, contract, event, key, data: native(raw.value) };
}

export type DecodeResult =
  | { ok: true; event: DecodedEvent | null }
  | { ok: false; error: string };

/** Non-throwing wrapper around `decodeEvent` so malformed XDR does not stall indexing (#257). */
export function decodeEventSafe(raw: RawEvent): DecodeResult {
  try {
    return { ok: true, event: decodeEvent(raw) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export const bigintOrUndefined = (v: unknown): bigint | undefined => {
  try { return BigInt(v as bigint | number | string); } catch { return undefined; }
};

/** Pool whose read model this event can change. Contract-wide events have no pool and return undefined. */
export function eventPoolId(ev: DecodedEvent): bigint | undefined {
  if (ev.contract === 'group_buy') return bigintOrUndefined(ev.key);
  if (ev.contract === 'disputes' && ev.event === 'd_open') return bigintOrUndefined(Array.isArray(ev.data) ? ev.data[0] : undefined);
  return undefined;
}

/** One row of the contracts' `artifacts/events.json`. */
export interface EventArtifact {
  contract: string;
  event: string;
}

export interface EventRegistryDiff {
  /** Listed in the artifacts but unknown to the decoder: a new contract version may emit them. */
  unknown: string[];
  /** Known to the decoder but no longer listed in the artifacts. */
  stale: string[];
}

export const eventName = (e: EventArtifact): string => `${e.contract}.${e.event}`;

/** Compares the events the contracts declare with the events the decoder knows (handled or explicitly ignored). */
export function diffEventRegistry(artifacts: readonly EventArtifact[], known: Iterable<string>): EventRegistryDiff {
  const declared = new Set(artifacts.map(eventName));
  const knownSet = new Set(known);
  return {
    unknown: [...declared].filter((n) => !knownSet.has(n)).sort(),
    stale: [...knownSet].filter((n) => !declared.has(n)).sort(),
  };
}

export class EventRegistryMismatch extends Error {
  constructor(public readonly diff: EventRegistryDiff) {
    super(`contract artifacts declare events the decoder does not know: ${diff.unknown.join(', ')}`);
  }
}

/**
 * Startup check (#261): warns about every declared event the decoder does not know, and about decoder entries the
 * artifacts no longer list. In strict mode an unknown event refuses startup, so a contract upgrade cannot silently
 * stall the indexer on its first new event.
 */
export function validateEventRegistry(
  artifacts: readonly EventArtifact[],
  known: Iterable<string>,
  opts: { strict: boolean; warn?: (line: string) => void },
): EventRegistryDiff {
  const diff = diffEventRegistry(artifacts, known);
  const warn = opts.warn ?? ((line: string) => console.warn(line));
  if (diff.unknown.length) warn(JSON.stringify({ msg: 'event_registry_unknown', events: diff.unknown, strict: opts.strict }));
  if (diff.stale.length) warn(JSON.stringify({ msg: 'event_registry_stale', events: diff.stale }));
  if (opts.strict && diff.unknown.length) throw new EventRegistryMismatch(diff);
  return diff;
}
