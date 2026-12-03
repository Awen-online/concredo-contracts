// The DRep share chain reader: each DRep's base for one epoch, from public
// chain data only (docs/drep-share.md, section 1).
//
// A DRep's base is the DRep share of the interest counted at every loan touch
// in the epoch: the amount the touch adds to the shard's drep_due, attributed
// to the DRep named in the position the touch spent. The position's datum
// carries that DRep, and the lending script keeps it equal to the Assembly's
// bound DRep, so no other source is needed.
//
// basesFromTxs is pure (transactions in, bases out) so anyone can rerun it;
// readEpochTxs fetches the transactions from Koios.

import { Constr, Data } from "@lucid-evolution/lucid";
import { readShard } from "./lending.js";
import type { Credential } from "./drep-share.js";
import { bech32 } from "./bech32.js";

/** One transaction output as the reader needs it. */
export interface Out { ref: string; paymentCred: string; datum?: string }
export interface ChainTx { hash: string; epoch: number; blockTime: number; inputs: Out[]; outputs: Out[] }

export interface Touch { tx: string; drep: Credential; share: bigint }
/** Interest counted in a transaction that cannot be tied to one DRep; it is published and paid to no one. */
export interface Unattributed { tx: string; share: bigint; reason: string }
export interface Bases {
  epoch: number;
  touches: Touch[];
  unattributed: Unattributed[];
  /** One line per DRep, sorted by credential, with the sum of its touches. */
  bases: Array<{ drep: Credential; base: bigint; touches: number }>;
  total: bigint;
}

/** The DRep a position names (its datum's second field). */
export function drepOfPosition(datum: string): Credential {
  const c = (Data.from(datum) as Constr<Data>).fields[1] as Constr<Data>;
  return { kind: c.index === 0 ? "key" : "script", hash: c.fields[0] as string };
}

function drepDueOf(outs: Out[], poolHash: string): bigint {
  let s = 0n;
  for (const o of outs) {
    if (o.paymentCred !== poolHash || !o.datum) continue;
    try { s += readShard(o.datum).drepDue; } catch { /* not a shard */ }
  }
  return s;
}

const key = (c: Credential) => `${c.kind}:${c.hash}`;

export function basesFromTxs(epoch: number, txs: ChainTx[], ids: { lendingHash: string; poolHash: string }): Bases {
  const touches: Touch[] = [];
  const unattributed: Unattributed[] = [];
  const seen = new Set<string>();
  for (const tx of [...txs].sort((a, b) => a.blockTime - b.blockTime || a.hash.localeCompare(b.hash))) {
    if (tx.epoch !== epoch || seen.has(tx.hash)) continue;
    seen.add(tx.hash);
    const share = drepDueOf(tx.outputs, ids.poolHash) - drepDueOf(tx.inputs, ids.poolHash);
    if (share <= 0n) continue; // no interest counted, or a Collect paying the pot out
    const positions = tx.inputs.filter((o) => o.paymentCred === ids.lendingHash && o.datum);
    if (positions.length !== 1) {
      unattributed.push({ tx: tx.hash, share, reason: positions.length ? `${positions.length} positions spent` : "no position spent" });
      continue;
    }
    try {
      touches.push({ tx: tx.hash, drep: drepOfPosition(positions[0]!.datum!), share });
    } catch {
      unattributed.push({ tx: tx.hash, share, reason: "position datum unreadable" });
    }
  }
  const by = new Map<string, { drep: Credential; base: bigint; touches: number }>();
  for (const t of touches) {
    const b = by.get(key(t.drep)) ?? { drep: t.drep, base: 0n, touches: 0 };
    b.base += t.share; b.touches += 1;
    by.set(key(t.drep), b);
  }
  const bases = [...by.values()].sort((a, b) => key(a.drep).localeCompare(key(b.drep)));
  return { epoch, touches, unattributed, bases, total: bases.reduce((s, b) => s + b.base, 0n) };
}

type Post = (endpoint: string, body: unknown) => Promise<any>;

/** Every transaction in `epoch` that spent or made a UTxO at the pool script, with the datums the reader needs. */
export async function readEpochTxs(post: Post, epoch: number, ids: { lendingHash: string; poolHash: string }): Promise<ChainTx[]> {
  const rows: Array<{ tx_hash: string; epoch_no: number; block_time: number }> = [];
  // Only the epoch's rows, filtered by Koios, in a fixed order so pages do not
  // shift; not the pool's whole history each time (audit 2026-11-30 O6).
  for (let offset = 0; ; offset += 1000) {
    const page = await post(`credential_txs?epoch_no=eq.${epoch}&order=block_height.asc,tx_hash.asc&offset=${offset}&limit=1000`, { _payment_credentials: [ids.poolHash] });
    rows.push(...page);
    if (page.length < 1000) break;
  }
  const inEpoch = [...new Map(rows.filter((r) => r.epoch_no === epoch).map((r) => [r.tx_hash, r])).values()];
  const txs: ChainTx[] = [];
  for (let i = 0; i < inEpoch.length; i += 25) {
    const batch = inEpoch.slice(i, i + 25);
    const utxos = (await post("tx_utxos", { _tx_hashes: batch.map((r) => r.tx_hash) })) as Array<{
      tx_hash: string;
      inputs: Array<{ tx_hash: string; tx_index: number; payment_addr: { cred: string } }>;
      outputs: Array<{ tx_hash: string; tx_index: number; payment_addr: { cred: string } }>;
    }>;
    const wanted = (o: { payment_addr: { cred: string } }) => o.payment_addr.cred === ids.poolHash || o.payment_addr.cred === ids.lendingHash;
    const refs = utxos.flatMap((t) => [...t.inputs, ...t.outputs].filter(wanted).map((o) => `${o.tx_hash}#${o.tx_index}`));
    const datums = new Map<string, string>();
    for (let j = 0; j < refs.length; j += 50) {
      const info = (await post("utxo_info", { _utxo_refs: refs.slice(j, j + 50), _extended: true })) as Array<{ tx_hash: string; tx_index: number; inline_datum?: { bytes: string } | null }>;
      for (const u of info) if (u.inline_datum?.bytes) datums.set(`${u.tx_hash}#${u.tx_index}`, u.inline_datum.bytes);
    }
    const out = (o: { tx_hash: string; tx_index: number; payment_addr: { cred: string } }): Out => {
      const ref = `${o.tx_hash}#${o.tx_index}`;
      return { ref, paymentCred: o.payment_addr.cred, datum: datums.get(ref) };
    };
    for (const t of utxos) {
      const r = batch.find((x) => x.tx_hash === t.tx_hash)!;
      txs.push({ hash: t.tx_hash, epoch: r.epoch_no, blockTime: r.block_time, inputs: t.inputs.map(out), outputs: t.outputs.map(out) });
    }
  }
  return txs;
}

/** A DRep credential as its CIP-129 id (drep1...), the form procedure records use. */
export function drepId(c: Credential): string {
  return bech32("drep", (c.kind === "key" ? "22" : "23") + c.hash);
}
