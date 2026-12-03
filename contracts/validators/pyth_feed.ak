//// Price adapter for Pyth Pro (Lazer) on Cardano.
////
//// Produces the same claim as `price_feed` (concredo/price.PriceFeed), so the
//// lending validator does not change: a transaction withdraws 0 from this
//// script's reward account with the claim as redeemer, alongside Pyth's own
//// zero withdrawal carrying the signed update, with Pyth's state UTxO as a
//// reference input. Pyth's script checks the signatures; this one checks
//// that the claim is exactly what the verified update says, and that the
//// update is good enough to lend against.
////
//// The claim's price is stablecoin smallest units (6 decimals) per 1 ADA, and
//// its time is when the price itself was last updated, in POSIX milliseconds:
//// the feed's own update time, or the older of the two when a peg feed is
//// used (audit 2026-11-30 C2). The message's time would be later by up to
//// max_lag_ms, so max_age would really have been max_age plus the lag.
//// Freshness against the
//// loan rules stays the lending validator's check (posted_at no later than
//// the transaction's start, and its end within max_age). Pyth does not stop
//// an old update being reused, so that check is what bounds reuse: max_age
//// should be short on mainnet.
////
//// Parameters:
////   pyth_policy   Pyth's deployment policy id (preprod c7d51d89..., mainnet
////                 c935c937..., from Pyth's contract addresses page).
////   ada_feed      the ADA/USD feed id.
////   max_conf_bps  refuse a price whose confidence interval is wider than
////                 this share of the price (for example 100 = 1%).
////   peg           None: the stablecoin counts as one US dollar. Some(feed):
////                 that feed's price (for example USDC/USD) converts the
////                 ADA/USD price into stablecoin units, and must sit within
////                 peg_band_bps of one dollar.
////   peg_band_bps  how far the stablecoin may sit from one dollar before
////                 prices are refused (ignored when peg is None).
////   max_lag_ms    refuse a feed whose own price is older than its update by
////                 more than this (Pyth carries a price forward when it has
////                 no new one). The subscription must include the feed update
////                 time property; without it every price is refused.
////
//// Exactly one update in the transaction may carry the ADA feed, and the peg
//// feed must come from that same update, so both prices share one time and
//// no one can pair a fresh ADA price with an old stablecoin price, or offer
//// several and pick. Pyth's USDC/USD feed (id 7) needs the real_time
//// channel, so a pegged deployment subscribes to both feeds on real_time.
////
//// A refused price stops every action that reads one: borrowing, removing
//// collateral from a loan, and liquidation. Repaying, adding collateral and
//// moving an Assembly do not read a price and keep working.

use aiken/collection/list
use aiken/interval
use aiken/primitive/bytearray
use cardano/address.{Address, Credential, Script}
use cardano/assets.{PolicyId}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, Withdraw,
}
use concredo/price.{PriceFeed}
use concredo/pyth.{Feed}

/// Decimals of the claim's price (tUSD and USDCx both use 6).
const claim_decimals = 6

fn pow10(n: Int) -> Int {
  if n <= 0 {
    1
  } else {
    10 * pow10(n - 1)
  }
}

/// A feed's price and exponent, refused if missing, not positive, or less
/// certain than max_conf_bps allows.
fn sound(f: Feed, max_conf_bps: Int) -> (Int, Int) {
  expect Some(p) = f.price
  expect Some(e) = f.exponent
  expect Some(c) = f.confidence
  expect p > 0 && c > 0
  expect c * 10_000 <= p * max_conf_bps
  (p, e)
}

/// a * 10^k / b, rounded down, for any sign of k.
fn scaled(a: Int, k: Int, b: Int) -> Int {
  if k >= 0 {
    a * pow10(k) / b
  } else {
    a / ( b * pow10(-k) )
  }
}

/// The feed's own price is no older than its update by more than max_lag_ms.
fn current(u: pyth.Update, f: Feed, max_lag_ms: Int) -> Bool {
  expect Some(at) = f.updated_us
  and {
    at <= u.timestamp_us,
    u.timestamp_us - at <= max_lag_ms * 1000,
  }
}

/// When the price was last updated, in microseconds: the ADA feed's own time,
/// or the older of it and the peg feed's. current() has checked both exist.
fn price_time(u: pyth.Update, ada: Feed, peg: Option<Int>) -> Int {
  expect Some(a) = ada.updated_us
  when peg is {
    None -> a
    Some(peg_feed) -> {
      expect Some(stable) = list.find(u.feeds, fn(f) { f.feed_id == peg_feed })
      expect Some(s) = stable.updated_us
      if s < a {
        s
      } else {
        a
      }
    }
  }
}

/// The claim a set of verified updates supports.
pub fn claim_from(
  updates: List<pyth.Update>,
  ada_feed: Int,
  max_conf_bps: Int,
  peg: Option<Int>,
  peg_band_bps: Int,
  max_lag_ms: Int,
) -> PriceFeed {
  let (update, ada) = pyth.the_update(updates, ada_feed)
  expect current(update, ada, max_lag_ms)
  let (p, e) = sound(ada, max_conf_bps)
  let price = when peg is {
    None -> scaled(p, e + claim_decimals, 1)
    Some(peg_feed) -> {
      // The same update as the ADA price: one time for both.
      expect Some(stable) = list.find(
        update.feeds,
        fn(f) { f.feed_id == peg_feed },
      )
      expect current(update, stable, max_lag_ms)
      let (q, eq) = sound(stable, max_conf_bps)
      // q * 10^eq dollars per stablecoin; one dollar is 10^-eq.
      expect eq <= 0
      let one = pow10(-eq)
      let off = if q > one {
        q - one
      } else {
        one - q
      }
      expect off * 10_000 <= one * peg_band_bps
      // (p * 10^e) / (q * 10^eq) dollars-per-ADA over dollars-per-stablecoin
      scaled(p, e - eq + claim_decimals, q)
    }
  }
  expect price > 0
  PriceFeed { price, posted_at: price_time(update, ada, peg) / 1000 }
}

validator pyth_feed(
  pyth_policy: PolicyId,
  ada_feed: Int,
  max_conf_bps: Int,
  peg: Option<Int>,
  peg_band_bps: Int,
  max_lag_ms: Int,
) {
  withdraw(claim: PriceFeed, _account: Credential, self: Transaction) {
    let us = pyth.updates(pyth_policy, self)
    claim == claim_from(
      us,
      ada_feed,
      max_conf_bps,
      peg,
      peg_band_bps,
      max_lag_ms,
    )
  }

  else(_) {
    fail
  }
}

// ---------------------------------------------------------------------------
// Tests. Updates are built here in Pyth's byte format; Pyth's own parser test
// lives in concredo/pyth.

const pyth_id = #"c7d51d897fdfceb7682f4a1a9ef428a027ec0582cadee158429f7e45"

const pyth_script = #"900d"

const ada_id = 16

const usdc_id = 7

const t_us = 1_772_613_309_000_000

fn le(x: Int, n: Int) -> ByteArray {
  bytearray.from_int_little_endian(x, n)
}

fn signed(x: Int, n: Int) -> ByteArray {
  if x < 0 {
    le(x + two_to(8 * n), n)
  } else {
    le(x, n)
  }
}

fn two_to(n: Int) -> Int {
  if n == 0 {
    1
  } else {
    2 * two_to(n - 1)
  }
}

/// One feed with price (0), exponent (4), confidence (5), and its own update
/// time (12) at the update's time.
fn feed_bytes(id: Int, price: Int, exponent: Int, confidence: Int) -> ByteArray {
  feed_bytes_at(id, price, exponent, confidence, t_us)
}

/// The same with the feed's own update time given.
fn feed_bytes_at(
  id: Int,
  price: Int,
  exponent: Int,
  confidence: Int,
  updated: Int,
) -> ByteArray {
  le(id, 4)
    |> bytearray.concat(le(4, 1))
    |> bytearray.concat(#"00")
    |> bytearray.concat(signed(price, 8))
    |> bytearray.concat(#"04")
    |> bytearray.concat(signed(exponent, 2))
    |> bytearray.concat(#"05")
    |> bytearray.concat(signed(confidence, 8))
    |> bytearray.concat(#"0c01")
    |> bytearray.concat(le(updated, 8))
}

/// A whole message: magic, a dummy signature and key, then the payload.
fn message(ts: Int, feeds: List<ByteArray>) -> ByteArray {
  let body = list.foldl(
    feeds,
    #"75d3c793"
      |> bytearray.concat(le(ts, 8))
      |> bytearray.concat(#"03")
      |> bytearray.concat(le(list.length(feeds), 1)),
    fn(f, acc) { bytearray.concat(acc, f) },
  )
  #"b9011a82"
    |> bytearray.concat(bytearray.replicate(96, 0))
    |> bytearray.concat(le(bytearray.length(body), 2))
    |> bytearray.concat(body)
}

fn state_input(policy: PolicyId) -> Input {
  let state: Data = pyth.PythState {
    governance: 0,
    trusted_signers: 0,
    deprecated_withdraw_scripts: [],
    withdraw_script: pyth_script,
  }
  Input {
    output_reference: OutputReference { transaction_id: #"0d", output_index: 0 },
    output: Output {
      address: Address {
        payment_credential: Script(#"5c"),
        stake_credential: None,
      },
      value: assets.from_lovelace(2_000_000)
        |> assets.add(policy, "Pyth State", 1),
      datum: InlineDatum(state),
      reference_script: None,
    },
  }
}

fn tx(msgs: List<ByteArray>, state_policy: PolicyId, script: ByteArray) {
  let raw: Data = msgs
  Transaction {
    ..transaction.placeholder,
    validity_range: interval.between(1, 2),
    reference_inputs: [state_input(state_policy)],
    withdrawals: [Pair(Script(script), 0)],
    redeemers: [Pair(Withdraw(Script(script)), raw)],
  }
}

fn prove(
  claim: PriceFeed,
  msgs: List<ByteArray>,
  peg: Option<Int>,
  state_policy: PolicyId,
  script: ByteArray,
) -> Bool {
  pyth_feed.withdraw(
    pyth_id,
    ada_id,
    100,
    peg,
    200,
    5_000,
    claim,
    Script(#"ad"),
    tx(msgs, state_policy, script),
  )
}

// ADA at $0.14448 (exponent -8), confidence 0.1%.
const ada_ok = feed_bytes(ada_id, 14_448_000, -8, 14_448)

test claim_matching_the_update() {
  prove(
    PriceFeed { price: 144_480, posted_at: t_us / 1000 },
    [message(t_us, [ada_ok])],
    None,
    pyth_id,
    pyth_script,
  )
}

test claim_with_another_price_is_refused() fail {
  prove(
    PriceFeed { price: 150_000, posted_at: t_us / 1000 },
    [message(t_us, [ada_ok])],
    None,
    pyth_id,
    pyth_script,
  )
}

test claim_with_another_time_is_refused() fail {
  prove(
    PriceFeed { price: 144_480, posted_at: t_us / 1000 - 1 },
    [message(t_us, [ada_ok])],
    None,
    pyth_id,
    pyth_script,
  )
}

test wide_confidence_is_refused() fail {
  // 2% confidence against a 1% limit
  prove(
    PriceFeed { price: 144_480, posted_at: t_us / 1000 },
    [message(t_us, [feed_bytes(ada_id, 14_448_000, -8, 288_960)])],
    None,
    pyth_id,
    pyth_script,
  )
}

test missing_confidence_is_refused() fail {
  prove(
    PriceFeed { price: 144_480, posted_at: t_us / 1000 },
    [message(t_us, [feed_bytes(ada_id, 14_448_000, -8, 0)])],
    None,
    pyth_id,
    pyth_script,
  )
}

test another_deployments_state_is_refused() fail {
  prove(
    PriceFeed { price: 144_480, posted_at: t_us / 1000 },
    [message(t_us, [ada_ok])],
    None,
    #"c935c937d0deda8975142c7b77aeef8f8cd48791e89a8ca7a0edc154",
    pyth_script,
  )
}

test an_update_pyth_did_not_verify_is_refused() fail {
  // the redeemer sits under a script that is not Pyth's withdraw script
  prove(
    PriceFeed { price: 144_480, posted_at: t_us / 1000 },
    [message(t_us, [ada_ok])],
    None,
    pyth_id,
    #"1bad",
  )
}

test no_ada_feed_is_refused() fail {
  prove(
    PriceFeed { price: 144_480, posted_at: t_us / 1000 },
    [message(t_us, [feed_bytes(usdc_id, 100_000_000, -8, 10_000)])],
    None,
    pyth_id,
    pyth_script,
  )
}

test price_in_stablecoin_units_through_the_peg() {
  // USDC at $0.998: 0.14448 / 0.998 = 0.144769... stablecoin per ADA
  prove(
    PriceFeed { price: 144_769, posted_at: t_us / 1000 },
    [message(t_us, [ada_ok, feed_bytes(usdc_id, 99_800_000, -8, 10_000)])],
    Some(usdc_id),
    pyth_id,
    pyth_script,
  )
}

test stablecoin_off_its_peg_is_refused() fail {
  // USDC at $0.97, outside a 2% band
  prove(
    PriceFeed { price: 148_948, posted_at: t_us / 1000 },
    [message(t_us, [ada_ok, feed_bytes(usdc_id, 97_000_000, -8, 10_000)])],
    Some(usdc_id),
    pyth_id,
    pyth_script,
  )
}

test peg_feed_missing_is_refused() fail {
  prove(
    PriceFeed { price: 144_480, posted_at: t_us / 1000 },
    [message(t_us, [ada_ok])],
    Some(usdc_id),
    pyth_id,
    pyth_script,
  )
}

test a_peg_price_from_another_update_is_refused() fail {
  // A fresh ADA update and an hour-old USDC update at one dollar.
  let old = t_us - 3_600_000_000
  prove(
    PriceFeed { price: 144_480, posted_at: t_us / 1000 },
    [
      message(t_us, [ada_ok]),
      message(old, [feed_bytes_at(usdc_id, 100_000_000, -8, 10_000, old)]),
    ],
    Some(usdc_id),
    pyth_id,
    pyth_script,
  )
}

test two_ada_updates_are_refused() fail {
  prove(
    PriceFeed { price: 144_480, posted_at: t_us / 1000 },
    [message(t_us, [ada_ok]), message(t_us - 1_000_000, [ada_ok])],
    None,
    pyth_id,
    pyth_script,
  )
}

test a_price_carried_forward_is_refused() fail {
  // The update is current but the ADA price in it last changed a minute ago.
  let stale = feed_bytes_at(ada_id, 14_448_000, -8, 14_448, t_us - 60_000_000)
  prove(
    PriceFeed { price: 144_480, posted_at: t_us / 1000 },
    [message(t_us, [stale])],
    None,
    pyth_id,
    pyth_script,
  )
}

test a_price_a_moment_behind_its_update_passes() {
  // Two seconds behind, inside a five-second limit. The claim carries the
  // price's own time, not the message's (audit C2).
  let recent = feed_bytes_at(ada_id, 14_448_000, -8, 14_448, t_us - 2_000_000)
  prove(
    PriceFeed { price: 144_480, posted_at: ( t_us - 2_000_000 ) / 1000 },
    [message(t_us, [recent])],
    None,
    pyth_id,
    pyth_script,
  )
}

test a_price_behind_its_update_cannot_claim_the_update_time() fail {
  // The same update, claiming the message's later time: that would add the
  // lag to max_age (audit C2).
  let recent = feed_bytes_at(ada_id, 14_448_000, -8, 14_448, t_us - 2_000_000)
  prove(
    PriceFeed { price: 144_480, posted_at: t_us / 1000 },
    [message(t_us, [recent])],
    None,
    pyth_id,
    pyth_script,
  )
}

test a_pegged_price_takes_the_older_feed_time() {
  // USDC's price is three seconds behind the update, ADA's is current: the
  // claim is as old as the older of the two.
  let usdc = feed_bytes_at(usdc_id, 99_800_000, -8, 10_000, t_us - 3_000_000)
  prove(
    PriceFeed { price: 144_769, posted_at: ( t_us - 3_000_000 ) / 1000 },
    [message(t_us, [ada_ok, usdc])],
    Some(usdc_id),
    pyth_id,
    pyth_script,
  )
}

test a_pegged_price_cannot_claim_the_newer_feed_time() fail {
  let usdc = feed_bytes_at(usdc_id, 99_800_000, -8, 10_000, t_us - 3_000_000)
  prove(
    PriceFeed { price: 144_769, posted_at: t_us / 1000 },
    [message(t_us, [ada_ok, usdc])],
    Some(usdc_id),
    pyth_id,
    pyth_script,
  )
}

test a_feed_without_its_update_time_is_refused() fail {
  let bare = le(ada_id, 4)
    |> bytearray.concat(le(3, 1))
    |> bytearray.concat(#"00")
    |> bytearray.concat(signed(14_448_000, 8))
    |> bytearray.concat(#"04")
    |> bytearray.concat(signed(-8, 2))
    |> bytearray.concat(#"05")
    |> bytearray.concat(signed(14_448, 8))
  prove(
    PriceFeed { price: 144_480, posted_at: t_us / 1000 },
    [message(t_us, [bare])],
    None,
    pyth_id,
    pyth_script,
  )
}
