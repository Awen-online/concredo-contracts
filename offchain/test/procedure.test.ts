// The procedure record: which actions count as open in an epoch, which vote is
// recorded, and that the file and its hash are the same however the rows arrive.

import { describe, expect, it } from "vitest";
import { anchorMessage, buildRecord, canonical, openIn, recordHash, type PowerRow, type ProposalRow, type VoteRow } from "../src/procedure.js";

const prop = (id: string, proposed: number, over: Partial<ProposalRow> = {}): ProposalRow => ({
  proposal_id: id, proposal_type: "InfoAction", proposed_epoch: proposed, expiration: proposed + 7,
  ratified_epoch: null, enacted_epoch: null, dropped_epoch: null, expired_epoch: null, ...over,
});
const vote = (drep: string, id: string, epoch: number, time: number, v = "Yes", url: string | null = null): VoteRow => ({
  vote_tx_hash: `tx${time}`, voter_id: drep, proposal_id: id, epoch_no: epoch, block_time: time, vote: v, meta_url: url, meta_hash: url ? "aa" : null,
});

const proposals = [
  prop("ga_a", 100),                                   // open through 106
  prop("ga_b", 99, { ratified_epoch: 103, enacted_epoch: 104 }), // closed at the boundary into 103
  prop("ga_c", 96, { expired_epoch: 103 }),            // last open in 102
  prop("ga_d", 103),                                   // not yet proposed in 102
];
const votes = [
  vote("drep_x", "ga_a", 101, 10, "No"),
  vote("drep_x", "ga_a", 102, 20, "Yes", "https://example.org/why.json"), // changed its vote: this one is recorded
  vote("drep_x", "ga_a", 103, 30, "Abstain"),                              // after the epoch: ignored
  vote("drep_y", "ga_c", 102, 15, "No"),                                   // in ga_c's last voting epoch
  vote("drep_y", "ga_d", 103, 40),                                         // action not in this record
];
const power: PowerRow[] = [{ drep_id: "drep_x", amount: "5000000" }, { drep_id: "drep_z", amount: "7000000" }, { drep_id: "drep_q", amount: "0" }];

describe("procedure record", () => {
  it("counts an action as open up to the epoch before it closed", () => {
    expect(openIn(proposals[0]!, 102)).toBe(true);
    expect(openIn(proposals[1]!, 102)).toBe(true);
    expect(openIn(proposals[1]!, 103)).toBe(false);
    expect(openIn(proposals[2]!, 102)).toBe(true);
    expect(openIn(proposals[3]!, 102)).toBe(false);
  });

  it("records the last vote cast by the end of the epoch, and what is known then", () => {
    const r = buildRecord("Preprod", 102, proposals, votes, power);
    expect(r.actions.map((a) => [a.id, a.status])).toEqual([["ga_a", "open"], ["ga_b", "ratified"], ["ga_c", "expired"]]);
    const [x] = r.actions[0]!.votes;
    expect(x).toMatchObject({ drep: "drep_x", vote: "Yes", epoch: 102, casts: 2, anchorUrl: "https://example.org/why.json", epochsBeforeClose: 4 });
    expect(r.actions[2]!.votes[0]).toMatchObject({ drep: "drep_y", epochsBeforeClose: 0 });
    expect(r.totals).toEqual({ actions: 3, dreps: 3, drepsWithPower: 2, votes: 2, votesWithAnchor: 1 });
  });

  it("lists every DRep with power or a vote, counting whether and when, never which way", () => {
    const r = buildRecord("Preprod", 102, proposals, votes, power);
    expect(r.dreps).toEqual([
      { drep: "drep_x", power: "5000000", voted: 1, withAnchor: 1, inLastEpoch: 0 },
      { drep: "drep_y", power: "0", voted: 1, withAnchor: 0, inLastEpoch: 1 },
      { drep: "drep_z", power: "7000000", voted: 0, withAnchor: 0, inLastEpoch: 0 },
    ]);
    // No field of a DRep's summary depends on the direction of a vote.
    const flipped = votes.map((v) => ({ ...v, vote: v.vote === "Yes" ? "No" : "Yes" }));
    expect(buildRecord("Preprod", 102, proposals, flipped, power).dreps).toEqual(r.dreps);
  });

  it("gives the same file and hash whatever order the rows arrive in", () => {
    const a = buildRecord("Preprod", 102, proposals, votes, power);
    const b = buildRecord("Preprod", 102, [...proposals].reverse(), [...votes].reverse(), [...power].reverse());
    expect(canonical(b)).toBe(canonical(a));
    expect(recordHash(b)).toBe(recordHash(a));
    expect(recordHash(a)).toMatch(/^[0-9a-f]{64}$/);
    expect(recordHash(buildRecord("Preprod", 101, proposals, votes, power))).not.toBe(recordHash(a));
  });

  it("anchors with lines that fit Cardano's 64-byte metadata strings", () => {
    const msg = anchorMessage(buildRecord("Preprod", 102, proposals, votes, power));
    expect(msg).toHaveLength(3);
    expect(msg.every((m) => new TextEncoder().encode(m).length <= 64)).toBe(true);
  });
});
