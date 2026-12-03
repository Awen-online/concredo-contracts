// Staking rewards of a vault.
//
// The owner may claim them anywhere (their signature). Anyone may sweep them
// for the owner: the vault script then requires the full amount to be paid to
// the owner's sweep address, whose payment part is the owner's key and whose
// stake part is the vault itself. The rewards reach the owner's wallet and
// stay staked and voting through the same vault.

import { credentialToAddress, Data, type LucidEvolution, type Network } from "@lucid-evolution/lucid";
import { bucketIdentity, type BucketParams } from "./blueprint.js";

/** Where a sweep must pay: the owner's key pays, the vault stakes. */
export function sweepAddress(p: BucketParams, network: Network): string {
  const { scriptHash } = bucketIdentity(p, network);
  return credentialToAddress(network, { type: "Key", hash: p.ownerKeyHash }, { type: "Script", hash: scriptHash });
}

/** A sweep of `amount` (the vault account's full balance, as the ledger
 *  requires) to the owner's sweep address. Needs no owner signature; the
 *  sweeper's wallet pays the fee. */
export function sweepTx(lucid: LucidEvolution, p: BucketParams, network: Network, amount: bigint) {
  const id = bucketIdentity(p, network);
  return lucid
    .newTx()
    .withdraw(id.rewardAddress, amount, Data.void())
    .attach.WithdrawalValidator(id.script)
    .pay.ToAddress(sweepAddress(p, network), { lovelace: amount });
}
