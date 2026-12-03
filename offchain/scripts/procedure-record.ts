// Build the procedure record for one completed epoch (see src/procedure.ts and
// docs/procedure-record.md).
//
//   npm run record                         last completed epoch: summary and hash, nothing written
//   npm run record -- --epoch N            a given completed epoch
//   npm run record -- --write              also write records/<network>/procedure-epoch-N.json and the index
//   npm run record -- --verify             rebuild and compare with the file already written
//   npm run record -- --post [--submit]    anchor the hash on chain (CIP-20 metadata, label 674); dry run without --submit
//
// Reads public chain data through Koios. Only --post touches the wallet.

import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT, loadConfig } from "../src/config.js";
import { koios } from "../src/koios.js";
import { settle } from "../src/exit.js";
import { preprod, writeJsonAtomic, writeTextAtomic } from "../src/preprod-loans.js";
import { anchorMessage, buildRecord, canonical, recordHash, type PowerRow, type ProposalRow, type VoteRow } from "../src/procedure.js";

const args = process.argv.slice(2);
const has = (f: string) => args.includes(f);
const value = (f: string) => (has(f) ? args[args.indexOf(f) + 1] : undefined);

const cfg = loadConfig();
const k = koios(cfg);
const net = cfg.network.toLowerCase();

/** Every row of a Koios query, 1,000 at a time, spaced for the public tier. */
async function all<T>(query: string): Promise<T[]> {
  const out: T[] = [];
  for (let offset = 0; ; offset += 1000) {
    const page = (await k.get(`${query}${query.includes("?") ? "&" : "?"}offset=${offset}&limit=1000`)) as T[];
    out.push(...page);
    if (page.length < 1000) return out;
    await new Promise((r) => setTimeout(r, 350));
  }
}

const [tip] = (await k.get("tip")) as Array<{ epoch_no: number }>;
const epoch = Number(value("--epoch") ?? tip!.epoch_no - 1);
if (!(epoch < tip!.epoch_no)) throw new Error(`epoch ${epoch} is not complete yet (the tip is in epoch ${tip!.epoch_no}); a record covers a finished epoch`);

const proposals = await all<ProposalRow>(
  `proposal_list?select=proposal_id,proposal_type,proposed_epoch,expiration,ratified_epoch,enacted_epoch,dropped_epoch,expired_epoch,meta_json&proposed_epoch=lte.${epoch}&order=proposal_id.asc`,
);
const votes = await all<VoteRow>(
  `vote_list?select=vote_tx_hash,voter_id,proposal_id,epoch_no,block_time,vote,meta_url,meta_hash&voter_role=eq.DRep&epoch_no=lte.${epoch}&order=block_time.asc,vote_tx_hash.asc`,
);
const power = await all<PowerRow>(`drep_voting_power_history?_epoch_no=${epoch}&select=drep_id,amount&order=drep_id.asc`);

const record = buildRecord(cfg.network, epoch, proposals, votes, power);
const hash = recordHash(record);
const dir = path.join(REPO_ROOT, "records", net);
const file = path.join(dir, `procedure-epoch-${epoch}.json`);
const t = record.totals;

console.log(`network       : ${cfg.network}`);
console.log(`epoch         : ${epoch} (complete; the tip is in ${tip!.epoch_no})`);
console.log(`actions open  : ${t.actions}`);
console.log(`DReps listed  : ${t.dreps} (${t.drepsWithPower} with voting power)`);
console.log(`votes         : ${t.votes}, ${t.votesWithAnchor} with a rationale anchor${t.votes ? ` (${((t.votesWithAnchor / t.votes) * 100).toFixed(1)}%)` : ""}`);
console.log(`sha256        : ${hash}`);

if (has("--verify")) {
  if (!existsSync(file)) throw new Error(`no record at ${file} to verify`);
  const same = readFileSync(file, "utf8") === canonical(record);
  console.log(`verify        : ${same ? "the file on disk is exactly what the chain gives now" : "DIFFERENT from the file on disk"}`);
  await settle();
  process.exit(same ? 0 : 1);
}

if (has("--write")) {
  mkdirSync(dir, { recursive: true });
  // A record a DRep payout was computed from must not change under it (audit
  // 2026-11-30 O8): if the file differs from what the chain gives now and any
  // payout record (final or attempt) used it, refuse. Otherwise say it changed.
  if (existsSync(file) && readFileSync(file, "utf8") !== canonical(record)) {
    const users = readdirSync(dir).filter((f) => /^payout-epoch-\d+(\.attempt-[0-9a-f]+)?\.json$/.test(f)).filter((f) => {
      const rule = (JSON.parse(readFileSync(path.join(dir, f), "utf8")) as { rule?: { windowRecords?: number[] } }).rule;
      return rule?.windowRecords?.includes(epoch) ?? false;
    });
    if (users.length) throw new Error(`records/${net}/procedure-epoch-${epoch}.json differs from what the chain gives now, and ${users.join(", ")} used it. Refusing to overwrite; compare with --verify and keep the file`);
    console.log(`replacing     : the record on disk differs from the chain now; no payout used it`);
  }
  writeTextAtomic(file, canonical(record));
  const indexFile = path.join(dir, "index.json");
  const index = (existsSync(indexFile) ? JSON.parse(readFileSync(indexFile, "utf8")) : { network: cfg.network, records: [] }) as {
    network: string; records: Array<{ epoch: number; file: string; sha256: string; actions: number; votes: number; votesWithAnchor: number; anchorTx?: string }>;
  };
  const prior = index.records.find((r) => r.epoch === epoch);
  index.records = [...index.records.filter((r) => r.epoch !== epoch), {
    epoch, file: path.basename(file), sha256: hash, actions: t.actions, votes: t.votes, votesWithAnchor: t.votesWithAnchor,
    // An anchor stays valid only while the hash it names is this one.
    ...(prior?.anchorTx && prior.sha256 === hash ? { anchorTx: prior.anchorTx } : {}),
  }].sort((a, b) => a.epoch - b.epoch);
  writeJsonAtomic(indexFile, index);
  // A compact history for the app's DRep pages: per DRep, per epoch on record,
  // how many of the open actions it had voted on. Rebuilt from the record files.
  const history: Record<string, Array<[number, number, number, number]>> = {};
  const epochs: Array<{ epoch: number; actions: number }> = [];
  for (const row of index.records) {
    const rec = JSON.parse(readFileSync(path.join(dir, row.file), "utf8")) as typeof record;
    epochs.push({ epoch: rec.epoch, actions: rec.totals.actions });
    for (const d of rec.dreps) (history[d.drep] ??= []).push([rec.epoch, d.voted, d.withAnchor, d.inLastEpoch]);
  }
  writeTextAtomic(path.join(dir, "drep-history.json"), JSON.stringify({
    note: "Per DRep: [epoch, actions voted on by the epoch's end, of those with a rationale anchor, of those cast in the action's last voting epoch]. Built from the procedure records in this folder.",
    epochs, dreps: Object.fromEntries(Object.entries(history).sort(([x], [y]) => (x < y ? -1 : 1))),
  }) + String.fromCharCode(10));
  console.log(`written       : ${path.relative(REPO_ROOT, file)}, index.json and drep-history.json`);
}

if (has("--post")) {
  const msg = anchorMessage(record);
  console.log(`anchor        : metadata 674 msg ${JSON.stringify(msg)}`);
  if (!has("--submit")) {
    console.log("dry run       : not submitted. Rerun with --post --submit.");
  } else {
    const p = await preprod();
    const signed = await (await p.lucid.newTx().attachMetadata(674, { msg }).complete()).sign.withWallet().complete();
    const txHash = await signed.submit();
    console.log(`submitted     : https://preprod.cardanoscan.io/transaction/${txHash}`);
    const indexFile = path.join(dir, "index.json");
    if (existsSync(indexFile)) {
      const index = JSON.parse(readFileSync(indexFile, "utf8")) as { records: Array<{ epoch: number; sha256: string; anchorTx?: string }> };
      const row = index.records.find((r) => r.epoch === epoch && r.sha256 === hash);
      if (row) {
        row.anchorTx = txHash;
        writeJsonAtomic(indexFile, index);
        console.log("index         : anchor transaction recorded");
      }
    }
  }
}

await settle();
process.exit(0);
