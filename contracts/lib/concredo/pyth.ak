//// Reading Pyth Pro (Lazer) price updates in a Cardano transaction.
////
//// A transaction that carries Pyth prices withdraws 0 from Pyth's withdraw
//// script with the signed updates as its redeemer (a list of byte strings),
//// and reads Pyth's state UTxO (holding the "Pyth State" token under Pyth's
//// policy) as a reference input. Pyth's withdraw script checks the
//// signatures; it does not check freshness or reuse. This module only finds
//// and parses the updates; whoever uses them checks age and quality.
////
//// The byte format follows pyth-network/pyth-lazer-cardano (Apache-2.0),
//// lib/pyth.ak and lib/pyth/message.ak at commit 217b591 (April 20, 2026).
//// Written here rather than imported because that package builds against
//// stdlib v3 and this project uses v4. Only the fields Concredo reads are
//// kept: feed id, price, exponent, confidence, the feed's own update time,
//// and the update's time.

use aiken/collection/list
use aiken/collection/pairs
use aiken/crypto.{ScriptHash}
use aiken/interval
use aiken/primitive/bytearray
use cardano/address.{Script}
use cardano/assets.{PolicyId}
use cardano/transaction.{InlineDatum, Transaction, ValidityRange, Withdraw}

/// Pyth's state datum. Only the withdraw scripts are read.
pub type PythState {
  governance: Data,
  trusted_signers: Data,
  deprecated_withdraw_scripts: Pairs<ValidityRange, ScriptHash>,
  withdraw_script: ScriptHash,
}

/// One feed in an update. A property the subscription did not ask for, or
/// one Pyth sent as zero, is None.
pub type Feed {
  feed_id: Int,
  price: Option<Int>,
  exponent: Option<Int>,
  confidence: Option<Int>,
  /// When this feed's price last changed (microseconds). Older than the
  /// update's own time when Pyth carries a price forward.
  updated_us: Option<Int>,
}

/// One signed update: when Pyth produced it (microseconds since the POSIX
/// epoch) and its feeds.
pub type Update {
  timestamp_us: Int,
  feeds: List<Feed>,
}

const message_magic = #"b9011a82"

const update_magic = #"75d3c793"

const state_token = "Pyth State"

/// The updates Pyth's withdraw script verified in this transaction. Fails if
/// the state UTxO is not a reference input or Pyth's script did not run.
pub fn updates(pyth: PolicyId, self: Transaction) -> List<Update> {
  expect Some(state) = list.find_map(
    self.reference_inputs,
    fn(input) {
      if assets.quantity_of(input.output.value, pyth, state_token) == 1 {
        expect Script(_) = input.output.address.payment_credential
        expect InlineDatum(raw) = input.output.datum
        expect state: PythState = raw
        Some(state)
      } else {
        None
      }
    },
  )
  let script = withdraw_script(state, self)
  expect pairs.has_key(self.withdrawals, Script(script))
  expect Some(raw) = pairs.get_first(self.redeemers, Withdraw(Script(script)))
  expect messages: List<ByteArray> = raw
  list.map(messages, fn(m) { parse_update(payload(m)) })
}

/// The withdraw script that ran: the current one, or a deprecated one still
/// valid for this transaction's whole validity range.
fn withdraw_script(state: PythState, self: Transaction) -> ScriptHash {
  if pairs.has_key(self.redeemers, Withdraw(Script(state.withdraw_script))) {
    state.withdraw_script
  } else {
    expect Some(old) = list.find_map(
      state.deprecated_withdraw_scripts,
      fn(Pair(valid, s)) {
        if interval.includes(valid, self.validity_range) && pairs.has_key(
          self.redeemers,
          Withdraw(Script(s)),
        ) {
          Some(s)
        } else {
          None
        }
      },
    )
    old
  }
}

// ---------------------------------------------------------------------------
// Byte parsing (little-endian, as Pyth sends it)

fn uint(b: ByteArray, at: Int, n: Int) -> Int {
  expect bytearray.length(b) >= at + n
  bytearray.slice(b, at, at + n - 1) |> bytearray.to_int_little_endian
}

fn i64(b: ByteArray, at: Int) -> Int {
  let x = uint(b, at, 8)
  if x >= 9_223_372_036_854_775_808 {
    x - 18_446_744_073_709_551_616
  } else {
    x
  }
}

fn i16(b: ByteArray, at: Int) -> Int {
  let x = uint(b, at, 2)
  if x >= 32_768 {
    x - 65_536
  } else {
    x
  }
}

fn nonzero(x: Int) -> Option<Int> {
  if x == 0 {
    None
  } else {
    Some(x)
  }
}

/// The signed payload of one message: magic (4), signature (64), key (32),
/// payload length (2), payload.
pub fn payload(message: ByteArray) -> ByteArray {
  expect bytearray.take(message, 4) == message_magic
  let size = uint(message, 100, 2)
  expect bytearray.length(message) == 102 + size
  bytearray.drop(message, 102)
}

/// A payload: magic (4), timestamp in microseconds (8), channel (1), feed
/// count (1), feeds.
pub fn parse_update(p: ByteArray) -> Update {
  expect bytearray.take(p, 4) == update_magic
  let timestamp_us = uint(p, 4, 8)
  let count = uint(p, 13, 1)
  let (feeds, end) = parse_feeds(p, 14, count, [])
  expect end == bytearray.length(p)
  Update { timestamp_us, feeds }
}

fn parse_feeds(
  p: ByteArray,
  at: Int,
  left: Int,
  acc: List<Feed>,
) -> (List<Feed>, Int) {
  if left == 0 {
    (list.reverse(acc), at)
  } else {
    let empty = Feed {
      feed_id: uint(p, at, 4),
      price: None,
      exponent: None,
      confidence: None,
      updated_us: None,
    }
    let (feed, next) = parse_properties(p, at + 5, uint(p, at + 4, 1), empty)
    parse_feeds(p, next, left - 1, [feed, ..acc])
  }
}

/// Each property is an id byte and a value whose size depends on the id.
fn parse_properties(p: ByteArray, at: Int, left: Int, f: Feed) -> (Feed, Int) {
  if left == 0 {
    (f, at)
  } else {
    let id = uint(p, at, 1)
    let v = at + 1
    if id == 0 {
      parse_properties(
        p,
        v + 8,
        left - 1,
        Feed { ..f, price: nonzero(i64(p, v)) },
      )
    } else if id == 4 {
      parse_properties(
        p,
        v + 2,
        left - 1,
        Feed { ..f, exponent: Some(i16(p, v)) },
      )
    } else if id == 5 {
      parse_properties(
        p,
        v + 8,
        left - 1,
        Feed { ..f, confidence: nonzero(i64(p, v)) },
      )
    } else if id == 1 || id == 2 || id == 10 || id == 11 {
      // best bid, best ask, EMA price, EMA confidence: i64, unused
      parse_properties(p, v + 8, left - 1, f)
    } else if id == 3 || id == 9 {
      // publisher count, market session: u16, unused
      parse_properties(p, v + 2, left - 1, f)
    } else if id == 12 {
      // feed update time: a presence byte, then 8 bytes if present
      if uint(p, v, 1) == 0 {
        parse_properties(p, v + 1, left - 1, f)
      } else {
        parse_properties(
          p,
          v + 9,
          left - 1,
          Feed { ..f, updated_us: Some(uint(p, v + 1, 8)) },
        )
      }
    } else if id == 6 || id == 7 || id == 8 {
      // funding rate, funding time, funding interval: a presence byte, then
      // 8 bytes if present; unused
      if uint(p, v, 1) == 0 {
        parse_properties(p, v + 1, left - 1, f)
      } else {
        parse_properties(p, v + 9, left - 1, f)
      }
    } else {
      fail @"unknown Pyth feed property"
    }
  }
}

/// The one update that carries this feed, and the feed. Fails if none or
/// more than one does, so a transaction cannot offer several prices and let
/// the reader pick.
pub fn the_update(us: List<Update>, id: Int) -> (Update, Feed) {
  expect [found] = list.filter_map(
    us,
    fn(u) {
      when list.find(u.feeds, fn(f) { f.feed_id == id }) is {
        Some(f) -> Some((u, f))
        None -> None
      }
    },
  )
  found
}

/// The feed with this id in the first update that has it.
pub fn feed(us: List<Update>, id: Int) -> Option<(Update, Feed)> {
  list.find_map(
    us,
    fn(u) {
      when list.find(u.feeds, fn(f) { f.feed_id == id }) is {
        Some(f) -> Some((u, f))
        None -> None
      }
    },
  )
}

// ---------------------------------------------------------------------------
// Tests: the update in pyth-lazer-cardano's own test (feeds 1, 2 and 112,
// March 4, 2026), parsed to the values its test expects.

const pyth_test_update =
  #"b9011a82db446efb9cf488be308398477ab37d650aeb3e06ad7e2424c31a97b4e318026486f544c2bbe17f85a3a158a4c8b628fa078066d7880b6bfbff8278139bf8e40380efc1f480c5615af3fb673d42287e993da9fbc3506b6e41dfa32950820c2e6cfe0075d3c79340699bb22e4c06000303010000000b00529a23605206000001b10d6c5e520600000280ba0b635206000004f8ff0600070008000900000a0008aa99440600000b20e4d495440600000c0140699bb22e4c0600020000000b00644c6fde2e0000000188a660de2e000000028a17ddde2e00000004f8ff0600070008000900000ae01c1a742e0000000b8898ec732e0000000c0140699bb22e4c0600700000000b00593e2c755106000001000000000000000002000000000000000004f4ff0601d809000000000000070129229ab22e4c0600080100209db4060000000900000a00000000000000000b00000000000000000c0140699bb22e4c0600"

test parses_pyths_own_test_update() {
  let u = parse_update(payload(pyth_test_update))
  expect u.timestamp_us == 1_772_613_309_000_000
  expect [f1, f2, f112] = u.feeds
  and {
    f1.feed_id == 1,
    f1.price == Some(6_950_870_030_930),
    f1.exponent == Some(-8),
    f1.confidence == None,
    f2.feed_id == 2,
    f2.price == Some(201_300_331_620),
    f2.exponent == Some(-8),
    f112.feed_id == 112,
    f112.price == Some(6_946_927_951_449),
    f112.exponent == Some(-12),
  }
}

test finds_a_feed_by_id() {
  let us = [parse_update(payload(pyth_test_update))]
  expect Some((_, f)) = feed(us, 2)
  expect None = feed(us, 16)
  f.price == Some(201_300_331_620)
}

test reads_each_feeds_own_update_time() {
  let u = parse_update(payload(pyth_test_update))
  expect [f1, ..] = u.feeds
  f1.updated_us == Some(1_772_613_309_000_000)
}

test one_update_per_feed() {
  let u = parse_update(payload(pyth_test_update))
  let (_, f) = the_update([u], 2)
  f.feed_id == 2
}

test two_updates_with_the_same_feed_are_refused() fail {
  let u = parse_update(payload(pyth_test_update))
  let (_, f) = the_update([u, u], 2)
  f.feed_id == 2
}

test refuses_a_truncated_message() fail {
  payload(bytearray.take(pyth_test_update, 200)) == #""
}

test refuses_another_magic() fail {
  payload(bytearray.concat(#"00000000", bytearray.drop(pyth_test_update, 4))) == #""
}
