// Offline end-to-end check of the bucket stake script's certificate branch,
// using Lucid Evolution's in-memory Emulator (phase-2 scripts are evaluated).
// This is the cheapest rehearsal of open question 1 (registration plus vote
// delegation at bucket creation) before the same flow runs on preprod.

import { describe, expect, it } from "vitest";
import {
  Data,
  Emulator,
  generateEmulatorAccount,
  getAddressDetails,
  Lucid,
  type Credential,
} from "@lucid-evolution/lucid";
import { bucketIdentity, bucketStakeScript } from "../src/blueprint.js";
import { sweepAddress, sweepTx } from "../src/rewards.js";
import { bech32 } from "./bech32.js";

// Two syntactically valid CIP-105 key DRep ids derived from fixed hashes.
const drepA = bech32("drep", "aa".repeat(28));
const drepB = bech32("drep", "bb".repeat(28));
const credB: Credential = { type: "Key", hash: "bb".repeat(28) };
const OWNER_HEX = "ab".repeat(28); // the depositor a vault belongs to
// A vault is one DRep paired with one stake pool.
const POOL_HEX = "11".repeat(28);
const POOL = bech32("pool", POOL_HEX);

describe("bucket stake script", () => {
  it("binds the DRep into the script hash", () => {
    const a = bucketStakeScript({ ownerKeyHash: OWNER_HEX, drepId: drepA, approvedPoolKeyHashes: [POOL_HEX] });
    const b = bucketStakeScript({ ownerKeyHash: OWNER_HEX, drepId: drepB, approvedPoolKeyHashes: [POOL_HEX] });
    expect(a.script).not.toEqual(b.script);
  });

  it("registers and delegates to its own DRep and pool, refuses anything else", async () => {
    const user = generateEmulatorAccount({ lovelace: 100_000_000n });
    const emulator = new Emulator([user]);
    const lucid = await Lucid(emulator, "Custom");
    lucid.selectWallet.fromSeed(user.seedPhrase);

    const ownerKeyHash = getAddressDetails(user.address).paymentCredential!.hash;
    const bucket = bucketIdentity({ ownerKeyHash, drepId: drepA, approvedPoolKeyHashes: [POOL_HEX] }, "Custom");

    // Wrong DRep: the script must refuse.
    await expect(
      lucid
        .newTx()
        .registerAndDelegate.ToPoolAndDRep(bucket.rewardAddress, POOL, credB, Data.void())
        .attach.CertificateValidator(bucket.script)
        .complete(),
    ).rejects.toThrow(/failed script execution Publish/);

    const own: Credential = { type: "Key", hash: "aa".repeat(28) };

    // Always Abstain, and a pool other than the vault's own: both refused.
    await expect(
      lucid
        .newTx()
        .registerAndDelegate.ToPoolAndDRep(bucket.rewardAddress, POOL, { __typename: "AlwaysAbstain" }, Data.void())
        .attach.CertificateValidator(bucket.script)
        .complete(),
    ).rejects.toThrow(/failed script execution Publish/);
    await expect(
      lucid
        .newTx()
        .registerAndDelegate.ToPoolAndDRep(bucket.rewardAddress, bech32("pool", "22".repeat(28)), own, Data.void())
        .attach.CertificateValidator(bucket.script)
        .complete(),
    ).rejects.toThrow(/failed script execution Publish/);

    // Own DRep and own pool, in the same transaction as registration (Conway combined cert).
    const tx = await lucid
      .newTx()
      .registerAndDelegate.ToPoolAndDRep(bucket.rewardAddress, POOL, own, Data.void())
      .attach.CertificateValidator(bucket.script)
      .complete();
    const signed = await tx.sign.withWallet().complete();
    const hash = await signed.submit();
    emulator.awaitBlock(1);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);

    // Rewards: the owner can withdraw from the vault's account, nobody else can.
    const claim = () => lucid.newTx().withdraw(bucket.rewardAddress, 0n, Data.void()).attach.WithdrawalValidator(bucket.script);
    await expect(claim().complete()).rejects.toThrow(/failed script execution/);
    const claimed = await (await (await claim().addSigner(user.address).complete()).sign.withWallet().complete()).submit();
    expect(claimed).toMatch(/^[0-9a-f]{64}$/);
  });

  it("lets anyone sweep rewards, but only to the owner's sweep address", async () => {
    const owner = generateEmulatorAccount({ lovelace: 100_000_000n });
    const keeper = generateEmulatorAccount({ lovelace: 100_000_000n });
    const emulator = new Emulator([owner, keeper]);
    const lucid = await Lucid(emulator, "Custom");
    lucid.selectWallet.fromSeed(owner.seedPhrase);
    const params = { ownerKeyHash: getAddressDetails(owner.address).paymentCredential!.hash, drepId: drepA, approvedPoolKeyHashes: [POOL_HEX] };
    const bucket = bucketIdentity(params, "Custom");
    const own: Credential = { type: "Key", hash: "aa".repeat(28) };
    await (await (await lucid.newTx().registerAndDelegate.ToPoolAndDRep(bucket.rewardAddress, POOL, own, Data.void()).attach.CertificateValidator(bucket.script).complete()).sign.withWallet().complete()).submit();
    emulator.awaitBlock(1);
    emulator.distributeRewards(5_000_000n);
    const acct = await lucid.config().provider!.getDelegation(bucket.rewardAddress);
    expect(acct.rewards).toBeGreaterThan(0n);

    lucid.selectWallet.fromSeed(keeper.seedPhrase);
    // A keeper paying itself is refused.
    const toSelf = lucid.newTx().withdraw(bucket.rewardAddress, acct.rewards, Data.void()).attach.WithdrawalValidator(bucket.script).pay.ToAddress(keeper.address, { lovelace: acct.rewards });
    await expect(toSelf.complete()).rejects.toThrow(/failed script execution/);
    // A sweep to the owner's sweep address goes through with no owner signature.
    const swept = await (await (await sweepTx(lucid, params, "Custom", acct.rewards).complete()).sign.withWallet().complete()).submit();
    emulator.awaitBlock(1);
    expect(swept).toMatch(/^[0-9a-f]{64}$/);
    const atSweep = await lucid.utxosAt(sweepAddress(params, "Custom"));
    expect(atSweep.reduce((s, u) => s + u.assets.lovelace, 0n)).toBe(acct.rewards);
    expect((await lucid.config().provider!.getDelegation(bucket.rewardAddress)).rewards).toBe(0n);
  });

  it("gives two depositors on the same DRep and pool separate vaults", () => {
    const one = bucketStakeScript({ ownerKeyHash: "01".repeat(28), drepId: drepA, approvedPoolKeyHashes: [POOL_HEX] });
    const two = bucketStakeScript({ ownerKeyHash: "02".repeat(28), drepId: drepA, approvedPoolKeyHashes: [POOL_HEX] });
    expect(one.script).not.toEqual(two.script);
  });
});
