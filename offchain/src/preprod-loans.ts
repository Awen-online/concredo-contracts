// The preprod loan setup, shared by scripts/loans.ts and scripts/position.ts:
// the test wallet, the recorded loan config, and the scripts it produces.

import { appendFileSync, closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import path from "node:path";
import { getAddressDetails, Lucid, type LucidEvolution, type Script, type UTxO } from "@lucid-evolution/lucid";
import { KEYS_DIR, REPO_ROOT, loadConfig } from "./config.js";
import { providerFromConfig } from "./provider.js";
import { bookTokenOf, lendingScript, poolAddress, poolScript, testTokens, unit, USDCX, type Asset, type LoanConfig } from "./lending.js";
import { loansFor, shardHolds, shardsOf, type Loans } from "./loans.js";
import { koios } from "./koios.js";
import { drepShareScript, type ShareParams } from "./drep-payout.js";

/** Values for the next preprod deployment (open question 6). The borrow limit
 *  and liquidation settings follow our mainnet simulation
 *  (November 19, 2026): a 40%
 *  limit for the capped alpha, liquidation past 65%, a 5% bonus, half a loan
 *  per liquidation. A recorded deployment keeps the values it opened with. */
export const PREPROD_TEST_VALUES = {
  maxAgeMs: 3_600_000,
  maxLtvBps: 4_000,
  // The interest curve and the split take their defaults (CURVE_DEFAULTS,
  // SPLIT_DEFAULTS in lending.ts); the DRep pot and treasury are set to the
  // test wallet below, test only.
  liqThresholdBps: 6_500,
  liqBonusBps: 500,
  closeFactorBps: 5_000,
  dustUnits: 1_000_000,
};

/** The DRep share payout for the next preprod deployment (docs/drep-share.md).
 *  The poster is the keeper's wallet (it posts each epoch on its host); the
 *  guardian is the test wallet. Preprod test values, not proposals: mainnet
 *  uses a multisig poster and an independent guardian (open question 9). */
export const PREPROD_SHARE_VALUES = {
  posterAddress: "addr_test1qrqn0e8f56mf3hvv39dkvncmakpl0fseyhh9avsggq9vws893fx5juf2f86rhe9vxcuwkkur74p54tjwedz6583l3rfqdgnwyx",
  windowMs: 24 * 3_600_000, // challenge window: one day
  claimMs: 10 * 24 * 3_600_000, // claims stay open ten days (two preprod epochs)
  capBps: 2_000, // no DRep takes more than 20% of an epoch's payout
};

/** The drep_share parameters for a loan config whose pool token is fixed. */
export function shareParamsFor(c: LoanConfig, guardian: string): ShareParams {
  // drep_share recognizes the book by its token being under the pool tokens
  // policy (docs/drep-share.md, section 7); a book token from any other policy
  // would let a lender deposit pass as a return to lenders.
  if (bookTokenOf(c).policy !== c.poolToken.policy) throw new Error("the book token must be under the pool tokens policy for the DRep share payout");
  const poster = getAddressDetails(PREPROD_SHARE_VALUES.posterAddress).paymentCredential!.hash;
  const { windowMs, claimMs, capBps } = PREPROD_SHARE_VALUES;
  return { stable: c.stable, poolToken: c.poolToken, poster, guardian, windowMs, claimMs, capBps };
}

/** The stablecoin for a new deployment: the test tUSD (default) or Circle's
 *  USDCx (`stable: "usdcx"`). A recorded deployment keeps its own. */
export type StableChoice = "tusd" | "usdcx";

export async function preprod(opts: { stable?: StableChoice } = {}) {
  const cfg = loadConfig();
  const net = cfg.network.toLowerCase();
  const wallet = JSON.parse(readFileSync(path.join(KEYS_DIR, `${net}-wallet.json`), "utf8")) as { mnemonic: string; address: string };
  const ownerKey = getAddressDetails(wallet.address).paymentCredential!.hash;
  const lucid: LucidEvolution = await Lucid(providerFromConfig(cfg), cfg.network);
  lucid.selectWallet.fromSeed(wallet.mnemonic);

  const depFile = path.join(REPO_ROOT, "deployments", `${net}.json`);
  const dep = existsSync(depFile) ? JSON.parse(readFileSync(depFile, "utf8")) : { vaults: [] };
  const save = () => writeJsonAtomic(depFile, dep);

  /** The loan config: as recorded, or the test values with this wallet's test
   *  tokens, named for the next deployment after any in `loansHistory`. */
  const recorded = dep.loans?.config as LoanConfig | undefined;
  const t = testTokens(ownerKey, (dep.loansHistory?.length ?? 0) + 1);
  const usdcx = (USDCX as Record<string, Asset>)[cfg.network];
  if (opts.stable === "usdcx" && !usdcx) throw new Error(`no USDCx known for ${cfg.network}`);
  const stable = opts.stable === "usdcx" ? usdcx! : t.tUSD;
  const loanCfg: LoanConfig = recorded ?? {
    stable, poolToken: t.pool, oracleToken: t.oracle, ...PREPROD_TEST_VALUES,
    // drepPot is a placeholder: `loans open` replaces it with the drep_share
    // address once the seed fixes the pool token. Test only: the treasury's
    // share goes to the test wallet.
    drepPot: wallet.address, treasury: wallet.address,
  };
  const l: Loans = loansFor(loanCfg, cfg.network);
  const { lending, pool } = l;

  const v0File = path.join(REPO_ROOT, "deployments", "scripts", "lending-v0.json");
  const v0 = JSON.parse(readFileSync(v0File, "utf8")) as { hash: string; type: "PlutusV3"; cborHex: string };
  const lendingV0: Script = { type: v0.type, script: v0.cborHex };

  const state = async () => {
    const shards = shardsOf(l, await lucid.utxosAt(l.poolAddress));
    // The largest shard, for display and for "1 over the limit" checks; loan
    // transactions choose their own shard with pickShard.
    const poolUtxo = shards.reduce<UTxO | undefined>((m, u) => (!m || shardHolds(l, u) > shardHolds(l, m) ? u : m), undefined);
    const book = (await lucid.utxosAtWithUnit(l.bookAddress, unit(bookTokenOf(loanCfg))))[0];
    // The price feed is found by its token wherever it sits (the deployer
    // wallet, or the keeper's wallet when the keeper posts prices).
    // Only "not found" means there is no feed; any other error (the provider
    // down, a timeout) is thrown, so it is not mistaken for a missing feed (audit O6).
    const oracle = await lucid.utxoByUnit(unit(loanCfg.oracleToken)).catch((e: unknown) => {
      if (/unit not found/i.test(String((e as Error)?.message ?? e))) return undefined;
      throw new Error(`could not read the price feed: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
    });
    return { shards, poolUtxo, book, oracle };
  };

  /** The recorded DRep share payout, if this deployment has one. */
  const shareParams = dep.drepShare?.params as ShareParams | undefined;
  const share = shareParams ? { params: shareParams, script: drepShareScript(shareParams), address: dep.drepShare.address as string } : undefined;

  return { cfg, net, wallet, ownerKey, lucid, dep, depFile, save, isOpen: !!recorded, l, lendingV0, state, share, k: koios(cfg) };
}

/** A transaction was sent but not seen on chain in time. It may still land, so
 *  nothing built from the same inputs may be sent until it is checked. */
export class SubmittedNotSeen extends Error {
  constructor(readonly txHash: string) {
    super(`submitted ${txHash} but not seen on chain within 3 minutes; check before retrying`);
  }
}

export async function submitAndRecord(
  p: Awaited<ReturnType<typeof preprod>>,
  tx: { complete: () => Promise<any> },
  log: Record<string, unknown>,
  opts: { keeper?: boolean } = {},
) {
  const built = await tx.complete();
  const txHash = await (await built.sign.withWallet().complete()).submit();
  // Record as soon as it is sent, so a lost connection while waiting cannot lose the entry.
  const entry = { ...log, txHash, at: new Date().toISOString() };
  if (opts.keeper) appendKeeperLog(p, entry);
  else recordLog(p, entry);
  const ok = await waitConfirmed(p, txHash);
  console.log(`confirmed     : ${ok ? "yes" : "not yet"} https://preprod.cardanoscan.io/transaction/${txHash}`);
  // Sent but not seen on chain in time: say so, rather than report success (audit O6).
  // It may still land; the log entry above already records it.
  if (!ok) throw new SubmittedNotSeen(txHash);
  return txHash;
}

/** The keeper's own log: one JSON line per price post or liquidation, next to
 *  the deployment record but not in it (gitignored). The record keeps what was
 *  deployed; this keeps what the keeper did, which grows all day. */
export const keeperLogFile = (p: { depFile: string }) => p.depFile.replace(/\.json$/, ".keeper.jsonl");

export function appendKeeperLog(p: { depFile: string }, entry: Record<string, unknown>) {
  appendFileSync(keeperLogFile(p), JSON.stringify(entry) + "\n");
}

/** Write a file so a reader sees the old or the new content, never half of it:
 *  a temporary file unique to this process, flushed to disk, then renamed over
 *  (audit 2026-11-30 O8, O9). */
export function writeTextAtomic(file: string, text: string) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const fd = openSync(tmp, "w");
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, file);
}

/** Write JSON through writeTextAtomic. */
export function writeJsonAtomic(file: string, obj: unknown) {
  writeTextAtomic(file, JSON.stringify(obj, null, 2) + "\n");
}

/** Append one log entry to the deployment record as it is on disk now, not as
 *  this process read it at start. A long-running keeper otherwise overwrites
 *  what vault:mint, loans open or retire wrote in the meantime. If the record
 *  now names a different lending script, the entry is not written. */
export function recordLog(p: Awaited<ReturnType<typeof preprod>>, entry: Record<string, unknown>) {
  const mine = p.dep.loans ?? {};
  mine.log ??= [];
  mine.log.push(entry);
  p.dep.loans = mine;
  const fresh = existsSync(p.depFile) ? JSON.parse(readFileSync(p.depFile, "utf8")) : { vaults: [] };
  if (fresh.loans?.lendingHash && mine.lendingHash && fresh.loans.lendingHash !== mine.lendingHash) {
    console.log("record        : the deployment record changed since start (new lending script); entry not written");
    return;
  }
  const { log: _old, ...mineFields } = mine;
  fresh.loans = { ...mineFields, ...fresh.loans, log: [...(fresh.loans?.log ?? []), entry] };
  writeJsonAtomic(p.depFile, fresh);
}

/** Poll until the transaction is on chain, up to `ms`, so the next step reads state that includes it. */
export async function waitConfirmed(p: Awaited<ReturnType<typeof preprod>>, txHash: string, ms = 180_000): Promise<boolean> {
  const until = Date.now() + ms;
  for (;;) {
    if (await p.k.txConfirmed(txHash).catch(() => false)) return true;
    if (Date.now() > until) return false;
    await new Promise((r) => setTimeout(r, 10_000));
  }
}
