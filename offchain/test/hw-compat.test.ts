// Hardware wallet compatibility (CIP-21): the checker itself, and the Assembly
// creation and wallet delegation paths every wallet can sign.

import { describe, expect, it } from "vitest";
import { Emulator, generateEmulatorAccount, Lucid } from "@lucid-evolution/lucid";
import { bucketIdentity } from "../src/blueprint.js";
import { canonicalTx, hardwareWalletIssues } from "../src/hw-compat.js";
import { createVaultRedeemer, delegateAssembly, delegateWallet, vaultMint } from "../src/vault-mint.js";
import { bech32 } from "./bech32.js";

const drepA = bech32("drep", "aa".repeat(28));
const POOL_HEX = "11".repeat(28);
const POOL = bech32("pool", POOL_HEX);
const OWNER_HEX = "ab".repeat(28);

async function setup() {
  const user = generateEmulatorAccount({ lovelace: 200_000_000n });
  const emulator = new Emulator([user]);
  const lucid = await Lucid(emulator, "Custom");
  lucid.selectWallet.fromSeed(user.seedPhrase);
  return { emulator, lucid, user };
}

// A transaction is [body, witnesses, valid, auxiliary data]; these bodies are
// written by hand to break one CIP-21 rule each.
const INPUT = "825820" + "00".repeat(32) + "00";
const tx = (body: string) => "84" + body + "a0f5f6";
const rules = (body: string) => hardwareWalletIssues(tx(body)).map((x) => x.rule);

describe("hardware wallet checker", () => {
  it("passes a canonical body", () => {
    expect(rules("a3" + "0081" + INPUT + "0180" + "021a000186a0")).toEqual([]);
  });

  it("flags an indefinite-length array", () => {
    expect(rules("a3" + "009f" + INPUT + "ff" + "0180" + "021a000186a0")).toContain("canonical CBOR");
  });

  it("flags map keys out of order", () => {
    expect(rules("a3" + "021a000186a0" + "0081" + INPUT + "0180")).toContain("canonical CBOR");
  });

  it("flags an integer not in its shortest form", () => {
    expect(rules("a3" + "0081" + INPUT + "0180" + "021b00000000000186a0")).toContain("canonical CBOR");
  });

  it("flags an empty optional field", () => {
    expect(rules("a4" + "0081" + INPUT + "0180" + "021a000186a0" + "0e80")).toContain("empty optional field");
  });

  it("flags set tags used in one set but not another", () => {
    const signer = "581c" + "ab".repeat(28);
    expect(rules("a4" + "00d9010281" + INPUT + "0180" + "021a000186a0" + "0e81" + signer)).toContain("tags in sets");
    expect(rules("a4" + "00d9010281" + INPUT + "0180" + "021a000186a0" + "0ed9010281" + signer)).toEqual([]);
  });
});

describe("Assembly creation that hardware wallets can sign", () => {
  const params = { ownerKeyHash: OWNER_HEX, drepId: drepA, approvedPoolKeyHashes: [POOL_HEX] };
  const vault = bucketIdentity(params, "Custom");
  const a = { rewardAddress: vault.rewardAddress, poolId: POOL, drepId: drepA };

  async function create(registered: boolean, how: "separate" | "combined") {
    const { lucid, emulator } = await setup();
    const mint = vaultMint();
    if (registered) {
      await (await (await lucid.newTx().register.Stake(vault.rewardAddress).complete()).sign.withWallet().complete()).submit();
      emulator.awaitBlock(1);
    }
    return delegateAssembly(lucid.newTx(), a, registered, how)
      .attach.CertificateValidator(vault.script)
      .mintAssets({ [mint.policyId + vault.scriptHash]: 1n }, createVaultRedeemer(params))
      .attach.MintingPolicy(mint.script)
      .complete();
  }

  it("registers, delegates to the pool and to the DRep in separate certificates, and mints", async () => {
    const t = await create(false, "separate");
    expect(hardwareWalletIssues(t.toCBOR())).toEqual([]);
    expect(await (await t.sign.withWallet().complete()).submit()).toMatch(/^[0-9a-f]{64}$/);
  });

  it("recovers an Assembly someone else registered, with separate certificates", async () => {
    const t = await create(true, "separate");
    expect(hardwareWalletIssues(t.toCBOR())).toEqual([]);
    expect(await (await t.sign.withWallet().complete()).submit()).toMatch(/^[0-9a-f]{64}$/);
  });

  it("flags the combined certificate, which only software wallets sign", async () => {
    const t = await create(false, "combined");
    expect(hardwareWalletIssues(t.toCBOR()).map((x) => x.rule)).toContain("certificate");
  });
});

describe("wallet delegation that hardware wallets can sign", () => {
  it("registers and delegates a wallet's own stake key in separate certificates", async () => {
    const { lucid } = await setup();
    const reward = await lucid.wallet().rewardAddress();
    const t = await delegateWallet(lucid.newTx(), reward!, POOL, drepA, false).complete();
    expect(hardwareWalletIssues(t.toCBOR())).toEqual([]);
    expect(await (await t.sign.withWallet().complete()).submit()).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("canonical bodies", () => {
  it("re-encodes a script transaction whose tokens Lucid wrote out of order, and the ledger accepts it", async () => {
    // Two token policies held by the wallet, paid out in reverse order inside a
    // transaction that also runs the Assembly and mint scripts.
    const hi = "ff".repeat(28) + "01", lo = "00".repeat(28) + "02";
    const user = generateEmulatorAccount({ lovelace: 200_000_000n, [hi]: 5n, [lo]: 5n });
    const emulator = new Emulator([user]);
    const lucid = await Lucid(emulator, "Custom");
    lucid.selectWallet.fromSeed(user.seedPhrase);
    const params = { ownerKeyHash: OWNER_HEX, drepId: drepA, approvedPoolKeyHashes: [POOL_HEX] };
    const vault = bucketIdentity(params, "Custom");
    const mint = vaultMint();
    const built = await delegateAssembly(lucid.newTx(), { rewardAddress: vault.rewardAddress, poolId: POOL, drepId: drepA }, false)
      .attach.CertificateValidator(vault.script)
      .mintAssets({ [mint.policyId + vault.scriptHash]: 1n }, createVaultRedeemer(params))
      .attach.MintingPolicy(mint.script)
      .pay.ToAddress(user.address, { lovelace: 3_000_000n, [hi]: 2n, [lo]: 2n })
      .complete();
    expect(hardwareWalletIssues(built.toCBOR()).map((x) => x.rule)).toContain("canonical CBOR");
    const fixed = canonicalTx(built.toCBOR());
    expect(hardwareWalletIssues(fixed)).toEqual([]);
    const hash = await (await lucid.fromTx(fixed).sign.withWallet().complete()).submit();
    emulator.awaitBlock(1);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    const mine = await lucid.utxosAt(user.address);
    expect(mine.some((u) => u.assets[mint.policyId + vault.scriptHash] === 1n)).toBe(true);
  });
});
