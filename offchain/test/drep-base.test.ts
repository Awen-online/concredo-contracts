// The DRep share chain reader: each touch's share goes to the DRep its position names.

import { describe, expect, it } from "vitest";
import { drepIDToCredential } from "@lucid-evolution/lucid";
import { basesFromTxs, drepOfPosition, type ChainTx, type Out } from "../src/drep-base.js";
import { positionDatum, shardDatum } from "../src/lending.js";

const ids = { lendingHash: "aa".repeat(28), poolHash: "bb".repeat(28) };
const owner = "9f0e6b2789a3b09ad9450b0b94179aaa6d75203097a631dee272387b";
const D1 = "drep1yv4kgvp4t8l4u6rk2069fsktv8v9gv0pf0ehr9wj5a8ukdshdl8u4";
const D2 = "drep1yw7n46v3kk40ejh7tjnswk9ax65m97rj74lk6wsllg8twac49pyty";
const pos = (drepId: string, debt = 10n): Out => ({ ref: "p#0", paymentCred: ids.lendingHash, datum: positionDatum(owner, { ownerKeyHash: owner, drepId, approvedPoolKeyHashes: ["cc".repeat(28)] }, debt, 1n, 300n) });
const shard = (drepDue: bigint): Out => ({ ref: "s#0", paymentCred: ids.poolHash, datum: shardDatum(100n, drepDue) });
const wallet: Out = { ref: "w#0", paymentCred: "dd".repeat(28) };
const tx = (hash: string, inputs: Out[], outputs: Out[], epoch = 7, blockTime = 1): ChainTx => ({ hash, epoch, blockTime, inputs, outputs });
const cred = (id: string) => { const c = drepIDToCredential(id); return { kind: c.type === "Key" ? "key" : "script", hash: c.hash }; };

describe("DRep base reader", () => {
  it("reads the DRep a position names", () => {
    expect(drepOfPosition(pos(D1).datum!)).toEqual(cred(D1));
  });

  it("gives each touch's drep_due increase to the position's DRep and sums per DRep", () => {
    const b = basesFromTxs(7, [
      tx("t1", [wallet, pos(D1), shard(5n)], [pos(D1), shard(12n)], 7, 1),
      tx("t2", [pos(D2), shard(12n)], [pos(D2), shard(15n)], 7, 2),
      tx("t3", [pos(D1), shard(15n)], [pos(D1), shard(20n)], 7, 3),
    ], ids);
    const line = (id: string) => b.bases.find((x) => x.drep.hash === cred(id).hash)!;
    expect(line(D1).base).toBe(12n);
    expect(line(D1).touches).toBe(2);
    expect(line(D2).base).toBe(3n);
    expect(b.total).toBe(15n);
    expect(b.unattributed).toEqual([]);
  });

  it("ignores a Collect, other epochs, repeats, and UTxOs at the pool that are not shards", () => {
    const b = basesFromTxs(7, [
      tx("collect", [shard(20n)], [shard(0n)]),
      tx("old", [pos(D1), shard(0n)], [pos(D1), shard(9n)], 6),
      tx("t1", [pos(D1), shard(0n), { ref: "x#0", paymentCred: ids.poolHash, datum: "d87980" }], [pos(D1), shard(4n)]),
      tx("t1", [pos(D1), shard(0n)], [pos(D1), shard(4n)]),
    ], ids);
    expect(b.total).toBe(4n);
    expect(b.touches.map((t) => t.tx)).toEqual(["t1"]);
  });

  it("publishes interest it cannot tie to one DRep and pays it to no one", () => {
    const b = basesFromTxs(7, [
      tx("two", [pos(D1), pos(D2), shard(0n)], [pos(D1), pos(D2), shard(6n)]),
      tx("none", [shard(6n)], [shard(8n)]),
    ], ids);
    expect(b.total).toBe(0n);
    expect(b.unattributed.map((u) => [u.tx, u.share, u.reason])).toEqual([["none", 2n, "no position spent"], ["two", 6n, "2 positions spent"]]);
  });

  it("gives the same result in any input order", () => {
    const txs = [tx("a", [pos(D1), shard(0n)], [pos(D1), shard(3n)], 7, 1), tx("b", [pos(D2), shard(3n)], [pos(D2), shard(5n)], 7, 2)];
    expect(basesFromTxs(7, [...txs].reverse(), ids)).toEqual(basesFromTxs(7, txs, ids));
  });
});

describe("DRep ids", () => {
  it("round-trips a DRep id through its credential", async () => {
    const { drepId } = await import("../src/drep-base.js");
    for (const id of [D1, D2]) expect(drepId(cred(id) as never)).toBe(id);
  });
});
