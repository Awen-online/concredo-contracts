//// State of a lending pool held in shards, and its book.
////
//// Each shard is one UTxO at the pool address holding one pool token, some
//// stablecoin (cash), and a `Shard` datum recording how much loan debt is
//// attributed to it. Every loan action adds the change in the position's
//// recorded debt to the shard it touches, so across all shards
////   sum(debt) = the debt recorded in all positions
//// (a single shard's figure can go negative when a loan taken from one shard
//// is repaid to another; only the sum has meaning).
////
//// Each shard also records what it owes outside the lenders: `drep_due`
//// (the DReps' share of interest, owed to the DRep pot) and `reserve` (the
//// treasury's share, kept as the reserve). What lenders own is
////   sum(cash) + sum(debt) - sum(drep_due) - sum(reserve).
//// Interest is counted when a loan is touched (borrow, repay, liquidation,
//// accrue), and bad debt is written off when an under-water position closes,
//// against the shard's reserve first (docs/interest-and-reserve.md).
////
//// Interest not yet counted is tracked too, so a lender cannot buy shares
//// just before it is counted and take part of it. Each shard records `slope`
//// and `intercept` such that, summed over all shards,
////   sum(slope) * now + sum(intercept) = sum over loans of debt * rate * (now - since)
//// (interest accrued since each loan's last touch, scaled by 10,000 * year_ms).
//// A touch at `now` moving a loan from (debt, rate, since) to (debt', rate',
//// now) adds `debt' * rate' - debt * rate` to the slope and
//// `debt * rate * since - debt' * rate' * now` to the intercept of the shard it
//// uses (`reweigh`). Lenders' value includes their share of it (`total_at`).
////
//// The `Book` is one UTxO holding the book token: the total lender shares
//// outstanding, the number of shards, and the current yearly rate, computed
//// from every shard's figures at each book action. Loans read the book (as a
//// reference input) for the rate; only lender actions and Sync spend it, so
//// loans keep running on shards in parallel.

use aiken/collection/list
use cardano/address.{Address, Script}
use cardano/assets
use cardano/transaction.{InlineDatum, Input, Output, OutputReference}
use concredo/asset.{Asset}

pub type Shard {
  debt: Int,
  drep_due: Int,
  reserve: Int,
  /// Sum of debt * rate (basis points) of the loans whose last touch used this shard, less those moved off here.
  slope: Int,
  /// With `slope`, the interest not yet counted: slope * now + intercept.
  intercept: Int,
}

pub type Book {
  shares: Int,
  shards: Int,
  /// The yearly rate new and touched loans take, in basis points.
  rate: Int,
  /// POSIX ms when `rate` was last set: loans refuse a book older than the
  /// lending config's `rate_max_age`, and each update may move `rate` by at
  /// most the book's `max_move` per hour since then (review M1).
  rate_at: Int,
}

/// The rate a book update records: `target` (what the shards support), but
/// moved from `old` by at most `max_move` basis points per hour of `elapsed`
/// ms, so a deposit, borrow and redeem in quick succession barely moves it.
pub fn step_rate(old: Int, target: Int, elapsed: Int, max_move: Int) -> Int {
  let room = max_move * elapsed / 3_600_000
  if target > old + room {
    old + room
  } else if target < old - room {
    old - room
  } else {
    target
  }
}

/// The interest curve, in basis points: `base` when idle, rising by `slope1`
/// up to `kink` utilization, then by `slope2` more up to full use.
pub type RateCurve {
  base: Int,
  slope1: Int,
  kink: Int,
  slope2: Int,
}

/// A fresh shard: no debt, nothing owed, no reserve.
pub const empty_shard =
  Shard { debt: 0, drep_due: 0, reserve: 0, slope: 0, intercept: 0 }

/// A year in milliseconds, as interest counts it.
pub const year_ms = 31_536_000_000

/// A shard's accrual figures after one loan moves from (`debt`, `rate`,
/// `since`) to (`next_debt`, `next_rate`, `now`); a closed loan has next debt 0.
pub fn reweigh(
  s: Shard,
  debt: Int,
  rate: Int,
  since: Int,
  next_debt: Int,
  next_rate: Int,
  now: Int,
) -> Shard {
  Shard {
    ..s,
    slope: s.slope + next_debt * next_rate - debt * rate,
    intercept: s.intercept + debt * rate * since - next_debt * next_rate * now,
  }
}

/// Interest accrued on every loan since its last touch, at `now`, scaled by
/// 10,000 * year_ms (meaningful only over all shards).
pub fn pending_scaled(shards: List<Output>, now: Int) -> Int {
  list.foldl(
    shards,
    0,
    fn(o, acc) {
      let s = shard_of(o)
      acc + s.slope * now + s.intercept
    },
  )
}

fn shard_of(o: Output) -> Shard {
  expect InlineDatum(raw) = o.datum
  expect s: Shard = raw
  s
}

/// What a shard is worth to lenders: its stablecoin plus the debt attributed
/// to it, less what it owes the DRep pot and holds as reserve.
pub fn shard_value(stable: Asset, o: Output) -> Int {
  let s = shard_of(o)
  asset.quantity(o.value, stable) + s.debt - s.drep_due - s.reserve
}

/// The yearly rate, in basis points, for `debt` against `debt + cash`.
pub fn rate_for(c: RateCurve, debt: Int, cash: Int) -> Int {
  let whole = debt + cash
  let u = if debt <= 0 || whole <= 0 {
    0
  } else if debt >= whole {
    10_000
  } else {
    debt * 10_000 / whole
  }
  if u <= c.kink {
    c.base + c.slope1 * u / c.kink
  } else {
    c.base + c.slope1 + c.slope2 * ( u - c.kink ) / ( 10_000 - c.kink )
  }
}

/// The rate over a set of shards.
pub fn rate_over(c: RateCurve, stable: Asset, shards: List<Output>) -> Int {
  let debt = list.foldl(shards, 0, fn(o, acc) { acc + shard_of(o).debt })
  let cash = list.foldl(
    shards,
    0,
    fn(o, acc) { acc + asset.quantity(o.value, stable) },
  )
  rate_for(c, debt, cash)
}

pub fn is_shard(pool: ByteArray, pool_token: Asset, o: Output) -> Bool {
  and {
    o.address.payment_credential == Script(pool),
    asset.quantity(o.value, pool_token) == 1,
  }
}

/// The total recorded value over a set of shard inputs.
pub fn total(stable: Asset, shards: List<Input>) -> Int {
  list.foldl(shards, 0, fn(i, acc) { acc + shard_value(stable, i.output) })
}

/// The value to lenders over all shards at `now`: the recorded value plus
/// lenders' share (`lender_bps`) of interest not yet counted, rounded down.
pub fn total_at(
  stable: Asset,
  shards: List<Input>,
  now: Int,
  lender_bps: Int,
) -> Int {
  let p = pending_scaled(list.map(shards, fn(i) { i.output }), now)
  total(stable, shards) + if p > 0 {
    p * lender_bps / ( 10_000 * 10_000 * year_ms )
  } else {
    0
  }
}

/// The pool address (no stake part).
pub fn pool_address(pool: ByteArray) -> Address {
  Address { payment_credential: Script(pool), stake_credential: None }
}

// ---------------------------------------------------------------------------
// Tests: the curve at the test values (2% idle, 10% at 80%, 70% when full)

const curve = RateCurve { base: 200, slope1: 800, kink: 8_000, slope2: 6_000 }

test idle_pool_pays_the_base_rate() {
  rate_for(curve, 0, 1_000) == 200
}

test half_used_pool_is_on_the_first_slope() {
  // 50% use: 2% + 8% * 50/80 = 7%
  rate_for(curve, 500, 500) == 700
}

test the_kink_pays_base_plus_slope1() {
  rate_for(curve, 800, 200) == 1_000
}

test above_the_kink_rises_steeply() {
  // 90% use: 10% + 60% * 10/20 = 40%
  rate_for(curve, 900, 100) == 4_000
}

test a_fully_used_pool_pays_the_top_rate() {
  rate_for(curve, 1_000, 0) == 7_000
}

test negative_or_empty_figures_count_as_idle() {
  and {
    rate_for(curve, -5, 100) == 200,
    rate_for(curve, 0, 0) == 200,
  }
}

// ---------------------------------------------------------------------------
// Tests: interest not yet counted

fn as_shard(s: Shard) -> Output {
  let d: Data = s
  Output {
    address: pool_address(#"0909"),
    value: assets.from_lovelace(2_000_000),
    datum: InlineDatum(d),
    reference_script: None,
  }
}

test a_new_loan_accrues_from_its_touch() {
  // 1,000 at 10% from t = 1,000: at t = 5,000 it has accrued 1,000 * 1,000 * 4,000.
  let s = reweigh(empty_shard, 0, 0, 0, 1_000, 1_000, 1_000)
  pending_scaled([as_shard(s)], 5_000) == 1_000 * 1_000 * 4_000
}

test a_touch_on_another_shard_moves_the_weight() {
  // Opened on A at t = 1,000; touched on B at t = 3,000 with debt 1,100 at 20%.
  let a = reweigh(empty_shard, 0, 0, 0, 1_000, 1_000, 1_000)
  let b = reweigh(empty_shard, 1_000, 1_000, 1_000, 1_100, 2_000, 3_000)
  // At t = 7,000 only the new figures accrue, from t = 3,000.
  pending_scaled([as_shard(a), as_shard(b)], 7_000) == 1_100 * 2_000 * 4_000
}

test a_closed_loan_leaves_nothing_pending() {
  let a = reweigh(empty_shard, 0, 0, 0, 1_000, 1_000, 1_000)
  let b = reweigh(empty_shard, 1_000, 1_000, 1_000, 0, 1_000, 9_000)
  pending_scaled([as_shard(a), as_shard(b)], 20_000) == 0
}

test lenders_value_counts_their_share_of_pending_interest() {
  // 1,000,000 at 10% for a whole year: 100,000 of interest, 75% to lenders.
  let s = reweigh(empty_shard, 0, 0, 0, 1_000_000, 1_000, 0)
  let i = Input {
    output_reference: OutputReference { transaction_id: #"00", output_index: 0 },
    output: as_shard(Shard { ..s, debt: 1_000_000 }),
  }
  total_at(Asset { policy: #"aa", name: "tUSD" }, [i], year_ms, 7_500) == 1_000_000 + 75_000
}

test pending_interest_never_counts_below_zero() {
  // Rounding can leave the sum a little below zero; it then counts as none.
  let s = Shard { ..empty_shard, intercept: -5 }
  let i = Input {
    output_reference: OutputReference { transaction_id: #"00", output_index: 0 },
    output: as_shard(s),
  }
  total_at(Asset { policy: #"aa", name: "tUSD" }, [i], 0, 7_500) == 0
}

test step_rate_holds_within_the_room() {
  and {
    step_rate(200, 435, 3_600_000, 100) == 300,
    step_rate(500, 200, 1_800_000, 100) == 450,
    step_rate(200, 230, 3_600_000, 100) == 230,
    step_rate(200, 900, 0, 100) == 200,
  }
}
