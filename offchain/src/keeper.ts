// The keeper: finds loans past the liquidation threshold and liquidates them.
//
// Anyone may run one; the contract needs no permission. A keeper repays part
// of a loan to a pool shard with its own stablecoin and takes the borrower's
// ADA worth that plus the bonus. The mainnet simulation found keeper speed
// matters more than any setting, so this is meant to run on a short loop.
//
// It plans from chain data only (positions, the price feed, its own wallet),
// never liquidates at a loss unless told to, and sends one liquidation at a
// time, re-reading the chain between them.

import { validatorToScriptHash, type LucidEvolution, type TxBuilder, type UTxO } from "@lucid-evolution/lucid";
import { hasPositionToken, liquidationTerms, readPosition, readPriceFeed, unit } from "./lending.js";
import { liquidate, pickShard, window, type Loans } from "./loans.js";

export interface Candidate {
  position: UTxO;
  ref: string;
  collateral: bigint; // lovelace
  due: bigint; // stablecoin units, interest included
  ltvBps: number;
  repay: bigint;
  seize: bigint; // lovelace taken (capped at the collateral)
  closes: boolean;
  underwater: boolean;
  /** The seized ADA's value at the feed price, less the repayment (stablecoin units, before fees). */
  profit: bigint;
}

export interface Plan {
  candidates: Candidate[];
  skipped: { ref: string; reason: string }[];
  healthy: number;
}

const refOf = (u: UTxO) => `${u.txHash}#${u.outputIndex}`;

/** Every position of this deployment: UTxOs at the lending script, whatever
 *  their vault, that carry a readable position datum. `find` lists UTxOs by
 *  payment credential where the provider cannot (Lucid's Koios provider
 *  refuses a credential query). */
export async function positions(lucid: LucidEvolution, l: Loans, find?: (scriptHash: string) => Promise<UTxO[]>): Promise<UTxO[]> {
  const hash = validatorToScriptHash(l.lending);
  const all = find ? await find(hash) : await lucid.utxosAt({ type: "Script", hash });
  return all.filter((u) => {
    // Only genuine positions carry the token; anything else here is not a loan.
    if (!hasPositionToken(u, l.lending)) return false;
    try {
      readPosition(u.datum!);
      return true;
    } catch {
      return false;
    }
  });
}

/** Which positions to liquidate at `price` and time `now`, with `budget`
 *  stablecoin to repay with. Largest debt first: those put the pool most at
 *  risk. A loan under water or at dust must be repaid in full, so it is
 *  skipped when the budget cannot cover it. */
export function plan(l: Loans, ps: UTxO[], price: bigint, now: bigint, budget: bigint, minProfit = 0n): Plan {
  const out: Plan = { candidates: [], skipped: [], healthy: 0 };
  for (const position of ps) {
    const p = readPosition(position.datum!);
    const collateral = position.assets.lovelace;
    const t = liquidationTerms(l.cfg, collateral, p.debt, p.since, price, now, p.rate);
    if (!t.liquidatable) {
      out.healthy++;
      continue;
    }
    const ref = refOf(position);
    const mustClose = t.maxRepay === t.due;
    if (mustClose && budget < t.due) {
      out.skipped.push({ ref, reason: `needs ${t.due} stablecoin units to repay in full; the keeper holds ${budget}` });
      continue;
    }
    const repay = t.maxRepay < budget ? t.maxRepay : budget;
    if (repay <= 0n) {
      out.skipped.push({ ref, reason: "the keeper holds no stablecoin" });
      continue;
    }
    const raw = t.seizeFor(repay);
    const seize = raw < collateral ? raw : collateral;
    const profit = (seize * price) / 1_000_000n - repay;
    if (profit < minProfit) {
      out.skipped.push({ ref, reason: `would lose ${-profit} stablecoin units at this price (under water)` });
      continue;
    }
    const ltvBps = Number((t.due * 10_000n * 1_000_000n) / (collateral * price));
    out.candidates.push({ position, ref, collateral, due: t.due, ltvBps, repay, seize, closes: raw >= collateral, underwater: t.underwater, profit });
  }
  out.candidates.sort((a, b) => (b.due > a.due ? 1 : b.due < a.due ? -1 : 0));
  return out;
}

/** The keeper's stablecoin. */
export async function budgetOf(lucid: LucidEvolution, l: Loans): Promise<bigint> {
  const s = unit(l.cfg.stable);
  return (await lucid.wallet().getUtxos()).reduce((t, u) => t + (u.assets[s] ?? 0n), 0n);
}

export interface RoundReport {
  done: { ref: string; repay: bigint; seize: bigint; closes: boolean; txHash: string }[];
  failed: { ref: string; error: string }[];
  skipped: { ref: string; reason: string }[];
  healthy: number;
  /** Why the round stopped early, if it did (no price, a stale price). */
  stopped?: string;
}

/** One pass: liquidate everything the plan allows, one transaction at a time.
 *  `load` re-reads the pool shards and the price feed; `send` builds, signs,
 *  submits and waits for the transaction to land. */
export async function round(
  lucid: LucidEvolution,
  l: Loans,
  o: {
    load: () => Promise<{ shards: UTxO[]; oracle?: UTxO; book?: UTxO }>;
    refs?: (scriptHash: string) => Promise<UTxO[]>;
    now: () => number;
    send: (tx: TxBuilder) => Promise<string>;
    minProfit?: bigint;
    max?: number;
    log?: (line: string) => void;
  },
): Promise<RoundReport> {
  const report: RoundReport = { done: [], failed: [], skipped: [], healthy: 0 };
  const tried = new Set<string>();
  const log = o.log ?? (() => {});
  for (let i = 0; i < (o.max ?? 10); i++) {
    const { shards, oracle, book } = await o.load();
    if (!oracle) return { ...report, stopped: "no price feed found" };
    if (!book) return { ...report, stopped: "the pool has no book" };
    if (!shards.length) return { ...report, stopped: "the pool has no shards" };
    let to: number;
    try {
      to = window(lucid, l, oracle, o.now()).to;
    } catch (e) {
      return { ...report, stopped: (e as Error).message };
    }
    const { price } = readPriceFeed(oracle.datum!);
    const p = plan(l, await positions(lucid, l, o.refs), price, BigInt(to), await budgetOf(lucid, l), o.minProfit ?? 0n);
    report.healthy = p.healthy;
    report.skipped = p.skipped;
    const next = p.candidates.find((c) => !tried.has(c.ref));
    if (!next) break;
    tried.add(next.ref);
    try {
      const built = liquidate(lucid, l, { position: next.position, poolUtxo: pickShard(l, shards), oracle, book, now: o.now(), repay: next.repay });
      const txHash = await o.send(built.tx);
      const took = built.closes ? next.collateral : built.seize;
      report.done.push({ ref: next.ref, repay: next.repay, seize: took, closes: built.closes, txHash });
      log(`liquidated ${next.ref}: repaid ${next.repay}, took ${took} lovelace${built.closes ? " (closed)" : ""} in ${txHash}`);
    } catch (e) {
      report.failed.push({ ref: next.ref, error: (e as Error).message.slice(0, 300) });
      log(`could not liquidate ${next.ref}: ${(e as Error).message.slice(0, 200)}`);
    }
  }
  return report;
}
