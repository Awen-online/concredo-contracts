// Archive the current preprod deployment record before a fresh one, when the
// contracts change and every vault, lending and pool hash changes with them.
//
//   npm run retire -- --reason "what replaces it"            (shows what moves)
//   npm run retire -- --reason "what replaces it" --write    (moves it)
//   add --loans-only when only the lending scripts changed: the vaults stay
//
// Moves `vaults` with `vaultMint` into `vaultsHistory`, and `loans` (with its
// `drepShare`, whose old Payouts still need Claim and Close, audit 2026-11-30
// O9) into `loansHistory`, each marked `supersededBy` the reason. The next
// `npm run vault:mint` and `npm run loans -- open` then record the new
// deployment (the loan tokens get the next generation's names). Nothing is
// sent on chain and no key is read: old vaults and the old pool stay where
// they are on preprod.

import { readFileSync } from "node:fs";
import path from "node:path";
import { REPO_ROOT, loadConfig } from "../src/config.js";
import { writeJsonAtomic } from "../src/preprod-loans.js";

const args = process.argv.slice(2);
const at = args.indexOf("--reason");
const reason = at >= 0 ? args[at + 1] : undefined;
if (!reason) {
  console.error('usage: npm run retire -- --reason "what replaces it" [--write]');
  process.exit(1);
}
const net = loadConfig().network.toLowerCase();
const file = path.join(REPO_ROOT, "deployments", `${net}.json`);
const dep = JSON.parse(readFileSync(file, "utf8"));

const loansOnly = args.includes("--loans-only");
const vaults = loansOnly ? [] : dep.vaults ?? [];
console.log(loansOnly ? `vaults   : kept (${(dep.vaults ?? []).length})` : `vaults   : ${vaults.length} to archive (mint policy ${dep.vaultMint?.policyId ?? "none"})`);
console.log(`loans    : ${dep.loans ? `pool ${dep.loans.poolHash} to archive${dep.drepShare ? `, with drep_share ${dep.drepShare.scriptHash}` : ""}` : "none recorded"}`);
console.log(`reason   : ${reason}`);
if (!args.includes("--write")) {
  console.log("dry run  : nothing changed. Rerun with --write.");
  process.exit(0);
}
if (!loansOnly && (vaults.length || dep.vaultMint)) {
  dep.vaultsHistory ??= [];
  dep.vaultsHistory.push({ supersededBy: reason, vaultMint: dep.vaultMint, vaults });
  dep.vaults = [];
  delete dep.vaultMint;
}
if (dep.loans) {
  dep.loansHistory ??= [];
  dep.loansHistory.push({ ...dep.loans, ...(dep.drepShare ? { drepShare: dep.drepShare } : {}), supersededBy: reason });
  delete dep.loans;
  delete dep.drepShare;
}
writeJsonAtomic(file, dep);
console.log(`written  : ${path.relative(REPO_ROOT, file)}`);
