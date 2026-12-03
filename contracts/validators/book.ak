//// The pool's book and lender shares.
////
//// One UTxO at this script holds the book token and a `Book` datum (total
//// shares, number of shards). This script is also the minting policy of the
//// lender share token ("SHARE"). Lenders deposit stablecoin into one shard for
//// shares, or burn shares to take stablecoin out of one shard, at the price
////   pool value / shares, where pool value = sum over shards of (cash + debt)
//// (concredo/pool_state). Every action reads every shard: the one it changes
//// is spent and all others are reference inputs, and their number must match
//// the book. Rounding always favors the pool.
////
//// Pool value includes lenders' share of interest accrued on loans but not
//// yet counted (concredo/pool_state.total_at), at the end of the validity
//// range for a deposit and at its start for a redemption, so a lender cannot
//// buy in just before interest is counted and take part of it.
////
//// The book also records the pool's current yearly rate. Every book action
//// recomputes it from all the shards' figures as the transaction leaves them
//// (concredo/pool_state.rate_over) and writes it to the continuing book, so
//// loans can read it as a reference input without reading the shards.
////
//// Actions on the book:
////   Deposit  : one shard gains `d` stablecoin; mint d * shares / value
////              (or d when there are no shares yet).
////   Redeem   : burn `s` shares; one shard pays at most s * value / shares.
////   AddShard : a new shard (one more pool token, nothing recorded) with `c`
////              stablecoin; mint shares for `c` as in Deposit; the book counts
////              one more.
////   Sync     : by anyone: every shard is read, none is spent, no shares move;
////              only the rate is brought up to date.
//// The book is opened, with its first shards and first shares, by the minting
//// handler (Open): nothing at the book or the pool may be spent, so the book
//// and every shard are new. Pool and book tokens come from their policy's
//// holder, and once in a shard or the book they never leave.
////
//// Pool and book tokens come from pool_tokens.ak: one book token ever, and
//// pool tokens only when this book opens or is spent. This script decides how
//// many: none for Deposit or Redeem, exactly one for AddShard (the new shard
//// holds it), one per first shard at the opening. A shard read is never also
//// the shard spent, and the book's value never changes.

use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{ScriptHash}
use aiken/interval.{Finite}
use cardano/address.{Script}
use cardano/assets.{PolicyId}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction,
}
use concredo/asset.{Asset}
use concredo/pool_state.{Book, RateCurve}

pub const share_name = "SHARE"

pub type BookAction {
  Deposit
  Redeem
  AddShard
  Sync
}

pub type MintAction {
  Open
  Trade
}

/// Bounds that keep the book usable and its share price honest (review,
/// November 28, 2026: docs/review-2026-11-28.md, H1 and M2).
pub type BookLimits {
  /// Most shards the book may hold. Every lender action reads every shard,
  /// so an unbounded count could grow past what a transaction can carry and
  /// freeze redemptions.
  max_shards: Int,
  /// Fewest shares that may ever be outstanding once the book is open: the
  /// opening must mint at least this many, and no Redeem may go below it. A
  /// floor that never leaves makes inflating the share price against the next
  /// depositor cost about as much as the floor's worth times the gain.
  share_floor: Int,
  /// Least stablecoin a new shard (AddShard) must bring.
  min_shard: Int,
  /// Most the recorded rate may move per hour, in basis points (review M1).
  max_move: Int,
}

validator book(
  pool: ScriptHash,
  stable: Asset,
  pool_token: Asset,
  book_token: Asset,
  curve: RateCurve,
  /// Lenders' share of interest in basis points (10,000 less the DRep and
  /// reserve shares), for valuing interest not yet counted.
  lender_bps: Int,
  limits: BookLimits,
) {
  spend(
    datum: Option<Book>,
    action: BookAction,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    expect Some(b) = datum
    expect Some(own) = transaction.find_input(self.inputs, own_ref)
    expect Script(me) = own.output.address.payment_credential
    let shard = pool_state.is_shard(pool, pool_token, _)
    let spent = list.filter(self.inputs, fn(i) { shard(i.output) })
    let read = list.filter(self.reference_inputs, fn(i) { shard(i.output) })
    let minted = assets.quantity_of(self.mint, me, share_name)
    let shard_outs = list.filter(self.outputs, shard)
    // The rate from every shard's figures as this transaction leaves them.
    let rate = pool_state.rate_over(
      curve,
      stable,
      list.concat(list.map(read, fn(i) { i.output }), shard_outs),
    )
    // Pool value at a time: recorded figures plus lenders' share of interest
    // not yet counted.
    let value_at = fn(now: Int) {
      pool_state.total_at(stable, list.concat(spent, read), now, lender_bps)
    }
    let starts = fn() {
      expect Finite(t) = self.validity_range.lower_bound.bound_type
      t
    }
    let ends = fn() {
      expect Finite(t) = self.validity_range.upper_bound.bound_type
      t
    }
    // The book continues at the same address with the token and new figures.
    expect [book_out] = list.filter(
      self.outputs,
      fn(o) { asset.quantity(o.value, book_token) == 1 },
    )
    // The rate this transaction records: toward what the shards support, by
    // at most `max_move` an hour since the book's rate was last set.
    let stored = fn() {
      pool_state.step_rate(b.rate, rate, starts() - b.rate_at, limits.max_move)
    }
    let book_continues = fn(next: Book) {
      let d: Data = next
      and {
        starts() >= b.rate_at,
        book_out.address == own.output.address,
        book_out.datum == InlineDatum(d),
        book_out.reference_script == None,
        book_out.value == own.output.value,
      }
    }
    // Shares for `amount` stablecoin at `value`, rounded down.
    let shares_for = fn(amount: Int, value: Int) {
      if b.shares == 0 {
        amount
      } else {
        amount * b.shares / value
      }
    }
    when action is {
      Deposit | Redeem -> {
        expect [s_in] = spent
        expect [s_out] = shard_outs
        let delta = asset.quantity(s_out.value, stable) - asset.quantity(
          s_in.output.value,
          stable,
        )
        and {
          list.length(spent) + list.length(read) == b.shards,
          // Every shard counted once: the one spent is not also read.
          list.all(read, fn(r) { r.output_reference != s_in.output_reference }),
          asset.quantity(self.mint, pool_token) == 0,
          s_out.address == s_in.output.address,
          s_out.datum == s_in.output.datum,
          s_out.reference_script == s_in.output.reference_script,
          s_out.value == asset.shifted(s_in.output.value, stable, delta),
          book_continues(
            Book {
              ..b,
              shares: b.shares + minted,
              rate: stored(),
              rate_at: starts(),
            },
          ),
          when action is {
            Deposit -> {
              // Valued at the end of the window: the most a depositor pays.
              let value = value_at(ends())
              and {
                delta > 0,
                b.shares == 0 || value > 0,
                minted > 0,
                minted == shares_for(delta, value),
              }
            }
            _ -> and {
                minted < 0,
                delta < 0,
                b.shares > 0,
                b.shares + minted >= limits.share_floor,
                // Paid at most the shares' worth at the start of the window,
                // rounded down.
                -delta * b.shares <= -minted * value_at(starts()),
              }
          },
        }
      }
      AddShard -> {
        expect [] = spent
        expect [new] = shard_outs
        let c = asset.quantity(new.value, stable)
        let d0: Data = pool_state.empty_shard
        let value = value_at(ends())
        and {
          list.length(read) == b.shards,
          b.shards < limits.max_shards,
          asset.quantity(self.mint, pool_token) == 1,
          new.address == pool_state.pool_address(pool),
          new.datum == InlineDatum(d0),
          c >= limits.min_shard,
          minted > 0,
          b.shares == 0 || value > 0,
          minted == shares_for(c, value),
          book_continues(
            Book {
              shares: b.shares + minted,
              shards: b.shards + 1,
              rate: stored(),
              rate_at: starts(),
            },
          ),
        }
      }
      Sync -> and {
          spent == [],
          list.length(read) == b.shards,
          // Every shard read once.
          list.length(list.unique(list.map(read, fn(r) { r.output_reference }))) == b.shards,
          minted == 0,
          asset.quantity(self.mint, pool_token) == 0,
          book_continues(Book { ..b, rate: stored(), rate_at: starts() }),
        }
    }
  }

  mint(action: MintAction, me: PolicyId, self: Transaction) {
    when action is {
      // Every share mint or burn rides on a spend of the book, whose spend
      // handler checks the amounts; no other name is ever minted.
      Trade -> and {
          list.any(
            self.inputs,
            fn(i) { i.output.address.payment_credential == Script(me) },
          ),
          dict.keys(assets.tokens(self.mint, me)) == [share_name],
        }
      // Opening: no book and no shard is spent, the book lands at this script
      // with the first shards' total as shares, and every shard starts at 0.
      Open -> {
        let shard_outs = list.filter(
          self.outputs,
          pool_state.is_shard(pool, pool_token, _),
        )
        let cash = list.foldl(
          shard_outs,
          0,
          fn(o, acc) { acc + asset.quantity(o.value, stable) },
        )
        let d0: Data = pool_state.empty_shard
        let minted = dict.to_pairs(assets.tokens(self.mint, me))
        expect [book_out] = list.filter(
          self.outputs,
          fn(o) { asset.quantity(o.value, book_token) == 1 },
        )
        expect Finite(opened_at) = self.validity_range.lower_bound.bound_type
        let first: Data = Book {
          shares: cash,
          shards: list.length(shard_outs),
          rate: curve.base,
          rate_at: opened_at,
        }
        and {
          !list.any(
            self.inputs,
            fn(i) {
              or {
                i.output.address.payment_credential == Script(me),
                pool_state.is_shard(pool, pool_token, i.output),
              }
            },
          ),
          book_out.address.payment_credential == Script(me),
          book_out.datum == InlineDatum(first),
          cash >= limits.share_floor,
          list.length(shard_outs) <= limits.max_shards,
          // Every pool token minted lands in a first shard.
          asset.quantity(self.mint, pool_token) == list.length(shard_outs),
          list.all(
            shard_outs,
            fn(o) {
              and {
                o.address == pool_state.pool_address(pool),
                o.datum == InlineDatum(d0),
              }
            },
          ),
          minted == [Pair(share_name, cash)],
        }
      }
    }
  }

  else(_) {
    fail
  }
}

// ---------------------------------------------------------------------------
// Tests. Two shards: A holds 100 tUSD and records 50 of debt, B holds 30 and
// records -10 (loans taken from A were partly repaid to B). Pool value is
// 100 + 50 + 30 - 10 = 170 for 100 shares, so one share is worth 1.70.

const pool_h = #"0909"

const me_h = #"b00c"

const usd = Asset { policy: #"aa", name: "tUSD" }

const ptok = Asset { policy: #"bb", name: "POOL" }

const btok = Asset { policy: #"bb", name: "BOOK" }

fn shard(cash: Int, debt: Int) -> Output {
  let d: Data = pool_state.Shard { ..pool_state.empty_shard, debt }
  Output {
    address: pool_state.pool_address(pool_h),
    value: assets.from_lovelace(2_000_000)
      |> assets.add(ptok.policy, ptok.name, 1)
      |> assets.add(usd.policy, usd.name, cash),
    datum: InlineDatum(d),
    reference_script: None,
  }
}

fn book_out(b: Book) -> Output {
  let d: Data = b
  Output {
    address: address.from_script(me_h),
    value: assets.from_lovelace(2_000_000)
      |> assets.add(btok.policy, btok.name, 1),
    datum: InlineDatum(d),
    reference_script: None,
  }
}

/// The test curve: 2% idle, 10% at 80% use, 70% when full.
const tcurve =
  pool_state.RateCurve { base: 200, slope1: 800, kink: 8_000, slope2: 6_000 }

/// A book with the rate the fixture shards give (A: 100 cash, 50 debt; B: 30
/// cash, -10 debt: 40 of debt against 170, 23.52% use, so 2% + 8% * 2352/8000).
fn bk(shares: Int, shards: Int) -> Book {
  Book { shares, shards, rate: 435, rate_at: 0 }
}

/// A book just opened: nothing is lent, so the base rate.
/// A book with a given rate (after an action that changes the shards' figures).
fn rated(shares: Int, shards: Int, rate: Int) -> Book {
  Book { shares, shards, rate, rate_at: t0 }
}

fn opened(shares: Int, shards: Int) -> Book {
  Book { shares, shards, rate: 200, rate_at: t0 }
}

const book_ref = OutputReference { transaction_id: #"bb", output_index: 0 }

fn at(o: Output, i: Int) -> Input {
  Input {
    output_reference: OutputReference { transaction_id: #"a0", output_index: i },
    output: o,
  }
}

fn book_tx(
  spent: List<Output>,
  read: List<Output>,
  outputs: List<Output>,
  minted: Int,
) -> Transaction {
  Transaction {
    ..transaction.placeholder,
    inputs: [
      Input { output_reference: book_ref, output: book_out(bk(100, 2)) },
      ..list.indexed_map(spent, fn(i, o) { at(o, i) })
    ],
    reference_inputs: list.indexed_map(read, fn(i, o) { at(o, 10 + i) }),
    outputs,
    mint: assets.from_asset(me_h, share_name, minted),
    validity_range: window,
  }
}

/// Lenders' share of interest in these tests (the settled 75%).
const lend_bps = 7_500

/// Test bounds, small to fit the test figures.
const tlimits =
  BookLimits { max_shards: 3, share_floor: 10, min_shard: 5, max_move: 300 }

/// A validity window for lender actions in these tests.
const window = interval.between(1_800_000_000_000, 1_800_000_600_000)

/// The window's start: when a book action in these tests sets its rate.
const t0 = 1_800_000_000_000

fn act(a: BookAction, self: Transaction) -> Bool {
  book.spend(
    pool_h,
    usd,
    ptok,
    btok,
    tcurve,
    lend_bps,
    tlimits,
    Some(bk(100, 2)),
    a,
    book_ref,
    self,
  )
}

test deposit_mints_at_the_share_price() {
  // 34 tUSD buys 34 * 100 / 170 = 20 shares.
  act(
    Deposit,
    book_tx(
      [shard(100, 50)],
      [shard(30, -10)],
      [shard(134, 50), book_out(rated(120, 2, 396))],
      20,
    ),
  )
}

test deposit_minting_too_many_is_refused() fail {
  act(
    Deposit,
    book_tx(
      [shard(100, 50)],
      [shard(30, -10)],
      [shard(134, 50), book_out(rated(121, 2, 396))],
      21,
    ),
  )
}

test deposit_without_reading_every_shard_is_refused() fail {
  // Without B the pool looks worth 150, so 34 would buy 22 shares.
  act(
    Deposit,
    book_tx([shard(100, 50)], [], [shard(134, 50), book_out(bk(122, 2))], 22),
  )
}

test deposit_cannot_change_the_shard_debt() fail {
  act(
    Deposit,
    book_tx(
      [shard(100, 50)],
      [shard(30, -10)],
      [shard(134, 0), book_out(bk(120, 2))],
      20,
    ),
  )
}

test redeem_pays_the_share_value() {
  // 20 shares are worth 20 * 170 / 100 = 34.
  act(
    Redeem,
    book_tx(
      [shard(100, 50)],
      [shard(30, -10)],
      [shard(66, 50), book_out(rated(80, 2, 494))],
      -20,
    ),
  )
}

test redeem_paying_more_is_refused() fail {
  act(
    Redeem,
    book_tx(
      [shard(100, 50)],
      [shard(30, -10)],
      [shard(65, 50), book_out(rated(80, 2, 496))],
      -20,
    ),
  )
}

test redeem_without_burning_is_refused() fail {
  act(
    Redeem,
    book_tx(
      [shard(100, 50)],
      [shard(30, -10)],
      [shard(66, 50), book_out(bk(100, 2))],
      0,
    ),
  )
}

test add_a_shard() {
  // A new shard with 17 tUSD buys 17 * 100 / 170 = 10 shares.
  let self = Transaction {
    ..book_tx(
      [],
      [shard(100, 50), shard(30, -10)],
      [shard(17, 0), book_out(rated(110, 3, 413))],
      10,
    ),
    mint: assets.from_asset(me_h, share_name, 10)
      |> assets.add(ptok.policy, ptok.name, 1),
  }
  act(AddShard, self)
}

test add_a_shard_with_debt_is_refused() fail {
  let self = Transaction {
    ..book_tx(
      [],
      [shard(100, 50), shard(30, -10)],
      [shard(17, 5), book_out(bk(110, 3))],
      10,
    ),
    mint: assets.from_asset(me_h, share_name, 10)
      |> assets.add(ptok.policy, ptok.name, 1),
  }
  act(AddShard, self)
}

fn open_tx(minted_shares: Int, book: Book) -> Transaction {
  Transaction {
    ..transaction.placeholder,
    outputs: [shard(60, 0), shard(40, 0), book_out(book)],
    mint: assets.from_asset(me_h, share_name, minted_shares)
      |> assets.add(btok.policy, btok.name, 1)
      |> assets.add(ptok.policy, ptok.name, 2),
    validity_range: window,
  }
}

test open_the_book() {
  book.mint(
    pool_h,
    usd,
    ptok,
    btok,
    tcurve,
    lend_bps,
    tlimits,
    Open,
    me_h,
    open_tx(100, opened(100, 2)),
  )
}

test open_with_extra_shares_is_refused() fail {
  book.mint(
    pool_h,
    usd,
    ptok,
    btok,
    tcurve,
    lend_bps,
    tlimits,
    Open,
    me_h,
    open_tx(150, opened(150, 2)),
  )
}

test open_with_a_miscounted_book_is_refused() fail {
  book.mint(
    pool_h,
    usd,
    ptok,
    btok,
    tcurve,
    lend_bps,
    tlimits,
    Open,
    me_h,
    open_tx(100, opened(100, 3)),
  )
}

test shares_cannot_be_minted_without_the_book() fail {
  book.mint(
    pool_h,
    usd,
    ptok,
    btok,
    tcurve,
    lend_bps,
    tlimits,
    Trade,
    me_h,
    transaction.placeholder,
  )
}

test open_while_spending_a_shard_is_refused() fail {
  // Reusing an existing shard's pool token for a new book is refused.
  let self = Transaction {
    ..open_tx(100, opened(100, 2)),
    inputs: [at(shard(60, 0), 0)],
  }
  book.mint(
    pool_h,
    usd,
    ptok,
    btok,
    tcurve,
    lend_bps,
    tlimits,
    Open,
    me_h,
    self,
  )
}

// Audit fixes, November 20, 2026

test deposit_reading_the_spent_shard_again_is_refused() fail {
  // The spent shard A also appears as a read shard (same output reference),
  // standing in for B in the count.
  let self = book_tx(
    [shard(100, 50)],
    [],
    [shard(134, 50), book_out(rated(120, 2, 396))],
    20,
  )
  let a = at(shard(100, 50), 0)
  act(Deposit, Transaction { ..self, reference_inputs: [a] })
}

test deposit_taking_ada_from_the_book_is_refused() fail {
  let out = book_out(rated(120, 2, 396))
  act(
    Deposit,
    book_tx(
      [shard(100, 50)],
      [shard(30, -10)],
      [
        shard(134, 50),
        Output { ..out, value: assets.add(out.value, "", "", -1_000_000) },
      ],
      20,
    ),
  )
}

test deposit_minting_a_pool_token_is_refused() fail {
  let self = book_tx(
    [shard(100, 50)],
    [shard(30, -10)],
    [shard(134, 50), book_out(rated(120, 2, 396))],
    20,
  )
  act(
    Deposit,
    Transaction {
      ..self,
      mint: assets.add(self.mint, ptok.policy, ptok.name, 1),
    },
  )
}

test add_a_shard_minting_two_pool_tokens_is_refused() fail {
  let self = Transaction {
    ..book_tx(
      [],
      [shard(100, 50), shard(30, -10)],
      [shard(17, 0), book_out(rated(110, 3, 413))],
      10,
    ),
    mint: assets.from_asset(me_h, share_name, 10)
      |> assets.add(ptok.policy, ptok.name, 2),
  }
  act(AddShard, self)
}

test open_minting_a_spare_pool_token_is_refused() fail {
  let self = open_tx(100, opened(100, 2))
  book.mint(
    pool_h,
    usd,
    ptok,
    btok,
    tcurve,
    lend_bps,
    tlimits,
    Open,
    me_h,
    Transaction {
      ..self,
      mint: assets.add(self.mint, ptok.policy, ptok.name, 1),
    },
  )
}

// ---------------------------------------------------------------------------
// The rate the book records

fn sync_tx(read: List<Output>, out: Book) -> Transaction {
  book_tx([], read, [book_out(out)], 0)
}

test sync_brings_the_rate_up_to_date() {
  act(Sync, sync_tx([shard(100, 50), shard(30, -10)], rated(100, 2, 435)))
}

test sync_with_a_made_up_rate_is_refused() fail {
  act(
    Sync,
    sync_tx(
      [shard(100, 50), shard(30, -10)],
      Book { shares: 100, shards: 2, rate: 200, rate_at: t0 },
    ),
  )
}

test sync_must_read_every_shard() fail {
  act(
    Sync,
    sync_tx(
      [shard(100, 50)],
      Book { shares: 100, shards: 2, rate: 600, rate_at: t0 },
    ),
  )
}

test sync_cannot_read_one_shard_twice() fail {
  let s = shard(100, 50)
  act(
    Sync,
    Transaction {
      ..book_tx(
        [],
        [],
        [book_out(Book { shares: 100, shards: 2, rate: 600, rate_at: t0 })],
        0,
      ),
      reference_inputs: [at(s, 10), at(s, 10)],
    },
  )
}

test sync_cannot_change_the_shares() fail {
  act(
    Sync,
    sync_tx(
      [shard(100, 50), shard(30, -10)],
      Book { shares: 101, shards: 2, rate: 435, rate_at: t0 },
    ),
  )
}

test a_deposit_records_the_rate_too() fail {
  // Shares right, rate left at the old figure.
  act(
    Deposit,
    book_tx(
      [shard(100, 50)],
      [shard(30, -10)],
      [
        shard(134, 50),
        book_out(Book { shares: 120, shards: 2, rate: 200, rate_at: t0 }),
      ],
      20,
    ),
  )
}

test a_busy_pool_records_a_steep_rate() {
  // 160 of debt against 200: 80% use, the kink: 2% + 8% = 10%.
  act(
    Sync,
    sync_tx(
      [shard(20, 100), shard(20, 60)],
      Book { shares: 100, shards: 2, rate: 1_000, rate_at: t0 },
    ),
  )
}

// ---------------------------------------------------------------------------
// Interest not yet counted is in the share price

/// Shard A with a loan of 50 at 10% a year since the window opens, so by the
/// window's end (600,000 ms) it has accrued 50 * 1,000 * 600,000 scaled.
fn accruing(cash: Int) -> Output {
  let s = pool_state.reweigh(
    pool_state.Shard { ..pool_state.empty_shard, debt: 50 },
    0,
    0,
    0,
    50_000_000_000,
    1_000,
    1_800_000_000_000,
  )
  let d: Data = s
  Output { ..shard(cash, 50), datum: InlineDatum(d) }
}

/// Lenders' share of what that loan accrues over the window: 50,000,000,000
/// at 10% for 600,000 ms, times 75%: 71,347 units, rounded down. The
/// recorded value is 100 + 50 + 30 - 10 = 170.
const pending_share = 71_347

fn deposit_buying(minted: Int) -> Transaction {
  book_tx(
    [accruing(100)],
    [shard(30, -10)],
    [accruing(1_000_100), book_out(rated(100 + minted, 2, 200))],
    minted,
  )
}

test deposit_pays_for_interest_not_yet_counted() {
  // 1,000,000 buys 1,000,000 * 100 / (170 + 71,347) = 1,398 shares.
  act(Deposit, deposit_buying(1_000_000 * 100 / ( 170 + pending_share )))
}

test deposit_at_the_recorded_price_is_refused_while_interest_is_pending() fail {
  // At the recorded value alone, 1,000,000 would buy 588,235 shares and take
  // most of the interest owed to existing lenders.
  act(Deposit, deposit_buying(1_000_000 * 100 / 170))
}

test the_mint_handler_refuses_any_other_name() fail {
  let self = Transaction {
    ..transaction.placeholder,
    inputs: [Input { output_reference: book_ref, output: book_out(bk(100, 2)) }],
    mint: assets.from_asset(me_h, share_name, 1)
      |> assets.add(me_h, "OTHER", 1),
  }
  book.mint(
    pool_h,
    usd,
    ptok,
    btok,
    tcurve,
    lend_bps,
    tlimits,
    Trade,
    me_h,
    self,
  )
}

test the_mint_handler_allows_shares_alongside_the_book() {
  let self = Transaction {
    ..transaction.placeholder,
    inputs: [Input { output_reference: book_ref, output: book_out(bk(100, 2)) }],
    mint: assets.from_asset(me_h, share_name, 1),
  }
  book.mint(
    pool_h,
    usd,
    ptok,
    btok,
    tcurve,
    lend_bps,
    tlimits,
    Trade,
    me_h,
    self,
  )
}

// Book limits (review, November 28, 2026: H1 and M2). Each test reuses a
// transaction an earlier test accepts and moves only the limit, so a refusal
// can come only from that limit.

fn act_with(limits: BookLimits, a: BookAction, self: Transaction) -> Bool {
  book.spend(
    pool_h,
    usd,
    ptok,
    btok,
    tcurve,
    lend_bps,
    limits,
    Some(bk(100, 2)),
    a,
    book_ref,
    self,
  )
}

fn redeem_twenty() -> Transaction {
  book_tx(
    [shard(100, 50)],
    [shard(30, -10)],
    [shard(66, 50), book_out(rated(80, 2, 494))],
    -20,
  )
}

fn add_seventeen() -> Transaction {
  Transaction {
    ..book_tx(
      [],
      [shard(100, 50), shard(30, -10)],
      [shard(17, 0), book_out(rated(110, 3, 413))],
      10,
    ),
    mint: assets.from_asset(me_h, share_name, 10)
      |> assets.add(ptok.policy, ptok.name, 1),
  }
}

test redeem_down_to_the_share_floor() {
  act_with(BookLimits { ..tlimits, share_floor: 80 }, Redeem, redeem_twenty())
}

test redeem_below_the_share_floor_is_refused() fail {
  act_with(BookLimits { ..tlimits, share_floor: 81 }, Redeem, redeem_twenty())
}

test add_a_shard_up_to_the_cap() {
  act_with(BookLimits { ..tlimits, max_shards: 3 }, AddShard, add_seventeen())
}

test add_a_shard_past_the_cap_is_refused() fail {
  act_with(BookLimits { ..tlimits, max_shards: 2 }, AddShard, add_seventeen())
}

test add_a_shard_at_the_minimum() {
  act_with(BookLimits { ..tlimits, min_shard: 17 }, AddShard, add_seventeen())
}

test add_a_shard_below_the_minimum_is_refused() fail {
  act_with(BookLimits { ..tlimits, min_shard: 18 }, AddShard, add_seventeen())
}

fn open_with(limits: BookLimits) -> Bool {
  book.mint(
    pool_h,
    usd,
    ptok,
    btok,
    tcurve,
    lend_bps,
    limits,
    Open,
    me_h,
    open_tx(100, opened(100, 2)),
  )
}

test open_at_the_share_floor() {
  open_with(BookLimits { ..tlimits, share_floor: 100 })
}

test open_below_the_share_floor_is_refused() fail {
  open_with(BookLimits { ..tlimits, share_floor: 101 })
}

test open_with_more_shards_than_the_cap_is_refused() fail {
  open_with(BookLimits { ..tlimits, max_shards: 1 })
}

// The rate moves at most max_move per hour (review M1). The fixture shards
// support 435; the book last set 200 one hour before the window.

fn sync_from_200(limit: Int, recorded: Int) -> Bool {
  book.spend(
    pool_h,
    usd,
    ptok,
    btok,
    tcurve,
    lend_bps,
    BookLimits { ..tlimits, max_move: limit },
    Some(Book { shares: 100, shards: 2, rate: 200, rate_at: t0 - 3_600_000 }),
    Sync,
    book_ref,
    sync_tx([shard(100, 50), shard(30, -10)], rated(100, 2, recorded)),
  )
}

test a_sync_moves_the_rate_at_most_the_limit_an_hour() {
  sync_from_200(100, 300)
}

test a_sync_cannot_jump_past_the_limit() fail {
  sync_from_200(100, 435)
}

test a_sync_reaches_the_target_when_the_limit_allows() {
  sync_from_200(300, 435)
}

test a_sync_cannot_stop_short_of_the_limit() fail {
  sync_from_200(100, 250)
}

test the_rate_time_cannot_go_backwards() fail {
  book.spend(
    pool_h,
    usd,
    ptok,
    btok,
    tcurve,
    lend_bps,
    tlimits,
    Some(Book { shares: 100, shards: 2, rate: 435, rate_at: t0 + 1 }),
    Sync,
    book_ref,
    sync_tx([shard(100, 50), shard(30, -10)], rated(100, 2, 435)),
  )
}
