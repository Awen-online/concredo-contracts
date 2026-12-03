// Transactions for the DRep share payout contract (contracts/validators/drep_share.ak,
// docs/drep-share.md): Post, Claim, Cancel and Close.
//
// The pot is the drep_share address: the pool's Collect pays each shard's
// drep_due there as plain outputs with no datum. Post turns pot outputs into one
// Payout (with the epoch's Merkle root) and returns whatever it does not
// allocate to lenders through the pool's Supply. Claim pays one DRep its leaf,
// Cancel (guardian, during the window) returns a Payout to the pot, and Close
// (anyone, after the claim period) returns what is left to lenders.
//
// Every genuine Payout holds one payout token (policy = the script's own hash,
// name "payout"). Post mints it, Claim keeps it, Cancel and Close burn it.

import { Constr, Data, applyParamsToScript, mintingPolicyToId, validatorToAddress, type LucidEvolution, type Network, type Script, type UTxO } from "@lucid-evolution/lucid";
import { compiledCode, loadBlueprint } from "./blueprint.js";
import { PoolAction, unit, type Asset } from "./lending.js";
import type { Allocation, Credential, Leaf, Step } from "./drep-share.js";
import { merkleProof } from "./drep-share.js";

const DREP_SHARE = "drep_share.drep_share.spend";

export interface ShareParams {
  stable: Asset;
  /** The pool token: shards holding it are where unpaid stablecoin goes back to lenders. */
  poolToken: Asset;
  /** Key hashes. */
  poster: string;
  guardian: string;
  windowMs: number;
  claimMs: number;
  capBps: number;
}

export function drepShareScript(p: ShareParams, bp = loadBlueprint()): Script {
  const asset = (a: Asset) => new Constr(0, [a.policy, a.name]);
  return {
    type: "PlutusV3",
    script: applyParamsToScript(compiledCode(DREP_SHARE, bp), [
      asset(p.stable), asset(p.poolToken), p.poster, p.guardian, BigInt(p.windowMs), BigInt(p.claimMs), BigInt(p.capBps),
    ]),
  };
}
/** The payout token: policy = this script's hash, name "payout" (drep_share.ak). One sits in every genuine Payout. */
export const PAYOUT_TOKEN_NAME = "payout";
const PAYOUT_TOKEN_NAME_HEX = "7061796f7574";
export const payoutPolicy = (script: Script) => mintingPolicyToId(script);
export const payoutTokenUnit = (script: Script) => payoutPolicy(script) + PAYOUT_TOKEN_NAME_HEX;
/** The redeemer for the mint handler (it ignores it). */
const MINT_REDEEMER = Data.void();
/** `assets` without the payout token. */
const withoutToken = (assets: Record<string, bigint>, token: string) => {
  const { [token]: _gone, ...rest } = assets;
  return rest;
};

export const drepShareAddress = (network: Network, script: Script) => validatorToAddress(network, script);

export interface Payout { epoch: bigint; root: string; count: bigint; gross: bigint; claimed: string; openAt: bigint; closeAt: bigint }

export const payoutDatum = (p: Payout) => Data.to(new Constr(0, [p.epoch, p.root, p.count, p.gross, p.claimed, p.openAt, p.closeAt]));
/**
 * A Payout datum, or undefined when the datum is not one. Anyone can pay an
 * output with any datum to the contract's address, so a reader must not trust
 * the shape: an unreadable datum is skipped, never thrown on (audit O3).
 */
export function tryReadPayout(datum: string | null | undefined): Payout | undefined {
  if (!datum) return undefined;
  try {
    const c = Data.from(datum) as Constr<Data>;
    if (!(c instanceof Constr) || c.index !== 0 || c.fields.length !== 7) return undefined;
    const [epoch, root, count, gross, claimed, openAt, closeAt] = c.fields;
    const int = (x: unknown): x is bigint => typeof x === "bigint" && x >= 0n;
    const hex = (x: unknown): x is string => typeof x === "string" && /^([0-9a-f]{2})*$/i.test(x);
    if (!int(epoch) || !int(count) || !int(gross) || !int(openAt) || !int(closeAt) || !hex(root) || !hex(claimed)) return undefined;
    if (root.length !== 0 && root.length !== 64) return undefined;
    if (claimed.length !== Number((count + 7n) / 8n) * 2 || closeAt <= openAt) return undefined;
    return { epoch, root, count, gross, claimed, openAt, closeAt };
  } catch {
    return undefined;
  }
}
export function readPayout(datum: string): Payout {
  const d = tryReadPayout(datum);
  if (!d) throw new Error("not a Payout datum");
  return d;
}

/** The claimed set, as merkle.ak keeps it: one bit per leaf, most significant bit first. */
export const emptyBitmap = (count: number) => "00".repeat(Math.ceil(count / 8));
export function isClaimed(bits: string, index: number): boolean {
  return ((parseInt(bits.slice((index >> 3) * 2, (index >> 3) * 2 + 2), 16) >> (7 - (index & 7))) & 1) === 1;
}
export function setClaimed(bits: string, index: number): string {
  const at = (index >> 3) * 2;
  const byte = parseInt(bits.slice(at, at + 2), 16) | (0x80 >> (index & 7));
  return bits.slice(0, at) + byte.toString(16).padStart(2, "0") + bits.slice(at + 2);
}

const credentialData = (c: Credential) => new Constr(c.kind === "key" ? 0 : 1, [c.hash]);
const stepData = (s: Step) => new Constr(0, [s.sibling, new Constr(s.left ? 1 : 0, [])]);

export const ShareAction = {
  post: (epoch: number, root: string, count: number, total: bigint) => Data.to(new Constr(0, [BigInt(epoch), root, BigInt(count), total])),
  claim: (leaf: Leaf, proof: Step[]) => Data.to(new Constr(1, [BigInt(leaf.index), credentialData(leaf.drep), leaf.amount, proof.map(stepData)])),
  cancel: () => Data.to(new Constr(2, [])),
  close: () => Data.to(new Constr(3, [])),
};

/** Pot outputs: at the contract with no datum. */
export const potUtxos = (utxos: UTxO[]) => utxos.filter((u) => !u.datum && !u.datumHash);
/**
 * Outputs that are genuine Payouts: the datum reads as a Payout and the output
 * holds the payout token (`payoutTokenUnit(script)`), which only a Post can
 * mint. A look-alike someone paid to the address has no token (audit C1).
 */
export const payoutUtxos = (utxos: UTxO[], script: Script) => {
  const token = payoutTokenUnit(script);
  return utxos.filter((u) => (u.assets[token] ?? 0n) === 1n && !!tryReadPayout(u.datum));
};

/** The most pot outputs one Post spends, so dust cannot push it past the size or budget limit (audit O3). */
export const MAX_POT_INPUTS = 40;

/**
 * The pot outputs a Post should spend: those holding the stablecoin and
 * nothing else but ADA (Collect pays exactly that; anything else is dust or
 * junk someone sent), largest first, at most `max`. What is left stays in the
 * pot for the next Post. With `address`, only outputs at exactly that address
 * (stake part included): Post requires every pot input to sit at the Payout's
 * own address, so one output someone sent with another stake part would make
 * every Post fail (review of the C1 fix, November 30, 2026).
 */
export function selectPot(utxos: UTxO[], stable: string, max = MAX_POT_INPUTS, address?: string): UTxO[] {
  return potUtxos(utxos)
    .filter((u) => address === undefined || u.address === address)
    .filter((u) => (u.assets[stable] ?? 0n) > 0n && Object.keys(u.assets).every((k) => k === "lovelace" || k === stable))
    .sort((a, b) => (b.assets[stable]! > a.assets[stable]! ? 1 : b.assets[stable]! < a.assets[stable]! ? -1 : 0))
    .slice(0, max);
}

/**
 * Whether the Payout created by `txHash` descends from the Post transaction
 * `postTx`. A genuine Payout is made by a Post (the poster signs) and moved
 * only by Claims, each of which spends exactly one output at the contract (the
 * Payout before it) and makes exactly one there. A look-alike someone paid to
 * the address has no such line back to our Post. `contractInputs` gives the
 * outputs at the contract a transaction spends (as tx hashes).
 */
export async function payoutLineage(
  txHash: string,
  postTx: string,
  contractInputs: (txHash: string) => Promise<string[]>,
  maxSteps: number,
): Promise<boolean> {
  let at = txHash;
  for (let i = 0; i <= maxSteps; i++) {
    if (at === postTx) return true;
    const ins = await contractInputs(at);
    if (ins.length !== 1) return false;
    at = ins[0]!;
  }
  return false;
}

const HOLD = 2_000_000n;

/** Add `amount` of the stablecoin to one pool shard (the pool's Supply: no new shares). */
function toLenders(tx: ReturnType<LucidEvolution["newTx"]>, pool: Script, stable: string, shard: UTxO, amount: bigint) {
  return tx.collectFrom([shard], PoolAction.supply()).attach.SpendingValidator(pool)
    .pay.ToContract(shard.address, { kind: "inline", value: shard.datum! }, { ...shard.assets, [stable]: (shard.assets[stable] ?? 0n) + amount });
}

/**
 * Post an epoch: spend pot outputs (all of `pot`), lock the allocation's total
 * in one Payout and return the rest to lenders through `shard`. `alloc.gross`
 * must equal what `pot` holds. Claims open `windowMs` after the transaction's
 * upper bound (`now + ttlMs`).
 */
export function post(lucid: LucidEvolution, p: ShareParams, script: Script, s: {
  pot: UTxO[]; alloc: Allocation; pool: Script; shard?: UTxO; now: number; ttlMs?: number;
}) {
  const stable = unit(p.stable);
  const gross = s.pot.reduce((t, u) => t + (u.assets[stable] ?? 0n), 0n);
  if (gross !== s.alloc.gross) throw new Error(`the pot holds ${gross} and the allocation was made for ${s.alloc.gross}`);
  const upper = s.now + (s.ttlMs ?? 10 * 60_000);
  const openAt = BigInt(upper + p.windowMs);
  const count = s.alloc.leaves.length;
  const d: Payout = { epoch: BigInt(s.alloc.epoch), root: s.alloc.root ?? "", count: BigInt(count), gross, claimed: emptyBitmap(count), openAt, closeAt: openAt + BigInt(p.claimMs) };
  const token = payoutTokenUnit(script);
  let tx = lucid.newTx()
    .collectFrom(s.pot, ShareAction.post(s.alloc.epoch, d.root, count, s.alloc.total))
    .attach.SpendingValidator(script)
    .mintAssets({ [token]: 1n }, MINT_REDEEMER)
    .attach.MintingPolicy(script)
    .addSignerKey(p.poster)
    .validTo(upper)
    .pay.ToContract(drepShareAddress(lucid.config().network!, script), { kind: "inline", value: payoutDatum(d) },
      s.alloc.total > 0n ? { lovelace: HOLD, [stable]: s.alloc.total, [token]: 1n } : { lovelace: HOLD, [token]: 1n });
  if (s.alloc.toLenders > 0n) {
    if (!s.shard) throw new Error("returning stablecoin to lenders needs a pool shard");
    tx = toLenders(tx, s.pool, stable, s.shard, s.alloc.toLenders);
  }
  return { tx, payout: d };
}

/**
 * One DRep's claim. A key DRep witnesses by signing (`drepKey` must be in the
 * wallet); a script DRep would add its vote in the same transaction instead.
 * The stablecoin goes to `to`.
 */
export function claim(lucid: LucidEvolution, script: Script, s: {
  payout: UTxO; leaves: Leaf[]; index: number; to: string; now: number; ttlMs?: number; signer?: string;
}) {
  const d = readPayout(s.payout.datum!);
  const leaf = s.leaves[s.index]!;
  if (isClaimed(d.claimed, s.index)) throw new Error(`leaf ${s.index} is already claimed`);
  const token = payoutTokenUnit(script);
  if ((s.payout.assets[token] ?? 0n) !== 1n) throw new Error("not a genuine Payout: it holds no payout token");
  const stable = Object.keys(s.payout.assets).find((k) => k !== "lovelace" && k !== token)!;
  const left = { ...s.payout.assets, [stable]: s.payout.assets[stable]! - leaf.amount };
  if (left[stable] === 0n) delete left[stable];
  let tx = lucid.newTx()
    .collectFrom([s.payout], ShareAction.claim(leaf, merkleProof(s.leaves, s.index)))
    .attach.SpendingValidator(script)
    .validFrom(Math.max(s.now, Number(d.openAt) + 1_000))
    .validTo(Math.min(s.now + (s.ttlMs ?? 10 * 60_000), Number(d.closeAt)))
    .pay.ToContract(s.payout.address, { kind: "inline", value: payoutDatum({ ...d, claimed: setClaimed(d.claimed, s.index) }) }, left)
    .pay.ToAddress(s.to, { [stable]: leaf.amount });
  if (leaf.drep.kind === "key") tx = tx.addSignerKey(s.signer ?? leaf.drep.hash);
  return tx;
}

/** The guardian returns a Payout to the pot during the challenge window, so a corrected root can be posted. */
export function cancel(lucid: LucidEvolution, p: ShareParams, script: Script, s: { payout: UTxO; now: number; ttlMs?: number }) {
  const d = readPayout(s.payout.datum!);
  const upper = Math.min(s.now + (s.ttlMs ?? 10 * 60_000), Number(d.openAt));
  return lucid.newTx()
    .collectFrom([s.payout], ShareAction.cancel())
    .attach.SpendingValidator(script)
    .addSignerKey(p.guardian)
    .validTo(upper)
    .mintAssets({ [payoutTokenUnit(script)]: -1n }, MINT_REDEEMER)
    .attach.MintingPolicy(script)
    .pay.ToAddress(s.payout.address, withoutToken(s.payout.assets, payoutTokenUnit(script)));
}

/** After the claim period, anyone returns what is left in a Payout to lenders. */
export function close(lucid: LucidEvolution, p: ShareParams, script: Script, s: { payout: UTxO; pool: Script; shard?: UTxO; now: number }) {
  const d = readPayout(s.payout.datum!);
  const stable = unit(p.stable);
  const left = s.payout.assets[stable] ?? 0n;
  let tx = lucid.newTx()
    .collectFrom([s.payout], ShareAction.close())
    .attach.SpendingValidator(script)
    .mintAssets({ [payoutTokenUnit(script)]: -1n }, MINT_REDEEMER)
    .attach.MintingPolicy(script)
    .validFrom(Math.max(s.now, Number(d.closeAt) + 1_000));
  if (left > 0n) {
    if (!s.shard) throw new Error("returning stablecoin to lenders needs a pool shard");
    tx = toLenders(tx, s.pool, stable, s.shard, left);
  }
  return tx;
}
