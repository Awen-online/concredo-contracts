// The DRep share payout on preprod (docs/drep-share.md): read the pot, post an
// epoch, claim, cancel, close. Dry run unless --submit.
//
//   npm run payout -- status
//   npm run payout -- posted <epoch>       exit 0 posted, 10 not posted, 2 unknown or pending (the epoch job's check)
//   npm run payout -- post <epoch> [--threshold BPS] [--window N] [--submit]
//   npm run payout -- claim <epoch> <index> [--to addr] [--submit]   (the DRep's key signs)
//   npm run payout -- cancel <epoch> [--submit]                       (the guardian signs)
//   npm run payout -- close <epoch> [--submit]                        (anyone)
//
// post reads each DRep's base for <epoch> from the chain (drep-base), applies
// the voting rule over the procedure records and the cap, and posts the root
// with what it takes from the pot as the gross (scaled down if the pot is
// short, the rest back to lenders). It takes at most MAX_POT_INPUTS pot
// outputs holding only ADA and the stablecoin, so dust or junk sent to the
// address cannot block it; anything left waits for the next Post.
//
// Records (audit O2): post writes records/<network>/payout-epoch-N.attempt-<tx>.json
// just before it submits, and only once that transaction is on chain does it
// become payout-epoch-N.json (with every leaf, so DReps can claim and anyone
// can check the root). A failed or lost submit leaves no final record, so the
// epoch is tried again; an attempt whose validity has passed is discarded.
//
// Which Payouts are ours (audit O3): anyone can pay an output with any datum
// to the address. Unreadable datums are skipped, and a Payout counts only if
// it descends from the Post transaction in its epoch's final record.
//
// Exit codes for `posted` (audit 2026-11-30 O3): only an explicit "not posted"
// is 10. Any error, at any point (a Koios outage, a missing file, a crash while
// loading), is 2, so the epoch job never reads a failure as "go ahead and post".
// Node itself exits 1 on a crash, which is why "not posted" is not 1.
//
// Before a Post (audit 2026-11-30 O2): the epoch's own procedure record must
// exist, and the chain is checked for a Payout of that epoch made by a contract
// spend, and the deployment log for a Post of it, so losing records/ cannot
// lead to paying the same epoch twice.
//
// Every command that submits holds the keeper wallet's lock (src/wallet-lock.ts).
// The poster is the keeper's wallet: on this machine post is a dry run that
// shows the transaction; it is submitted on the keeper's host.

import { existsSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import type { UTxO } from "@lucid-evolution/lucid";
import { basesFromTxs, drepId, readEpochTxs } from "../src/drep-base.js";
import { allocate, eligible, merkleRoot, participation, type Leaf } from "../src/drep-share.js";
import { MAX_POT_INPUTS, cancel, claim, close, payoutLineage, payoutUtxos, post, potUtxos, readPayout, selectPot, type Payout } from "../src/drep-payout.js";
import { pickShard, shardHolds } from "../src/loans.js";
import { unit } from "../src/lending.js";
import type { ProcedureRecord } from "../src/procedure.js";
import { REPO_ROOT } from "../src/config.js";
import { preprod, writeJsonAtomic } from "../src/preprod-loans.js";
import { settle } from "../src/exit.js";
import { walletLockFile, withWalletLock } from "../src/wallet-lock.js";

const [cmd, ...args] = process.argv.slice(2);
const submit = args.includes("--submit");
const flag = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const NOT_POSTED = 10, UNKNOWN = 2;

/** Report an error and exit: 2 ("unknown") for `posted`, 1 for everything else. */
async function fail(e: unknown): Promise<never> {
  console.error(`${cmd === "posted" ? "unknown: " : "error: "}${(e as Error)?.message ?? e}`);
  await settle();
  process.exit(cmd === "posted" ? UNKNOWN : 1);
}

const p = await preprod().catch(fail);
if (!p.share) await fail(new Error("this deployment has no DRep share payout recorded (deployments/<network>.json `drepShare`); open a loans generation with it first"));
const { params, script, address } = p.share!;
const shareHash = p.dep.drepShare.scriptHash as string;
const stable = unit(params.stable);
const ids = { lendingHash: (p.dep.loans as { lendingHash: string }).lendingHash, poolHash: (p.dep.loans as { poolHash: string }).poolHash };
const dir = path.join(REPO_ROOT, "records", p.net);
const fileFor = (epoch: number) => path.join(dir, `payout-epoch-${epoch}.json`);
const attemptFile = (epoch: number, tx: string) => path.join(dir, `payout-epoch-${epoch}.attempt-${tx.slice(0, 16)}.json`);
const attemptsOf = (epoch: number) => (existsSync(dir) ? readdirSync(dir) : [])
  .filter((f) => f.startsWith(`payout-epoch-${epoch}.attempt-`) && f.endsWith(".json")).map((f) => path.join(dir, f));
const rel = (f: string) => path.relative(REPO_ROOT, f);
const fmt = (n: bigint) => (Number(n) / 1e6).toFixed(6);
const big = (_k: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);
const TTL_MS = 10 * 60_000;

interface PostRecord { epoch: number; postTx: string; validTo: number; leaves: Array<Omit<Leaf, "amount"> & { amount: string }>; [k: string]: unknown }
const readRecord = (f: string) => JSON.parse(readFileSync(f, "utf8")) as PostRecord;

/** One quick look (no long polling): is this transaction on chain? */
const onChain = (hash: string) => p.k.txConfirmed(hash, 1);

/** Outputs at the drep_share address a transaction spends, as their tx hashes. */
async function contractInputs(txHash: string): Promise<string[]> {
  const [t] = (await p.k.post("tx_utxos", { _tx_hashes: [txHash] })) as Array<{ inputs: Array<{ tx_hash: string; payment_addr: { cred: string } }> }>;
  if (!t) throw new Error(`transaction ${txHash} not found`);
  return t.inputs.filter((i) => i.payment_addr.cred === shareHash).map((i) => i.tx_hash);
}

/**
 * Settle earlier attempts at posting `epoch`: one that landed becomes the final
 * record; one whose validity has passed can never land and is removed. Returns
 * "posted", "pending" (an attempt may still land: do not build another), or "none".
 */
async function settleAttempts(epoch: number): Promise<"posted" | "pending" | "none"> {
  if (existsSync(fileFor(epoch))) return "posted";
  let pending = false;
  for (const f of attemptsOf(epoch)) {
    const r = readRecord(f);
    if (await onChain(r.postTx)) {
      writeJsonAtomic(fileFor(epoch), { ...r, status: "posted", confirmedSeen: new Date().toISOString() });
      for (const g of attemptsOf(epoch)) unlinkSync(g);
      console.log(`posted       : epoch ${epoch} by ${r.postTx}; wrote ${rel(fileFor(epoch))}`);
      return "posted";
    }
    if (Date.now() > r.validTo + 5 * 60_000) {
      unlinkSync(f);
      console.log(`discarded    : ${rel(f)} (its transaction can no longer land)`);
    } else pending = true;
  }
  return pending ? "pending" : "none";
}

/** Readable Payouts at the address, each marked verified when it descends from the Post in its epoch's final record. */
async function payoutsAt(utxos: UTxO[]): Promise<Array<{ u: UTxO; d: Payout; verified: boolean }>> {
  const out = [];
  for (const u of payoutUtxos(utxos, script)) {
    const d = readPayout(u.datum!);
    const f = fileFor(Number(d.epoch));
    const verified = existsSync(f) && await payoutLineage(u.txHash, readRecord(f).postTx, contractInputs, Number(d.count) + 2).catch(() => false);
    out.push({ u, d, verified });
  }
  return out;
}

function leavesOf(epoch: number): Leaf[] {
  const f = fileFor(epoch);
  if (!existsSync(f)) throw new Error(`no ${rel(f)}: epoch ${epoch} has no confirmed Post on record`);
  return readRecord(f).leaves.map((l) => ({ ...l, amount: BigInt(l.amount) }));
}

async function payoutFor(epoch: number) {
  leavesOf(epoch);
  const mine = (await payoutsAt(await p.lucid.utxosAt(address))).filter((q) => q.verified && q.d.epoch === BigInt(epoch));
  if (mine.length !== 1) throw new Error(`${mine.length ? "more than one" : "no"} genuine Payout for epoch ${epoch} at ${address}`);
  return mine[0]!;
}

async function send(tx: { complete: () => Promise<any> }, label: string) {
  const built = await tx.complete();
  if (!submit) { console.log(`dry run      : ${label} built and evaluated; rerun with --submit`); return; }
  const hash = await (await built.sign.withWallet().complete()).submit();
  console.log(`submitted    : ${label} ${hash}`);
  (p.dep.drepShare.log ??= []).push({ action: label, txHash: hash, at: new Date().toISOString() });
  p.save();
}

async function status() {
  const utxos = await p.lucid.utxosAt(address);
  const all = potUtxos(utxos), usable = selectPot(utxos, stable, Number.MAX_SAFE_INTEGER, address);
  const held = (us: UTxO[]) => us.reduce((s, u) => s + (u.assets[stable] ?? 0n), 0n);
  console.log(`drep_share   : ${shareHash}  ${address}`);
  console.log(`rules        : window ${params.windowMs / 3_600_000} h, claims open ${params.claimMs / 86_400_000} days, cap ${params.capBps / 100}%`);
  console.log(`pot          : ${fmt(held(usable))} in ${usable.length} usable output(s)${all.length > usable.length ? `; ${all.length - usable.length} dust or junk output(s) ignored` : ""}; a Post takes up to ${MAX_POT_INPUTS}`);
  const junk = utxos.filter((u) => (u.datum || u.datumHash) && payoutUtxos([u], script).length === 0).length;
  if (junk) console.log(`ignored      : ${junk} output(s) whose datum is not a Payout`);
  for (const { u, d, verified } of await payoutsAt(utxos)) {
    console.log(`payout       : epoch ${d.epoch}${verified ? "" : " (NOT ours: no line back to a recorded Post)"}, ${fmt(u.assets[stable] ?? 0n)} left of ${fmt(d.gross)} gross, ${d.count} leaves, claims ${new Date(Number(d.openAt)).toISOString()} to ${new Date(Number(d.closeAt)).toISOString()}`);
  }
}

/**
 * Evidence on chain or in the deployment log that `epoch` was already posted,
 * for when records/ has lost its final record (audit 2026-11-30 O2). A Payout
 * counts only if the transaction that made it spent an output at the drep_share
 * address (a Post, or a Claim from one); a plain payment with a Payout-shaped
 * datum does not, so a stranger cannot block an epoch this way.
 */
async function postedElsewhere(epoch: number, utxos: UTxO[]): Promise<string | undefined> {
  for (const { u, d } of await payoutsAt(utxos)) {
    if (d.epoch !== BigInt(epoch)) continue;
    if ((await contractInputs(u.txHash)).length > 0) return `a Payout for epoch ${epoch} is at the address (${u.txHash}#${u.outputIndex})`;
  }
  for (const e of (p.dep.drepShare.log ?? []) as Array<{ action?: string; txHash?: string }>) {
    if (e.action === `post epoch ${epoch}` && e.txHash && await onChain(e.txHash)) return `the deployment log has post epoch ${epoch} on chain (${e.txHash})`;
  }
  return undefined;
}

async function postEpoch(epoch: number) {
  const before = await settleAttempts(epoch);
  if (before === "posted") { console.log(`epoch ${epoch} is already posted (${rel(fileFor(epoch))})`); return; }
  if (before === "pending") throw new Error(`an earlier post of epoch ${epoch} may still land; run again after its validity ends`);
  if (!existsSync(path.join(dir, `procedure-epoch-${epoch}.json`))) throw new Error(`no records/${p.net}/procedure-epoch-${epoch}.json: write the epoch's procedure record first (npm run record -- --epoch ${epoch} --write)`);
  const atAddress = await p.lucid.utxosAt(address);
  const seen = await postedElsewhere(epoch, atAddress);
  if (seen) throw new Error(`epoch ${epoch} has no final record here, but ${seen}. Refusing to post it again; restore records/${p.net}/payout-epoch-${epoch}.json from the backup or the host`);
  const pot = selectPot(atAddress, stable, MAX_POT_INPUTS, address);
  const inPot = pot.reduce((s, u) => s + (u.assets[stable] ?? 0n), 0n);
  if (inPot === 0n) throw new Error("the pot is empty: run `npm run loans -- collect --submit` first");
  const threshold = Number(flag("--threshold") ?? 6000), windowN = Number(flag("--window") ?? 6);
  const b = basesFromTxs(epoch, await readEpochTxs(p.k.post, epoch, ids), ids);
  const records: ProcedureRecord[] = readdirSync(dir).filter((f) => /^procedure-epoch-\d+\.json$/.test(f))
    .map((f) => JSON.parse(readFileSync(path.join(dir, f), "utf8")) as ProcedureRecord)
    .filter((r) => r.epoch <= epoch).sort((x, y) => y.epoch - x.epoch).slice(0, windowN);
  const lines = b.bases.map((x) => ({ ...x, id: drepId(x.drep), part: participation(records, drepId(x.drep)) }));
  const alloc = allocate(epoch, inPot, lines.map((l) => ({ drep: l.drep, base: l.base, eligible: eligible(l.part, threshold) })), params.capBps);
  for (const l of lines) console.log(`  ${l.id.slice(0, 22)}...  base ${fmt(l.base)}; rationale on ${l.part.withRationale} of ${l.part.counted}`);
  console.log(`payout       : gross ${fmt(alloc.gross)} from ${pot.length} pot output(s), to DReps ${fmt(alloc.total)} in ${alloc.leaves.length} leaves, back to lenders ${fmt(alloc.toLenders)}`);
  if (alloc.leaves.length && merkleRoot(alloc.leaves) !== alloc.root) throw new Error("root mismatch");
  const st = await p.state();
  const shard = alloc.toLenders > 0n ? pickShard(p.l, st.shards) : undefined;
  if (shard) console.log(`to lenders   : through shard ${shard.txHash}#${shard.outputIndex} (${fmt(shardHolds(p.l, shard))} now)`);
  const now = Date.now();
  const { tx } = post(p.lucid, params, script, { pot, alloc, pool: p.l.pool, shard, now, ttlMs: TTL_MS });
  const built = await tx.complete();
  if (!submit) { console.log(`dry run      : post epoch ${epoch} built and evaluated (root ${alloc.root ?? "none"}); nothing written; rerun with --submit`); return; }
  const signed = await built.sign.withWallet().complete();
  const postTx = signed.toHash() as string;
  const f = attemptFile(epoch, postTx);
  writeJsonAtomic(f, JSON.parse(JSON.stringify({
    version: 2, network: p.net, epoch, generatedAt: new Date().toISOString(), status: "submitted", postTx, validTo: now + TTL_MS,
    rule: { thresholdBps: threshold, windowRecords: records.map((r) => r.epoch), capBps: params.capBps },
    contracts: { ...ids, drepShare: shareHash },
    potInputs: pot.map((u) => `${u.txHash}#${u.outputIndex}`),
    bases: b, gross: alloc.gross, total: alloc.total, toLenders: alloc.toLenders, root: alloc.root, leaves: alloc.leaves, lines: alloc.lines,
  }, big)));
  console.log(`attempt      : ${rel(f)}`);
  await signed.submit();
  console.log(`submitted    : post epoch ${epoch} ${postTx}`);
  (p.dep.drepShare.log ??= []).push({ action: `post epoch ${epoch}`, txHash: postTx, at: new Date().toISOString() });
  p.save();
  if (await p.k.txConfirmed(postTx, 18)) await settleAttempts(epoch);
  else console.log(`not yet seen : the next run makes ${rel(fileFor(epoch))} once ${postTx} is on chain`);
}

async function main(): Promise<void> {
  if (cmd === "status") return status();
  if (cmd === "posted") {
    const epoch = Number(args[0]);
    if (!Number.isInteger(epoch)) throw new Error("usage: payout posted <epoch>");
    const r = await settleAttempts(epoch);
    console.log(`epoch ${epoch}: ${r === "posted" ? "posted" : r === "pending" ? "an attempt may still land" : "not posted"}`);
    await settle();
    process.exit(r === "posted" ? 0 : r === "pending" ? UNKNOWN : NOT_POSTED);
  }
  if (cmd === "post") {
    const epoch = Number(args[0]);
    if (!Number.isInteger(epoch)) throw new Error("usage: payout post <epoch>");
    return postEpoch(epoch);
  }
  if (cmd === "claim") {
    const epoch = Number(args[0]), index = Number(args[1]);
    const { u } = await payoutFor(epoch);
    const leaves = leavesOf(epoch);
    const to = flag("--to") ?? p.wallet.address;
    console.log(`claim        : leaf ${index}, ${drepId(leaves[index]!.drep).slice(0, 22)}..., ${fmt(leaves[index]!.amount)} to ${to.slice(0, 24)}...`);
    return send(claim(p.lucid, script, { payout: u, leaves, index, to, now: Date.now() }), `claim epoch ${epoch} leaf ${index}`);
  }
  if (cmd === "cancel") {
    const epoch = Number(args[0]);
    const { u } = await payoutFor(epoch);
    return send(cancel(p.lucid, params, script, { payout: u, now: Date.now() }), `cancel epoch ${epoch}`);
  }
  if (cmd === "close") {
    const epoch = Number(args[0]);
    const { u } = await payoutFor(epoch);
    const left = u.assets[stable] ?? 0n;
    const shard = left > 0n ? pickShard(p.l, (await p.state()).shards) : undefined;
    console.log(`close        : ${fmt(left)} back to lenders`);
    return send(close(p.lucid, params, script, { payout: u, pool: p.l.pool, shard, now: Date.now() }), `close epoch ${epoch}`);
  }
  throw new Error("usage: payout status | posted <epoch> | post <epoch> | claim <epoch> <index> | cancel <epoch> | close <epoch>  [--submit]");
}

try {
  if (submit) await withWalletLock(walletLockFile(REPO_ROOT), main);
  else await main();
} catch (e) {
  await fail(e);
}
await settle();
