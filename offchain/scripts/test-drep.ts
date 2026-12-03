// Concredo's test DRep on preprod: a DRep we control, used to exercise the
// DRep share payout's voting rule end to end (docs/drep-share.md). Test network
// only. Its credential is the test wallet's stake key.
//
//   npm run test-drep -- status
//   npm run test-drep -- register [--submit]   (500 tADA deposit, refundable)
//   npm run test-drep -- vote [--submit]       (every open action it has not voted on)
//
// Each vote is Abstain (the payout's rule ignores the direction of a vote) and
// carries a rationale: a CIP-136 document written to
// records/<network>/test-drep/<action>.jsonld and served from
// RATIONALE_BASE (copy the folder there before submitting: the ledger stores
// only the URL and hash, but the procedure record checks that the anchor exists).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { blake2b } from "@noble/hashes/blake2b";
import { getAddressDetails } from "@lucid-evolution/lucid";
import { REPO_ROOT } from "../src/config.js";
import { preprod } from "../src/preprod-loans.js";
import { drepId } from "../src/drep-base.js";
import { settle } from "../src/exit.js";

const RATIONALE_BASE = "https://keeper.concredo.finance/rationale";
const [cmd, ...args] = process.argv.slice(2);
const submit = args.includes("--submit");

const p = await preprod();
const addr = await p.lucid.wallet().address();
const stakeHash = getAddressDetails(addr).stakeCredential!.hash;
const reward = (await p.lucid.wallet().rewardAddress())!;
const id = drepId({ kind: "key", hash: stakeHash });
const dir = path.join(REPO_ROOT, "records", p.net, "test-drep");
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

const info = ((await p.k.post("drep_info", { _drep_ids: [id] })) as Array<{ registered?: boolean; drep_status?: string; active?: boolean; expires_epoch_no?: number }>)[0];
const registered = info?.drep_status === "registered";

async function send(tx: { complete: () => Promise<any> }, label: string) {
  const built = await tx.complete();
  if (!submit) { console.log(`dry run      : ${label} built and evaluated; rerun with --submit`); return; }
  const hash = await (await built.sign.withWallet().complete()).submit();
  console.log(`submitted    : ${label} ${hash}`);
  const ok = await p.k.txConfirmed(hash);
  console.log(`confirmed    : ${ok ? "yes" : "not yet"} https://preprod.cardanoscan.io/transaction/${hash}`);
}

function rationale(action: { proposal_id: string; proposal_type: string; meta_json?: { body?: { title?: string } } | null }) {
  const title = action.meta_json?.body?.title ?? action.proposal_type;
  const doc = {
    "@context": { "@language": "en-us", CIP100: "https://github.com/cardano-foundation/CIPs/blob/master/CIP-0100/README.md#", CIP136: "https://github.com/cardano-foundation/CIPs/blob/master/CIP-0136/README.md#", hashAlgorithm: "CIP100:hashAlgorithm", body: { "@id": "CIP136:body", "@context": { summary: "CIP136:summary", rationaleStatement: "CIP136:rationaleStatement" } }, authors: { "@id": "CIP100:authors", "@container": "@set" } },
    authors: [],
    hashAlgorithm: "blake2b-256",
    body: {
      summary: "Abstain. Concredo test DRep on the preprod test network.",
      rationaleStatement: `This is Concredo's test DRep on the Cardano preprod test network. It exists to exercise the voting rule of Concredo's DRep share payout, which counts whether a DRep votes with a published rationale, never how it votes. It abstains on "${title}" (${action.proposal_id}) and takes no position on the action itself.`,
    },
  };
  return Buffer.from(JSON.stringify(doc, null, 2) + "\n", "utf8");
}

console.log(`test DRep     : ${id} (${registered ? `registered, ${info?.active ? "active" : "inactive"}` : "not registered"})`);

if (cmd === "status") {
  // printed above
} else if (cmd === "register") {
  if (registered) throw new Error("already registered");
  await send(p.lucid.newTx().register.DRep(reward), "register DRep");
} else if (cmd === "vote") {
  if (!registered) throw new Error("register first");
  const open = (await p.k.get(`proposal_list?ratified_epoch=is.null&enacted_epoch=is.null&dropped_epoch=is.null&expired_epoch=is.null&select=proposal_id,proposal_tx_hash,proposal_index,proposal_type,meta_json,expiration`)) as Array<{
    proposal_id: string; proposal_tx_hash: string; proposal_index: number; proposal_type: string; meta_json?: { body?: { title?: string } } | null; expiration: number;
  }>;
  const voted = new Set(((await p.k.post("voter_proposal_list", { _voter_id: id })) as Array<{ proposal_id: string }>).map((r) => r.proposal_id));
  const todo = open.filter((a) => !voted.has(a.proposal_id));
  console.log(`open actions : ${open.length}; already voted on ${open.length - todo.length}`);
  if (!todo.length) { await settle(); process.exit(0); }
  mkdirSync(dir, { recursive: true });
  // Every rationale file first, so one upload covers all the votes to come.
  for (const a of todo) {
    const body = rationale(a);
    const file = path.join(dir, `${a.proposal_id}.jsonld`);
    if (!existsSync(file) || !readFileSync(file).equals(body)) writeFileSync(file, body);
  }
  let tx = p.lucid.newTx();
  for (const a of todo.slice(0, 10)) {
    const body = rationale(a);
    const anchor = { url: `${RATIONALE_BASE}/${a.proposal_id}.jsonld`, dataHash: hex(blake2b(body, { dkLen: 32 })) };
    tx = (tx as any).vote({ type: "DRep", credential: { type: "Key", hash: stakeHash } }, { txHash: a.proposal_tx_hash, index: a.proposal_index }, "Abstain", anchor);
    console.log(`  abstain    : ${a.proposal_id.slice(0, 24)}... with ${anchor.url}`);
  }
  // The DRep's key (the wallet's stake key) must witness its votes.
  await send(tx.addSignerKey(stakeHash), `vote on ${Math.min(todo.length, 10)} action(s)`);
} else {
  throw new Error("usage: test-drep status | register | vote [--submit]");
}
await settle();
