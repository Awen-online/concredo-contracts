// The DRep share payout: the open algorithm, and the Merkle tree the
// drep_share contract checks claims against (docs/drep-share.md).
//
// Everything here is pure: chain data in, a payout out, so anyone can rerun it
// for an epoch and compare the root with the one posted on chain.

import { blake2b } from "@noble/hashes/blake2b";
import type { ProcedureRecord } from "./procedure.js";

export interface Credential {
  kind: "key" | "script";
  /** Hex hash (28 bytes on chain). */
  hash: string;
}

export interface Leaf {
  epoch: number;
  index: number;
  drep: Credential;
  amount: bigint;
}

// ---------------------------------------------------------------------------
// Hashing, byte for byte as contracts/lib/concredo/merkle.ak and drep_share.ak

const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const bytes = (h: string) => new Uint8Array(Buffer.from(h, "hex"));

function bigEndian(n: bigint, size: number): Uint8Array {
  if (n < 0n || n >= 1n << BigInt(8 * size)) throw new Error(`${n} does not fit in ${size} bytes`);
  const out = new Uint8Array(size);
  for (let i = size - 1; i >= 0; i--) { out[i] = Number(n & 0xffn); n >>= 8n; }
  return out;
}

const cat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
};

const blake256 = (b: Uint8Array) => blake2b(b, { dkLen: 32 });

/** The bytes a leaf commits to: epoch (8), index (4), kind (1), hash, amount (16). */
export function leafBytes(l: Leaf): Uint8Array {
  return cat(
    bigEndian(BigInt(l.epoch), 8),
    bigEndian(BigInt(l.index), 4),
    Uint8Array.of(l.drep.kind === "key" ? 0 : 1),
    bytes(l.drep.hash),
    bigEndian(l.amount, 16),
  );
}

export const leafHash = (leaf: Uint8Array) => blake256(cat(Uint8Array.of(0), leaf));
export const nodeHash = (left: Uint8Array, right: Uint8Array) => blake256(cat(Uint8Array.of(1), left, right));

export interface Step { sibling: string; left: boolean }

/** Every level of the tree, leaves first. An odd level pairs its last node with itself. */
function levels(leaves: Leaf[]): Uint8Array[][] {
  if (leaves.length === 0) throw new Error("a tree needs at least one leaf");
  const out = [leaves.map((l) => leafHash(leafBytes(l)))];
  while (out[out.length - 1]!.length > 1) {
    const level = out[out.length - 1]!;
    const next: Uint8Array[] = [];
    for (let i = 0; i < level.length; i += 2) next.push(nodeHash(level[i]!, level[i + 1] ?? level[i]!));
    out.push(next);
  }
  return out;
}

export function merkleRoot(leaves: Leaf[]): string {
  const ls = levels(leaves);
  return hex(ls[ls.length - 1]![0]!);
}

/** The proof for leaf `index`, from the leaf up. */
export function merkleProof(leaves: Leaf[], index: number): Step[] {
  const ls = levels(leaves);
  const proof: Step[] = [];
  let i = index;
  for (const level of ls.slice(0, -1)) {
    const sib = i % 2 === 0 ? (level[i + 1] ?? level[i]!) : level[i - 1]!;
    proof.push({ sibling: hex(sib), left: i % 2 === 1 });
    i = Math.floor(i / 2);
  }
  return proof;
}

export function verify(leaf: Leaf, proof: Step[], root: string): boolean {
  let h = leafHash(leafBytes(leaf));
  for (const s of proof) h = s.left ? nodeHash(bytes(s.sibling), h) : nodeHash(h, bytes(s.sibling));
  return hex(h) === root;
}

// ---------------------------------------------------------------------------
// The voting rule

export interface Participation {
  /** Actions in the window whose voting has ended, or that the DRep voted on. */
  counted: number;
  /** Of those, how many the DRep voted on with a rationale anchor. */
  withRationale: number;
}

/**
 * A DRep's record over a window of procedure records (one per epoch, any
 * order). Each action is judged by the latest record that lists it. An action
 * still open that the DRep has not voted on yet is not counted against it: it
 * still has time. A vote counts only if it carried an anchor (the published
 * rationale the rule asks for). The direction of a vote never matters.
 */
export function participation(records: ProcedureRecord[], drep: string): Participation {
  const latest = new Map<string, ProcedureRecord["actions"][number]>();
  for (const r of [...records].sort((a, b) => a.epoch - b.epoch)) for (const a of r.actions) latest.set(a.id, a);
  let counted = 0, withRationale = 0;
  for (const a of latest.values()) {
    const v = a.votes.find((x) => x.drep === drep);
    if (!v && a.status === "open") continue;
    counted++;
    if (v?.anchorUrl) withRationale++;
  }
  return { counted, withRationale };
}

/** Meets the rule: at least `thresholdBps` of counted actions voted with a rationale. No counted action, no pay. */
export function eligible(p: Participation, thresholdBps: number): boolean {
  return p.counted > 0 && p.withRationale * 10_000 >= thresholdBps * p.counted;
}

// ---------------------------------------------------------------------------
// The allocation

export interface Earned {
  drep: Credential;
  /** The DRep share of interest on loans against this DRep's Assemblies in the epoch (sum of each touch's rounded share). */
  base: bigint;
  eligible: boolean;
}

export interface Allocation {
  epoch: number;
  /** Stablecoin taken from the pot. */
  gross: bigint;
  leaves: Leaf[];
  root: string | null;
  /** Paid to DReps (the Payout's value). */
  total: bigint;
  /** Back to lenders: gross less total. */
  toLenders: bigint;
  /** Why each DRep with a base got what it got. */
  lines: Array<{ drep: Credential; base: bigint; eligible: boolean; capped: boolean; paid: bigint }>;
}

const key = (c: Credential) => `${c.kind === "key" ? 0 : 1}${c.hash.toLowerCase()}`;

/**
 * One rate for every DRep: each eligible DRep is owed its own base, no more
 * than `capBps` of the gross. If the pot holds less than that sum, every
 * payment is scaled down by the same factor (rounded down). Whatever is not
 * paid goes back to lenders. Leaves are ordered by credential, so the root
 * depends only on the inputs.
 */
export function allocate(epoch: number, gross: bigint, earned: Earned[], capBps: number): Allocation {
  if (gross < 0n) throw new Error("gross cannot be negative");
  const merged = new Map<string, Earned>();
  for (const e of earned) {
    const k = key(e.drep);
    const was = merged.get(k);
    if (was && was.eligible !== e.eligible) throw new Error(`conflicting eligibility for ${k}`);
    merged.set(k, { drep: e.drep, eligible: e.eligible, base: (was?.base ?? 0n) + e.base });
  }
  const ordered = [...merged.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, e]) => e);
  const cap = (gross * BigInt(capBps)) / 10_000n;
  const owed = ordered.map((e) => (e.eligible ? (e.base < cap ? e.base : cap) : 0n));
  const sum = owed.reduce((s, x) => s + x, 0n);
  const paid = sum > gross ? owed.map((x) => (x * gross) / sum) : owed;
  const lines = ordered.map((e, i) => ({ drep: e.drep, base: e.base, eligible: e.eligible, capped: e.eligible && e.base > cap, paid: paid[i]! }));
  const leaves: Leaf[] = [];
  for (const l of lines) if (l.paid > 0n) leaves.push({ epoch, index: leaves.length, drep: l.drep, amount: l.paid });
  const total = leaves.reduce((s, l) => s + l.amount, 0n);
  return { epoch, gross, leaves, root: leaves.length ? merkleRoot(leaves) : null, total, toLenders: gross - total, lines };
}
