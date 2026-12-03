// Payout tooling against hostile chain state (audit O3) and the shared wallet
// lock (audit O5).

import { mkdtempSync, writeFileSync, existsSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Constr, Data, type Script, type UTxO } from "@lucid-evolution/lucid";
import { describe, expect, it } from "vitest";
import { payoutDatum, payoutLineage, payoutTokenUnit, payoutUtxos, selectPot, tryReadPayout, type Payout } from "../src/drep-payout.js";
import { withWalletLock } from "../src/wallet-lock.js";

const SCRIPT: Script = { type: "PlutusV3", script: "4d01000033222220051200120011" };
const STABLE = "aa".repeat(28) + "74555344";
const good: Payout = { epoch: 7n, root: "ab".repeat(32), count: 9n, gross: 100n, claimed: "0000", openAt: 10n, closeAt: 20n };
const utxo = (i: number, assets: Record<string, bigint>, datum?: string): UTxO =>
  ({ txHash: i.toString(16).padStart(64, "0"), outputIndex: 0, address: "addr_test1", assets, datum }) as UTxO;

describe("tryReadPayout", () => {
  it("reads a real Payout", () => expect(tryReadPayout(payoutDatum(good))).toEqual(good));
  it("skips what is not one", () => {
    expect(tryReadPayout(undefined)).toBeUndefined();
    expect(tryReadPayout("zz")).toBeUndefined();
    expect(tryReadPayout(Data.to(42n))).toBeUndefined();
    expect(tryReadPayout(Data.to(new Constr(1, [])))).toBeUndefined();
    expect(tryReadPayout(Data.to(new Constr(0, [7n, "ab"])))).toBeUndefined();
    expect(tryReadPayout(payoutDatum({ ...good, claimed: "00" }))).toBeUndefined(); // 9 leaves need 2 bytes
    expect(tryReadPayout(payoutDatum({ ...good, root: "ab" }))).toBeUndefined();
    expect(tryReadPayout(payoutDatum({ ...good, closeAt: 10n }))).toBeUndefined();
  });
  it("payoutUtxos drops junk datums instead of throwing", () => {
    const token = payoutTokenUnit(SCRIPT);
    const us = [utxo(1, { lovelace: 2n, [token]: 1n }, payoutDatum(good)), utxo(2, { lovelace: 2n, [token]: 1n }, Data.to(1n)), utxo(3, { lovelace: 2n })];
    expect(payoutUtxos(us, SCRIPT).map((u) => u.txHash)).toEqual([us[0]!.txHash]);
  });
  it("payoutUtxos drops a Payout look-alike with no payout token (audit C1)", () => {
    const token = payoutTokenUnit(SCRIPT);
    const forged = utxo(4, { lovelace: 2n, [STABLE]: 1_000n }, payoutDatum(good));
    const wrongPolicy = utxo(5, { lovelace: 2n, ["cc".repeat(28) + "7061796f7574"]: 1n }, payoutDatum(good));
    const two = utxo(6, { lovelace: 2n, [token]: 2n }, payoutDatum(good));
    expect(payoutUtxos([forged, wrongPolicy, two], SCRIPT)).toEqual([]);
  });
});

describe("selectPot", () => {
  it("takes clean stablecoin outputs, largest first, at most max", () => {
    const us = [
      utxo(1, { lovelace: 2_000_000n, [STABLE]: 5n }),
      utxo(2, { lovelace: 1_000_000n }), // ADA only: dust
      utxo(3, { lovelace: 2_000_000n, [STABLE]: 9n, ["bb".repeat(28)]: 1n }), // junk token
      utxo(4, { lovelace: 2_000_000n, [STABLE]: 7n }),
      utxo(5, { lovelace: 2_000_000n, [STABLE]: 8n }, payoutDatum(good)), // a Payout, not pot
      utxo(6, { lovelace: 2_000_000n, [STABLE]: 1n }),
    ];
    expect(selectPot(us, STABLE, 2).map((u) => u.assets[STABLE])).toEqual([7n, 5n]);
    expect(selectPot(us, STABLE).map((u) => u.assets[STABLE])).toEqual([7n, 5n, 1n]);
    // An output at the same script with another stake part would fail every Post: left out.
    const other = { ...utxo(99, { lovelace: 2_000_000n, [STABLE]: 100n }), address: "addr_test1_other_stake_part" };
    const at = us[0].address;
    expect(selectPot([...us, other], STABLE).map((u) => u.assets[STABLE])).toEqual([100n, 7n, 5n, 1n]);
    expect(selectPot([...us, other], STABLE, 40, at).map((u) => u.assets[STABLE])).toEqual([7n, 5n, 1n]);
  });
});

describe("payoutLineage", () => {
  // post -> claim1 -> claim2 is ours; fake -> fakeClaim is a look-alike.
  const spends: Record<string, string[]> = { claim1: ["post"], claim2: ["claim1"], fakeClaim: ["fake"], fake: [], multi: ["a", "b"] };
  const ins = async (h: string) => spends[h] ?? [];
  it("follows Claims back to the recorded Post", async () => {
    expect(await payoutLineage("post", "post", ins, 3)).toBe(true);
    expect(await payoutLineage("claim2", "post", ins, 3)).toBe(true);
  });
  it("refuses a look-alike, a transaction spending two contract outputs, and too long a line", async () => {
    expect(await payoutLineage("fakeClaim", "post", ins, 3)).toBe(false);
    expect(await payoutLineage("multi", "post", ins, 3)).toBe(false);
    expect(await payoutLineage("claim2", "post", ins, 1)).toBe(false);
  });
});

describe("withWalletLock", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "wallet-lock-"));
  it("runs one holder at a time and releases after", async () => {
    const file = path.join(dir, "a.lock");
    const order: string[] = [];
    const slow = withWalletLock(file, async () => { order.push("a in"); await new Promise((r) => setTimeout(r, 150)); order.push("a out"); }, { everyMs: 20, log: () => {} });
    await new Promise((r) => setTimeout(r, 20));
    await withWalletLock(file, async () => { order.push("b"); }, { everyMs: 20, log: () => {} });
    await slow;
    expect(order).toEqual(["a in", "a out", "b"]);
    expect(existsSync(file)).toBe(false);
  });
  it("gives up when busy, and takes over a lock whose holder is gone", async () => {
    const busy = path.join(dir, "b.lock");
    writeFileSync(busy, JSON.stringify({ pid: process.pid, at: Date.now() }));
    await expect(withWalletLock(busy, async () => 1, { waitMs: 50, everyMs: 10, log: () => {} })).rejects.toThrow(/wallet is busy/);
    const dead = path.join(dir, "c.lock");
    writeFileSync(dead, JSON.stringify({ pid: 2 ** 22 + 12345, at: Date.now() }));
    expect(await withWalletLock(dead, async () => 2, { waitMs: 50, everyMs: 10, log: () => {} })).toBe(2);
  });
  it("keeps a slow live holder's lock through its heartbeat (audit 2026-11-30 O1)", async () => {
    const file = path.join(dir, "d.lock");
    const order: string[] = [];
    // The holder works for 2.5 times the stale age; its heartbeat (every staleMs / 3)
    // keeps the lock. Margins are wide so a busy CI runner's timer delays cannot
    // make the lock look stale (it failed once with staleMs 90, December 1, 2026).
    const slow = withWalletLock(file, async () => { order.push("a in"); await new Promise((r) => setTimeout(r, 1_500)); order.push("a out"); }, { staleMs: 600, everyMs: 10, log: () => {} });
    await new Promise((r) => setTimeout(r, 50));
    await withWalletLock(file, async () => { order.push("b"); }, { staleMs: 600, everyMs: 10, log: () => {} });
    await slow;
    expect(order).toEqual(["a in", "a out", "b"]);
  });
  it("treats an unreadable lock as stale only once it is old", async () => {
    const file = path.join(dir, "e.lock");
    writeFileSync(file, "");
    await expect(withWalletLock(file, async () => 1, { waitMs: 50, everyMs: 10, staleMs: 60_000, log: () => {} })).rejects.toThrow(/wallet is busy/);
    const old = new Date(Date.now() - 120_000);
    utimesSync(file, old, old);
    expect(await withWalletLock(file, async () => 3, { waitMs: 50, everyMs: 10, staleMs: 60_000, log: () => {} })).toBe(3);
  });
  it("lets only one of two waiters take over the same stale lock", async () => {
    const file = path.join(dir, "f.lock");
    writeFileSync(file, JSON.stringify({ pid: 2 ** 22 + 54321, at: 0 }));
    let inside = 0, most = 0;
    const run = () => withWalletLock(file, async () => { inside++; most = Math.max(most, inside); await new Promise((r) => setTimeout(r, 60)); inside--; }, { everyMs: 5, log: () => {} });
    await Promise.all([run(), run(), run()]);
    expect(most).toBe(1);
    expect(existsSync(file)).toBe(false);
  });
});
