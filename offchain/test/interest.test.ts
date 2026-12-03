// The interest split, the reserve, the book's rate, Accrue, Sync and Collect,
// on the emulator's ledger rules with the real scripts (docs/interest-and-reserve.md).

import { describe, expect, it } from "vitest";
import { Emulator, generateEmulatorAccount, getAddressDetails, Lucid, type LucidEvolution, type UTxO } from "@lucid-evolution/lucid";
import { bech32 } from "./bech32.js";
import { openPosition, pendingForLenders, positionAddress, positionDatum, rateFor, readBook, readPosition, readShard, testTokens, unit, CURVE_DEFAULTS, type LoanConfig } from "../src/lending.js";
import { accrue, borrow, collect, deposit, openPool, poolValue, rateOver, repay, shardsOf, sync, type Loans } from "../src/loans.js";

const A = { ownerKeyHash: "", drepId: bech32("drep", "aa".repeat(28)), approvedPoolKeyHashes: ["11".repeat(28)] };
const PRICE = 700_000n;
const YEAR = 31_536_000_000;

async function submit(emulator: Emulator, tx: { complete: () => Promise<any> }) {
  const hash = await (await (await tx.complete()).sign.withWallet().complete()).submit();
  emulator.awaitBlock(1);
  return hash;
}

/** A pool of 100 tUSD in one shard with the settled split and the test curve. */
async function setup() {
  const owner = generateEmulatorAccount({ lovelace: 2_000_000_000n });
  const pot = generateEmulatorAccount({ lovelace: 5_000_000n });
  const vault = generateEmulatorAccount({ lovelace: 50_000_000n });
  const emulator = new Emulator([owner, pot, vault]);
  const lucid = await Lucid(emulator, "Custom");
  lucid.selectWallet.fromSeed(owner.seedPhrase);
  const ownerKey = getAddressDetails(owner.address).paymentCredential!.hash;
  A.ownerKeyHash = ownerKey;
  const t = testTokens(ownerKey);
  const cfg: LoanConfig = {
    stable: t.tUSD, poolToken: t.pool, oracleToken: t.oracle, maxAgeMs: 600_000, maxLtvBps: 5_000,
    drepBps: 1_500, treasuryBps: 1_000, reserveFloor: 1_000, drepPot: pot.address, treasury: vault.address,
  };
  const l: Loans = await openPool(lucid, ownerKey, owner.address, cfg, "Custom", 100_000_000n, 50_000_000n, PRICE, emulator.now(), 1, (tx) => submit(emulator, tx));
  const addr = positionAddress("Custom", A, l.lending);
  await submit(emulator, openPosition(lucid.newTx(), l.lending, addr, positionDatum(ownerKey, A), 1_000_000_000n));
  const state = async () => ({
    position: (await lucid.utxosAt(addr))[0]!,
    poolUtxo: shardsOf(l, await lucid.utxosAt(l.poolAddress))[0]!,
    oracle: (await lucid.utxosAtWithUnit(owner.address, unit(l.cfg.oracleToken)))[0]!,
    book: (await lucid.utxosAt(l.bookAddress))[0]!,
  });
  const step = async () => ({ ...(await state()), vault: A, owner: owner.address, ownerKeyHash: ownerKey, now: emulator.now() });
  return { emulator, lucid, owner, pot, vault, l, state, step };
}

/** Bring the book's rate up to date, as the keeper does: loans refuse a book
 *  rate older than an hour (review M1). */
async function refresh(s: { emulator: Emulator; lucid: LucidEvolution; l: Loans; state: () => Promise<{ book: UTxO }> }) {
  const st = await s.state();
  await submit(s.emulator, sync(s.lucid, s.l, { book: st.book, shards: shardsOf(s.l, await s.lucid.utxosAt(s.l.poolAddress)), now: s.emulator.now() }).tx);
}

/** Move the emulator's clock forward, block by block (20 s each). */
function wait(emulator: Emulator, ms: number) {
  emulator.awaitBlock(Math.ceil(ms / 20_000));
}

const stableOf = async (lucid: LucidEvolution, address: string, l: Loans) =>
  (await lucid.utxosAt(address)).reduce((t, u: UTxO) => t + (u.assets[unit(l.cfg.stable)] ?? 0n), 0n);

describe("interest split, reserve and rate", () => {
  it("a new book starts at the base rate, and a borrow takes it", async () => {
    const s = await setup();
    const st = await s.state();
    expect(readBook(st.book.datum!).rate).toBe(BigInt(CURVE_DEFAULTS.base));
    await submit(s.emulator, borrow(s.lucid, s.l, { ...(await s.step()), amount: 40_000_000n }));
    expect(readPosition((await s.state()).position.datum!).rate).toBe(200n);
  });

  it("sync moves the book's rate up the curve as the pool is used", async () => {
    const s = await setup();
    await submit(s.emulator, borrow(s.lucid, s.l, { ...(await s.step()), amount: 80_000_000n }));
    // The recorded rate moves at most 300 points an hour: 800 points needs three hours.
    wait(s.emulator, 3 * 3_600_000);
    const st = await s.state();
    const shards = shardsOf(s.l, await s.lucid.utxosAt(s.l.poolAddress));
    const want = rateOver(s.l, shards);
    // 80 lent of 100: the kink, 2% + 8%.
    expect(want).toBe(rateFor(CURVE_DEFAULTS, 80_000_000n, 20_000_000n));
    expect(want).toBe(1_000n);
    await submit(s.emulator, sync(s.lucid, s.l, { book: st.book, shards, now: s.emulator.now() }).tx);
    expect(readBook((await s.state()).book.datum!).rate).toBe(1_000n);
  });

  it("repaying shares the interest: DRep pot 15%, reserve 10%, lenders the rest", async () => {
    const s = await setup();
    await submit(s.emulator, borrow(s.lucid, s.l, { ...(await s.step()), amount: 40_000_000n }));
    const valueBefore = poolValue(s.l, shardsOf(s.l, await s.lucid.utxosAt(s.l.poolAddress)), s.emulator.now());
    wait(s.emulator, YEAR / 12);
    await refresh(s);
    const r = repay(s.lucid, s.l, { ...(await s.step()), amount: "all" });
    await submit(s.emulator, r.tx);
    const interest = r.amount - 40_000_000n;
    expect(interest).toBeGreaterThan(0n);
    const f = readShard((await s.state()).poolUtxo.datum!);
    expect(f.drepDue).toBe((interest * 1_500n) / 10_000n);
    expect(f.reserve).toBe((interest * 1_000n) / 10_000n);
    const valueAfter = poolValue(s.l, shardsOf(s.l, await s.lucid.utxosAt(s.l.poolAddress)), s.emulator.now());
    expect(valueAfter - valueBefore).toBe(interest - f.drepDue - f.reserve);
  });

  it("anyone may accrue a loan onto the book's rate, without the owner", async () => {
    const s = await setup();
    await submit(s.emulator, borrow(s.lucid, s.l, { ...(await s.step()), amount: 80_000_000n }));
    // A stranger triggers it (its Lucid made before the clock moves on).
    const stranger = await Lucid(s.emulator, "Custom");
    stranger.selectWallet.fromSeed(s.vault.seedPhrase);
    wait(s.emulator, YEAR / 52);
    await refresh(s);
    const st = await s.state();
    const before = readPosition(st.position.datum!);
    const a = accrue(stranger, s.l, { position: st.position, poolUtxo: st.poolUtxo, book: st.book, now: s.emulator.now() });
    await submit(s.emulator, a.tx);
    const after = await s.state();
    const p = readPosition(after.position.datum!);
    expect(p.rate).toBe(1_000n);
    expect(p.debt).toBe(a.due);
    expect(p.debt).toBeGreaterThan(before.debt);
    expect(after.position.assets.lovelace).toBe(st.position.assets.lovelace);
    expect(after.poolUtxo.assets[unit(s.l.cfg.stable)]).toBe(st.poolUtxo.assets[unit(s.l.cfg.stable)]);
  });

  it("collect pays the DRep pot and the reserve above the floor, and nothing else", async () => {
    const s = await setup();
    await submit(s.emulator, borrow(s.lucid, s.l, { ...(await s.step()), amount: 40_000_000n }));
    wait(s.emulator, YEAR / 4);
    await refresh(s);
    await submit(s.emulator, repay(s.lucid, s.l, { ...(await s.step()), amount: "all" }).tx);
    const shard = (await s.state()).poolUtxo;
    const f = readShard(shard.datum!);
    const c = collect(s.lucid, s.l, shard)!;
    expect(c.toDrep).toBe(f.drepDue);
    expect(c.toTreasury).toBe(f.reserve - 1_000n);
    await submit(s.emulator, c.tx);
    expect(await stableOf(s.lucid, s.pot.address, s.l)).toBe(c.toDrep);
    expect(await stableOf(s.lucid, s.vault.address, s.l)).toBe(c.toTreasury);
    const after = readShard((await s.state()).poolUtxo.datum!);
    expect(after).toEqual({ debt: f.debt, drepDue: 0n, reserve: 1_000n, slope: 0n, intercept: 0n });
  });

  it("a late lender pays for interest accrued but not yet counted", async () => {
    const s = await setup();
    await submit(s.emulator, borrow(s.lucid, s.l, { ...(await s.step()), amount: 80_000_000n }));
    wait(s.emulator, YEAR / 12);
    const shards = shardsOf(s.l, await s.lucid.utxosAt(s.l.poolAddress));
    const now = s.emulator.now();
    // A month at 2% on 80 tUSD, of which lenders own 75%: about 0.1 tUSD the shards do not record yet.
    const pending = pendingForLenders(s.l.cfg, shards.map((u) => readShard(u.datum!)), BigInt(now));
    expect(pending).toBeGreaterThan(90_000n);
    expect(poolValue(s.l, shards, now)).toBe(poolValue(s.l, shards, 0) + pending - pendingForLenders(s.l.cfg, shards.map((u) => readShard(u.datum!)), 0n));
    // The book accepts a deposit priced with it, on chain.
    const book = (await s.lucid.utxosAt(s.l.bookAddress))[0]!;
    const d = deposit(s.lucid, s.l, { book, shards, into: shards[0]!, amount: 10_000_000n, now });
    await submit(s.emulator, d.tx);
    const recordedOnly = (10_000_000n * readBook(book.datum!).shares) / (poolValue(s.l, shards, now) - pending);
    expect(d.minted).toBeLessThan(recordedOnly);
  });
});
