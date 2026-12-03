// Recompute a deployment record from the code (audit 2026-11-30 C4).
//
// Some parameters are not cross-checked on chain: the book's lender_bps is
// trusted to equal 10,000 less lending's drep_bps and treasury_bps, and the
// Assembly template inside lending (and the vault mint) is trusted to be the
// real bucket_stake. A deployment built by hand with a mismatch would run, and
// pay lenders, DReps or the reserve the wrong amounts, or accept positions at
// addresses no vault controls. This check rebuilds every script from the
// record's own parameters and the committed blueprint and compares the hashes,
// and checks the split identity directly.
//
// A contract change makes the hashes differ until the next deployment records
// new ones; the check says so rather than passing quietly.

import { blake2b } from "@noble/hashes/blake2b";
import { mintingPolicyToId, validatorToScriptHash, type Network } from "@lucid-evolution/lucid";
import { bucketIdentity, loadBlueprint } from "./blueprint.js";

type Blueprint = ReturnType<typeof loadBlueprint>;
import { bookScript, lenderBpsOf, lendingScript, poolAddress, poolScript, poolTokensScript, splitOf, type LoanConfig } from "./lending.js";
import { bucketTemplate, rebuildFlat, vaultMint } from "./vault-mint.js";

/** The contract's limit on the DRep share (lending.ak max_drep_bps). */
export const MAX_DREP_BPS = 1_500;

interface VaultRecord { ownerKeyHash: string; drepId: string; approvedPools: string[]; scriptHash: string; stakeAddress: string }
export interface DeploymentRecord {
  vaults?: VaultRecord[];
  vaultMint?: { policyId: string };
  loans?: { config: LoanConfig; lendingHash: string; poolHash: string; poolAddress: string; bookHash: string; poolTokensPolicy?: string };
}

const cborBytesHeader = (n: number) =>
  n < 24 ? (0x40 + n).toString(16) : n < 256 ? "58" + n.toString(16).padStart(2, "0") : n < 65536 ? "59" + n.toString(16).padStart(4, "0") : "5a" + n.toString(16).padStart(8, "0");

/** The hash of a Plutus V3 script given as flat bytes (hex). */
const v3Hash = (flat: string) => Buffer.from(blake2b(Buffer.from("03" + cborBytesHeader(flat.length / 2) + flat, "hex"), { dkLen: 28 })).toString("hex");

/** Every way the record disagrees with the code; empty when it matches. */
export function deploymentProblems(dep: DeploymentRecord, network: Network, bp: Blueprint = loadBlueprint()): string[] {
  const out: string[] = [];
  const same = (what: string, recorded: string | undefined, rebuilt: string) => {
    if (recorded !== rebuilt) out.push(`${what}: recorded ${recorded ?? "(none)"}, the code gives ${rebuilt}`);
  };

  // The Assembly template that lending and the vault mint carry must rebuild
  // each recorded vault exactly (the same check identity.ak makes on chain).
  const template = bucketTemplate(bp);
  for (const v of dep.vaults ?? []) {
    const p = { ownerKeyHash: v.ownerKeyHash, drepId: v.drepId, approvedPoolKeyHashes: v.approvedPools };
    const id = bucketIdentity(p, network);
    same(`vault ${v.scriptHash.slice(0, 8)} (bucket_stake)`, v.scriptHash, id.scriptHash);
    same(`vault ${v.scriptHash.slice(0, 8)} stake address`, v.stakeAddress, id.rewardAddress);
    same(`vault ${v.scriptHash.slice(0, 8)} rebuilt from the template`, v.scriptHash, v3Hash(rebuildFlat(template, p)));
  }
  if (dep.vaultMint) same("vault mint policy", dep.vaultMint.policyId, vaultMint(bp).policyId);

  const l = dep.loans;
  if (l) {
    const c = l.config;
    const { drepBps, treasuryBps } = splitOf(c);
    const lenderBps = lenderBpsOf(c);
    if (!(drepBps >= 0 && drepBps <= MAX_DREP_BPS)) out.push(`drep_bps ${drepBps} is outside 0 to ${MAX_DREP_BPS}`);
    if (!(treasuryBps >= 0)) out.push(`treasury_bps ${treasuryBps} is negative`);
    if (!(lenderBps >= 0 && lenderBps + drepBps + treasuryBps === 10_000)) {
      out.push(`the interest split does not add up: lender ${lenderBps} + DRep ${drepBps} + reserve ${treasuryBps} must be 10,000 with none negative`);
    }
    const lending = lendingScript(c, bp);
    const pool = poolScript(c, lending, bp);
    same("lending", l.lendingHash, validatorToScriptHash(lending));
    same("pool", l.poolHash, validatorToScriptHash(pool));
    same("pool address", l.poolAddress, poolAddress(network, pool));
    // The book carries lender_bps; its hash matching proves it was built from
    // the same split as lending.
    same("book (with lender_bps from the split)", l.bookHash, validatorToScriptHash(bookScript(c, pool, bp)));
    if (c.tokenSeed) same("pool tokens policy", l.poolTokensPolicy, mintingPolicyToId(poolTokensScript(c.tokenSeed, bp)));
  }
  return out;
}
