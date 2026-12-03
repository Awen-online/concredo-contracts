//// Price adapter for a Charli3 ADA/USD feed.
////
//// Produces the same claim as `price_feed` (concredo/price.PriceFeed), so the
//// lending validator does not change: a transaction withdraws 0 from this
//// script's reward account with the claim as redeemer, and reads the Charli3
//// feed UTxO (the one holding the feed token) as a reference input.
////
//// Charli3's datum standard (docs.charli3.io, "datum standard"):
////   Constr 0 [ optional shared data, price data, optional extended data ]
////   price data = Constr 2 [ Map Int _ ], keys 0 price, 1 created (POSIX ms),
////   2 expiry (POSIX ms), 3 precision (decimals; absent means 6).
//// The claim's price is stablecoin smallest units (6 decimals) per ADA, and
//// its time is the feed's created time. The transaction must end before the
//// feed's expiry. Freshness against the loan rules stays the lending
//// validator's check.
////
//// Checked against the live preprod feed datum on November 20, 2026: same
//// layout, no precision key. That feed was last updated December 14, 2025,
//// so it cannot price live loans; Charli3 pull (on-demand) feeds would.

use aiken/builtin
use aiken/collection/list
use aiken/interval.{Finite}
use cardano/address.{Address, Credential, Script}
use cardano/assets
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction,
}
use concredo/asset.{Asset}
use concredo/price.{PriceFeed}

/// Decimals of the claim's price (tUSD and USDCx both use 6).
const claim_decimals = 6

/// The price-data map inside a Charli3 feed datum.
fn price_map(raw: Data) -> Pairs<Data, Data> {
  let fields = builtin.un_constr_data(raw).2nd
  expect Some(found) = list.find(
    fields,
    fn(f) { builtin.un_constr_data(f).1st == 2 },
  )
  expect [m] = builtin.un_constr_data(found).2nd
  builtin.un_map_data(m)
}

fn int_at(m: Pairs<Data, Data>, key: Int) -> Option<Int> {
  list.find(m, fn(p) { builtin.un_i_data(p.1st) == key })
    |> option_map(fn(p) { builtin.un_i_data(p.2nd) })
}

fn option_map(o: Option<a>, f: fn(a) -> b) -> Option<b> {
  when o is {
    Some(x) -> Some(f(x))
    None -> None
  }
}

fn pow10(n: Int) -> Int {
  if n <= 0 {
    1
  } else {
    10 * pow10(n - 1)
  }
}

/// The claim a Charli3 datum supports, and its expiry.
pub fn read(raw: Data) -> (PriceFeed, Int) {
  let m = price_map(raw)
  expect Some(p) = int_at(m, 0)
  expect Some(created) = int_at(m, 1)
  expect Some(expiry) = int_at(m, 2)
  let precision = when int_at(m, 3) is {
    Some(x) -> x
    None -> 6
  }
  expect p > 0
  let price = if precision >= claim_decimals {
    p / pow10(precision - claim_decimals)
  } else {
    p * pow10(claim_decimals - precision)
  }
  (PriceFeed { price, posted_at: created }, expiry)
}

validator charli3_feed(feed_token: Asset) {
  withdraw(claim: PriceFeed, _account: Credential, self: Transaction) {
    expect [feed_input] = list.filter(
      self.reference_inputs,
      fn(i) { asset.quantity(i.output.value, feed_token) == 1 },
    )
    expect InlineDatum(raw) = feed_input.output.datum
    let (feed, expiry) = read(raw)
    expect Finite(to) = self.validity_range.upper_bound.bound_type
    and {
      feed == claim,
      to <= expiry,
    }
  }

  else(_) {
    fail
  }
}

// ---------------------------------------------------------------------------
// Tests

const token = Asset { policy: #"c3", name: "OracleFeed" }

fn datum(fields: Pairs<Int, Int>, shared: Bool) -> Data {
  let m: Data = builtin.map_data(
    list.map(
      fields,
      fn(p) { Pair(builtin.i_data(p.1st), builtin.i_data(p.2nd)) },
    ),
  )
  let price_data = builtin.constr_data(2, [m])
  let body = if shared {
    [builtin.constr_data(0, []), price_data]
  } else {
    [price_data]
  }
  builtin.constr_data(0, body)
}

fn feed_input(d: Data) -> Input {
  Input {
    output_reference: OutputReference { transaction_id: #"0c", output_index: 0 },
    output: Output {
      address: Address {
        payment_credential: Script(#"c3"),
        stake_credential: None,
      },
      value: assets.from_lovelace(2_000_000)
        |> assets.add(token.policy, token.name, 1),
      datum: InlineDatum(d),
      reference_script: None,
    },
  }
}

fn prove(claim: PriceFeed, d: Data, until: Int) -> Bool {
  charli3_feed.withdraw(
    token,
    claim,
    Script(#"ad"),
    Transaction {
      ..transaction.placeholder,
      reference_inputs: [feed_input(d)],
      validity_range: interval.between(until - 600_000, until),
    },
  )
}

test claim_matching_a_feed_with_default_precision() {
  prove(
    PriceFeed { price: 334_136, posted_at: 1_000 },
    datum([Pair(0, 334_136), Pair(1, 1_000), Pair(2, 9_000_000)], False),
    5_000_000,
  )
}

test shared_data_before_the_price_is_skipped() {
  prove(
    PriceFeed { price: 334_136, posted_at: 1_000 },
    datum([Pair(0, 334_136), Pair(1, 1_000), Pair(2, 9_000_000)], True),
    5_000_000,
  )
}

test eight_decimals_are_scaled_down_to_six() {
  prove(
    PriceFeed { price: 334_136, posted_at: 1_000 },
    datum(
      [Pair(0, 33_413_600), Pair(1, 1_000), Pair(2, 9_000_000), Pair(3, 8)],
      False,
    ),
    5_000_000,
  )
}

test four_decimals_are_scaled_up_to_six() {
  prove(
    PriceFeed { price: 334_100, posted_at: 1_000 },
    datum(
      [Pair(0, 3_341), Pair(1, 1_000), Pair(2, 9_000_000), Pair(3, 4)],
      False,
    ),
    5_000_000,
  )
}

test claim_with_another_price_is_refused() fail {
  prove(
    PriceFeed { price: 400_000, posted_at: 1_000 },
    datum([Pair(0, 334_136), Pair(1, 1_000), Pair(2, 9_000_000)], False),
    5_000_000,
  )
}

test claim_with_another_time_is_refused() fail {
  prove(
    PriceFeed { price: 334_136, posted_at: 2_000 },
    datum([Pair(0, 334_136), Pair(1, 1_000), Pair(2, 9_000_000)], False),
    5_000_000,
  )
}

test a_transaction_running_past_expiry_is_refused() fail {
  prove(
    PriceFeed { price: 334_136, posted_at: 1_000 },
    datum([Pair(0, 334_136), Pair(1, 1_000), Pair(2, 4_000_000)], False),
    5_000_000,
  )
}

test a_feed_with_no_price_is_refused() fail {
  prove(
    PriceFeed { price: 334_136, posted_at: 1_000 },
    datum([Pair(1, 1_000), Pair(2, 9_000_000)], False),
    5_000_000,
  )
}

test a_zero_price_is_refused() fail {
  prove(
    PriceFeed { price: 0, posted_at: 1_000 },
    datum([Pair(0, 0), Pair(1, 1_000), Pair(2, 9_000_000)], False),
    5_000_000,
  )
}

// The live Charli3 preprod ADA/USD feed datum, read from chain on
// November 20, 2026 (UTxO 6f518a1d...4f52#1, feed token
// 1116903479...cbf07.OracleFeed). Same layout as the docs, no precision key.
// Note: it was last updated December 14, 2025, so it cannot serve live loans.
test the_live_preprod_datum_is_read() {
  let live = datum(
    [Pair(0, 407_740), Pair(1, 1_765_707_459_510), Pair(2, 1_765_709_259_510)],
    False,
  )
  prove(
    PriceFeed { price: 407_740, posted_at: 1_765_707_459_510 },
    live,
    1_765_709_000_000,
  )
}
