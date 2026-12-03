//// The price claim every price adapter produces, and how the lending
//// validator finds a proven one.
////
//// An adapter is a stake (withdraw) script. A transaction that needs a price
//// withdraws 0 from the adapter's reward account with the claim as redeemer, so
//// the adapter runs and checks the claim against its source (the preprod test
//// feed, Pyth, or anything else). The lending validator trusts only the adapter
//// whose hash its config names, reads the claim from that redeemer, and checks
//// freshness itself. Changing the price source means changing the adapter, not
//// the lending validator.

use aiken/collection/pairs
use aiken/crypto.{ScriptHash}
use cardano/address.{Script}
use cardano/transaction.{Transaction, Withdraw}

/// A price: stablecoin smallest units per 1 ADA, and when it was observed
/// (POSIX milliseconds). The preprod test feed stores exactly this datum.
pub type PriceFeed {
  price: Int,
  posted_at: Int,
}

/// The claim proven by `adapter` in this transaction. Fails if the adapter's
/// withdrawal is missing, so its script did not run.
pub fn proven(adapter: ScriptHash, self: Transaction) -> PriceFeed {
  let credential = Script(adapter)
  expect pairs.has_key(self.withdrawals, credential)
  expect Some(raw) = pairs.get_first(self.redeemers, Withdraw(credential))
  expect claim: PriceFeed = raw
  claim
}
