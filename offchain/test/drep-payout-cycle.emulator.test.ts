// The whole DRep share cycle in the Emulator, with the real scripts and no
// hand-filled pot: a pool whose DRep pot is the drep_share address, a loan on
// an Assembly bound to a DRep, interest over three months, Collect paying the
// DRep share into the pot, then Post (capped, the rest back to lenders through
// Supply), the DRep's Claim, and Close.

import { describe, expect, it } from "vitest";
import { Emulator, generateEmulatorAccount, getAddressDetails, Lucid, type LucidEvolution, type UTxO } from "@lucid-evolution/lucid";
import { bech32 } from "../src/bech32.js";
import { openPosition, positionAddress, positionDatum, readShard, testTokens, unit, type LoanConfig } from "../src/lending.js";
import { borrow, collect, loansFor, openPool, repay, shardHolds, shardsOf, sync } from "../src/loans.js";
import { allocate } from "../src/drep-share.js";
import { claim, close, drepShareAddress, drepShareScript, payoutUtxos, post, potUtxos, readPayout, type ShareParams } from "../src/drep-payout.js";

const YEAR = 31_536_000_000;
const WINDOW = 60_000, CLAIM = 600_000;

async function submit(emulator: Emulator, tx: { complete: () => Promise<any> }) {
  const hash = await (await (await tx.complete()).sign.withWallet().complete()).submit();
  emulator.awaitBlock(1);
  return hash;
}
const stableAt = async (lucid: LucidEvolution, address: string, stable: string) =>
  (await lucid.utxosAt(address)).reduce((t, u: UTxO) => t + (u.assets[stable] ?? 0n), 0n);

describe("DRep share, the whole cycle (Emulator)", () => {
  it("interest on a loan reaches the DRep through Collect, Post and Claim", async () => {
    const owner = generateEmulatorAccount({ lovelace: 2_000_000_000n });
    const drep = generateEmulatorAccount({ lovelace: 50_000_000n });
    const treasury = generateEmulatorAccount({ lovelace: 5_000_000n });
    const emulator = new Emulator([owner, drep, treasury]);
    const lucid = await Lucid(emulator, "Custom");
    lucid.selectWallet.fromSeed(owner.seedPhrase);
    const ownerKey = getAddressDetails(owner.address).paymentCredential!.hash;
    const drepKey = getAddressDetails(drep.address).paymentCredential!.hash;
    const t = testTokens(ownerKey);

    // The pool, with its DRep pot set once the seed fixes the pool token.
    const base: ShareParams = { stable: t.tUSD, poolToken: t.pool, poster: ownerKey, guardian: ownerKey, windowMs: WINDOW, claimMs: CLAIM, capBps: 5_000 };
    const shareFor = (c: LoanConfig) => drepShareScript({ ...base, stable: c.stable, poolToken: c.poolToken });
    const cfg: LoanConfig = { stable: t.tUSD, poolToken: t.pool, oracleToken: t.oracle, maxAgeMs: 600_000, maxLtvBps: 5_000, drepBps: 1_500, treasuryBps: 1_000, reserveFloor: 1_000, drepPot: owner.address, treasury: treasury.address };
    const l = await openPool(lucid, ownerKey, owner.address, loansFor(cfg, "Custom").cfg, "Custom", 100_000_000n, 50_000_000n, 700_000n, emulator.now(), 1, (tx) => submit(emulator, tx),
      (c) => drepShareAddress("Custom", shareFor(c)));
    const p: ShareParams = { ...base, stable: l.cfg.stable, poolToken: l.cfg.poolToken };
    const script = shareFor(l.cfg);
    const pot = drepShareAddress("Custom", script);
    expect(l.cfg.drepPot).toBe(pot);
    const stable = unit(l.cfg.stable);

    // An Assembly bound to the DRep (its key), a position and a loan.
    const A = { ownerKeyHash: ownerKey, drepId: bech32("drep", drepKey), approvedPoolKeyHashes: ["11".repeat(28)] };
    const addr = positionAddress("Custom", A, l.lending);
    await submit(emulator, openPosition(lucid.newTx(), l.lending, addr, positionDatum(ownerKey, A), 1_000_000_000n));
    const state = async () => ({
      position: (await lucid.utxosAt(addr))[0]!,
      poolUtxo: shardsOf(l, await lucid.utxosAt(l.poolAddress))[0]!,
      oracle: (await lucid.utxosAtWithUnit(owner.address, unit(l.cfg.oracleToken)))[0]!,
      book: (await lucid.utxosAt(l.bookAddress))[0]!,
    });
    const step = async () => ({ ...(await state()), vault: A, owner: owner.address, ownerKeyHash: ownerKey, now: emulator.now() });
    await submit(emulator, borrow(lucid, l, { ...(await step()), amount: 40_000_000n }));
    emulator.awaitBlock(Math.ceil(YEAR / 4 / 20_000));
    // Loans refuse a book rate older than an hour: sync first, as the keeper does.
    await submit(emulator, sync(lucid, l, { book: (await state()).book, shards: shardsOf(l, await lucid.utxosAt(l.poolAddress)), now: emulator.now() }).tx);
    await submit(emulator, repay(lucid, l, { ...(await step()), amount: "all" }).tx);

    // Collect: the shard's DRep share lands in the pot as plain outputs.
    const due = readShard((await state()).poolUtxo.datum!).drepDue;
    expect(due).toBeGreaterThan(0n);
    const c = collect(lucid, l, (await state()).poolUtxo)!;
    expect(c.toDrep).toBe(due);
    await submit(emulator, c.tx);
    const potIn = potUtxos(await lucid.utxosAt(pot));
    expect(potIn.reduce((s, u) => s + (u.assets[stable] ?? 0n), 0n)).toBe(due);

    // Post: the DRep's base is the whole share (one loan, one DRep), capped at 50%.
    const alloc = allocate(1, due, [{ drep: { kind: "key", hash: drepKey }, base: due, eligible: true }], p.capBps);
    expect(alloc.total).toBe((due * 5_000n) / 10_000n);
    const shardBefore = shardHolds(l, (await state()).poolUtxo);
    await submit(emulator, post(lucid, p, script, { pot: potIn, alloc, pool: l.pool, shard: (await state()).poolUtxo, now: emulator.now(), ttlMs: 60_000 }).tx);
    expect(shardHolds(l, (await state()).poolUtxo) - shardBefore).toBe(alloc.toLenders);
    const [payout] = payoutUtxos(await lucid.utxosAt(pot), script);
    expect(readPayout(payout!.datum!).gross).toBe(due);

    // Claim: the DRep signs and is paid its leaf.
    emulator.awaitSlot(Math.ceil((60_000 + WINDOW) / 1000) + 2);
    lucid.selectWallet.fromSeed(drep.seedPhrase);
    await submit(emulator, claim(lucid, script, { payout: payout!, leaves: alloc.leaves, index: 0, to: drep.address, now: emulator.now() }));
    expect(await stableAt(lucid, drep.address, stable)).toBe(alloc.total);

    // Close: after the claim period anyone closes; nothing is left to return.
    emulator.awaitSlot(Math.ceil(CLAIM / 1000) + 2);
    const [done] = payoutUtxos(await lucid.utxosAt(pot), script);
    expect(done!.assets[stable] ?? 0n).toBe(0n);
    await submit(emulator, close(lucid, p, script, { payout: done!, pool: l.pool, now: emulator.now() }));
    expect(payoutUtxos(await lucid.utxosAt(pot), script)).toHaveLength(0);
  }, 300_000);
});
