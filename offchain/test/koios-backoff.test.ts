// Koios backoff and the epoch-bounded read (audit 2026-11-30 O6).

import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchWithBackoff } from "../src/koios.js";
import { readEpochTxs } from "../src/drep-base.js";

describe("fetchWithBackoff", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("waits as Retry-After says on 429, then returns the answer", async () => {
    const answers = [new Response("", { status: 429, headers: { "retry-after": "7" } }), new Response("[]", { status: 200 })];
    vi.stubGlobal("fetch", async () => answers.shift()!);
    const waits: number[] = [];
    const res = await fetchWithBackoff("https://k.test/x", {}, { sleep: async (ms) => { waits.push(ms); } });
    expect(res.status).toBe(200);
    expect(waits).toEqual([7000]);
  });
  it("backs off on network errors and gives up after `tries`", async () => {
    let n = 0;
    vi.stubGlobal("fetch", async () => { n++; throw new Error("socket hang up"); });
    const waits: number[] = [];
    await expect(fetchWithBackoff("https://k.test/x", {}, { tries: 3, sleep: async (ms) => { waits.push(ms); } })).rejects.toThrow(/hang up/);
    expect(n).toBe(3);
    expect(waits).toEqual([2000, 4000]);
  });
  it("does not retry other HTTP errors", async () => {
    let n = 0;
    vi.stubGlobal("fetch", async () => { n++; return new Response("", { status: 400 }); });
    expect((await fetchWithBackoff("https://k.test/x", {}, { sleep: async () => {} })).status).toBe(400);
    expect(n).toBe(1);
  });
});

describe("readEpochTxs", () => {
  it("asks Koios for the epoch only, pages in a fixed order, and drops duplicates", async () => {
    const calls: string[] = [];
    const h = (i: number) => i.toString(16).padStart(64, "0");
    const post = async (endpoint: string, body: any) => {
      calls.push(endpoint);
      if (endpoint.startsWith("credential_txs")) {
        const offset = Number(new URLSearchParams(endpoint.split("?")[1]).get("offset"));
        const n = offset === 0 ? 1000 : 2;
        return Array.from({ length: n }, (_, i) => ({ tx_hash: h(i % 3), epoch_no: 300, block_time: 1 }));
      }
      if (endpoint === "tx_utxos") return body._tx_hashes.map((tx: string) => ({ tx_hash: tx, inputs: [], outputs: [] }));
      return [];
    };
    const txs = await readEpochTxs(post, 300, { lendingHash: "aa", poolHash: "bb" });
    expect(txs.map((t) => t.hash).sort()).toEqual([h(0), h(1), h(2)]);
    const reads = calls.filter((c) => c.startsWith("credential_txs"));
    expect(reads).toHaveLength(2);
    for (const r of reads) expect(r).toMatch(/epoch_no=eq\.300&order=block_height\.asc,tx_hash\.asc/);
  });
});
