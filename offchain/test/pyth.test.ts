// Pyth adapter: the TypeScript parser and claim against Pyth's own test update
// and hand-built updates, then the adapter on the emulator's ledger rules with
// a stand-in for Pyth's withdraw script (one that accepts any update, so the
// adapter's own checks are what is tested; Pyth's signature check is Pyth's).

import { describe, expect, it } from "vitest";
import {
  applyDoubleCborEncoding,
  Constr,
  Data,
  Emulator,
  fromText,
  generateEmulatorAccount,
  getAddressDetails,
  Lucid,
  mintingPolicyToId,
  scriptFromNative,
  validatorToAddress,
  validatorToRewardAddress,
  validatorToScriptHash,
  type Script,
} from "@lucid-evolution/lucid";
import { claimDatum, parsePythUpdate, pythAdapterScript, pythClaim, pythPayload, withPythPrice, type PythConfig } from "../src/pyth.js";

// From pyth-lazer-cardano's own test (feeds 1, 2 and 112).
const PYTH_TEST_UPDATE =
  "b9011a82db446efb9cf488be308398477ab37d650aeb3e06ad7e2424c31a97b4e318026486f544c2bbe17f85a3a158a4c8b628fa078066d7880b6bfbff8278139bf8e40380efc1f480c5615af3fb673d42287e993da9fbc3506b6e41dfa32950820c2e6cfe0075d3c79340699bb22e4c06000303010000000b00529a23605206000001b10d6c5e520600000280ba0b635206000004f8ff0600070008000900000a0008aa99440600000b20e4d495440600000c0140699bb22e4c0600020000000b00644c6fde2e0000000188a660de2e000000028a17ddde2e00000004f8ff0600070008000900000ae01c1a742e0000000b8898ec732e0000000c0140699bb22e4c0600700000000b00593e2c755106000001000000000000000002000000000000000004f4ff0601d809000000000000070129229ab22e4c0600080100209db4060000000900000a00000000000000000b00000000000000000c0140699bb22e4c0600";

const le = (x: bigint, n: number) => {
  let v = x < 0n ? x + (1n << BigInt(8 * n)) : x;
  let s = "";
  for (let i = 0; i < n; i++) {
    s += (v & 0xffn).toString(16).padStart(2, "0");
    v >>= 8n;
  }
  return s;
};

/** One feed with price, exponent, confidence and its own update time, in Pyth's byte format. */
const feed = (id: number, price: bigint, exponent: number, conf: bigint, updated = T_US) =>
  le(BigInt(id), 4) + "04" + "00" + le(price, 8) + "04" + le(BigInt(exponent), 2) + "05" + le(conf, 8) + "0c01" + le(updated, 8);

/** A whole message with a dummy signature and key. */
const message = (tsUs: bigint, feeds: string[]) => {
  const body = "75d3c793" + le(tsUs, 8) + "03" + le(BigInt(feeds.length), 1) + feeds.join("");
  return "b9011a82" + "00".repeat(96) + le(BigInt(body.length / 2), 2) + body;
};

const T_US = 1_772_613_309_000_000n;
const ADA = 16;
const USDC = 7;
const adaOk = feed(ADA, 14_448_000n, -8, 14_448n); // $0.14448, 0.1% confidence
const base: Omit<PythConfig, "policy"> = { adaFeed: ADA, maxConfBps: 100, pegBandBps: 200, maxLagMs: 5_000 };

describe("Pyth updates", () => {
  it("parses Pyth's own test update to the values its test expects", () => {
    const u = parsePythUpdate(pythPayload(PYTH_TEST_UPDATE));
    expect(u.timestampUs).toBe(T_US);
    expect(u.feeds.map((f) => [f.feedId, f.price, f.exponent])).toEqual([
      [1, 6_950_870_030_930n, -8],
      [2, 201_300_331_620n, -8],
      [112, 6_946_927_951_449n, -12],
    ]);
  });

  it("computes the claim the adapter accepts, with and without the peg", () => {
    const cfg = { ...base, policy: "aa".repeat(28) };
    expect(pythClaim([message(T_US, [adaOk])], cfg)).toEqual({ price: 144_480n, postedAt: T_US / 1000n });
    const peg = { ...cfg, pegFeed: USDC };
    expect(pythClaim([message(T_US, [adaOk, feed(USDC, 99_800_000n, -8, 10_000n)])], peg).price).toBe(144_769n);
  });

  it("dates the claim by the price's own update time, not the message's (audit C2)", () => {
    const cfg = { ...base, policy: "aa".repeat(28) };
    const behind = feed(ADA, 14_448_000n, -8, 14_448n, T_US - 2_000_000n);
    expect(pythClaim([message(T_US, [behind])], cfg).postedAt).toBe((T_US - 2_000_000n) / 1000n);
    // With the peg, the older of the two feeds.
    const peg = { ...cfg, pegFeed: USDC };
    const usdc = feed(USDC, 99_800_000n, -8, 10_000n, T_US - 3_000_000n);
    expect(pythClaim([message(T_US, [adaOk, usdc])], peg).postedAt).toBe((T_US - 3_000_000n) / 1000n);
  });

  it("refuses what the adapter refuses", () => {
    const cfg = { ...base, policy: "aa".repeat(28) };
    expect(() => pythClaim([message(T_US, [feed(ADA, 14_448_000n, -8, 288_960n)])], cfg)).toThrow(/uncertain/);
    expect(() => pythClaim([message(T_US, [feed(ADA, 14_448_000n, -8, 0n)])], cfg)).toThrow(/confidence/);
    expect(() => pythClaim([message(T_US, [feed(USDC, 1n, -8, 1n)])], cfg)).toThrow(/no Pyth feed 16/);
    expect(() => pythClaim([message(T_US, [adaOk, feed(USDC, 97_000_000n, -8, 10_000n)])], { ...cfg, pegFeed: USDC })).toThrow(/peg/);
    expect(() => pythPayload(PYTH_TEST_UPDATE.slice(0, 300))).toThrow();
  });
});

describe("Pyth adapter on the ledger", () => {
  // Stand-in for Pyth's withdraw script: Plutus V3 that accepts anything.
  const ALWAYS: Script = { type: "PlutusV3", script: applyDoubleCborEncoding("450101002499") };

  async function setup() {
    const owner = generateEmulatorAccount({ lovelace: 200_000_000n });
    const emulator = new Emulator([owner]);
    const lucid = await Lucid(emulator, "Custom");
    lucid.selectWallet.fromSeed(owner.seedPhrase);
    const key = getAddressDetails(owner.address).paymentCredential!.hash;
    // A Pyth deployment of our own: its policy mints the "Pyth State" token.
    const policy = scriptFromNative({ type: "sig", keyHash: key });
    const pythId = mintingPolicyToId(policy);
    const cfg: PythConfig = { ...base, policy: pythId };
    const adapter = pythAdapterScript(cfg);
    const stateDatum = Data.to(new Constr(0, [0n, 0n, new Map(), validatorToScriptHash(ALWAYS)]));
    const stateUnit = pythId + fromText("Pyth State");
    const setupTx = await lucid
      .newTx()
      .mintAssets({ [stateUnit]: 1n })
      .attach.MintingPolicy(policy)
      .pay.ToContract(validatorToAddress("Custom", ALWAYS), { kind: "inline", value: stateDatum }, { lovelace: 3_000_000n, [stateUnit]: 1n })
      .register.Stake(validatorToRewardAddress("Custom", ALWAYS))
      .register.Stake(validatorToRewardAddress("Custom", adapter))
      .complete();
    await (await setupTx.sign.withWallet().complete()).submit();
    emulator.awaitBlock(1);
    const [state] = await lucid.utxosAtWithUnit(validatorToAddress("Custom", ALWAYS), stateUnit);
    return { emulator, lucid, cfg, adapter, state: state! };
  }

  it("accepts the claim the update supports", async () => {
    const s = await setup();
    const tsUs = BigInt(s.emulator.now() - 5_000) * 1000n;
    const tx = withPythPrice(s.lucid.newTx(), "Custom", s.adapter, s.cfg, { state: s.state, withdrawScript: ALWAYS, messages: [message(tsUs, [feed(ADA, 14_448_000n, -8, 14_448n, tsUs)])] });
    const done = await tx.validFrom(s.emulator.now() - 1_000).validTo(s.emulator.now() + 60_000).complete();
    await (await done.sign.withWallet().complete()).submit();
    s.emulator.awaitBlock(1);
  });

  it("refuses a claim the update does not support", async () => {
    const s = await setup();
    const tsUs = BigInt(s.emulator.now() - 5_000) * 1000n;
    const msgs = [message(tsUs, [feed(ADA, 14_448_000n, -8, 14_448n, tsUs)])];
    const wrong = claimDatum({ price: 150_000n, postedAt: tsUs / 1000n });
    const tx = s.lucid
      .newTx()
      .readFrom([s.state])
      .withdraw(validatorToRewardAddress("Custom", ALWAYS), 0n, Data.to(msgs as unknown as Data))
      .attach.WithdrawalValidator(ALWAYS)
      .withdraw(validatorToRewardAddress("Custom", s.adapter), 0n, wrong)
      .attach.WithdrawalValidator(s.adapter);
    await expect(tx.complete()).rejects.toThrow();
  });

  it("refuses an update with no Pyth withdrawal beside it", async () => {
    const s = await setup();
    const tsUs = BigInt(s.emulator.now() - 5_000) * 1000n;
    const claim = pythClaim([message(tsUs, [feed(ADA, 14_448_000n, -8, 14_448n, tsUs)])], s.cfg);
    const tx = s.lucid
      .newTx()
      .readFrom([s.state])
      .withdraw(validatorToRewardAddress("Custom", s.adapter), 0n, claimDatum(claim))
      .attach.WithdrawalValidator(s.adapter);
    await expect(tx.complete()).rejects.toThrow();
  });
});
