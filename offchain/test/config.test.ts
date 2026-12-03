// The off-chain code refuses Mainnet however the variable is written.
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

const saved = process.env.CARDANO_NETWORK;
afterEach(() => { if (saved === undefined) delete process.env.CARDANO_NETWORK; else process.env.CARDANO_NETWORK = saved; });

describe("loadConfig network", () => {
  for (const v of ["Mainnet", "mainnet", "MAINNET", " mainnet "]) {
    it(`refuses ${JSON.stringify(v)}`, () => {
      process.env.CARDANO_NETWORK = v;
      expect(() => loadConfig()).toThrow(/refuses Mainnet/);
    });
  }
  it("refuses an unknown network", () => {
    process.env.CARDANO_NETWORK = "testnet";
    expect(() => loadConfig()).toThrow(/Unknown CARDANO_NETWORK/);
  });
  it("accepts preprod in any case", () => {
    process.env.CARDANO_NETWORK = "preprod";
    expect(loadConfig().network).toBe("Preprod");
  });
});
