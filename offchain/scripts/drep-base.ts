// What each DRep would be paid for one epoch, from public chain data and the
// procedure records (docs/drep-share.md). Read only: it signs and submits nothing.
//
//   npm run drep-base -- <epoch> [--threshold BPS] [--window N] [--cap BPS] [--gross N] [--write]
//
// <epoch>      the epoch whose loan touches are counted
// --threshold  share of counted actions a DRep must vote on with a rationale (default 6000 = 60%)
// --window     how many procedure records, ending at <epoch>, the voting rule reads (default 6)
// --cap        per-DRep cap in basis points of the epoch's payout (default 2000 = 20%)
// --gross      what the payout takes from the pot, in the stablecoin's smallest unit
//              (default: the sum of the bases, i.e. no scaling)
// --write      also write records/<network>/drep-base-epoch-N.json
//
// The defaults are preprod test values; mainnet values are open question 9.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { basesFromTxs, drepId, readEpochTxs } from "../src/drep-base.js";
import { allocate, eligible, participation } from "../src/drep-share.js";
import type { ProcedureRecord } from "../src/procedure.js";
import { REPO_ROOT } from "../src/config.js";
import { preprod, writeJsonAtomic } from "../src/preprod-loans.js";
import { settle } from "../src/exit.js";

const args = process.argv.slice(2);
const epoch = Number(args[0]);
if (!Number.isInteger(epoch)) throw new Error("usage: drep-base.ts <epoch> [--threshold BPS] [--window N] [--cap BPS] [--gross N] [--write]");
const flag = (name: string, d: number) => { const i = args.indexOf(name); return i >= 0 ? Number(args[i + 1]) : d; };
const threshold = flag("--threshold", 6000), windowN = flag("--window", 6), cap = flag("--cap", 2000);

const p = await preprod();
const loans = p.dep.loans as { lendingHash: string; poolHash: string };
const ids = { lendingHash: loans.lendingHash, poolHash: loans.poolHash };

const txs = await readEpochTxs(p.k.post, epoch, ids);
const b = basesFromTxs(epoch, txs, ids);

const dir = path.join(REPO_ROOT, "records", p.net);
const records: ProcedureRecord[] = existsSync(dir)
  ? readdirSync(dir).filter((f) => /^procedure-epoch-\d+\.json$/.test(f))
      .map((f) => JSON.parse(readFileSync(path.join(dir, f), "utf8")) as ProcedureRecord)
      .filter((r) => r.epoch <= epoch).sort((x, y) => y.epoch - x.epoch).slice(0, windowN)
  : [];

const lines = b.bases.map((x) => {
  const id = drepId(x.drep);
  const part = participation(records, id);
  return { drep: x.drep, id, base: x.base, touches: x.touches, participation: part, eligible: eligible(part, threshold) };
});
const gross = args.includes("--gross") ? BigInt(args[args.indexOf("--gross") + 1]!) : b.total;
const a = allocate(epoch, gross, lines.map((l) => ({ drep: l.drep, base: l.base, eligible: l.eligible })), cap);

const fmt = (n: bigint) => (Number(n) / 1e6).toFixed(6);
console.log(`epoch        : ${epoch} (${txs.length} transactions at the pool, ${b.touches.length} loan touches counted)`);
console.log(`rule         : ${threshold / 100}% of counted actions voted with a rationale, over ${records.length} procedure record(s) (epochs ${records.map((r) => r.epoch).sort().join(", ") || "none"}); cap ${cap / 100}%`);
for (const l of lines) {
  console.log(`  ${l.id.slice(0, 22)}...  base ${fmt(l.base)} from ${l.touches} touch(es); voted with a rationale on ${l.participation.withRationale} of ${l.participation.counted} -> ${l.eligible ? "eligible" : "not eligible"}`);
}
for (const u of b.unattributed) console.log(`  unattributed ${fmt(u.share)} in ${u.tx.slice(0, 12)}... (${u.reason})`);
console.log(`payout       : gross ${fmt(gross)}, to DReps ${fmt(a.total)}, back to lenders ${fmt(a.toLenders)}, root ${a.root ?? "none (no one is paid)"}`);

if (args.includes("--write")) {
  const out = path.join(dir, `drep-base-epoch-${epoch}.json`);
  const big = (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);
  writeJsonAtomic(out, JSON.parse(JSON.stringify({
    version: 1, network: p.net, epoch, generatedAt: new Date().toISOString(),
    rule: { thresholdBps: threshold, windowRecords: records.map((r) => r.epoch), capBps: cap },
    contracts: ids, touches: b.touches, unattributed: b.unattributed, lines, payout: a,
  }, big)));
  console.log(`wrote        : ${path.relative(REPO_ROOT, out)}`);
}
await settle();
