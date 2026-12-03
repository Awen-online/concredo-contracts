//// Price adapter for the preprod test feed.
////
//// Proves a price claim against the one UTxO holding the oracle token, read as
//// a reference input: the claim must equal that UTxO's inline PriceFeed datum.
//// Run by a zero withdrawal from this script's reward account (registered once
//// with a plain stake registration). Freshness is the lending validator's check.
////
//// On mainnet this adapter is replaced by one for Pyth (with a second source),
//// which produces the same claim; the lending validator does not change.

use aiken/collection/list
use cardano/address.{Address, Credential, Script, VerificationKey}
use cardano/assets
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction,
}
use concredo/asset.{Asset}
use concredo/price.{PriceFeed}

validator price_feed(oracle_token: Asset) {
  withdraw(claim: PriceFeed, _account: Credential, self: Transaction) {
    expect [feed_input] = list.filter(
      self.reference_inputs,
      fn(i) { asset.quantity(i.output.value, oracle_token) == 1 },
    )
    expect InlineDatum(raw) = feed_input.output.datum
    expect feed: PriceFeed = raw
    feed == claim
  }

  else(_) {
    fail
  }
}

// ---------------------------------------------------------------------------
// Tests

const token = Asset { policy: #"cc", name: "ORACLE" }

fn feed(price: Int, posted_at: Int, qty: Int) -> Input {
  let d: Data = PriceFeed { price, posted_at }
  Input {
    output_reference: OutputReference { transaction_id: #"0c", output_index: 0 },
    output: Output {
      address: Address {
        payment_credential: VerificationKey(#"0c"),
        stake_credential: None,
      },
      value: assets.from_lovelace(2_000_000)
        |> assets.add(token.policy, token.name, qty),
      datum: InlineDatum(d),
      reference_script: None,
    },
  }
}

fn prove(claim: PriceFeed, refs: List<Input>) -> Bool {
  price_feed.withdraw(
    token,
    claim,
    Script(#"ad"),
    Transaction { ..transaction.placeholder, reference_inputs: refs },
  )
}

test claim_matching_the_feed() {
  prove(PriceFeed { price: 700_000, posted_at: 1 }, [feed(700_000, 1, 1)])
}

test claim_with_another_price_is_refused() fail {
  prove(PriceFeed { price: 900_000, posted_at: 1 }, [feed(700_000, 1, 1)])
}

test claim_with_another_time_is_refused() fail {
  prove(PriceFeed { price: 700_000, posted_at: 2 }, [feed(700_000, 1, 1)])
}

test claim_with_no_feed_is_refused() fail {
  prove(PriceFeed { price: 700_000, posted_at: 1 }, [])
}

test claim_with_two_feeds_is_refused() fail {
  prove(
    PriceFeed { price: 700_000, posted_at: 1 },
    [feed(700_000, 1, 1), feed(900_000, 1, 1)],
  )
}
