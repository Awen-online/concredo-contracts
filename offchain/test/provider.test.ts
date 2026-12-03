import { describe, expect, it } from "vitest";
import { FallbackProvider, submitAndConfirm, type ChainProvider } from "../src/provider.js";

function fake(name: string, fail: boolean): ChainProvider {
  const boom = async () => { throw new Error(`${name} down`); };
  const ok = (v: unknown) => async () => v;
  return {
    name,
    getTip: fail ? boom : ok({ slot: 1, hash: name }),
    getUtxos: fail ? boom : ok([]),
  } as unknown as ChainProvider;
}

describe("FallbackProvider", () => {
  it("uses the primary when it works", async () => {
    const p = FallbackProvider.wrap(fake("a", false), fake("b", false), () => {});
    expect((await p.getTip()).hash).toBe("a");
    expect(p.name).toBe("a>b");
  });

  it("falls back when the primary throws", async () => {
    const logs: string[] = [];
    const p = FallbackProvider.wrap(fake("a", true), fake("b", false), (m) => logs.push(m));
    expect((await p.getTip()).hash).toBe("b");
    expect(logs[0]).toContain("a.getTip failed");
  });

  it("surfaces the error when both fail", async () => {
    const p = FallbackProvider.wrap(fake("a", true), fake("b", true), () => {});
    await expect(p.getUtxos("addr_test1")).rejects.toThrow("b down");
  });
});

describe("submitAndConfirm", () => {
  const quiet = { waitMs: 50, everyMs: 5, log: () => {}, hashOf: () => "h1" };

  it("returns the submit answer when it works", async () => {
    expect(await submitAndConfirm("c", async () => "h1", async () => false, quiet)).toBe("h1");
  });

  it("finds a transaction that landed although the submit timed out", async () => {
    let looks = 0;
    const h = await submitAndConfirm("c", async () => { throw new Error("TimeoutException: Operation timed out after '10s'"); }, async () => ++looks >= 2, quiet);
    expect(h).toBe("h1");
    expect(looks).toBe(2);
  });

  it("treats 'all inputs are spent' as possibly landed", async () => {
    const h = await submitAndConfirm("c", async () => { throw new Error("ConwayMempoolFailure \"All inputs are spent. Transaction has probably already been included\""); }, async () => true, quiet);
    expect(h).toBe("h1");
  });

  it("reports the original error when it never shows up", async () => {
    await expect(submitAndConfirm("c", async () => { throw new Error("timed out"); }, async () => false, quiet)).rejects.toThrow("timed out");
  });

  it("does not wait on a plain refusal", async () => {
    let looked = false;
    await expect(submitAndConfirm("c", async () => { throw new Error("ScriptFailure: validator returned false"); }, async () => (looked = true), quiet)).rejects.toThrow("ScriptFailure");
    expect(looked).toBe(false);
  });
});
