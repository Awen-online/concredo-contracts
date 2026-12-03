// The book's bounds in the Emulator (docs/review-2026-11-28.md, H1 and M2):
// a lender action on a pool at the shard cap still fits in one transaction,
// and a redemption cannot take the book below its share floor.

import { describe, expect, it } from "vitest";
import { Emulator, generateEmulatorAccount, getAddressDetails, Lucid } from "@lucid-evolution/lucid";
import { deposit, loansFor, openPool, redeem, shardsOf } from "../src/loans.js";
import { BOOK_LIMITS_DEFAULTS, bookTokenOf, readBook, testTokens, unit, type LoanConfig } from "../src/lending.js";

async function pool(shards: number) {
  const owner = generateEmulatorAccount({ lovelace: 2_000_000_000n });
  const emulator = new Emulator([owner]);
  const lucid = await Lucid(emulator, "Custom");
  lucid.selectWallet.fromSeed(owner.seedPhrase);
  const key = getAddressDetails(owner.address).paymentCredential!.hash;
  const t = testTokens(key);
  const cfg: LoanConfig = { stable: t.tUSD, poolToken: t.pool, oracleToken: t.oracle, maxAgeMs: 600_000, maxLtvBps: 5_000, drepPot: owner.address, treasury: owner.address };
  const submit = async (tx: { complete: () => Promise<any> }) => {
    const h = await (await (await tx.complete()).sign.withWallet().complete()).submit();
    emulator.awaitBlock(1);
    return h;
  };
  const l = await openPool(lucid, key, owner.address, loansFor(cfg, "Custom").cfg, "Custom", 3_200_000_000n, 100_000_000n, 700_000n, emulator.now(), shards, submit);
  const state = async () => ({
    shards: shardsOf(l, await lucid.utxosAt(l.poolAddress)),
    book: (await lucid.utxosAtWithUnit(l.bookAddress, unit(bookTokenOf(l.cfg))))[0]!,
  });
  return { emulator, lucid, l, submit, state };
}

describe("book limits (Emulator)", () => {
  it(`a deposit and a redemption still fit at the cap of ${BOOK_LIMITS_DEFAULTS.maxShards} shards`, async () => {
    const s = await pool(BOOK_LIMITS_DEFAULTS.maxShards);
    let st = await s.state();
    expect(st.shards).toHaveLength(BOOK_LIMITS_DEFAULTS.maxShards);
    await s.submit(deposit(s.lucid, s.l, { ...st, into: st.shards[0]!, amount: 50_000_000n, now: s.emulator.now() }).tx);
    st = await s.state();
    const built = await redeem(s.lucid, s.l, { ...st, from: st.shards[1]!, shares: 40_000_000n, now: s.emulator.now() }).tx.complete();
    // Within the per-transaction budget, with room (protocol maximum 14,000,000 mem, 10,000,000,000 steps).
    const tx = built.toTransaction();
    const rs = tx.witness_set().redeemers()!.as_arr_legacy_redeemer() ?? tx.witness_set().redeemers()!.as_map_redeemer_key_to_redeemer_val();
    let mem = 0n, steps = 0n;
    if (rs && "len" in rs && "get" in rs && typeof (rs as any).keys !== "function") for (let i = 0; i < (rs as any).len(); i++) { const u = (rs as any).get(i).ex_units(); mem += u.mem(); steps += u.steps(); }
    else if (rs) { const ks = (rs as any).keys(); for (let i = 0; i < ks.len(); i++) { const u = (rs as any).get(ks.get(i)).ex_units(); mem += u.mem(); steps += u.steps(); } }
    console.log(`redeem at ${BOOK_LIMITS_DEFAULTS.maxShards} shards: mem ${mem} (${Number(mem * 100n / 14_000_000n)}%), steps ${steps} (${Number(steps * 100n / 10_000_000_000n)}%), size ${built.toCBOR().length / 2} bytes`);
    expect(mem < 14_000_000n * 8n / 10n).toBe(true);
    await (await built.sign.withWallet().complete()).submit();
  }, 300_000);

  it("refuses to open with more shards than the cap", async () => {
    await expect(pool(BOOK_LIMITS_DEFAULTS.maxShards + 1)).rejects.toThrow(/shards must be/);
  }, 120_000);

  it("keeps the share floor", async () => {
    const s = await pool(1);
    const st = await s.state();
    const total = readBook(st.book.datum!).shares;
    expect(() => redeem(s.lucid, s.l, { ...st, from: st.shards[0]!, shares: total, now: s.emulator.now() })).toThrow(/share floor/);
  }, 120_000);
});
