// The DRep share payout end to end in the Emulator, against the real
// drep_share, pool and book scripts: the pool's DRep pot is the drep_share
// address, a Post locks the allocation and returns the rest to lenders, a DRep
// claims its leaf once, the guardian can cancel during the window, and anyone
// closes after the claim period.

import { describe, expect, it } from "vitest";
import { Emulator, generateEmulatorAccount, getAddressDetails, Lucid, type UTxO } from "@lucid-evolution/lucid";
import { loansFor, openPool, shardHolds, shardsOf, type Loans } from "../src/loans.js";
import { testTokens, unit, type LoanConfig } from "../src/lending.js";
import { allocate, merkleRoot, type Leaf } from "../src/drep-share.js";
import { ShareAction, claim, cancel, close, drepShareAddress, drepShareScript, emptyBitmap, payoutDatum, payoutTokenUnit, payoutUtxos, post, potUtxos, readPayout, type ShareParams } from "../src/drep-payout.js";

const SUPPLY = 1_000_000_000n;
const WINDOW = 60_000, CLAIM = 600_000, TTL = 60_000;

async function setup() {
  const owner = generateEmulatorAccount({ lovelace: 500_000_000n });
  const drep = generateEmulatorAccount({ lovelace: 50_000_000n });
  const emulator = new Emulator([owner, drep]);
  const lucid = await Lucid(emulator, "Custom");
  lucid.selectWallet.fromSeed(owner.seedPhrase);
  const ownerKey = getAddressDetails(owner.address).paymentCredential!.hash;
  const drepKey = getAddressDetails(drep.address).paymentCredential!.hash;
  const t = testTokens(ownerKey);
  const base: ShareParams = { stable: t.tUSD, poolToken: t.pool, poster: ownerKey, guardian: ownerKey, windowMs: WINDOW, claimMs: CLAIM, capBps: 5_000 };
  const shareFor = (c: LoanConfig) => drepShareScript({ ...base, stable: c.stable, poolToken: c.poolToken });
  const cfg: LoanConfig = { stable: t.tUSD, poolToken: t.pool, oracleToken: t.oracle, maxAgeMs: 600_000, maxLtvBps: 5_000, drepPot: owner.address /* replaced once the pool token is known */, treasury: owner.address };
  const submit = async (tx: { complete: () => Promise<any> }) => {
    const hash = await (await (await tx.complete()).sign.withWallet().complete()).submit();
    emulator.awaitBlock(1);
    return hash;
  };
  const l: Loans = await openPool(lucid, ownerKey, owner.address, loansFor(cfg, "Custom").cfg, "Custom", SUPPLY, 20_000_000n, 700_000n, emulator.now(), 1, submit,
    (c) => drepShareAddress("Custom", shareFor(c)));
  const p: ShareParams = { ...base, stable: l.cfg.stable, poolToken: l.cfg.poolToken };
  const script = shareFor(l.cfg);
  const pot = drepShareAddress("Custom", script);
  if (l.cfg.drepPot !== pot) throw new Error("the pool's DRep pot is not the drep_share address");
  const stable = unit(t.tUSD);
  const shard = async () => shardsOf(l, await lucid.utxosAt(l.poolAddress))[0]!;
  const at = async () => lucid.utxosAt(pot);
  /** Fill the pot as the pool's Collect would: plain stablecoin outputs, no datum. */
  const fill = (...amounts: bigint[]) => submit(amounts.reduce((tx, n) => tx.pay.ToAddress(pot, { [stable]: n }), lucid.newTx()));
  const asDrep = <T>(f: () => Promise<T>) => { lucid.selectWallet.fromSeed(drep.seedPhrase); return f().finally(() => lucid.selectWallet.fromSeed(owner.seedPhrase)); };
  return { emulator, lucid, owner, drep, ownerKey, drepKey, p, script, pot, l, stable, shard, at, fill, submit, asDrep };
}

const waitPast = (emulator: Emulator, ms: number) => emulator.awaitSlot(Math.ceil(ms / 1000) + 2);
const held = (u: UTxO, stable: string) => u.assets[stable] ?? 0n;

describe("DRep share payout (Emulator)", () => {
  it("posts, pays one DRep its capped leaf once, and returns the rest to lenders", async () => {
    const s = await setup();
    await s.fill(3_000_000n, 2_000_000n);
    const pot = potUtxos(await s.at());
    expect(pot.reduce((t, u) => t + held(u, s.stable), 0n)).toBe(5_000_000n);

    // One eligible DRep (base above the 50% cap) and one below the voting rule.
    const alloc = allocate(7, 5_000_000n, [
      { drep: { kind: "key", hash: s.drepKey }, base: 3_000_000n, eligible: true },
      { drep: { kind: "key", hash: "ee".repeat(28) }, base: 1_000_000n, eligible: false },
    ], s.p.capBps);
    expect(alloc.total).toBe(2_500_000n);
    expect(alloc.toLenders).toBe(2_500_000n);

    const before = shardHolds(s.l, await s.shard());
    const { tx } = post(s.lucid, s.p, s.script, { pot, alloc, pool: s.l.pool, shard: await s.shard(), now: s.emulator.now(), ttlMs: TTL });
    await s.submit(tx);
    expect(shardHolds(s.l, await s.shard()) - before).toBe(2_500_000n);
    const [payout] = payoutUtxos(await s.at(), s.script);
    expect(held(payout!, s.stable)).toBe(2_500_000n);
    expect(payout!.assets[payoutTokenUnit(s.script)]).toBe(1n); // Post minted exactly one token, into the Payout
    expect(potUtxos(await s.at())).toHaveLength(0);

    // Not before the window ends.
    await expect(s.asDrep(() => s.submit(claim(s.lucid, s.script, { payout: payout!, leaves: alloc.leaves, index: 0, to: s.drep.address, now: s.emulator.now() })))).rejects.toThrow();

    waitPast(s.emulator, TTL + WINDOW);
    await s.asDrep(() => s.submit(claim(s.lucid, s.script, { payout: payout!, leaves: alloc.leaves, index: 0, to: s.drep.address, now: s.emulator.now() })));
    const [after] = payoutUtxos(await s.at(), s.script);
    expect(held(after!, s.stable)).toBe(0n);
    const paid = (await s.lucid.utxosAt(s.drep.address)).reduce((t, u) => t + held(u, s.stable), 0n);
    expect(paid).toBe(2_500_000n);

    // Once only: the builder refuses, and so does the script for a forged datum.
    expect(() => claim(s.lucid, s.script, { payout: after!, leaves: alloc.leaves, index: 0, to: s.drep.address, now: s.emulator.now() })).toThrow(/already claimed/);
    expect(readPayout(after!.datum!).claimed).toBe("80");
    expect(after!.assets[payoutTokenUnit(s.script)]).toBe(1n); // Claim keeps the token
  });

  it("refuses a claim the DRep did not sign", async () => {
    const s = await setup();
    await s.fill(4_000_000n);
    const alloc = allocate(8, 4_000_000n, [{ drep: { kind: "key", hash: s.drepKey }, base: 1_000_000n, eligible: true }], s.p.capBps);
    await s.submit(post(s.lucid, s.p, s.script, { pot: potUtxos(await s.at()), alloc, pool: s.l.pool, shard: await s.shard(), now: s.emulator.now(), ttlMs: TTL }).tx);
    waitPast(s.emulator, TTL + WINDOW);
    const [payout] = payoutUtxos(await s.at(), s.script);
    // The owner's wallet builds it and names its own key as the signer: the DRep's key is missing.
    await expect(claim(s.lucid, s.script, { payout: payout!, leaves: alloc.leaves, index: 0, to: s.owner.address, now: s.emulator.now(), signer: s.ownerKey }).complete()).rejects.toThrow();
  });

  it("lets the guardian cancel during the window, back to the pot", async () => {
    const s = await setup();
    await s.fill(4_000_000n);
    const alloc = allocate(9, 4_000_000n, [{ drep: { kind: "key", hash: s.drepKey }, base: 1_000_000n, eligible: true }], s.p.capBps);
    await s.submit(post(s.lucid, s.p, s.script, { pot: potUtxos(await s.at()), alloc, pool: s.l.pool, shard: await s.shard(), now: s.emulator.now(), ttlMs: TTL }).tx);
    const [payout] = payoutUtxos(await s.at(), s.script);
    await s.submit(cancel(s.lucid, s.p, s.script, { payout: payout!, now: s.emulator.now(), ttlMs: 30_000 }));
    expect(payoutUtxos(await s.at(), s.script)).toHaveLength(0);
    expect(potUtxos(await s.at()).reduce((t, u) => t + held(u, s.stable), 0n)).toBe(1_000_000n);
    expect((await s.at()).some((u) => u.assets[payoutTokenUnit(s.script)])).toBe(false); // Cancel burned it
  });

  it("lets anyone close after the claim period, returning what is left to lenders", async () => {
    const s = await setup();
    await s.fill(4_000_000n);
    const alloc = allocate(10, 4_000_000n, [{ drep: { kind: "key", hash: s.drepKey }, base: 1_000_000n, eligible: true }], s.p.capBps);
    await s.submit(post(s.lucid, s.p, s.script, { pot: potUtxos(await s.at()), alloc, pool: s.l.pool, shard: await s.shard(), now: s.emulator.now(), ttlMs: TTL }).tx);
    const [payout] = payoutUtxos(await s.at(), s.script);
    // Too early.
    await expect(s.submit(close(s.lucid, s.p, s.script, { payout: payout!, pool: s.l.pool, shard: await s.shard(), now: s.emulator.now() }))).rejects.toThrow();
    waitPast(s.emulator, TTL + WINDOW + CLAIM);
    const before = shardHolds(s.l, await s.shard());
    await s.submit(close(s.lucid, s.p, s.script, { payout: payout!, pool: s.l.pool, shard: await s.shard(), now: s.emulator.now() }));
    expect(shardHolds(s.l, await s.shard()) - before).toBe(1_000_000n);
    expect(payoutUtxos(await s.at(), s.script)).toHaveLength(0);
    expect((await s.at()).some((u) => u.assets[payoutTokenUnit(s.script)])).toBe(false); // Close burned it
  });

  it("refuses a forged Payout with no token (audit C1), even one the attacker can claim by its own key", async () => {
    const s = await setup();
    const leaf: Leaf = { epoch: 1, index: 0, drep: { kind: "key", hash: s.drepKey }, amount: 1_000_000n };
    const forged = { epoch: 1n, root: merkleRoot([leaf]), count: 1n, gross: 2_000_000n, claimed: emptyBitmap(1), openAt: 0n, closeAt: BigInt(s.emulator.now() + 10_000_000) };
    await s.submit(s.lucid.newTx().pay.ToAddress(s.drep.address, { [s.stable]: 2_000_000n }));
    // The attacker pays a Payout-shaped output to the contract (what an unchecked Collect would have allowed).
    await s.asDrep(() => s.submit(s.lucid.newTx().pay.ToContract(s.pot, { kind: "inline", value: payoutDatum(forged) }, { lovelace: 3_000_000n, [s.stable]: 2_000_000n })));
    const [look] = (await s.at()).filter((u) => u.datum);
    expect(payoutUtxos([look!], s.script)).toHaveLength(0);
    const attempt = () => s.asDrep(() => s.submit(
      s.lucid.newTx()
        .collectFrom([look!], ShareAction.claim(leaf, []))
        .attach.SpendingValidator(s.script)
        .addSignerKey(s.drepKey)
        .validFrom(s.emulator.now())
        .validTo(s.emulator.now() + 60_000)
        .pay.ToContract(s.pot, { kind: "inline", value: payoutDatum({ ...forged, claimed: "80" }) }, { lovelace: 3_000_000n, [s.stable]: 1_000_000n })
        .pay.ToAddress(s.drep.address, { [s.stable]: 1_000_000n }),
    ));
    await expect(attempt()).rejects.toThrow(/failed script execution/);
  });
});

