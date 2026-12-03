// The DRep share payout: the tree matches the contract, the voting rule reads
// only on-chain facts, and the allocation pays one rate under the cap.

import { describe, expect, it } from "vitest";
import { allocate, eligible, merkleProof, merkleRoot, participation, verify, type Credential, type Leaf } from "../src/drep-share.js";
import type { ProcedureRecord } from "../src/procedure.js";

const k = (hash: string): Credential => ({ kind: "key", hash });
const s = (hash: string): Credential => ({ kind: "script", hash });

describe("merkle tree", () => {
  const three: Leaf[] = [
    { epoch: 7, index: 0, drep: k("d1"), amount: 100n },
    { epoch: 7, index: 1, drep: s("5c"), amount: 50n },
    { epoch: 7, index: 2, drep: k("d2"), amount: 30n },
  ];

  it("gives the root the contract's test pins", () => {
    // contracts/validators/drep_share.ak, test the_offchain_builder_and_the_contract_agree
    expect(merkleRoot(three)).toBe("06fe380e72ed2a7d245ea8c3341f489e43f34022aa62c185074f535dad11743e");
  });

  it("proves every leaf, for trees of many sizes", () => {
    for (let n = 1; n <= 17; n++) {
      const leaves = Array.from({ length: n }, (_, i): Leaf => ({ epoch: 1, index: i, drep: k(i.toString(16).padStart(56, "0")), amount: BigInt(i + 1) }));
      const root = merkleRoot(leaves);
      leaves.forEach((l, i) => expect(verify(l, merkleProof(leaves, i), root)).toBe(true));
    }
  });

  it("refuses a changed amount, index, epoch or credential kind", () => {
    const root = merkleRoot(three);
    const p = merkleProof(three, 1);
    const l = three[1]!;
    expect(verify({ ...l, amount: 51n }, p, root)).toBe(false);
    expect(verify({ ...l, index: 0 }, p, root)).toBe(false);
    expect(verify({ ...l, epoch: 8 }, p, root)).toBe(false);
    expect(verify({ ...l, drep: k("5c") }, p, root)).toBe(false);
  });
});

const action = (id: string, status: "open" | "ratified" | "expired", votes: Array<[string, boolean]>) => ({
  id, type: "InfoAction", title: null, proposedEpoch: 1, expiration: 9, status, votesCast: votes.length,
  votesWithAnchor: votes.filter(([, a]) => a).length,
  votes: votes.map(([drep, anchored]) => ({ drep, vote: "Yes", epoch: 1, at: "", epochsBeforeClose: 1, casts: 1, anchorUrl: anchored ? "https://x" : null, anchorHash: anchored ? "aa" : null, tx: "t" })),
});
const record = (epoch: number, actions: ReturnType<typeof action>[]): ProcedureRecord => ({
  version: 1, network: "preprod", epoch, note: "", actions, dreps: [],
  totals: { actions: actions.length, dreps: 0, drepsWithPower: 0, votes: 0, votesWithAnchor: 0 },
});

describe("voting rule", () => {
  it("counts closed actions and votes with a rationale; an open action not yet voted is not held against it", () => {
    const r = record(10, [
      action("a", "expired", [["x", true]]),
      action("b", "ratified", [["x", false]]), // voted without a rationale
      action("c", "expired", []), // missed
      action("d", "open", []), // still has time
      action("e", "open", [["x", true]]),
    ]);
    expect(participation([r], "x")).toEqual({ counted: 4, withRationale: 2 });
    expect(eligible(participation([r], "x"), 5_000)).toBe(true);
    expect(eligible(participation([r], "x"), 8_000)).toBe(false);
  });

  it("judges each action by the latest record that lists it", () => {
    const early = record(9, [action("a", "open", [])]);
    const late = record(10, [action("a", "expired", [])]);
    expect(participation([late, early], "x")).toEqual({ counted: 1, withRationale: 0 });
  });

  it("does not depend on how anyone voted", () => {
    const r = record(10, [action("a", "expired", [["x", true]])]);
    const no = { ...r, actions: r.actions.map((a) => ({ ...a, votes: a.votes.map((v) => ({ ...v, vote: "No" })) })) };
    expect(participation([no], "x")).toEqual(participation([r], "x"));
  });

  it("pays nothing when nothing counted", () => {
    expect(eligible({ counted: 0, withRationale: 0 }, 0)).toBe(false);
  });
});

describe("allocation", () => {
  it("pays each eligible DRep its own base, returns the rest to lenders", () => {
    const a = allocate(7, 1_000n, [
      { drep: k("aa"), base: 60n, eligible: true },
      { drep: k("bb"), base: 40n, eligible: false },
    ], 1_000);
    expect(a.leaves).toEqual([{ epoch: 7, index: 0, drep: k("aa"), amount: 60n }]);
    expect(a.total).toBe(60n);
    expect(a.toLenders).toBe(940n);
  });

  it("caps each DRep at its share of the gross", () => {
    const a = allocate(7, 1_000n, [{ drep: k("aa"), base: 500n, eligible: true }], 1_000);
    expect(a.leaves[0]!.amount).toBe(100n);
    expect(a.lines[0]!.capped).toBe(true);
  });

  it("scales everyone down by the same factor when the pot is short", () => {
    const a = allocate(7, 100n, [
      { drep: k("aa"), base: 100n, eligible: true },
      { drep: k("bb"), base: 100n, eligible: true },
    ], 10_000);
    expect(a.leaves.map((l) => l.amount)).toEqual([50n, 50n]);
    expect(a.total <= 100n).toBe(true);
  });

  it("merges a DRep's touches and gives the same root in any input order", () => {
    const e = [
      { drep: k("bb"), base: 10n, eligible: true },
      { drep: s("aa"), base: 5n, eligible: true },
      { drep: k("bb"), base: 7n, eligible: true },
    ];
    const one = allocate(7, 1_000n, e, 10_000);
    const two = allocate(7, 1_000n, [...e].reverse(), 10_000);
    expect(one.root).toBe(two.root);
    expect(one.leaves.find((l) => l.drep.hash === "bb")!.amount).toBe(17n);
  });

  it("never leaves a leaf over the on-chain cap", () => {
    const a = allocate(3, 12_345n, Array.from({ length: 30 }, (_, i) => ({ drep: k(i.toString(16).padStart(2, "0")), base: BigInt(100 + i * 97), eligible: i % 3 !== 0 })), 1_000);
    for (const l of a.leaves) expect(l.amount * 10_000n <= a.gross * 1_000n).toBe(true);
    expect(a.total + a.toLenders).toBe(a.gross);
  });

  it("has no root when no one is paid", () => {
    const a = allocate(7, 1_000n, [{ drep: k("aa"), base: 50n, eligible: false }], 1_000);
    expect(a.root).toBeNull();
    expect(a.toLenders).toBe(1_000n);
  });
});
