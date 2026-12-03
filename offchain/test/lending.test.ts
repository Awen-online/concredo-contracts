// Offline checks of the lending validator v1 and the pool in the Emulator
// (phase 2 evaluated). The real compiled scripts run, so each accepted spend
// means the on-chain rebuild of the vault hash matched the real stake part of
// the address, and each loan step passed the on-chain oracle and LTV checks.

import { describe, expect, it } from "vitest";
import {
  Emulator,
  generateEmulatorAccount,
  getAddressDetails,
  Lucid,
  type LucidEvolution,
  type UTxO,
} from "@lucid-evolution/lucid";
import {
  Action,
  PoolAction,
  lendingScript,
  maxLoan,
  poolAddress,
  poolScript,
  positionAddress,
  positionDatum,
  closePosition,
  openPosition,
  positionValue,
  readBook,
  readPosition,
  testTokens,
  unit,
  stableSymbol,
  type LoanConfig,
} from "../src/lending.js";
import { addShard, addShardMint, adjust, borrow, deposit as lend, liquidate, loansFor, openPool, poolValue, redeem, overLimitShard, pickShard, postPrice, repay, shardHolds, shardsOf, sync, type Loans } from "../src/loans.js";
import { positions, round } from "../src/keeper.js";
import { bech32 } from "./bech32.js";

// The owner is the emulator account, known only once setup() has run.
const A = { ownerKeyHash: "", drepId: bech32("drep", "aa".repeat(28)), approvedPoolKeyHashes: ["11".repeat(28)] };
const B = { ownerKeyHash: "", drepId: bech32("drep", "bb".repeat(28)), approvedPoolKeyHashes: ["11".repeat(28)] };
// Test values only (open question 6): 10 minute price, 50% LTV, 10% a year.
const PRICE = 700_000n; // 0.70 tUSD per ADA, a fixed test price
const SUPPLY = 1_000_000_000n; // 1,000 tUSD
/** 10% a year at any use, and no split: the figures the older tests were written for. */
const FLAT = { curve: { base: 1_000, slope1: 0, kink: 8_000, slope2: 0 }, drepBps: 0, treasuryBps: 0, reserveFloor: 0 };

async function setup() {
  const owner = generateEmulatorAccount({ lovelace: 500_000_000n });
  const stranger = generateEmulatorAccount({ lovelace: 100_000_000n });
  const emulator = new Emulator([owner, stranger]);
  const lucid = await Lucid(emulator, "Custom");
  lucid.selectWallet.fromSeed(owner.seedPhrase);
  const ownerKey = getAddressDetails(owner.address).paymentCredential!.hash;
  A.ownerKeyHash = ownerKey;
  B.ownerKeyHash = ownerKey;
  const t = testTokens(ownerKey);
  const cfg: LoanConfig = { stable: t.tUSD, poolToken: t.pool, oracleToken: t.oracle, maxAgeMs: 600_000, maxLtvBps: 5_000, ...FLAT, drepPot: owner.address, treasury: owner.address };
  const l: Loans = loansFor(cfg, "Custom");
  return { emulator, lucid, owner, stranger, ownerKey, l };
}

/** Open the pool (two transactions); returns the setup with the deployment it made. */
async function opened<S extends Awaited<ReturnType<typeof setup>>>(s: S, supply: bigint, shards = 1): Promise<S> {
  const l = await openPool(s.lucid, s.ownerKey, s.owner.address, s.l.cfg, "Custom", supply, 10_000_000n, PRICE, s.emulator.now(), shards, (tx) => submit(s.emulator, tx));
  return { ...s, l };
}

async function submit(emulator: Emulator, tx: { complete: () => Promise<any> }) {
  const hash = await (await (await tx.complete()).sign.withWallet().complete()).submit();
  emulator.awaitBlock(1);
  return hash;
}

async function deposit(lucid: LucidEvolution, emulator: Emulator, l: Loans, ownerKey: string, lovelace: bigint): Promise<UTxO> {
  const addr = positionAddress("Custom", A, l.lending);
  await submit(emulator, openPosition(lucid.newTx(), l.lending, addr, positionDatum(ownerKey, A), lovelace));
  const [u] = await lucid.utxosAt(addr);
  return u;
}

/** Owner with a 100 ADA position, an open pool and a fresh price. */
async function withPool() {
  const s = await opened(await setup(), SUPPLY);
  const position = await deposit(s.lucid, s.emulator, s.l, s.ownerKey, 100_000_000n);
  const state = async () => ({
    position: (await s.lucid.utxosAt(position.address))[0],
    poolUtxo: (await s.lucid.utxosAt(s.l.poolAddress))[0],
    oracle: (await s.lucid.utxosAtWithUnit(s.owner.address, unit(s.l.cfg.oracleToken)))[0],
    book: (await s.lucid.utxosAt(s.l.bookAddress))[0]!,
  });
  const step = async () => ({ ...(await state()), vault: A, owner: s.owner.address, ownerKeyHash: s.ownerKey, now: s.emulator.now() });
  return { ...s, state, step };
}

describe("lending validator v1: positions", () => {
  it("deposit lands at the vault's full address", async () => {
    const { emulator, lucid, ownerKey, l } = await setup();
    const u = await deposit(lucid, emulator, l, ownerKey, 100_000_000n);
    const d = getAddressDetails(u.address);
    expect(d.paymentCredential?.type).toBe("Script");
    expect(d.stakeCredential?.type).toBe("Script");
  });

  it("refuses an adjust that re-points the stake part to another vault", async () => {
    const { emulator, lucid, owner, ownerKey, l } = await setup();
    const u = await deposit(lucid, emulator, l, ownerKey, 100_000_000n);
    await expect(
      lucid.newTx()
        .collectFrom([u], Action.adjust())
        .pay.ToContract(positionAddress("Custom", B, l.lending), { kind: "inline", value: positionDatum(ownerKey, A) }, positionValue(l.lending, 100_000_000n))
        .attach.SpendingValidator(l.lending)
        .addSigner(owner.address)
        .complete(),
    ).rejects.toThrow(/failed script execution Spend/);
  });

  it("moves to another DRep's genuine vault", async () => {
    const { emulator, lucid, owner, ownerKey, l } = await setup();
    const u = await deposit(lucid, emulator, l, ownerKey, 100_000_000n);
    await submit(emulator, lucid.newTx()
      .collectFrom([u], Action.move(B))
      .pay.ToContract(positionAddress("Custom", B, l.lending), { kind: "inline", value: positionDatum(ownerKey, B) }, positionValue(l.lending, 100_000_000n))
      .attach.SpendingValidator(l.lending)
      .addSigner(owner.address));
    expect(await lucid.utxosAt(positionAddress("Custom", B, l.lending))).toHaveLength(1);
  });

  it("owner withdraws; a stranger cannot", async () => {
    const { emulator, lucid, owner, stranger, ownerKey, l } = await setup();
    const u = await deposit(lucid, emulator, l, ownerKey, 100_000_000n);
    lucid.selectWallet.fromSeed(stranger.seedPhrase);
    await expect(
      closePosition(lucid.newTx().collectFrom([u], Action.withdraw()), l.lending).attach.SpendingValidator(l.lending).addSigner(stranger.address).complete(),
    ).rejects.toThrow(/failed script execution Spend/);
    lucid.selectWallet.fromSeed(owner.seedPhrase);
    await submit(emulator, closePosition(lucid.newTx().collectFrom([u], Action.withdraw()), l.lending).attach.SpendingValidator(l.lending).addSigner(owner.address));
  });
});

describe("lending validator v1: loans", () => {
  it("borrows within the LTV, accrues interest, repays in full, then withdraws", async () => {
    const s = await withPool();
    await submit(s.emulator, borrow(s.lucid, s.l, { ...(await s.step()), amount: 30_000_000n }));
    let { position, poolUtxo } = await s.state();
    expect(readPosition(position.datum!).debt).toBe(30_000_000n);
    expect(poolUtxo.assets[unit(s.l.cfg.stable)]).toBe(SUPPLY - 30_000_000n);

    // A loan blocks withdrawal.
    await expect(
      closePosition(s.lucid.newTx().collectFrom([position], Action.withdraw()), s.l.lending).attach.SpendingValidator(s.l.lending).addSigner(s.owner.address).complete(),
    ).rejects.toThrow(/failed script execution Spend/);

    // Some minutes later, with a new price, repay everything owed.
    s.emulator.awaitSlot(300);
    await submit(s.emulator, postPrice(s.lucid, (await s.state()).oracle, s.l, PRICE, s.emulator.now()));
    const r = repay(s.lucid, s.l, { ...(await s.step()), amount: "all" });
    expect(r.amount).toBeGreaterThan(30_000_000n); // interest accrued
    await submit(s.emulator, r.tx);
    ({ position, poolUtxo } = await s.state());
    expect(readPosition(position.datum!).debt).toBe(0n);
    expect(poolUtxo.assets[unit(s.l.cfg.stable)]).toBe(SUPPLY - 30_000_000n + r.amount);

    await submit(s.emulator, closePosition(s.lucid.newTx().collectFrom([position], Action.withdraw()), s.l.lending).attach.SpendingValidator(s.l.lending).addSigner(s.owner.address));
  });

  it("refuses a loan over the LTV", async () => {
    const s = await withPool();
    const over = maxLoan(s.l.cfg, 100_000_000n, PRICE) + 1n;
    await expect(borrow(s.lucid, s.l, { ...(await s.step()), amount: over }).complete()).rejects.toThrow(/failed script execution Spend/);
    await submit(s.emulator, borrow(s.lucid, s.l, { ...(await s.step()), amount: over - 1n }));
  });

  it("refuses a borrow that records less debt than it takes", async () => {
    const s = await withPool();
    await expect(
      borrow(s.lucid, s.l, { ...(await s.step()), amount: 30_000_000n, claimDebt: 1n }).complete(),
    ).rejects.toThrow(/failed script execution Spend/);
  });

  it("will not build a borrow against a stale price (the script refusal is an Aiken test)", async () => {
    const s = await withPool();
    s.emulator.awaitSlot(601);
    const step = await s.step();
    expect(() => borrow(s.lucid, s.l, { ...step, amount: 1_000_000n })).toThrow(/too old/);
  });

  it("takes collateral out with a loan open down to the minimum, and no further", async () => {
    const s = await withPool();
    await submit(s.emulator, borrow(s.lucid, s.l, { ...(await s.step()), amount: 20_000_000n }));
    // 20 tUSD at 0.70 and 50% needs a little over 57.14 ADA once interest is counted.
    const tooLow = adjust(s.lucid, s.l, { ...(await s.step()), lovelace: 57_000_000n });
    expect(tooLow.needsPrice).toBe(true);
    await expect(tooLow.tx.complete()).rejects.toThrow(/failed script execution Spend/);
    await submit(s.emulator, adjust(s.lucid, s.l, { ...(await s.step()), lovelace: 58_000_000n }).tx);
    const { position } = await s.state();
    expect(position.assets.lovelace).toBe(58_000_000n);
    expect(readPosition(position.datum!).debt).toBeGreaterThanOrEqual(20_000_000n);
  });

  it("adds collateral with a loan open on a stale price, but will not take any out", async () => {
    const s = await withPool();
    await submit(s.emulator, borrow(s.lucid, s.l, { ...(await s.step()), amount: 20_000_000n }));
    s.emulator.awaitSlot(601);
    const step = await s.step();
    expect(() => adjust(s.lucid, s.l, { ...step, lovelace: 90_000_000n })).toThrow(/too old/);
    const add = adjust(s.lucid, s.l, { ...step, lovelace: 120_000_000n });
    expect(add.needsPrice).toBe(false);
    await submit(s.emulator, add.tx);
    expect((await s.state()).position.assets.lovelace).toBe(120_000_000n);
  });

  it("pool stablecoin cannot leave with a plain withdraw", async () => {
    const s = await withPool();
    const { position, poolUtxo } = await s.state();
    await expect(
      closePosition(s.lucid.newTx()
        .collectFrom([position], Action.withdraw()), s.l.lending)
        .collectFrom([poolUtxo], "d87980")
        .attach.SpendingValidator(s.l.lending)
        .attach.SpendingValidator(s.l.pool)
        .addSigner(s.owner.address)
        .complete(),
    ).rejects.toThrow(/failed script execution Spend/);
  });
});

describe("pool shards (M1: several pool UTxOs instead of a batcher)", () => {
  it("opens the pool as three shards that add up to the supply", async () => {
    const s = await opened(await setup(), SUPPLY + 1n, 3);
    const shards = shardsOf(s.l, await s.lucid.utxosAt(s.l.poolAddress));
    expect(shards.length).toBe(3);
    expect(shards.reduce((t, u) => t + shardHolds(s.l, u), 0n)).toBe(SUPPLY + 1n);
  });

  it("picks only a shard that can pay, and avoids busy ones", async () => {
    const s = await opened(await setup(), 300_000_000n, 3);
    const shards = shardsOf(s.l, await s.lucid.utxosAt(s.l.poolAddress));
    expect(() => pickShard(s.l, shards, 100_000_001n)).toThrow(/no pool shard holds/);
    const busy = new Set([`${shards[0]!.txHash}#${shards[0]!.outputIndex}`, `${shards[1]!.txHash}#${shards[1]!.outputIndex}`]);
    expect(pickShard(s.l, shards, 1n, busy)).toBe(shards[2]);
  });

  it("runs the over-LTV check only on a shard that could pay the test loan", async () => {
    const s = await opened(await setup(), 300_000_000n, 3); // three shards of 100
    const shards = shardsOf(s.l, await s.lucid.utxosAt(s.l.poolAddress));
    const fits = overLimitShard(s.l, shards, 100_000_000n);
    expect("shard" in fits && shardHolds(s.l, fits.shard)).toBe(100_000_000n);
    const cannot = overLimitShard(s.l, shards, 100_000_001n);
    expect("cannot" in cannot && cannot.cannot).toMatch(/does not fit in any shard \(the largest holds 100000000\)/);
  });

  it("lets two people borrow in the same block from two shards", async () => {
    const s = await opened(await setup(), SUPPLY, 3);
    const p1 = await deposit(s.lucid, s.emulator, s.l, s.ownerKey, 100_000_000n);

    // A second person with a vault of their own.
    const other = await Lucid(s.emulator, "Custom");
    other.selectWallet.fromSeed(s.stranger.seedPhrase);
    const otherKey = getAddressDetails(s.stranger.address).paymentCredential!.hash;
    const V = { ownerKeyHash: otherKey, drepId: A.drepId, approvedPoolKeyHashes: A.approvedPoolKeyHashes };
    const addr2 = positionAddress("Custom", V, s.l.lending);
    await submit(s.emulator, openPosition(other.newTx(), s.l.lending, addr2, positionDatum(otherKey, V), 60_000_000n));
    const [p2] = await other.utxosAt(addr2);

    // A fresh price, so both borrows share one recent validity window.
    const posted = (await s.lucid.utxosAtWithUnit(s.owner.address, unit(s.l.cfg.oracleToken)))[0]!;
    await submit(s.emulator, postPrice(s.lucid, posted, s.l, PRICE, s.emulator.now()));
    const oracle = (await s.lucid.utxosAtWithUnit(s.owner.address, unit(s.l.cfg.oracleToken)))[0]!;
    const shards = shardsOf(s.l, await s.lucid.utxosAt(s.l.poolAddress));
    const book = (await s.lucid.utxosAt(s.l.bookAddress))[0]!; // both read it; neither spends it
    const now = s.emulator.now();
    const tx1 = await (await borrow(s.lucid, s.l, { position: p1, vault: A, owner: s.owner.address, ownerKeyHash: s.ownerKey, poolUtxo: shards[0]!, oracle, book, now, amount: 20_000_000n }).complete()).sign.withWallet().complete();
    const tx2 = await (await borrow(other, s.l, { position: p2!, vault: V, owner: s.stranger.address, ownerKeyHash: otherKey, poolUtxo: shards[1]!, oracle, book, now, amount: 10_000_000n }).complete()).sign.withWallet().complete();
    await tx1.submit();
    await tx2.submit();
    s.emulator.awaitBlock(1);

    const debt = async (addr: string) => readPosition((await s.lucid.utxosAt(addr))[0]!.datum!).debt;
    expect(await debt(p1.address)).toBeGreaterThanOrEqual(20_000_000n);
    expect(await debt(addr2)).toBeGreaterThanOrEqual(10_000_000n);
    const after = shardsOf(s.l, await s.lucid.utxosAt(s.l.poolAddress));
    expect(after.length).toBe(3);
    expect(after.reduce((t, u) => t + shardHolds(s.l, u), 0n)).toBe(SUPPLY - 30_000_000n);
  });
});

describe("liquidation", () => {
  /** Borrow 30 tUSD on 100 ADA at 0.70, then post `price`. */
  async function underPrice(price: bigint) {
    const s = await withPool();
    // A liquidator: someone else, with their own wallet. Made before any price
    // is posted, because a new Lucid on the emulator resets the slot clock.
    const liquidator = await Lucid(s.emulator, "Custom");
    liquidator.selectWallet.fromSeed(s.stranger.seedPhrase);
    await submit(s.emulator, borrow(s.lucid, s.l, { ...(await s.step()), amount: 30_000_000n }));
    // The liquidator needs tUSD to repay with; the owner's wallet has spare.
    await submit(s.emulator, s.lucid.newTx().pay.ToAddress(s.stranger.address, { [unit(s.l.cfg.stable)]: 30_000_000n, lovelace: 2_000_000n }));
    await submit(s.emulator, postPrice(s.lucid, (await s.state()).oracle, s.l, price, s.emulator.now()));
    return { ...s, liquidator };
  }

  it("refuses to liquidate a healthy loan", async () => {
    const s = await underPrice(700_000n); // 30 on 70: about 43%, under the 65% threshold
    const st = await s.state();
    const l = liquidate(s.liquidator, s.l, { position: st.position, poolUtxo: st.poolUtxo, oracle: st.oracle, book: st.book, now: s.emulator.now(), repay: 10_000_000n });
    expect(l.liquidatable).toBe(false);
    await expect(l.tx.complete()).rejects.toThrow(/failed script execution/);
  });

  it("lets anyone repay part of a loan past the threshold and take collateral plus the bonus", async () => {
    const s = await underPrice(400_000n); // 30 on 40: 75%
    const st = await s.state();
    const before = await s.liquidator.wallet().getUtxos().then((us) => us.reduce((t, u) => t + u.assets.lovelace, 0n));
    const l = liquidate(s.liquidator, s.l, { position: st.position, poolUtxo: st.poolUtxo, oracle: st.oracle, book: st.book, now: s.emulator.now(), repay: 15_000_000n });
    expect(l.liquidatable).toBe(true);
    expect(l.closes).toBe(false);
    expect(l.seize).toBe(39_375_000n); // 15 * 1.05 / 0.40
    const hash = await (await (await l.tx.complete()).sign.withWallet().complete()).submit();
    s.emulator.awaitBlock(1);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    const after = await s.state();
    expect(after.position.assets.lovelace).toBe(100_000_000n - 39_375_000n);
    expect(readPosition(after.position.datum!).debt).toBeLessThan(16_000_000n);
    const gained = (await s.liquidator.wallet().getUtxos()).reduce((t, u) => t + u.assets.lovelace, 0n) - before;
    expect(gained).toBeGreaterThan(38_000_000n); // the seized ADA, less the fee
  });

  it("closes an underwater position, writing off the rest", async () => {
    const s = await underPrice(300_000n); // 30 on 30: under water once the bonus is counted
    const st = await s.state();
    const l = liquidate(s.liquidator, s.l, { position: st.position, poolUtxo: st.poolUtxo, oracle: st.oracle, book: st.book, now: s.emulator.now(), repay: 29_000_000n });
    expect(l.underwater).toBe(true);
    expect(l.closes).toBe(true);
    await (await (await l.tx.complete()).sign.withWallet().complete()).submit();
    s.emulator.awaitBlock(1);
    expect(await s.lucid.utxosAt(st.position.address)).toHaveLength(0);
  });
});

describe("a stale pool rate (review C3)", () => {
  // Nobody syncs the book for two hours: the rate is past the one hour limit.
  async function staleBook() {
    const s = await withPool();
    const liquidator = await Lucid(s.emulator, "Custom");
    liquidator.selectWallet.fromSeed(s.stranger.seedPhrase);
    await submit(s.emulator, borrow(s.lucid, s.l, { ...(await s.step()), amount: 30_000_000n }));
    await submit(s.emulator, s.lucid.newTx().pay.ToAddress(s.stranger.address, { [unit(s.l.cfg.stable)]: 30_000_000n, lovelace: 2_000_000n }));
    s.emulator.awaitSlot(7_200);
    return { ...s, liquidator };
  }

  it("still lets the owner repay part of the loan, on the loan's own rate", async () => {
    const s = await staleBook();
    const st = await s.state();
    expect(BigInt(s.emulator.now()) - readBook(st.book.datum!).rateAt).toBeGreaterThan(3_600_000n);
    const rate = readPosition(st.position.datum!).rate;
    await submit(s.emulator, repay(s.lucid, s.l, { ...(await s.step()), amount: 10_000_000n }).tx);
    const p = readPosition((await s.state()).position.datum!);
    expect(p.debt).toBeLessThan(21_000_000n);
    expect(p.rate).toBe(rate);
  });

  it("still lets anyone liquidate part of a loan past the threshold", async () => {
    const s = await staleBook();
    await submit(s.emulator, postPrice(s.lucid, (await s.state()).oracle, s.l, 400_000n, s.emulator.now()));
    const st = await s.state();
    const l = liquidate(s.liquidator, s.l, { position: st.position, poolUtxo: st.poolUtxo, oracle: st.oracle, book: st.book, now: s.emulator.now(), repay: 15_000_000n });
    expect(l.closes).toBe(false);
    await (await (await l.tx.complete()).sign.withWallet().complete()).submit();
    s.emulator.awaitBlock(1);
    expect((await s.state()).position.assets.lovelace).toBe(100_000_000n - 39_375_000n);
  });

  it("refuses a new borrow until someone syncs the book", async () => {
    const s = await staleBook();
    await submit(s.emulator, postPrice(s.lucid, (await s.state()).oracle, s.l, PRICE, s.emulator.now()));
    await expect(borrow(s.lucid, s.l, { ...(await s.step()), amount: 1_000_000n }).complete()).rejects.toThrow(/failed script execution Spend/);
    const book = (await s.state()).book;
    const shards = shardsOf(s.l, await s.lucid.utxosAt(s.l.poolAddress));
    await submit(s.emulator, sync(s.lucid, s.l, { book, shards, now: s.emulator.now() }).tx);
    await submit(s.emulator, borrow(s.lucid, s.l, { ...(await s.step()), amount: 1_000_000n }));
  });
});

describe("price adapter", () => {
  it("refuses a borrow that reads the feed but does not run the adapter", async () => {
    const s = await withPool();
    const st = await s.step();
    const p = readPosition(st.position.datum!);
    const now = s.emulator.now();
    const tx = s.lucid.newTx()
      .collectFrom([st.position], Action.borrow(10_000_000n))
      .collectFrom([st.poolUtxo], PoolAction.lend())
      .readFrom([st.oracle])
      .attach.SpendingValidator(s.l.lending)
      .attach.SpendingValidator(s.l.pool)
      .pay.ToContract(st.position.address, { kind: "inline", value: positionDatum(s.ownerKey, A, p.debt + 10_000_000n, BigInt(now + 300_000)) }, positionValue(s.l.lending, st.position.assets.lovelace))
      .pay.ToContract(st.poolUtxo.address, { kind: "inline", value: st.poolUtxo.datum! }, { ...st.poolUtxo.assets, [unit(s.l.cfg.stable)]: st.poolUtxo.assets[unit(s.l.cfg.stable)]! - 10_000_000n })
      .addSigner(s.owner.address)
      .validFrom(now - 30_000)
      .validTo(now + 300_000);
    await expect(tx.complete()).rejects.toThrow(/failed script execution/);
  });
});

describe("lenders (book and shares)", () => {
  const view = async (s: Awaited<ReturnType<typeof withPool>>) => {
    const book = (await s.lucid.utxosAt(s.l.bookAddress))[0]!;
    const shards = shardsOf(s.l, await s.lucid.utxosAt(s.l.poolAddress));
    return { book, shards, value: poolValue(s.l, shards, s.emulator.now()), shares: readBook(book.datum!).shares };
  };

  it("opens with one share per stablecoin unit, held by whoever opened it", async () => {
    const s = await withPool();
    const v = await view(s);
    expect(v.shares).toBe(SUPPLY);
    expect(v.value).toBe(SUPPLY);
    const held = (await s.lucid.wallet().getUtxos()).reduce((t, u) => t + (u.assets[s.l.shareUnit] ?? 0n), 0n);
    expect(held).toBe(SUPPLY);
  });

  it("pays lenders the interest: once a loan is repaid, each share is worth more", async () => {
    const s = await withPool();
    await submit(s.emulator, borrow(s.lucid, s.l, { ...(await s.step()), amount: 20_000_000n }));
    s.emulator.awaitSlot(31_536_000); // a year
    // Loans refuse a book rate older than an hour (review M1): sync first, as the keeper does.
    const v0 = await view(s);
    await submit(s.emulator, sync(s.lucid, s.l, { book: v0.book, shards: v0.shards, now: s.emulator.now() }).tx);
    await submit(s.emulator, repay(s.lucid, s.l, { ...(await s.step()), amount: "all" }).tx);
    const v = await view(s);
    // 20 tUSD at 10% for a year is 2 tUSD of interest, now in the pool.
    expect(v.value).toBeGreaterThanOrEqual(SUPPLY + 2_000_000n);
    const r = redeem(s.lucid, s.l, { book: v.book, shards: v.shards, from: v.shards[0]!, shares: 100_000_000n, now: s.emulator.now() });
    expect(r.paid).toBeGreaterThan(100_000_000n); // 100 shares now pay more than 100 tUSD
    await submit(s.emulator, r.tx);
    expect((await view(s)).shares).toBe(SUPPLY - 100_000_000n);
  });

  it("sells a new lender shares at the current price, and buys them back", async () => {
    const s = await withPool();
    // A loan is out, so part of the pool's value is debt rather than cash.
    await submit(s.emulator, borrow(s.lucid, s.l, { ...(await s.step()), amount: 20_000_000n }));
    const lender = await Lucid(s.emulator, "Custom");
    lender.selectWallet.fromSeed(s.stranger.seedPhrase);
    await submit(s.emulator, s.lucid.newTx().pay.ToAddress(s.stranger.address, { [unit(s.l.cfg.stable)]: 5_000_000n, lovelace: 2_000_000n }));
    const v = await view(s);
    const d = lend(lender, s.l, { book: v.book, shards: v.shards, into: v.shards[0]!, amount: 5_000_000n, now: s.emulator.now() });
    // Priced at the window's end, so the interest accruing on the loan makes shares a little dearer.
    expect(d.minted).toBeLessThanOrEqual((5_000_000n * v.shares) / v.value);
    expect(d.minted).toBeGreaterThan((4_999_000n * v.shares) / v.value);
    await (await (await d.tx.complete()).sign.withWallet().complete()).submit();
    s.emulator.awaitBlock(1);
    const v2 = await view(s);
    const back = redeem(lender, s.l, { book: v2.book, shards: v2.shards, from: v2.shards[0]!, shares: d.minted, now: s.emulator.now() });
    expect(back.paid).toBeLessThanOrEqual(5_000_000n); // rounding favors the pool
    expect(back.paid).toBeGreaterThan(4_999_990n);
    await (await (await back.tx.complete()).sign.withWallet().complete()).submit();
    s.emulator.awaitBlock(1);
    expect((await view(s)).shares).toBe(SUPPLY);
  });

  it("refuses a redemption that does not read every shard", async () => {
    const s = await (async () => {
      return await opened(await setup(), SUPPLY, 2);
    })();
    const book = (await s.lucid.utxosAt(s.l.bookAddress))[0]!;
    const shards = shardsOf(s.l, await s.lucid.utxosAt(s.l.poolAddress));
    // Pretend the pool is only the first shard: build the redemption by hand without reading the second.
    const r = redeem(s.lucid, s.l, { book, shards: [shards[0]!], from: shards[0]!, shares: 10_000_000n, now: s.emulator.now() });
    await expect(r.tx.complete()).rejects.toThrow(/failed script execution/);
  });
});

describe("keeper", () => {
  /** Two loans: 30 tUSD on vault A's 100 ADA and 10 tUSD on vault B's 100 ADA,
   *  then the price drops to `price`. The keeper is the stranger, holding tUSD. */
  async function twoLoans(price: bigint, keeperTusd = 30_000_000n) {
    const s = await withPool();
    const keeper = await Lucid(s.emulator, "Custom");
    keeper.selectWallet.fromSeed(s.stranger.seedPhrase);
    await submit(s.emulator, borrow(s.lucid, s.l, { ...(await s.step()), amount: 30_000_000n }));
    const addrB = positionAddress("Custom", B, s.l.lending);
    await submit(s.emulator, openPosition(s.lucid.newTx(), s.l.lending, addrB, positionDatum(s.ownerKey, B), 100_000_000n));
    const st = await s.state();
    const posB = (await s.lucid.utxosAt(addrB))[0]!;
    await submit(s.emulator, borrow(s.lucid, s.l, { ...(await s.step()), position: posB, vault: B, poolUtxo: shardsOf(s.l, await s.lucid.utxosAt(s.l.poolAddress))[0]!, oracle: st.oracle, amount: 10_000_000n }));
    await submit(s.emulator, s.lucid.newTx().pay.ToAddress(s.stranger.address, { [unit(s.l.cfg.stable)]: keeperTusd, lovelace: 2_000_000n }));
    await submit(s.emulator, postPrice(s.lucid, (await s.state()).oracle, s.l, price, s.emulator.now()));
    const run = (minProfit = 0n) =>
      round(keeper, s.l, {
        load: async () => ({ shards: shardsOf(s.l, await keeper.utxosAt(s.l.poolAddress)), oracle: (await s.state()).oracle, book: (await s.state()).book }),
        now: () => s.emulator.now(),
        send: (tx) => submit(s.emulator, tx),
        minProfit,
      });
    return { ...s, keeper, addrB, run };
  }

  it("finds every position and liquidates only the one past the threshold", async () => {
    const s = await twoLoans(400_000n); // A: 30 on 40 (75%), B: 10 on 40 (25%)
    expect(await positions(s.keeper, s.l)).toHaveLength(2);
    const r = await s.run();
    expect(r.done).toHaveLength(1);
    expect(r.done[0]!.closes).toBe(false);
    // Half the loan with its interest so far (the close factor).
    expect(r.done[0]!.repay).toBeGreaterThanOrEqual(15_000_000n);
    expect(r.done[0]!.repay).toBeLessThan(15_000_100n);
    expect(r.healthy).toBe(2); // counted after the round: A is healthy again too
    expect((await s.lucid.utxosAt(s.addrB))[0]!.assets.lovelace).toBe(100_000_000n);
    // After one half-repayment A is healthy again, so a second round does nothing.
    const again = await s.run();
    expect(again.done).toHaveLength(0);
    expect(again.healthy).toBe(2);
  });

  it("skips an under-water loan it cannot repay in full, and one that would lose money", async () => {
    const short = await twoLoans(300_000n, 20_000_000n); // A under water: must be repaid in full (30+)
    const r = await short.run();
    expect(r.done).toHaveLength(0);
    expect(r.skipped[0]!.reason).toMatch(/repay in full/);

    const loss = await twoLoans(280_000n, 40_000_000n); // A's 100 ADA is worth 28, less than the 30 owed
    const r2 = await loss.run();
    expect(r2.done).toHaveLength(0);
    expect(r2.skipped[0]!.reason).toMatch(/would lose/);
    // Told to accept a loss, it closes the position.
    const r3 = await loss.run(-5_000_000n);
    expect(r3.done).toHaveLength(1);
    expect(r3.done[0]!.closes).toBe(true);
  });

  it("stops when the price is too old", async () => {
    const s = await twoLoans(400_000n);
    s.emulator.awaitSlot(700); // past the 10 minute test price age
    const r = await s.run();
    expect(r.done).toHaveLength(0);
    expect(r.stopped).toMatch(/too old/);
  });
});

describe("the position token (audit, November 20, 2026)", () => {
  it("a forged position paid in by hand cannot be liquidated against the pool, and the keeper ignores it", async () => {
    const s = await withPool();
    // A stranger pays 2 ADA to a vault's position address with a huge claimed debt.
    const forger = await Lucid(s.emulator, "Custom");
    forger.selectWallet.fromSeed(s.stranger.seedPhrase);
    const addr = positionAddress("Custom", A, s.l.lending);
    await submit(s.emulator, forger.newTx().pay.ToContract(addr, { kind: "inline", value: positionDatum(s.ownerKey, A, 1_000_000_000_000n, 0n) }, { lovelace: 2_000_000n }));
    const forged = (await s.lucid.utxosAt(addr)).find((u) => u.assets.lovelace === 2_000_000n)!;
    expect(forged).toBeDefined();
    const st = await s.state();
    await expect(
      liquidate(forger, s.l, { position: forged, poolUtxo: st.poolUtxo, oracle: st.oracle, book: st.book, now: s.emulator.now(), repay: 1_000_000n }).tx.complete(),
    ).rejects.toThrow(); // the exact on-chain refusal is in contracts/validators/lending.ak (forged_position_*)
    const found = await positions(s.lucid, s.l);
    expect(found.some((u) => u.txHash === forged.txHash && u.outputIndex === forged.outputIndex)).toBe(false);
  });

  it("the owner can take back ADA paid to a position address without a token", async () => {
    const s = await withPool();
    const addr = positionAddress("Custom", A, s.l.lending);
    await submit(s.emulator, s.lucid.newTx().pay.ToContract(addr, { kind: "inline", value: positionDatum(s.ownerKey, A) }, { lovelace: 5_000_000n }));
    const stray = (await s.lucid.utxosAt(addr)).find((u) => u.assets.lovelace === 5_000_000n)!;
    await submit(s.emulator, s.lucid.newTx().collectFrom([stray], Action.withdraw()).attach.SpendingValidator(s.l.lending).addSigner(s.owner.address));
    expect((await s.lucid.utxosAt(addr)).some((u) => u.assets.lovelace === 5_000_000n)).toBe(false);
  });
});

describe("pool tokens (audit, November 20, 2026)", () => {
  it("adds a shard through the book, minting its pool token there", async () => {
    const s = await opened(await setup(), SUPPLY, 2);
    await submit(s.emulator, addShardMint(s.lucid, s.ownerKey, s.l, 50_000_000n)!);
    const book = (await s.lucid.utxosAt(s.l.bookAddress))[0]!;
    await submit(s.emulator, addShard(s.lucid, s.l, 50_000_000n, { book, shards: shardsOf(s.l, await s.lucid.utxosAt(s.l.poolAddress)), now: s.emulator.now() }));
    expect(shardsOf(s.l, await s.lucid.utxosAt(s.l.poolAddress)).length).toBe(3);
  });

  it("refuses a pool token minted without spending the book", async () => {
    const s = await opened(await setup(), SUPPLY, 2);
    await expect(
      s.lucid.newTx().mintAssets({ [unit(s.l.cfg.poolToken)]: 1n }, "d87980").attach.MintingPolicy(s.l.tokens!).complete(),
    ).rejects.toThrow(/failed script execution|Mint/);
  });
});

describe("a stablecoin the test wallet cannot mint (USDCx)", () => {
  // Stands in for Circle's USDCx: a token under a policy no test key holds,
  // already in the opener's wallet, as bridged USDCx would be.
  const BRIDGED = { policy: "ab".repeat(28), name: "5553444378" };

  async function bridgedSetup(held: bigint) {
    const owner = generateEmulatorAccount({ lovelace: 500_000_000n, [unit(BRIDGED)]: held });
    const emulator = new Emulator([owner]);
    const lucid = await Lucid(emulator, "Custom");
    lucid.selectWallet.fromSeed(owner.seedPhrase);
    const ownerKey = getAddressDetails(owner.address).paymentCredential!.hash;
    A.ownerKeyHash = ownerKey;
    const t = testTokens(ownerKey);
    const cfg: LoanConfig = { stable: BRIDGED, poolToken: t.pool, oracleToken: t.oracle, maxAgeMs: 600_000, maxLtvBps: 5_000, ...FLAT, drepPot: owner.address, treasury: owner.address };
    return { emulator, lucid, owner, ownerKey, cfg };
  }

  it("opens the pool from the wallet's own stablecoin, minting only the oracle token, and lends it out", async () => {
    const s = await bridgedSetup(SUPPLY);
    const l = await openPool(s.lucid, s.ownerKey, s.owner.address, s.cfg, "Custom", SUPPLY, 10_000_000n, PRICE, s.emulator.now(), 2, (tx) => submit(s.emulator, tx));
    const shards = shardsOf(l, await s.lucid.utxosAt(l.poolAddress));
    expect(shards.length).toBe(2);
    expect(poolValue(l, shards, s.emulator.now())).toBe(SUPPLY);
    expect(stableSymbol(l.cfg)).toBe("USDCx");
    // Nothing of the bridged token was minted: the wallet gave all it had.
    const left = (await s.lucid.wallet().getUtxos()).reduce((n, u) => n + (u.assets[unit(BRIDGED)] ?? 0n), 0n);
    expect(left).toBe(0n);
    expect(addShardMint(s.lucid, s.ownerKey, l, 1n)).toBeUndefined();
    // And a borrow pays out the bridged token.
    const pos = await deposit(s.lucid, s.emulator, l, s.ownerKey, 100_000_000n);
    const oracle = (await s.lucid.utxosAtWithUnit(s.owner.address, unit(l.cfg.oracleToken)))[0]!;
    const poolUtxo = pickShard(l, shardsOf(l, await s.lucid.utxosAt(l.poolAddress)), 10_000_000n)!;
    const book = (await s.lucid.utxosAt(l.bookAddress))[0]!;
    await submit(s.emulator, borrow(s.lucid, l, { position: pos, vault: A, owner: s.owner.address, ownerKeyHash: s.ownerKey, poolUtxo, oracle, book, amount: 10_000_000n, now: s.emulator.now() }));
    const got = (await s.lucid.wallet().getUtxos()).reduce((n, u) => n + (u.assets[unit(BRIDGED)] ?? 0n), 0n);
    expect(got).toBe(10_000_000n);
  });

  it("refuses to open when the wallet holds too little of it", async () => {
    const s = await bridgedSetup(SUPPLY - 1n);
    await expect(
      openPool(s.lucid, s.ownerKey, s.owner.address, s.cfg, "Custom", SUPPLY, 0n, PRICE, s.emulator.now(), 1, (tx) => submit(s.emulator, tx)),
    ).rejects.toThrow(/bridge more first/);
  });
});
