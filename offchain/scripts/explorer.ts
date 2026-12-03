// The public testnet explorer's data: one JSON file with the preprod
// deployment's contracts, pool, loans, price feed, Assemblies and recent
// activity, read from the chain. Read only: it signs and submits nothing.
//
//   npx tsx scripts/explorer.ts <out.json>
//
// Run on the keeper's host every few minutes; the page at concredo.finance/testnet
// fetches the file, so visitors never call Koios themselves.

import { existsSync, readFileSync } from "node:fs";
import { getAddressDetails, validatorToScriptHash } from "@lucid-evolution/lucid";
import { owed, readBook, readPosition, readPriceFeed, readShard, stableSymbol } from "../src/lending.js";
import { positions } from "../src/keeper.js";
import { shardHolds } from "../src/loans.js";
import { keeperLogFile, preprod, writeJsonAtomic } from "../src/preprod-loans.js";
import { settle } from "../src/exit.js";

const out = process.argv[2];
if (!out) throw new Error("usage: explorer.ts <out.json>");

const p = await preprod();
const { l, lucid, dep } = p;
if (!p.isOpen) throw new Error("no loan deployment recorded");
const cfg = l.cfg;
const sym = stableSymbol(cfg);
const num = (n: bigint, d = 6) => Number(n) / 10 ** d;
const now = BigInt(Date.now());

// Price feed
const st = await p.state();
const feed = st.oracle?.datum ? readPriceFeed(st.oracle.datum) : undefined;
const price = feed?.price;

// Pool: cash in the shards, debt counted at the last touch, the book's rate
const figures = st.shards.map((u) => readShard(u.datum!));
const cash = st.shards.reduce((s, u) => s + shardHolds(l, u), 0n);
const shardDebt = figures.reduce((s, f) => s + f.debt, 0n);
const book = st.book?.datum ? readBook(st.book.datum) : undefined;

// Loans, each at its Assembly's stake credential
const vaults = (dep.vaults ?? []) as Array<{ scriptHash: string; stakeAddress: string; drepId: string; pool: string; createdAt?: string }>;
const byHash = new Map(vaults.map((v) => [v.scriptHash, v]));
const ps = await positions(lucid, l, (h) => p.k.credentialUtxos(h));
const loans = ps.map((u) => {
  const f = readPosition(u.datum!);
  const due = owed(cfg, f.debt, f.since, now, f.rate);
  const collateral = u.assets.lovelace;
  const value = price ? (collateral * price) / 1_000_000n : 0n;
  const ltvBps = value > 0n ? Number((due * 10_000n) / value) : null;
  const stake = getAddressDetails(u.address).stakeCredential?.hash;
  const v = stake ? byHash.get(stake) : undefined;
  return {
    ref: `${u.txHash}#${u.outputIndex}`,
    collateralAda: num(collateral),
    owes: num(due),
    ratePct: Number(f.rate) / 100,
    ltvPct: ltvBps == null ? null : ltvBps / 100,
    status: f.debt === 0n ? "nothing borrowed" : ltvBps == null ? "no price" : ltvBps > (cfg.liqThresholdBps ?? 0) ? "can be liquidated" : ltvBps > cfg.maxLtvBps ? "over the borrow limit" : "healthy",
    assembly: v?.stakeAddress ?? null,
    since: f.debt === 0n ? null : new Date(Number(f.since)).toISOString(),
  };
});

// Assemblies: delegation and ADA as the chain reports them
const info = vaults.length
  ? ((await p.k.post("account_info", { _stake_addresses: vaults.map((v) => v.stakeAddress) })) as Array<{
      stake_address: string; status: string; delegated_drep: string | null; delegated_pool: string | null; total_balance: string; rewards_available: string;
    }>)
  : [];
const assemblies = vaults.map((v) => {
  const a = info.find((r) => r.stake_address === v.stakeAddress);
  return {
    stakeAddress: v.stakeAddress,
    scriptHash: v.scriptHash,
    boundDrep: v.drepId,
    boundPool: v.pool,
    registered: a?.status === "registered",
    delegatedDrep: a?.delegated_drep ?? null,
    delegatedPool: a?.delegated_pool ?? null,
    keepsDelegation: !!a && a.delegated_drep === v.drepId && a.delegated_pool === v.pool,
    ada: a ? num(BigInt(a.total_balance)) : null,
    rewardsAda: a ? num(BigInt(a.rewards_available)) : null,
    loans: loans.filter((x) => x.assembly === v.stakeAddress).length,
    createdAt: v.createdAt ?? null,
  };
});

// Recent activity: the deployment log and the keeper's log, newest first
type Entry = { action: string; txHash?: string; at: string };
const logged: Entry[] = [...((dep.loans?.log ?? []) as Entry[]), ...((dep.lending?.log ?? []) as Entry[])];
// Each Assembly's creation (its creation-mint transaction when it has one)
for (const v of dep.vaults ?? []) {
  const m = (v as { mint?: { txHash?: string; mintedAt?: string } }).mint;
  const x = v as { txHash?: string; createdAt?: string };
  const txHash = m?.txHash ?? x.txHash;
  const at = x.createdAt ?? m?.mintedAt;
  if (txHash && at) logged.push({ action: "assembly created", txHash, at });
}
const kf = keeperLogFile(p);
if (existsSync(kf)) for (const line of readFileSync(kf, "utf8").split("\n")) {
  try { const e = JSON.parse(line) as Entry; if (e.at) logged.push(e); } catch { /* skip partial lines */ }
}
// Price posts come every half hour and would crowd out everything else: keep the latest 5.
const dated = logged.filter((e) => e.txHash && e.at).sort((a, b) => b.at.localeCompare(a.at));
const prices = dated.filter((e) => e.action.startsWith("price")).slice(0, 5);
const activity = [...dated.filter((e) => !e.action.startsWith("price")), ...prices]
  .sort((a, b) => b.at.localeCompare(a.at))
  .slice(0, 25)
  .map((e) => ({ action: e.action, txHash: e.txHash, at: e.at }));

const loansDep = dep.loans as { lendingHash: string; poolHash: string; bookHash: string; poolTokensPolicy?: string };
writeJsonAtomic(out, {
  version: 1,
  network: p.net,
  generatedAt: new Date().toISOString(),
  stable: sym,
  contracts: {
    lending: loansDep.lendingHash,
    pool: loansDep.poolHash,
    book: loansDep.bookHash,
    poolTokens: loansDep.poolTokensPolicy ?? null,
    assemblyMint: dep.vaultMint?.policyId ?? null,
    lendingCheck: validatorToScriptHash(l.lending),
    compiler: dep.vaultMint?.compiler ?? null,
    plutus: dep.vaultMint?.plutus ?? null,
  },
  params: {
    borrowLimitPct: cfg.maxLtvBps / 100,
    liquidationPct: (cfg.liqThresholdBps ?? 0) / 100,
    liquidationBonusPct: (cfg.liqBonusBps ?? 0) / 100,
    drepSharePct: (cfg as { drepBps?: number }).drepBps != null ? (cfg as { drepBps: number }).drepBps / 100 : null,
    priceMaxAgeMin: cfg.maxAgeMs / 60_000,
  },
  price: feed ? { usdPerAda: num(feed.price), postedAt: new Date(Number(feed.postedAt)).toISOString() } : null,
  pool: {
    cash: num(cash),
    lent: num(shardDebt),
    usePct: cash + shardDebt > 0n ? Number((shardDebt * 10_000n) / (cash + shardDebt)) / 100 : 0,
    ratePct: book ? Number(book.rate) / 100 : null,
    shards: st.shards.length,
    drepDue: num(figures.reduce((s, f) => s + f.drepDue, 0n)),
    reserve: num(figures.reduce((s, f) => s + f.reserve, 0n)),
  },
  loans,
  assemblies,
  activity,
});
console.log(`wrote ${out}: ${loans.length} loans, ${assemblies.length} Assemblies, ${activity.length} recent transactions`);
await settle();
