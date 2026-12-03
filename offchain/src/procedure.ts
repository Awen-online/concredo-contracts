// The procedure record: for one completed epoch, every governance action that
// was open in it and what each DRep had done on it by the epoch's end. Whether
// they voted, when, and whether the vote carried a rationale anchor.
//
// It records facts the chain already holds, in a fixed order, so anyone can
// rebuild the same file from public data and get the same hash. It never
// scores how a DRep voted: the vote is listed, and every count is about
// whether and when, never which way.
//
// See docs/procedure-record.md.

import { createHash } from "node:crypto";

export const RECORD_VERSION = 1;

// ---- what is read from the chain (Koios field names) ----

export interface ProposalRow {
  proposal_id: string;
  proposal_type: string;
  proposed_epoch: number;
  expiration: number;
  ratified_epoch: number | null;
  enacted_epoch: number | null;
  dropped_epoch: number | null;
  expired_epoch: number | null;
  meta_json?: unknown;
}

export interface VoteRow {
  vote_tx_hash: string;
  voter_id: string;
  proposal_id: string;
  epoch_no: number;
  block_time: number;
  vote: string;
  meta_url: string | null;
  meta_hash: string | null;
}

export interface PowerRow {
  drep_id: string;
  amount: string;
}

// ---- the record ----

export type ActionStatus = "open" | "ratified" | "expired" | "dropped";

export interface RecordedVote {
  drep: string;
  vote: string;
  epoch: number;
  /** ISO time of the block that carried the vote. */
  at: string;
  /** Voting epochs left after the one it was cast in (0 = cast in the last epoch votes count). */
  epochsBeforeClose: number;
  /** How many times this DRep voted on this action; the last one is recorded. */
  casts: number;
  anchorUrl: string | null;
  anchorHash: string | null;
  tx: string;
}

export interface RecordedAction {
  id: string;
  type: string;
  title: string | null;
  proposedEpoch: number;
  /** Votes count up to the end of the epoch before this one. */
  expiration: number;
  /** As known at the end of the record's epoch. */
  status: ActionStatus;
  votesCast: number;
  votesWithAnchor: number;
  votes: RecordedVote[];
}

export interface RecordedDRep {
  drep: string;
  /** Voting power in the record's epoch (lovelace), "0" when it had none. */
  power: string;
  /** Of the actions in this record, how many it had voted on by the epoch's end. */
  voted: number;
  /** Of those votes, how many carried an anchor. */
  withAnchor: number;
  /** Of those votes, how many were cast in the action's last voting epoch. */
  inLastEpoch: number;
}

export interface ProcedureRecord {
  version: number;
  network: string;
  epoch: number;
  /** What this file is and is not, carried with it. */
  note: string;
  actions: RecordedAction[];
  dreps: RecordedDRep[];
  totals: { actions: number; dreps: number; drepsWithPower: number; votes: number; votesWithAnchor: number };
}

const NOTE =
  "Facts read from the chain for one completed epoch: which governance actions were open, and whether and when each DRep voted on them, " +
  "with the vote's anchor if it had one. A DRep is listed if it held voting power in the epoch or voted. Nothing here ranks DReps or scores how anyone voted.";

function titleOf(meta: unknown): string | null {
  const t = (meta as { body?: { title?: unknown } } | null)?.body?.title;
  return typeof t === "string" && t.trim() ? t.trim().slice(0, 200) : null;
}

/** The epoch in which an action stopped being open, if it has. */
function closedEpoch(p: ProposalRow): { epoch: number; status: ActionStatus } | undefined {
  const ends: Array<[number | null, ActionStatus]> = [[p.ratified_epoch, "ratified"], [p.expired_epoch, "expired"], [p.dropped_epoch, "dropped"]];
  const known = ends.filter((e): e is [number, ActionStatus] => e[0] !== null).sort((a, b) => a[0] - b[0]);
  return known[0] ? { epoch: known[0][0], status: known[0][1] } : undefined;
}

/** Was the action open for voting during `epoch`? */
export function openIn(p: ProposalRow, epoch: number): boolean {
  if (p.proposed_epoch > epoch) return false;
  const c = closedEpoch(p);
  // An action closed at the boundary into epoch c was last open in c - 1.
  return !c || c.epoch > epoch;
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Build the record for a completed `epoch` from rows read from the chain.
 *  `votes` may include later epochs and other actions; they are ignored. */
export function buildRecord(network: string, epoch: number, proposals: ProposalRow[], votes: VoteRow[], power: PowerRow[]): ProcedureRecord {
  const open = proposals.filter((p) => openIn(p, epoch)).sort((a, b) => cmp(a.proposal_id, b.proposal_id));
  const ids = new Set(open.map((p) => p.proposal_id));

  // The last vote each DRep cast on each action by the end of the epoch.
  const last = new Map<string, { row: VoteRow; casts: number }>();
  for (const v of votes) {
    if (v.epoch_no > epoch || !ids.has(v.proposal_id)) continue;
    const k = `${v.proposal_id}|${v.voter_id}`;
    const have = last.get(k);
    const later = !have || v.block_time > have.row.block_time || (v.block_time === have.row.block_time && cmp(v.vote_tx_hash, have.row.vote_tx_hash) > 0);
    last.set(k, { row: later ? v : have!.row, casts: (have?.casts ?? 0) + 1 });
  }

  const perDrep = new Map<string, { voted: number; withAnchor: number; inLastEpoch: number }>();
  const actions: RecordedAction[] = open.map((p) => {
    const c = closedEpoch(p);
    const mine: RecordedVote[] = [];
    for (const [k, { row, casts }] of last) {
      if (!k.startsWith(`${p.proposal_id}|`)) continue;
      const left = p.expiration - 1 - row.epoch_no;
      mine.push({
        drep: row.voter_id, vote: row.vote, epoch: row.epoch_no, at: new Date(row.block_time * 1000).toISOString(),
        epochsBeforeClose: left < 0 ? 0 : left, casts, anchorUrl: row.meta_url ?? null, anchorHash: row.meta_hash ?? null, tx: row.vote_tx_hash,
      });
      const d = perDrep.get(row.voter_id) ?? { voted: 0, withAnchor: 0, inLastEpoch: 0 };
      d.voted += 1;
      if (row.meta_url) d.withAnchor += 1;
      if (left <= 0) d.inLastEpoch += 1;
      perDrep.set(row.voter_id, d);
    }
    mine.sort((a, b) => cmp(a.drep, b.drep));
    return {
      id: p.proposal_id, type: p.proposal_type, title: titleOf(p.meta_json), proposedEpoch: p.proposed_epoch, expiration: p.expiration,
      // Known at the end of this epoch: a close at the boundary into the next one counts.
      status: c && c.epoch <= epoch + 1 ? c.status : "open",
      votesCast: mine.length, votesWithAnchor: mine.filter((v) => v.anchorUrl).length, votes: mine,
    };
  });

  const powerOf = new Map(power.map((r) => [r.drep_id, BigInt(r.amount)]));
  const listed = new Set<string>([...perDrep.keys(), ...[...powerOf].filter(([, a]) => a > 0n).map(([d]) => d)]);
  const dreps: RecordedDRep[] = [...listed].sort(cmp).map((drep) => ({
    drep, power: (powerOf.get(drep) ?? 0n).toString(), ...(perDrep.get(drep) ?? { voted: 0, withAnchor: 0, inLastEpoch: 0 }),
  }));

  const allVotes = actions.reduce((n, a) => n + a.votesCast, 0);
  return {
    version: RECORD_VERSION, network, epoch, note: NOTE, actions, dreps,
    totals: {
      actions: actions.length, dreps: dreps.length, drepsWithPower: dreps.filter((d) => d.power !== "0").length,
      votes: allVotes, votesWithAnchor: actions.reduce((n, a) => n + a.votesWithAnchor, 0),
    },
  };
}

/** The exact bytes that are hashed and published: two-space JSON, one final newline. */
export function canonical(r: ProcedureRecord): string {
  return JSON.stringify(r, null, 2) + "\n";
}

/** SHA-256 of the canonical file, in hex (the same as `sha256sum` on the file). */
export function recordHash(r: ProcedureRecord): string {
  return createHash("sha256").update(canonical(r), "utf8").digest("hex");
}

/** The transaction metadata that anchors a record (CIP-20, label 674): each line is under 64 bytes. */
export function anchorMessage(r: ProcedureRecord): string[] {
  return ["Concredo procedure record", `${r.network} epoch ${r.epoch} v${r.version}`, recordHash(r)];
}
