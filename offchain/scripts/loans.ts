// The preprod stablecoin pool, its book and the test price feed.
//
//   npm run loans -- open  [--stable usdcx] [--supply N] [--spare N] [--shards N] [--usd P] [--submit]
//   npm run loans -- shard [--supply N] [--submit]   (add one pool shard)
//   npm run loans -- price [--usd P] [--submit]
//   npm run loans -- sync [--submit]                 (bring the book's rate up to date)
//   npm run loans -- collect [--submit]              (pay the DRep pot and the reserve above its floor)
//   npm run loans -- redeem [--shares N|all] [--submit]  (a lender takes stablecoin back for shares)
//   npm run loans -- oracle-to <address> [--submit]  (hand the price feed to the keeper's wallet)
//   npm run loans -- status
//
// open  : mints the test tokens (tUSD, POOL, ORACLE) under a native policy
//         signed by the test wallet, opens the pool with N tUSD (default 5,000),
//         leaves --spare tUSD in the wallet for paying interest (default 100),
//         and posts the first price. Records the loan config in
//         deployments/preprod.json; every later script hash follows from it.
// price : posts a new price. Without --usd it reads ADA/USD from CoinGecko's
//         public price API, so the test feed tracks the real price.
//
// The preprod feed is a test feed: one key posts the price. Several feeds, a
// halt on disagreement and a fallback are open question 6.

import { validatorToAddress, validatorToScriptHash } from "@lucid-evolution/lucid";
import { addShard, addShardMint, collect, openPool, poolValue, postPrice, rateOver, redeem, shardHolds, sync, worthOf } from "../src/loans.js";
import { splitOf, readBook, readShard, curveOf, readPriceFeed, stableSymbol, unit, BOOK_LIMITS_DEFAULTS, bookLimitsOf, type LoanConfig } from "../src/lending.js";
import { preprod, shareParamsFor, submitAndRecord, SubmittedNotSeen, PREPROD_TEST_VALUES, type StableChoice } from "../src/preprod-loans.js";
import { drepShareScript } from "../src/drep-payout.js";
import { settle } from "../src/exit.js";
import { REPO_ROOT } from "../src/config.js";
import { holdWalletLockUntilExit, walletLockFile } from "../src/wallet-lock.js";

const [cmd, ...args] = process.argv.slice(2);
const submit = args.includes("--submit");
const value = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
const has = (flag: string) => args.includes(flag);
const tusd = (n: string) => BigInt(Math.round(Number(n) * 1e6));

const choice = (value("--stable") ?? "tusd").toLowerCase();
if (choice !== "tusd" && choice !== "usdcx") throw new Error("--stable must be tusd or usdcx");
// Submitting spends from the wallet the keeper and the epoch job use: hold its
// lock for the whole run (audit 2026-11-30 O9). A dry run needs no lock.
if (submit) await holdWalletLockUntilExit(walletLockFile(REPO_ROOT));
const p = await preprod({ stable: choice as StableChoice });
const { l } = p;
const sym = stableSymbol(l.cfg);
const minted = sym === "tUSD"; // only the test tUSD can be minted by the test wallet

/** The ADA price a post may carry, in micro-USD: 0.01 to 100 USD (audit O6). A
 *  zero or absurd price would make every loan liquidatable or none. */
const PRICE_MIN = 10_000n, PRICE_MAX = 100_000_000n;
function bounded(px: bigint, from: string): bigint {
  if (px < PRICE_MIN || px > PRICE_MAX) throw new Error(`price ${Number(px) / 1e6} USD per ADA from ${from} is outside ${Number(PRICE_MIN) / 1e6} to ${Number(PRICE_MAX) / 1e6}; refusing`);
  return px;
}

async function price(): Promise<bigint> {
  if (has("--usd")) return bounded(tusd(value("--usd") ?? ""), "--usd");
  const res = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=cardano&vs_currencies=usd", { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`CoinGecko HTTP ${res.status}; pass --usd P instead`);
  const usd = (await res.json())?.cardano?.usd;
  if (typeof usd !== "number" || !Number.isFinite(usd)) throw new Error(`CoinGecko returned no usable price (${JSON.stringify(usd)}); pass --usd P instead`);
  console.log(`ADA/USD       : ${usd} (CoinGecko, ${new Date().toISOString()})`);
  return bounded(BigInt(Math.round(usd * 1e6)), "CoinGecko");
}

console.log(`lending script: ${validatorToScriptHash(l.lending)}`);
console.log(`pool script   : ${validatorToScriptHash(l.pool)}  ${l.poolAddress}`);
console.log(`stablecoin    : ${sym} ${unit(l.cfg.stable)}`);
console.log(`test values   : price good for ${l.cfg.maxAgeMs / 60_000} min, max LTV ${l.cfg.maxLtvBps / 100}%, interest ${curveOf(l.cfg).base / 100}% idle to ${(curveOf(l.cfg).base + curveOf(l.cfg).slope1) / 100}% at ${curveOf(l.cfg).kink / 100}% use`);

if (cmd === "status") {
  const { shards, oracle } = await p.state();
  if (!shards.length) console.log("pool          : not open");
  const total = shards.reduce((t, u) => t + shardHolds(l, u), 0n);
  if (shards.length) console.log(`pool          : ${shards.length} shard${shards.length === 1 ? "" : "s"}, ${Number(total) / 1e6} ${sym} in all`);
  for (const u of shards) {
    const f = readShard(u.datum!);
    console.log(`  shard       : ${Number(shardHolds(l, u)) / 1e6} ${sym} cash, ${Number(f.debt) / 1e6} debt, ${Number(f.drepDue) / 1e6} owed to the DRep pot, ${Number(f.reserve) / 1e6} reserve, at ${u.txHash}#${u.outputIndex}`);
  }
  const bk = (await p.state()).book;
  if (bk) console.log(`rate          : book ${Number(readBook(bk.datum!).rate) / 100}% a year; from the shards now ${Number(rateOver(l, shards)) / 100}%`);
  if (oracle) {
    const f = readPriceFeed(oracle.datum!);
    console.log(`oracle        : ${Number(f.price) / 1e6} USD per ADA, posted ${new Date(Number(f.postedAt)).toISOString()}`);
  }
  { await settle(); process.exit(0); }
}

let tx;
let then: (() => Promise<{ complete: () => Promise<any> }>) | undefined; // a second step, built after the first lands
if (cmd === "open") {
  if (p.isOpen) throw new Error("the pool is already recorded in deployments; use `price` or `status`");
  const supply = tusd(value("--supply") ?? "5000");
  const spare = minted ? tusd(value("--spare") ?? "100") : 0n;
  const px = await price();
  const shards = Number(value("--shards") ?? "1");
  console.log(`open          : pool with ${Number(supply) / 1e6} ${sym} in ${shards} shard${shards === 1 ? "" : "s"}${minted ? `, ${Number(spare) / 1e6} tUSD to the wallet` : ", from the wallet's own USDCx"}, price ${Number(px) / 1e6}`);
  if (!submit) {
    console.log("dry run       : the pool's scripts depend on a seed taken from the first transaction, so nothing is built without --submit.");
    { await settle(); process.exit(0); }
  }
  // Two transactions; the second spends a seed from the first, which fixes the
  // pool_tokens policy and with it every loan script hash.
  p.dep.loans = {
    note: minted
      ? "Preprod test values, not proposals (open question 6). tUSD and ORACLE are test tokens under a native policy signed by the test wallet; POOL and BOOK come from the pool_tokens policy bound to tokenSeed."
      : "Preprod test values, not proposals (open question 6). The stablecoin is Circle's USDCx on preprod (bridged from Sepolia USDC through xReserve). ORACLE is a test token under a native policy signed by the test wallet; POOL and BOOK come from the pool_tokens policy bound to tokenSeed.",
    log: [],
  };
  let step = 0;
  // The DRep pot is the drep_share address, known once the seed fixes the pool token.
  const potFor = (c: LoanConfig) => validatorToAddress(p.cfg.network, drepShareScript(shareParamsFor(c, p.ownerKey)));
  const opened = await openPool(p.lucid, p.ownerKey, p.wallet.address, l.cfg, p.cfg.network, supply, spare, px, Date.now(), shards,
    (t) => submitAndRecord(p, t, { action: step++ === 0 ? (minted ? "open (test tokens and price)" : "open (oracle token and price)") : "open (book and shards)" }), potFor);
  const shareParams = shareParamsFor(opened.cfg, p.ownerKey);
  const shareScript = drepShareScript(shareParams);
  p.dep.drepShare = {
    note: "Preprod test values, not proposals (open question 9). Poster: the keeper's wallet; guardian: the test wallet.",
    params: shareParams,
    scriptHash: validatorToScriptHash(shareScript),
    address: validatorToAddress(p.cfg.network, shareScript),
    log: [],
  };
  if (opened.cfg.drepPot !== p.dep.drepShare.address) throw new Error("the pool's DRep pot is not the drep_share address");
  p.dep.loans = {
    ...p.dep.loans,
    // The curve and split are script parameters: record them as resolved, so
    // a change to the code's defaults can never silently change this deployment.
    config: { ...opened.cfg, ...PREPROD_TEST_VALUES, curve: curveOf(opened.cfg), ...splitOf(opened.cfg), bookLimits: bookLimitsOf(opened.cfg) },
    lendingHash: validatorToScriptHash(opened.lending),
    poolHash: validatorToScriptHash(opened.pool),
    poolAddress: opened.poolAddress,
    bookHash: validatorToScriptHash(opened.book),
    poolTokensPolicy: opened.cfg.poolToken.policy,
  };
  p.save();
  console.log(`lending script: ${validatorToScriptHash(opened.lending)}`);
  console.log(`pool script   : ${validatorToScriptHash(opened.pool)}  ${opened.poolAddress}`);
  console.log(`DRep pot      : drep_share ${p.dep.drepShare.scriptHash}  ${p.dep.drepShare.address}`);
  console.log(`pool tokens   : ${opened.cfg.poolToken.policy} (seed ${opened.cfg.tokenSeed!.txHash}#${opened.cfg.tokenSeed!.outputIndex})`);
  { await settle(); process.exit(0); }
} else if (cmd === "shard") {
  if (!p.isOpen) throw new Error("no pool recorded; run `open` first");
  const supply = tusd(value("--supply") ?? "1000");
  const mint = addShardMint(p.lucid, p.ownerKey, l, supply);
  const build = async () => {
    const st = await p.state();
    if (!st.book) throw new Error("no book found for this pool; open a new generation first");
    return addShard(p.lucid, l, supply, { book: st.book, shards: st.shards });
  };
  if (mint) {
    tx = mint;
    then = build;
  } else {
    tx = await build(); // USDCx: the wallet must already hold it
  }
  console.log(`shard         : adds one pool shard holding ${Number(supply) / 1e6} ${sym}`);
} else if (cmd === "sync") {
  const st = await p.state();
  if (!st.book) throw new Error("no book found for this pool");
  const s = sync(p.lucid, l, { book: st.book, shards: st.shards });
  console.log(`sync          : the book's rate goes from ${Number(readBook(st.book.datum!).rate) / 100}% to ${Number(s.rate) / 100}% a year`);
  tx = s.tx;
} else if (cmd === "collect") {
  const st = await p.state();
  const ready = st.shards.map((u) => ({ u, c: collect(p.lucid, l, u) })).find((x) => x.c);
  if (!ready) {
    console.log("collect       : no shard owes anything payable right now");
    { await settle(); process.exit(0); }
  }
  console.log(`collect       : ${Number(ready!.c!.toDrep) / 1e6} ${sym} to the DRep pot, ${Number(ready!.c!.toTreasury) / 1e6} ${sym} to the treasury, from ${ready!.u.txHash}#${ready!.u.outputIndex}`);
  tx = ready!.c!.tx;
} else if (cmd === "redeem") {
  // A lender takes stablecoin back for shares, from the shard with the most
  // cash; as many shares as that shard can pay (run again for the rest).
  const st = await p.state();
  if (!st.book) throw new Error("no book found for this pool");
  const held = (await p.lucid.wallet().getUtxos()).reduce((t, u) => t + (u.assets[l.shareUnit] ?? 0n), 0n);
  const b = readBook(st.book.datum!);
  // The book keeps its share floor (bookLimits); a lender holding everything leaves that much.
  const floor = BigInt((l.cfg.bookLimits ?? BOOK_LIMITS_DEFAULTS).shareFloor);
  const room = b.shares - floor > held ? held : b.shares - floor;
  const asked = value("--shares") === undefined || value("--shares") === "all" ? room : BigInt(value("--shares")!);
  const want = asked > room ? room : asked;
  if (want <= 0n) throw new Error(`nothing to redeem: the wallet holds ${held} shares and the book keeps ${floor}`);
  const from = st.shards.reduce((m, u) => (shardHolds(l, u) > shardHolds(l, m) ? u : m));
  const worth = worthOf(want, b.shares, poolValue(l, st.shards, Date.now()));
  const cash = shardHolds(l, from);
  // A little under what the shard holds: the value grows between now and the transaction's window.
  const shares = worth <= cash ? want : (want * (cash * 99n / 100n)) / worth;
  const r = redeem(p.lucid, l, { book: st.book, shards: st.shards, from, shares });
  console.log(`redeem        : ${shares} of ${held} shares for ${Number(r.paid) / 1e6} ${sym}, from ${from.txHash}#${from.outputIndex}${shares < want ? " (the rest needs another run)" : ""}`);
  tx = r.tx;
} else if (cmd === "oracle-to") {
  // Hand the price feed to another wallet (the keeper's), datum unchanged:
  // whoever holds the oracle token posts prices.
  const to = args.find((x) => x.startsWith("addr"));
  if (!to) throw new Error("usage: npm run loans -- oracle-to <address> [--submit]");
  const { oracle } = await p.state();
  if (!oracle) throw new Error("no oracle UTxO found");
  const mine = await p.lucid.wallet().address();
  if (oracle.address !== mine) throw new Error(`the oracle sits at ${oracle.address}, not this wallet`);
  tx = p.lucid.newTx().collectFrom([oracle]).pay.ToAddressWithData(to, { kind: "inline", value: oracle.datum! }, oracle.assets);
  console.log(`oracle-to     : the price feed (${unit(l.cfg.oracleToken).slice(-16)}) to ${to}`);
} else if (cmd === "price") {
  const { oracle } = await p.state();
  if (!oracle) throw new Error("no oracle UTxO; run `open` first");
  const px = await price();
  tx = postPrice(p.lucid, oracle, l, px, Date.now());
  console.log(`price         : ${Number(px) / 1e6} USD per ADA`);
} else {
  console.error("usage: npm run loans -- open [--stable usdcx] [--shards N]|shard [--supply N]|price|sync|collect|redeem [--shares N]|status [--usd P] [--submit]");
  { await settle(); process.exit(1); }
}

const built = await tx.complete();
console.log(`tx            : built, fee ${Number(built.toTransaction().body().fee()) / 1e6} tADA`);
if (!submit) {
  console.log("dry run       : not submitted. Rerun with --submit.");
  { await settle(); process.exit(0); }
}
await submitAndRecord(p, tx, { action: cmd });
if (then) {
  // Let the first step land before building the second on its outputs.
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 10_000));
    try {
      await submitAndRecord(p, await then(), { action: `${cmd} (book)` });
      break;
    } catch (e) {
      // Once a transaction has been sent, never build and send another: the
      // first may still land, and a second would add, say, a second shard
      // (audit 2026-11-30 O4). Only a failure before sending is retried.
      if (e instanceof SubmittedNotSeen || i === 29) throw e;
    }
  }
}
