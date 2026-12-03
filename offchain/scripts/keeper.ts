// The keeper bot on preprod: liquidate loans past the threshold.
//
//   npm run keeper                                   (dry run: show what it would do)
//   npm run keeper -- --submit                       (liquidate, once)
//   npm run keeper -- --submit --watch [--every 60]  (keep going)
//   options: --min-profit P   skip liquidations earning under P tUSD (default 0)
//            --post-price     if the price is stale and this wallet holds the
//                             oracle token, post a CoinGecko price first
//            --price-every M  post a new price once the last is M minutes old
//                             (default 10). Our liquidation cascade simulation
//                             (November 23, 2026) found
//                             bad debt near zero with prices 5 to 15 minutes
//                             old and about 2% at 60.
//            --warn-below N   warn each pass while the wallet holds under N of
//                             the stablecoin (default 20); it repays loans with it
//            --sync-above B   sync the book's rate when it is B basis points or
//                             more from what the shards support (default 25;
//                             0 turns it off). Borrows and repays move the pool's
//                             use without touching the book, so its rate drifts.
//            --accrue-above B move a loan onto the book's rate (Accrue, which
//                             anyone may run) when its own rate is B basis points
//                             or more away (default 25; 0 turns it off), up to 3
//                             loans a pass. A loan otherwise keeps the rate of its
//                             last touch, which a borrower could time to be low.
//
// A price over 20% from the posted one is posted only after a second reading a
// minute later agrees within 1%, so one bad reading cannot move the feed and a
// real crash does not freeze liquidations. A failed price fetch is logged and
// the pass goes on to liquidate with the price already posted, while it lasts.
//
// Price posts and liquidations are logged to deployments/<network>.keeper.jsonl
// (gitignored), not to the deployment record.
//
// Repays with this wallet's stablecoin (tUSD, or USDCx it must already hold) and keeps the seized ADA. Never liquidates at
// a loss unless --min-profit is negative.

import { RATE_MAX_AGE_DEFAULT_MS, readBook, readPosition, readPriceFeed, stableSymbol, unit } from "../src/lending.js";
import { budgetOf, plan, positions, round } from "../src/keeper.js";
import { accrue, postPrice, rateOver, sync, window } from "../src/loans.js";
import { decidePrice, moveOf, priceDue, syncDue, toAccrue } from "../src/keeper-policy.js";
import { preprod, submitAndRecord } from "../src/preprod-loans.js";
import { settle } from "../src/exit.js";
import { REPO_ROOT } from "../src/config.js";
import { walletLockFile, withWalletLock } from "../src/wallet-lock.js";

const args = process.argv.slice(2);
const has = (f: string) => args.includes(f);
const value = (f: string) => (has(f) ? args[args.indexOf(f) + 1] : undefined);
const tusd = (n: bigint) => (Number(n) / 1e6).toFixed(2);
const minProfit = BigInt(Math.round(Number(value("--min-profit") ?? "0") * 1e6));
const every = Number(value("--every") ?? "60") * 1000;
const warnBelow = BigInt(Math.round(Number(value("--warn-below") ?? "20") * 1e6));
const syncAbove = BigInt(Math.round(Number(value("--sync-above") ?? "25")));
const accrueAbove = BigInt(Math.round(Number(value("--accrue-above") ?? "25")));

const p = await preprod();
const sym = stableSymbol(p.l.cfg);
const { l, lucid } = p;
const refs = (hash: string) => p.k.credentialUtxos(hash);
if (!p.isOpen) {
  console.log("no loan deployment recorded; nothing to watch");
  { await settle(); process.exit(0); }
}

/** Post a new price at least this often (milliseconds). */
const priceEvery = Number(value("--price-every") ?? "10") * 60_000;

async function coingecko(): Promise<bigint> {
  let last: unknown;
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=cardano&vs_currencies=usd", { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`CoinGecko HTTP ${res.status}`);
      const usd = (await res.json())?.cardano?.usd;
      if (typeof usd !== "number" || !(usd > 0)) throw new Error(`CoinGecko returned no usable price (${JSON.stringify(usd)})`);
      const px = BigInt(Math.round(usd * 1e6));
      if (px < 10_000n || px > 100_000_000n) throw new Error(`CoinGecko price ${usd} is outside 0.01 to 100 USD`);
      return px;
    } catch (e) {
      last = e;
      // Each failure is logged, not swallowed (audit O6).
      console.log(`${new Date().toISOString()} CoinGecko attempt ${i + 1} of 3 failed: ${(e as Error)?.message ?? e}`);
      if (i < 2) await new Promise((r) => setTimeout(r, 5_000 * (i + 1)));
    }
  }
  throw last;
}

/** Post a CoinGecko price when the feed nears its maximum age, if asked and allowed. */
async function freshPrice() {
  const { oracle } = await p.state();
  if (!oracle || !has("--post-price")) return;
  if (oracle.address !== p.wallet.address) {
    console.log(`${new Date().toISOString()} the price feed is held by another wallet; not posting`);
    return;
  }
  const posted = readPriceFeed(oracle.datum!);
  const age = Date.now() - Number(posted.postedAt);
  if (!priceDue(age, priceEvery, l.cfg.maxAgeMs)) return; // still fresh
  const first = await coingecko();
  let call = decidePrice(posted.price, first, undefined);
  if (!call.post) {
    const move = (moveOf(posted.price, first) * 100).toFixed(1);
    console.log(`ALERT: price ${tusd(first)} is ${move}% from the posted ${tusd(posted.price)}; checking again in a minute before posting`);
    await new Promise((res) => setTimeout(res, 60_000));
    call = decidePrice(posted.price, first, await coingecko());
  }
  if (!call.post) {
    console.log(`ALERT: not posting (${call.reason}); the feed lapses ${Math.max(0, Math.round((l.cfg.maxAgeMs - age) / 60_000))} min from now unless a price is posted by hand`);
    return;
  }
  const px = call.price;
  console.log(`${call.confirmed ? "ALERT: confirmed large move, " : ""}posting price ${tusd(px)} USD per ADA (previous ${tusd(posted.price)}, ${Math.round(age / 60_000)} min old)`);
  await submitAndRecord(p, postPrice(lucid, oracle, l, px, Date.now()), { action: "price (keeper)", price: px.toString(), ...(call.confirmed ? { confirmedMove: true } : {}) }, { keeper: true });
}

/** Bring the book's rate up to date when it has drifted from what the shards support. */
async function syncRate() {
  if (syncAbove <= 0n) return;
  const st = await p.state();
  if (!st.book) return;
  const b = readBook(st.book.datum!);
  const was = b.rate;
  const want = rateOver(l, st.shards);
  const age = { ms: Date.now() - Number(b.rateAt), maxMs: l.cfg.rateMaxAgeMs ?? RATE_MAX_AGE_DEFAULT_MS };
  if (!syncDue(was, want, syncAbove, b.rateAt > 0n ? age : undefined)) return;
  const s = sync(lucid, l, { book: st.book, shards: st.shards });
  console.log(`syncing the book's rate: ${Number(was) / 100}% to ${Number(s.rate) / 100}% a year (the shards support ${Number(want) / 100}%)`);
  await submitAndRecord(p, s.tx, { action: "sync (keeper)", from: was.toString(), to: s.rate.toString() }, { keeper: true });
}

async function dryRun(at: string) {
  const { oracle } = await p.state();
  if (!oracle) return console.log(`${at} no price feed`);
  const { price } = readPriceFeed(oracle.datum!);
  let to: bigint;
  try {
    to = BigInt(window(lucid, l, oracle, Date.now()).to);
  } catch (e) {
    return console.log(`${at} ${(e as Error).message}`);
  }
  const pl = plan(l, await positions(lucid, l, refs), price, to, await budgetOf(lucid, l), minProfit);
  console.log(`${at} price ${tusd(price)}, ${pl.healthy} healthy, ${pl.candidates.length} to liquidate, ${pl.skipped.length} skipped (dry run)`);
  for (const c of pl.candidates)
    console.log(`  ${c.ref}: owes ${tusd(c.due)} on ${tusd(c.collateral)} ADA (${c.ltvBps / 100}%), repay ${tusd(c.repay)}, take ${tusd(c.seize)} ADA${c.closes ? ", closes" : ""}, about ${tusd(c.profit)} ${sym} gain`);
  for (const s of pl.skipped) console.log(`  skip ${s.ref}: ${s.reason}`);
}

/** The wallet's stablecoin, which every liquidation repays with. */
async function float(): Promise<bigint> {
  const stable = unit(l.cfg.stable);
  return (await lucid.wallet().getUtxos()).reduce((s, u) => s + (u.assets[stable] ?? 0n), 0n);
}

async function once() {
  const at = new Date().toISOString();
  const held = await float();
  if (held < warnBelow)
    console.log(`${at} warning: the wallet holds ${tusd(held)} ${sym}, under ${tusd(warnBelow)}; liquidations repay with it, so top it up`);
  if (!has("--submit")) return dryRun(at);
  // A failed price fetch must not stop liquidations while the posted price is still good.
  try {
    await freshPrice();
  } catch (e) {
    console.log(`${at} price not refreshed: ${(e as Error).message}; liquidating with the posted price`);
  }
  const r = await round(lucid, l, {
    load: async () => {
      const s = await p.state();
      return { shards: s.shards, oracle: s.oracle, book: s.book };
    },
    now: () => Date.now(),
    send: (tx) => submitAndRecord(p, tx, { action: "liquidate (keeper)" }, { keeper: true }),
    refs,
    minProfit,
    log: (line) => console.log(`  ${line}`),
  });
  console.log(`${at} ${r.done.length} liquidated, ${r.failed.length} failed, ${r.skipped.length} skipped, ${r.healthy} healthy${r.stopped ? `; stopped: ${r.stopped}` : ""}`);
  try {
    await syncRate();
  } catch (e) {
    console.log(`${at} sync failed: ${(e as Error).message}`);
  }
  try {
    await accrueDrifted();
  } catch (e) {
    console.log(`${at} accrue failed: ${(e as Error).message}`);
  }
}

/** Move loans whose rate is far from the book's onto it, a few a pass. */
async function accrueDrifted() {
  if (accrueAbove <= 0n) return;
  let st = await p.state();
  if (!st.book || st.shards.length === 0) return;
  const bookRate = readBook(st.book.datum!).rate;
  const loans = (await positions(lucid, l, refs)).map((u) => {
    const f = readPosition(u.datum!);
    return { item: u, debt: f.debt, rate: f.rate };
  });
  for (const position of toAccrue(loans, bookRate, accrueAbove, 3)) {
    st = await p.state();
    const was = readPosition(position.datum!).rate;
    const a = accrue(lucid, l, { position, poolUtxo: st.shards[0]!, book: st.book!, now: Date.now() });
    console.log(`accruing ${position.txHash}#${position.outputIndex}: ${Number(was) / 100}% to ${Number(a.rate) / 100}% a year`);
    await submitAndRecord(p, a.tx, { action: "accrue (keeper)", from: was.toString(), to: a.rate.toString() }, { keeper: true });
  }
}

/** A pass holds the wallet's lock (the epoch payout job spends from the same
 *  wallet); if the job holds it for long, this pass is skipped. */
async function pass() {
  if (!has("--submit")) return once();
  try {
    await withWalletLock(walletLockFile(REPO_ROOT), once, { waitMs: 10 * 60_000 });
  } catch (e) {
    if (!/the wallet is busy/.test((e as Error).message)) throw e;
    console.log(`${new Date().toISOString()} pass skipped: ${(e as Error).message}`);
  }
}

if (!has("--watch")) await pass();
else
  for (;;) {
    try {
      await pass();
    } catch (e) {
      console.log(`${new Date().toISOString()} error: ${(e as Error).message}`);
    }
    await new Promise((r) => setTimeout(r, every));
  }
