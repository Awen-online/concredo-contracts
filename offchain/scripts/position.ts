// Collateral positions and loans through the lending validator v1 on preprod.
//
//   npm run position -- deposit  drep1... [--pool pool1...]... --ada N [--from-shortcut] [--submit]
//   npm run position -- adjust   drep1... [--pool pool1...]... --ada N   [--submit]   (N = new total)
//   npm run position -- move     drep1... [--pool pool1...]... --to drep1... [--to-pool pool1...]... [--submit]
//   npm run position -- withdraw drep1... [--pool pool1...]...           [--submit]
//   npm run position -- borrow   drep1... [--pool pool1...]... --usd N   [--skip-over-check] [--submit]
//   npm run position -- repay    drep1... [--pool pool1...]... --usd N|all [--submit]
//   npm run position -- accrue   drep1... [--pool pool1...]...           [--submit]  (anyone: fold interest, take the book's rate)
//   npm run position -- migrate  drep1... [--pool pool1...]...           [--submit]
//   npm run position -- list
//
// A position lives at the vault's full address: the lending script as payment
// part, the vault as stake part, so the ADA is staked by and votes with that
// vault. The owner is the test wallet's payment key.
//
// --from-shortcut moves ADA left at the test shortcut address (wallet payment
// key, vault stake part; the first preprod vaults were funded that way) into a
// real position.
// migrate moves a v0 position (deployments/scripts/lending-v0.json) to v1 at the
// same vault. Neither changes the stake credential, so staking rewards keep
// their timeline.
//
// Before an adjust, move or borrow is sent, a variant that must fail is built
// first (re-pointed stake part, mismatched DRep, loan over the LTV) and must be
// refused by the script.
//
// An adjust that takes collateral out while a loan is open reads the price,
// which must be fresh (post one with `npm run loans -- price --submit`). One
// that goes 1 tADA under the minimum for the loan must also be refused first.

import { credentialToAddress, Data, getAddressDetails, validatorToScriptHash, type UTxO } from "@lucid-evolution/lucid";
import { bucketIdentity, type BucketParams } from "../src/blueprint.js";
import { hasPositionToken, closePosition, openPosition, positionValue, Action, maxLoan, minCollateral, owed, positionAddress, positionDatum, readPosition, readPriceFeed, stableSymbol } from "../src/lending.js";
import { accrue, adjust, borrow, overLimitShard, pickShard, repay, window } from "../src/loans.js";
import { preprod, recordLog } from "../src/preprod-loans.js";
import { settle } from "../src/exit.js";
import { REPO_ROOT } from "../src/config.js";
import { holdWalletLockUntilExit, walletLockFile } from "../src/wallet-lock.js";

const [cmd, ...args] = process.argv.slice(2);
const submit = args.includes("--submit");
const values = (flag: string) => args.flatMap((a, i) => (args[i - 1] === flag ? [a] : []));
const drepId = args.find((a, i) => a.startsWith("drep") && args[i - 1] !== "--to");
const ada = values("--ada")[0];
const usd = values("--usd")[0];

// Submitting spends from the wallet the keeper and the epoch job use: hold its
// lock for the whole run (audit 2026-11-30 O9). A dry run needs no lock.
if (submit) await holdWalletLockUntilExit(walletLockFile(REPO_ROOT));
const p = await preprod();
const sym = stableSymbol(p.l.cfg);
const { l, lucid, wallet, ownerKey, cfg } = p;
const script = l.lending;

async function vaultParams(drep: string, pools: string[]): Promise<BucketParams> {
  return { ownerKeyHash: ownerKey, drepId: drep, approvedPoolKeyHashes: await Promise.all(pools.map((x) => p.k.poolHexId(x))) };
}

async function ownPosition(at: string): Promise<UTxO> {
  // Only a UTxO holding the position token is a position: anyone can pay a
  // token-less UTxO with a forged record to this address.
  const [u] = (await lucid.utxosAt(at)).filter((x) => x.datum && hasPositionToken(x, script) && readPosition(x.datum).owner === ownerKey);
  if (!u) throw new Error(`no position of this wallet at ${at}`);
  return u;
}

// Refused by the script itself: the evaluator's "failed script execution Spend[...]",
// not any error that happens to contain "Spend" (a builder error such as "Spend
// redeemer index ... has no input" is not a refusal) (audit 2026-11-30 O9).
const refused = (pr: Promise<unknown>) => pr.then(() => false, (e) => /failed script execution\s*Spend/.test(String((e as Error)?.message ?? e)));
const v0Address = (v: BucketParams) => positionAddress(cfg.network, v, p.lendingV0);

if (cmd === "list") {
  for (const v of p.dep.vaults as Array<{ drepId: string; approvedPools: string[]; scriptHash: string }>) {
    const vault = { ownerKeyHash: ownerKey, drepId: v.drepId, approvedPoolKeyHashes: v.approvedPools };
    for (const [tag, addr] of [["v1", positionAddress(cfg.network, vault, script)], ["v0", v0Address(vault)]]) {
      const us = await lucid.utxosAt(addr);
      if (!us.length && tag === "v0") continue;
      const total = us.reduce((s, u) => s + u.assets.lovelace, 0n);
      const debt = us.reduce((s, u) => s + (tag === "v1" && u.datum ? readPosition(u.datum).debt : 0n), 0n);
      console.log(`${tag} vault ${v.scriptHash.slice(0, 12)}...  ${us.length} position(s), ${Number(total) / 1e6} tADA${debt ? `, loan ${Number(debt) / 1e6} ${sym}` : ""}  ${addr}`);
    }
  }
  { await settle(); process.exit(0); }
}

if (!drepId || !["deposit", "adjust", "move", "withdraw", "borrow", "repay", "accrue", "migrate", "claim"].includes(cmd)) {
  console.error("usage: npm run position -- deposit|adjust|move|withdraw|borrow|repay|migrate|claim drep1... [--pool ...] [--ada N] [--usd N|all] [--to drep1...] [--submit]");
  { await settle(); process.exit(1); }
}

type Recorded = { drepId: string; approvedPools: string[]; scriptHash: string; pool?: string };
const recorded = (p.dep.vaults ?? []) as Recorded[];
const samePools = (a: string[], b: string[]) => a.length === b.length && [...a].sort().join() === [...b].sort().join();

/** The vault to act on: the one recorded for this DRep and pools. With no
 *  pools named, the DRep's only recorded vault. A vault that was never created
 *  cannot hold a position, so naming one is refused before anything is built. */
async function chooseVault(drep: string, pools: string[], flag: string): Promise<BucketParams> {
  const mine = recorded.filter((v) => v.drepId === drep);
  if (!pools.length) {
    if (mine.length === 1) return { ownerKeyHash: ownerKey, drepId: drep, approvedPoolKeyHashes: mine[0]!.approvedPools };
    if (!mine.length) throw new Error(`no recorded vault for ${drep}; create one with vault:mint first`);
    throw new Error(`${mine.length} recorded vaults for ${drep}; name one with ${flag}: ${mine.map((v) => v.pool ?? v.approvedPools.join("+")).join(", ")}`);
  }
  const v = await vaultParams(drep, pools);
  if (!mine.some((r) => samePools(r.approvedPools, v.approvedPoolKeyHashes)))
    throw new Error(`no recorded vault for ${drep} with ${flag} ${pools.join(" ")}; create it with vault:mint first`);
  return v;
}

const vault = await chooseVault(drepId, values("--pool"), "--pool");
const here = positionAddress(cfg.network, vault, script);
console.log(`lending script: ${validatorToScriptHash(script)}`);
console.log(`vault         : ${bucketIdentity(vault, cfg.network).scriptHash}`);
console.log(`position addr : ${here}`);

let builder;
let adjusted = false; // the adjust builder attaches the script and signer itself
let extra: Record<string, unknown> = {};
if (cmd === "claim") {
  // Staking rewards sit in this vault's own account. Only the owner can take them.
  const id = bucketIdentity(vault, cfg.network);
  const acct = (await p.k.accountInfo(id.rewardAddress)) as { status?: string; rewards_available?: string } | undefined;
  if (acct?.status !== "registered") throw new Error(`vault ${id.rewardAddress} is not registered; run vault:mint first`);
  const available = BigInt(acct.rewards_available ?? 0);
  console.log(`rewards       : ${Number(available) / 1e6} tADA waiting at ${id.rewardAddress}`);
  const claimTx = () => lucid.newTx().withdraw(id.rewardAddress, available, Data.void()).attach.WithdrawalValidator(id.script);
  const unsigned = await claimTx().complete().then(() => false, () => true);
  console.log(`check         : a claim without the owner's signature ${unsigned ? "refused by the script, as designed" : "NOT REFUSED"}`);
  if (!unsigned) { await settle(); process.exit(1); }
  builder = claimTx().addSigner(wallet.address);
  console.log(`claim         : ${Number(available) / 1e6} tADA to the owner's wallet`);
  extra = { tADA: Number(available) / 1e6, strangerRefused: unsigned };
} else if (cmd === "deposit") {
  let lovelace = ada ? BigInt(Math.round(Number(ada) * 1e6)) : 0n;
  builder = lucid.newTx();
  if (args.includes("--from-shortcut")) {
    const payment = getAddressDetails(wallet.address).paymentCredential!;
    const shortcut = credentialToAddress(cfg.network, payment, { type: "Script", hash: bucketIdentity(vault, cfg.network).scriptHash });
    const us = await lucid.utxosAt(shortcut);
    if (!us.length) throw new Error(`nothing at the shortcut address ${shortcut}`);
    const sum = us.reduce((s, u) => s + u.assets.lovelace, 0n);
    console.log(`from shortcut : ${us.length} UTxO(s), ${Number(sum) / 1e6} tADA at ${shortcut}`);
    builder = builder.collectFrom(us);
    if (!lovelace) lovelace = sum;
  }
  if (!lovelace) throw new Error("--ada N is required");
  builder = openPosition(builder, script, here, positionDatum(ownerKey, vault), lovelace);
  console.log(`deposit       : ${Number(lovelace) / 1e6} tADA`);
} else if (cmd === "migrate") {
  const u = await ownPosition(v0Address(vault));
  console.log(`v0 position   : ${u.txHash}#${u.outputIndex}, ${Number(u.assets.lovelace) / 1e6} tADA`);
  builder = openPosition(lucid.newTx().collectFrom([u], Action.withdraw()).attach.SpendingValidator(p.lendingV0).addSigner(wallet.address),
    script, here, positionDatum(ownerKey, vault), u.assets.lovelace);
  console.log(`migrate       : to v1 at the same vault`);
} else {
  const u = await ownPosition(here);
  const pos = readPosition(u.datum!);
  console.log(`position      : ${u.txHash}#${u.outputIndex}, ${Number(u.assets.lovelace) / 1e6} tADA, loan ${Number(pos.debt) / 1e6} ${sym}`);
  const datum = (v: BucketParams) => positionDatum(ownerKey, v, pos.debt, pos.since, pos.rate);
  if (cmd === "accrue") {
    const { shards, book } = await p.state();
    if (!shards.length || !book) throw new Error("pool not open");
    const a = accrue(lucid, l, { position: u, poolUtxo: pickShard(l, shards), book, now: Date.now() });
    console.log(`accrue        : ${Number(pos.debt) / 1e6} ${sym} at ${Number(pos.rate) / 100}% becomes ${Number(a.due) / 1e6} at the book's ${Number(a.rate) / 100}% (no signature needed)`);
    builder = a.tx;
  } else if (cmd === "borrow" || cmd === "repay") {
    if (!usd) throw new Error("--usd N is required");
    const { shards, oracle, book } = await p.state();
    if (!shards.length || !oracle || !book) throw new Error("pool not open; run `npm run loans -- open` first");
    const want = cmd === "borrow" ? BigInt(Math.round(Number(usd) * 1e6)) : 0n;
    const poolUtxo = pickShard(l, shards, want);
    console.log(`pool shard    : ${poolUtxo.txHash}#${poolUtxo.outputIndex} (one of ${shards.length})`);
    const feed = readPriceFeed(oracle.datum!);
    console.log(`oracle        : ${Number(feed.price) / 1e6} USD per ADA, posted ${new Date(Number(feed.postedAt)).toISOString()}`);
    const step = { position: u, vault, owner: wallet.address, ownerKeyHash: ownerKey, poolUtxo, oracle, book, now: Date.now() };
    if (cmd === "borrow") {
      const amount = BigInt(Math.round(Number(usd) * 1e6));
      const room = maxLoan(l.cfg, u.assets.lovelace, feed.price) - owed(l.cfg, pos.debt, pos.since, BigInt(Date.now()), pos.rate);
      const test = room + 1_000_000n;
      const fit = overLimitShard(l, shards, test);
      if ("cannot" in fit) {
        console.log(`check         : could not run the over-LTV check: ${fit.cannot}. A failed build here would prove nothing about the script.`);
        if (!args.includes("--skip-over-check")) {
          console.log("stopped       : nothing built. Borrow on a smaller Assembly, add a shard, or pass --skip-over-check to borrow without this check.");
          await settle(); process.exit(1);
        }
        console.log("check         : skipped (--skip-over-check)");
      } else {
        const over = await refused(borrow(lucid, l, { ...step, poolUtxo: fit.shard, amount: test }).complete());
        console.log(`check         : borrowing ${Number(test) / 1e6} ${sym} (1 over the LTV) ${over ? "refused by the script, as designed" : "NOT REFUSED"}`);
        if (!over) { await settle(); process.exit(1); }
      }
      builder = borrow(lucid, l, { ...step, amount });
      console.log(`borrow        : ${Number(amount) / 1e6} ${sym} (room was ${Number(room) / 1e6})`);
      extra = { [sym]: Number(amount) / 1e6 };
    } else {
      const r = repay(lucid, l, { ...step, amount: usd === "all" ? "all" : BigInt(Math.round(Number(usd) * 1e6)) });
      builder = r.tx;
      const ageMin = Math.round((Date.now() - Number(feed.postedAt)) / 60_000);
      console.log(`price         : ${ageMin} min old${ageMin * 60_000 > l.cfg.maxAgeMs ? " (stale)" : ""}; a repay does not read it`);
      console.log(`repay         : ${Number(r.amount) / 1e6} ${sym}`);
      extra = { [sym]: Number(r.amount) / 1e6 };
    }
  } else {
    const elsewhere = positionAddress(cfg.network, { ownerKeyHash: ownerKey, drepId, approvedPoolKeyHashes: [...vault.approvedPoolKeyHashes, "00".repeat(28)] }, script);
    if (cmd === "withdraw") {
      builder = closePosition(lucid.newTx().collectFrom([u], Action.withdraw()), script);
    } else if (cmd === "adjust") {
      const lovelace = BigInt(Math.round(Number(ada) * 1e6));
      const repoint = await refused(
        lucid.newTx().collectFrom([u], Action.adjust())
          .pay.ToContract(elsewhere, { kind: "inline", value: datum(vault) }, positionValue(script, lovelace))
          .attach.SpendingValidator(script).addSigner(wallet.address).complete(),
      );
      console.log(`check         : adjust re-pointed to another stake part ${repoint ? "refused by the script, as designed" : "NOT REFUSED"}`);
      if (!repoint) { await settle(); process.exit(1); }
      const { oracle } = pos.debt > 0n ? await p.state() : { oracle: undefined };
      const step = { position: u, vault, owner: wallet.address, ownerKeyHash: ownerKey, oracle, now: Date.now() };
      const a = adjust(lucid, l, { ...step, lovelace });
      if (a.needsPrice) {
        // Collateral is going down with a loan open: the script checks the
        // loan against the price, at the interest owed when the window closes.
        const feed = readPriceFeed(oracle!.datum!);
        const due = owed(l.cfg, pos.debt, pos.since, BigInt(window(lucid, l, oracle!, step.now).to), pos.rate);
        const floor = minCollateral(l.cfg, due, feed.price);
        console.log(`oracle        : ${Number(feed.price) / 1e6} USD per ADA, posted ${new Date(Number(feed.postedAt)).toISOString()}`);
        console.log(`minimum       : ${Number(floor) / 1e6} tADA for the ${Number(due) / 1e6} ${sym} owed`);
        if (lovelace < floor) throw new Error(`${Number(lovelace) / 1e6} tADA is under the minimum; repay first or leave more collateral`);
        const under = await refused(adjust(lucid, l, { ...step, lovelace: floor - 1_000_000n }).tx.complete());
        console.log(`check         : adjust to ${Number(floor - 1_000_000n) / 1e6} tADA (1 under the minimum) ${under ? "refused by the script, as designed" : "NOT REFUSED"}`);
        if (!under) { await settle(); process.exit(1); }
      } else {
        console.log(`price         : not read (${pos.debt > 0n ? "collateral is not going down" : "no loan open"})`);
      }
      builder = a.tx;
      adjusted = true;
      console.log(`adjust        : to ${Number(lovelace) / 1e6} tADA`);
    } else {
      const to = await vaultParams(values("--to")[0], values("--to-pool"));
      const there = positionAddress(cfg.network, to, script);
      const mismatch = await refused(
        lucid.newTx().collectFrom([u], Action.move(to))
          .pay.ToContract(here, { kind: "inline", value: datum(to) }, positionValue(script, u.assets.lovelace))
          .attach.SpendingValidator(script).addSigner(wallet.address).complete(),
      );
      console.log(`check         : move whose address does not match the new DRep ${mismatch ? "refused by the script, as designed" : "NOT REFUSED"}`);
      if (!mismatch) { await settle(); process.exit(1); }
      builder = lucid.newTx().collectFrom([u], Action.move(to))
        .pay.ToContract(there, { kind: "inline", value: datum(to) }, positionValue(script, u.assets.lovelace));
      console.log(`move to       : vault ${bucketIdentity(to, cfg.network).scriptHash} (${to.drepId})`);
    }
    if (!adjusted) builder = builder.attach.SpendingValidator(script).addSigner(wallet.address);
  }
}

const tx = await builder.complete();
console.log(`tx            : built and evaluated, fee ${Number(tx.toTransaction().body().fee()) / 1e6} tADA`);
if (!submit) {
  console.log("dry run       : not submitted. Rerun with --submit.");
  { await settle(); process.exit(0); }
}
const txHash = await (await tx.sign.withWallet().complete()).submit();
const ok = await p.k.txConfirmed(txHash);
console.log(`confirmed     : ${ok ? "yes" : "not yet"} https://preprod.cardanoscan.io/transaction/${txHash}`);
recordLog(p, { action: `position ${cmd}`, script: validatorToScriptHash(script), vault: bucketIdentity(vault, cfg.network).scriptHash, ...extra, txHash, at: new Date().toISOString() });
console.log(`recorded      : deployments/${p.net}.json`);

