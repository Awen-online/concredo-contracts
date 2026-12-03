//// Lending: collateral positions held at each Assembly's full address, with
//// stablecoin loans (open questions 1 and 6).
////
//// A position is a UTxO whose address is
////   payment part: this script     (who can spend it)
////   stake part:   a vault script  (where it is staked and whose DRep it votes for)
//// with an inline datum naming its owner, DRep, pool (`approved_pools`, a
//// list that must hold exactly one pool) and loan.
////
//// Actions, all signed by the owner:
////   Withdraw : take the position out. Only with no loan.
////   Adjust   : add or remove ADA; the position continues at the same full
////              address with the same datum.
////   Move     : switch vaults; the position continues at the address of the
////              genuine vault for the new DRep or pool. The loan moves with it.
////   Borrow   : draw stablecoin from the pool. The loan, with interest accrued
////              so far, must stay within the maximum loan-to-value at the
////              oracle price.
////   Repay    : return stablecoin to the pool, interest first.
////   Liquidate: by anyone, once the loan is past the liquidation threshold
////              at a fresh price: the liquidator repays part of the loan to
////              one pool shard and takes collateral worth that much plus a
////              bonus. No owner signature.
////   Accrue   : by anyone: fold the interest so far into the loan and move it
////              onto the pool's current rate. No owner signature; collateral
////              and the pool's cash do not change.
////
//// The position token: a position is a UTxO here holding exactly one token
//// of this script's own policy (name "position"). It is minted only into a
//// position that opens with no loan at the genuine vault address, every
//// action requires it, a continuing position carries it, and Withdraw or a
//// liquidation that takes everything burns it. So a datum the script reads was
//// either checked when the position opened or written by this script since:
//// a forged datum paid here by hand can never borrow, repay or be liquidated
//// against the pool. A UTxO here without the token is not a position; its
//// owner may only withdraw it.
////
//// The full-address rule: any continuing output must carry exactly the stake
//// part of the genuine vault for its datum's DRep and pools, rebuilt on chain
//// (concredo/identity). No redeemer, batch or key can point collateral at any
//// other stake credential (settled design, item 1; supplement section 2).
////
//// The collateral rule: while a loan is open, collateral can only go down if
//// the position is still within the maximum loan-to-value afterwards, checked
//// against a fresh oracle price.
////
//// Interest is simple interest at the yearly rate the position records,
//// accrued from the time it last changed and folded in at every touch
//// (Borrow, Repay, Liquidate, Accrue). At each touch the position takes the
//// pool's current rate, which the book records (read as a reference input;
//// concredo/pool_state.rate_for). "Now" is the upper bound of the
//// transaction's validity range, which the borrower cannot set earlier than
//// the slot it lands in.
////
//// The interest split: the interest folded in at a touch is shared at that
//// moment. `drep_bps` of it is recorded in the shard as owed to the DRep pot
//// (at most 15%, a ceiling written here), `treasury_bps` as reserve, and
//// lenders keep the rest. A write-off draws on the shard's reserve before
//// lenders (docs/interest-and-reserve.md).
////
//// Not yet: deposit caps, several oracle feeds. Every number in a Config is
//// a parameter: the preprod values are test values, not proposals (open
//// question 6). One position per transaction, so a single continuing output
//// can never satisfy two inputs (double satisfaction).

use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{ScriptHash, VerificationKeyHash}
use aiken/fuzz
use aiken/interval.{Finite, Interval, IntervalBound}
use cardano/address.{Address, Credential, Inline, Script, VerificationKey}
use cardano/assets.{Assets, Lovelace, PolicyId}
use cardano/certificate.{StakePoolId}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Redeemer, ScriptPurpose,
  Transaction,
}
use concredo/asset.{Asset}
use concredo/bucket
use concredo/identity.{Template}
use concredo/owner
use concredo/pool_state.{Book, Shard}
use concredo/price.{PriceFeed}

pub type Config {
  template: Template,
  /// The stablecoin lent.
  stable: Asset,
  /// The token that marks the one pool UTxO.
  pool_token: Asset,
  /// The token that marks the book, which records the current rate.
  book_token: Asset,
  /// The price adapter: a withdraw script whose zero withdrawal proves the
  /// price claim in its redeemer (concredo/price). The only price source.
  price_adapter: ScriptHash,
  /// The oldest price accepted, in milliseconds after it was posted.
  max_age: Int,
  /// Maximum loan-to-value, in basis points.
  max_ltv: Int,
  /// Share of interest owed to the DRep pot, in basis points (at most 1,500).
  drep_bps: Int,
  /// Share of interest kept as the reserve, in basis points.
  treasury_bps: Int,
  /// Loan-to-value, in basis points, above which anyone may liquidate.
  /// Must be above max_ltv, so a loan just taken is never liquidatable.
  liq_threshold: Int,
  /// Extra collateral the liquidator receives, in basis points of what it repays.
  liq_bonus: Int,
  /// Most of the loan one liquidation may repay, in basis points.
  close_factor: Int,
  /// A loan at or below this (stablecoin units) may be repaid in full at once.
  dust: Int,
  /// The oldest book rate a loan action accepts, in ms before the
  /// transaction's lower bound (review M1). Anyone may Sync the book.
  rate_max_age: Int,
}

pub type Position {
  owner: Credential,
  drep: Credential,
  approved_pools: List<StakePoolId>,
  /// Stablecoin owed at `since`, in its smallest unit.
  debt: Int,
  /// When `debt` was last set (POSIX milliseconds).
  since: Int,
  /// The yearly rate the loan pays, in basis points, taken from the book at
  /// its last touch.
  rate: Int,
}

/// Oracle datum: stablecoin units (smallest unit) per 1 ADA, and when posted.
pub type Action {
  Withdraw
  Adjust
  Move { drep: Credential, approved_pools: List<StakePoolId> }
  Borrow { amount: Int }
  Repay { amount: Int }
  Liquidate { repay: Int }
  Accrue
}

const year_ms = 31_536_000_000

/// The DRep share's ceiling: 15% of interest, whatever the Config says.
const max_drep_bps = 1_500

validator lending(cfg: Config) {
  spend(
    datum: Option<Position>,
    action: Action,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    expect Some(position) = datum
    expect Some(own_input) = transaction.find_input(self.inputs, own_ref)
    let own_payment = own_input.output.address.payment_credential
    expect Script(own_policy) = own_payment
    let before = assets.lovelace_of(own_input.output.value)
    let held = assets.quantity_of(
      own_input.output.value,
      own_policy,
      position_name,
    )
    and {
      list.count(
        self.inputs,
        fn(i) { i.output.address.payment_credential == own_payment },
      ) == 1,
      if held == 0 {
        // Not a position: paid here without the token, so nothing has checked
        // its datum. Its owner may take it back; it never reaches the pool.
        and {
          when action is {
            Withdraw -> True
            _ -> False
          },
          owner.approves(position.owner, self),
          !touches_pool(cfg, self),
        }
      } else {
        and {
          held == 1,
          when action is {
            Liquidate { .. } | Accrue -> True
            _ -> owner.approves(position.owner, self)
          },
          // Checked when the position opened, and kept by every action since.
          position.debt >= 0,
          position.since >= 0,
          position.rate >= 0,
          spends(cfg, self, own_payment, position, before, action),
        }
      },
    }
  }

  /// The position token. Minting needs a new position that opens with no
  /// loan at the genuine vault address (and no position spent alongside it);
  /// burning needs the spend of a position that closes, which the spend
  /// handler checks.
  mint(_redeemer: Data, policy_id: PolicyId, self: Transaction) {
    when dict.to_pairs(assets.tokens(self.mint, policy_id)) is {
      [Pair(name, quantity)] -> and {
          name == position_name,
          if quantity < 0 {
            True
          } else {
            and {
              quantity == 1,
              opens(cfg, policy_id, self),
            }
          },
        }
      _ -> False
    }
  }

  else(_) {
    fail
  }
}

/// What each action allows, for a genuine position (one holding the token).
fn spends(
  cfg: Config,
  self: Transaction,
  own_payment: Credential,
  position: Position,
  before: Int,
  action: Action,
) -> Bool {
  when action is {
    Withdraw -> and {
        position.debt == 0,
        !touches_pool(cfg, self),
        burns(self, own_payment),
      }
    Adjust -> keeps_loan(cfg, self, own_payment, position, before)
    Move { drep, approved_pools } ->
      keeps_loan(
        cfg,
        self,
        own_payment,
        Position { ..position, drep, approved_pools },
        before,
      )
    Borrow { amount } -> {
      let now = loan_time(self)
      let due = owed(cfg, position, now)
      let next = Position {
        ..position,
        debt: due + amount,
        since: now,
        rate: book_rate(cfg, self),
      }
      when continuing(cfg.template, self.outputs, own_payment, next) is {
        Some(after) -> and {
            amount > 0,
            pool_flow(
              cfg,
              self,
              next.debt - position.debt,
              due - position.debt,
              0,
              position,
              next,
            ) == -amount,
            healthy(cfg, self, after, next.debt),
          }
        None -> False
      }
    }
    Repay { amount } -> {
      let now = loan_time(self)
      let due = owed(cfg, position, now)
      let next = Position {
        ..position,
        debt: due - amount,
        since: now,
        rate: book_rate_or(cfg, self, position.rate),
      }
      when continuing(cfg.template, self.outputs, own_payment, next) is {
        Some(after) -> and {
            amount > 0,
            next.debt >= 0,
            pool_flow(
              cfg,
              self,
              next.debt - position.debt,
              due - position.debt,
              0,
              position,
              next,
            ) == amount,
            or {
              next.debt == 0,
              after >= before,
              healthy(cfg, self, after, next.debt),
            },
          }
        None -> False
      }
    }
    Liquidate { repay } ->
      liquidate(cfg, self, own_payment, position, before, repay)
    Accrue -> {
      let now = loan_time(self)
      let due = owed(cfg, position, now)
      let next = Position {
        ..position,
        debt: due,
        since: now,
        rate: book_rate(cfg, self),
      }
      when continuing(cfg.template, self.outputs, own_payment, next) is {
        Some(after) -> and {
            position.debt > 0,
            after == before,
            pool_flow(
              cfg,
              self,
              due - position.debt,
              due - position.debt,
              0,
              position,
              next,
            ) == 0,
          }
        None -> False
      }
    }
  }
}

/// The name of the position token under this script's own policy.
const position_name = "position"

/// The transaction burns this script's position token: the position closes.
fn burns(self: Transaction, own_payment: Credential) -> Bool {
  expect Script(policy) = own_payment
  assets.quantity_of(self.mint, policy, position_name) == -1
}

/// A new position opens: exactly one output holds the token, it is the one
/// output at this script, at the genuine vault address for its datum, holding
/// only ADA and the token, with no loan; and no position is spent with it.
fn opens(cfg: Config, policy_id: PolicyId, self: Transaction) -> Bool {
  let own = Script(policy_id)
  expect [out] = list.filter(
    self.outputs,
    fn(o) { assets.quantity_of(o.value, policy_id, position_name) > 0 },
  )
  expect InlineDatum(raw) = out.datum
  expect p: Position = raw
  and {
    !list.any(self.inputs, fn(i) { i.output.address.payment_credential == own }),
    out.address.payment_credential == own,
    p.debt == 0,
    p.since >= 0,
    when continuing(cfg.template, self.outputs, own, p) is {
      Some(_) -> True
      None -> False
    },
  }
}

/// Adjust and Move: the loan is unchanged, the pool is untouched, and if
/// collateral goes down the position must still be healthy.
fn keeps_loan(
  cfg: Config,
  self: Transaction,
  own_payment: Credential,
  next: Position,
  before: Int,
) -> Bool {
  when continuing(cfg.template, self.outputs, own_payment, next) is {
    Some(after) -> and {
        !touches_pool(cfg, self),
        or {
          next.debt == 0,
          after >= before,
          healthy(cfg, self, after, owed(cfg, next, upper_bound(self))),
        },
      }
    None -> False
  }
}

/// Exactly one output goes back to this script. Its stake part is the genuine
/// vault for `next`, its inline datum is `next`, and it holds only ADA and
/// the one position token.
/// Returns that output's lovelace, or None if any of this fails.
fn continuing(
  template: Template,
  outputs: List<Output>,
  own_payment: Credential,
  next: Position,
) -> Option<Int> {
  let vault = identity.vault_script_hash(
    template,
    next.owner,
    next.drep,
    next.approved_pools,
  )
  let datum: Data = next
  expect Script(policy) = own_payment
  when
    list.filter(outputs, fn(o) { o.address.payment_credential == own_payment })
  is {
    [out] ->
      if and {
        // A vault is one DRep with exactly one pool.
        bucket.is_pair(next.approved_pools),
        out.address.stake_credential == Some(Inline(Script(vault))),
        out.datum == InlineDatum(datum),
        assets.without_lovelace(out.value) == assets.from_asset(
          policy,
          position_name,
          1,
        ),
      } {
        Some(assets.lovelace_of(out.value))
      } else {
        None
      }
    _ -> None
  }
}

/// The loan with simple interest up to `now`, rounded up in the pool's favour.
fn owed(_cfg: Config, p: Position, now: Int) -> Int {
  if p.debt == 0 {
    0
  } else {
    let elapsed = if now > p.since {
      now - p.since
    } else {
      0
    }
    let den = 10_000 * year_ms
    p.debt + ( p.debt * p.rate * elapsed + den - 1 ) / den
  }
}

fn upper_bound(self: Transaction) -> Int {
  expect Finite(t) = self.validity_range.upper_bound.bound_type
  t
}

/// The longest validity window a loan action may have, in milliseconds.
const max_window = 1_200_000

/// "Now" for a loan action: the end of its validity window, which must close
/// within `max_window` of its start. The start cannot be later than the slot
/// the transaction lands in, so a borrower can set the loan's `since` at most
/// `max_window` ahead of real time, and skip at most that much interest.
fn loan_time(self: Transaction) -> Int {
  expect Finite(from) = self.validity_range.lower_bound.bound_type
  let to = upper_bound(self)
  expect to - from <= max_window
  to
}

/// The price of 1 ADA in stablecoin units, proven by the configured price
/// adapter in this transaction, and fresh: observed no later than the start of
/// the validity range, and still within max_age at its end. Every price the
/// validator uses comes through here.
fn fresh_price(cfg: Config, self: Transaction) -> Int {
  let feed = price.proven(cfg.price_adapter, self)
  expect Finite(from) = self.validity_range.lower_bound.bound_type
  expect and {
      feed.price > 0,
      feed.posted_at <= from,
      upper_bound(self) <= feed.posted_at + cfg.max_age,
    }
  feed.price
}

/// The loan is within the maximum loan-to-value at a fresh oracle price.
fn healthy(cfg: Config, self: Transaction, lovelace: Int, debt: Int) -> Bool {
  debt * 10_000 * 1_000_000 <= lovelace * fresh_price(cfg, self) * cfg.max_ltv
}

/// Liquidate: anyone may repay part of a loan that is past the liquidation
/// threshold and take collateral worth what they repaid plus the bonus.
///
///   due     = the loan with interest to the end of the validity range
///   seize   = lovelace worth `repay * (1 + bonus)` at the price, rounded down
///   limit   = repay at most close_factor of due, unless the loan is dust or
///             the position is so far under that even full collateral barely
///             covers the loan plus the bonus (then partial would make it worse)
///
/// If `seize` reaches the whole collateral, the position closes and whatever is
/// still owed is written off (bad debt, borne by the pool). Otherwise the
/// position continues at the same vault with `due - repay` owed, at least
/// `before - seize` lovelace, and a loan-to-value no worse than before.
fn liquidate(
  cfg: Config,
  self: Transaction,
  own_payment: Credential,
  position: Position,
  before: Int,
  repay: Int,
) -> Bool {
  let now = loan_time(self)
  let due = owed(cfg, position, now)
  let price = fresh_price(cfg, self)
  let value_scaled = before * price
  let unhealthy = due * 10_000 * 1_000_000 > value_scaled * cfg.liq_threshold
  let underwater = due * ( 10_000 + cfg.liq_bonus ) * 1_000_000 >= value_scaled * 10_000
  let within_limit = or {
    repay * 10_000 <= due * cfg.close_factor,
    due <= cfg.dust,
    underwater,
  }
  let seize = repay * 1_000_000 * ( 10_000 + cfg.liq_bonus ) / (
    price * 10_000
  )
  and {
    cfg.liq_threshold > cfg.max_ltv,
    due > 0,
    repay > 0,
    repay <= due,
    unhealthy,
    within_limit,
    if seize >= before {
      // Everything is taken: nothing goes back to this script, and the rest
      // of the loan is written off (the shard records the whole debt gone).
      // The loss to the pool is the recorded debt not covered by `repay`;
      // the shard's reserve takes it first. Interest since the last touch
      // was never counted, so it is neither shared nor lost.
      and {
        pool_flow(
          cfg,
          self,
          -position.debt,
          0,
          position.debt - repay,
          position,
          Position { ..position, debt: 0, since: now },
        ) == repay,
        burns(self, own_payment),
        !list.any(
          self.outputs,
          fn(o) { o.address.payment_credential == own_payment },
        ),
      }
    } else {
      let next = Position {
        ..position,
        debt: due - repay,
        since: now,
        rate: book_rate_or(cfg, self, position.rate),
      }
      when continuing(cfg.template, self.outputs, own_payment, next) is {
        Some(after) -> and {
            pool_flow(
              cfg,
              self,
              next.debt - position.debt,
              due - position.debt,
              0,
              position,
              next,
            ) == repay,
            after >= before - seize,
            // No worse than before: next.debt / after <= due / before.
            next.debt * before <= due * after,
          }
        None -> False
      }
    },
  }
}

fn holds_pool_token(cfg: Config, o: Output) -> Bool {
  asset.quantity(o.value, cfg.pool_token) > 0
}

fn touches_pool(cfg: Config, self: Transaction) -> Bool {
  list.any(self.inputs, fn(i) { holds_pool_token(cfg, i.output) })
}

/// The book, read as a reference input. Every loan action that sets a rate
/// must show it, so nobody can leave it out to keep a rate of their choosing.
fn read_book(cfg: Config, self: Transaction) -> Book {
  expect [b] = list.filter(
    self.reference_inputs,
    fn(i) { asset.quantity(i.output.value, cfg.book_token) == 1 },
  )
  expect InlineDatum(raw) = b.output.datum
  expect book: Book = raw
  expect book.rate >= 0
  book
}

/// Fresh: the rate was set no longer than rate_max_age before this
/// transaction's lower bound. The lower bound cannot be later than the moment
/// the transaction lands, so a book that looks stale here really is stale.
fn book_fresh(cfg: Config, self: Transaction, book: Book) -> Bool {
  expect Finite(from) = self.validity_range.lower_bound.bound_type
  book.rate_at >= from - cfg.rate_max_age
}

/// The pool's current yearly rate, which must be fresh (review M1). Used by
/// Borrow and Accrue: taking on debt, or choosing to move a loan onto the
/// current rate, waits for a fresh rate.
fn book_rate(cfg: Config, self: Transaction) -> Int {
  let book = read_book(cfg, self)
  expect book_fresh(cfg, self, book)
  book.rate
}

/// The rate a loan carries after a repayment or a partial liquidation (review
/// C3, option B): the pool's rate when it is fresh, else the
/// loan's own rate, unchanged. Paying a loan down and liquidating part of it
/// only reduce risk, so neither is ever blocked by a stale rate; and since a
/// stale rate leaves the loan's rate as it was, nobody gains by waiting for one.
fn book_rate_or(cfg: Config, self: Transaction, held: Int) -> Int {
  let book = read_book(cfg, self)
  if book_fresh(cfg, self, book) {
    book.rate
  } else {
    held
  }
}

/// One pool shard is spent and continues at the same address; only its
/// stablecoin changes. The debt it records changes by exactly `debt_change`
/// (the change in the position's recorded debt). Of `interest` (the interest
/// folded in by this touch), `drep_bps` is added to what the shard owes the
/// DRep pot and `treasury_bps` to its reserve. A write-off of `loss` comes out
/// of the reserve first, as far as it goes. The loan's weight in interest not
/// yet counted moves from `held` to `next` (a closed loan has next debt 0).
/// Returns the change in stablecoin.
fn pool_flow(
  cfg: Config,
  self: Transaction,
  debt_change: Int,
  interest: Int,
  loss: Int,
  held: Position,
  next: Position,
) -> Int {
  expect [pool_in] = list.filter(
    self.inputs,
    fn(i) { holds_pool_token(cfg, i.output) },
  )
  expect [pool_out] = list.filter(self.outputs, holds_pool_token(cfg, _))
  let was = pool_in.output
  let delta = asset.quantity(pool_out.value, cfg.stable) - asset.quantity(
    was.value,
    cfg.stable,
  )
  expect InlineDatum(raw) = was.datum
  expect shard: Shard = raw
  expect and {
      cfg.drep_bps >= 0,
      cfg.drep_bps <= max_drep_bps,
      cfg.treasury_bps >= 0,
      cfg.drep_bps + cfg.treasury_bps <= 10_000,
      interest >= 0,
    }
  let reserve = shard.reserve + interest * cfg.treasury_bps / 10_000
  let absorbed = if loss <= 0 {
    0
  } else if loss < reserve {
    loss
  } else {
    reserve
  }
  // The loan's weight in the interest not yet counted moves from its old
  // figures to its new ones (concredo/pool_state.reweigh).
  let next_shard: Data = pool_state.reweigh(
    Shard {
      ..shard,
      debt: shard.debt + debt_change,
      drep_due: shard.drep_due + interest * cfg.drep_bps / 10_000,
      reserve: reserve - absorbed,
    },
    held.debt,
    held.rate,
    held.since,
    next.debt,
    next.rate,
    next.since,
  )
  expect and {
      pool_out.address == was.address,
      pool_out.datum == InlineDatum(next_shard),
      pool_out.reference_script == was.reference_script,
      pool_out.value == asset.shifted(was.value, cfg.stable, delta),
    }
  delta
}

// ---------------------------------------------------------------------------
// Test fixtures (stand-in template and test values; the off-chain tests use
// the real template)

const t = Template { prefix: [#"01", #"01"], middle: #"4c01", suffix: #"01" }

const usd = Asset { policy: #"aa", name: "tUSD" }

/// The price adapter's hash in these tests.
const adapter = #"adadadadadadadadadadadadadadadadadadadadadadadadadadadad"

const cfg =
  Config {
    template: t,
    stable: usd,
    pool_token: Asset { policy: #"bb", name: "POOL" },
    book_token: Asset { policy: #"bb", name: "BOOK" },
    price_adapter: adapter,
    max_age: 600_000,
    max_ltv: 5_000,
    // No split in the older tests, so their shard figures stay as they were;
    // the split has its own tests below.
    drep_bps: 0,
    treasury_bps: 0,
    liq_threshold: 6_500,
    liq_bonus: 500,
    close_factor: 5_000,
    dust: 1_000_000,
    rate_max_age: 3_600_000,
  }

const me: VerificationKeyHash =
  #"0000000000000000000000000000000000000000000000000000aaaa"

const drep_a: Credential =
  VerificationKey(#"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")

const drep_b: Credential =
  VerificationKey(#"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")

const pool_x: StakePoolId =
  #"11111111111111111111111111111111111111111111111111111111"

const pool_y: StakePoolId =
  #"22222222222222222222222222222222222222222222222222222222"

const lend_hash: ScriptHash =
  #"1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e1e"

const lend: Credential = Script(lend_hash)

/// The position token burned when a position closes.
const burn_one = assets.from_asset(lend_hash, position_name, -1)

const ref = OutputReference { transaction_id: #"00", output_index: 0 }

const t0 = 1_800_000_000_000

/// 100 ADA of collateral at 0.70 tUSD per ADA, test LTV 50%: room for 35 tUSD.
const ada100 = 100_000_000

fn pos(drep: Credential) -> Position {
  Position {
    owner: VerificationKey(me),
    drep,
    approved_pools: [pool_x],
    debt: 0,
    since: 0,
    rate: 1_000,
  }
}

fn loan(debt: Int, since: Int) -> Position {
  Position { ..pos(drep_a), debt, since }
}

fn at(drep: Credential) -> Address {
  Address {
    payment_credential: lend,
    stake_credential: Some(
      Inline(
        Script(
          identity.vault_script_hash(t, VerificationKey(me), drep, [pool_x]),
        ),
      ),
    ),
  }
}

fn utxo(address: Address, p: Position, lovelace: Int) -> Output {
  let d: Data = p
  Output {
    address,
    value: if address.payment_credential == lend {
      assets.from_lovelace(lovelace) |> assets.add(lend_hash, position_name, 1)
    } else {
      assets.from_lovelace(lovelace)
    },
    datum: InlineDatum(d),
    reference_script: None,
  }
}

const shard0: Data = pool_state.empty_shard

fn pool_at(n: Int) -> Output {
  Output {
    address: Address {
      payment_credential: Script(#"0909"),
      stake_credential: None,
    },
    value: assets.from_lovelace(2_000_000)
      |> assets.add(#"bb", "POOL", 1)
      |> assets.add(usd.policy, usd.name, n),
    datum: InlineDatum(shard0),
    reference_script: None,
  }
}

/// A shard holding `n` stablecoin that records `debt` (expected outputs).
fn pool_after(n: Int, debt: Int) -> Output {
  let d: Data = Shard { ..pool_state.empty_shard, debt }
  Output { ..pool_at(n), datum: InlineDatum(d) }
}

/// `out` (a shard output) with a loan's weight moved from `held` to `next`,
/// as pool_flow records it.
fn touched(out: Output, held: Position, next: Position) -> Output {
  expect InlineDatum(raw) = out.datum
  expect s: Shard = raw
  let d: Data = pool_state.reweigh(
    s,
    held.debt,
    held.rate,
    held.since,
    next.debt,
    next.rate,
    next.since,
  )
  Output { ..out, datum: InlineDatum(d) }
}

/// The transaction with every shard output's accrual figures moved for the
/// position it touches, as pool_flow records them, so the older tests need
/// not spell those figures out (pool_state tests them on their own).
fn settled(self: Transaction) -> Transaction {
  when
    list.find(
      self.inputs,
      fn(i) { i.output.address.payment_credential == lend },
    )
  is {
    None -> self
    Some(i) ->
      when i.output.datum is {
        InlineDatum(raw) ->
          if raw is held: Position {
            let to = when self.validity_range.upper_bound.bound_type is {
              Finite(x) -> x
              _ -> held.since
            }
            let next = when
              list.find(
                self.outputs,
                fn(o) { o.address.payment_credential == lend },
              )
            is {
              Some(o) ->
                when o.datum is {
                  InlineDatum(r) ->
                    if r is n: Position {
                      n
                    } else {
                      Position { ..held, debt: 0, since: to }
                    }
                  _ -> Position { ..held, debt: 0, since: to }
                }
              None -> Position { ..held, debt: 0, since: to }
            }
            Transaction {
              ..self,
              outputs: list.map(
                self.outputs,
                fn(o) {
                  if assets.quantity_of(o.value, #"bb", "POOL") == 1 {
                    when o.datum is {
                      InlineDatum(d) ->
                        if d is Shard {
                          touched(o, held, next)
                        } else {
                          o
                        }
                      _ -> o
                    }
                  } else {
                    o
                  }
                },
              ),
            }
          } else {
            self
          }
        _ -> self
      }
  }
}

fn spend_t(
  c: Config,
  d: Option<Position>,
  a: Action,
  r: OutputReference,
  self: Transaction,
) -> Bool {
  lending.spend(c, d, a, r, settled(self))
}

/// The redeemer a transaction carries when the adapter proves `price`.
fn priced(price: Int, posted_at: Int) -> Pairs<ScriptPurpose, Redeemer> {
  let d: Data = PriceFeed { price, posted_at }
  [Pair(transaction.Withdraw(Script(adapter)), d)]
}

/// The adapter's zero withdrawal.
const adapter_run: Pairs<Credential, Lovelace> = [Pair(Script(adapter), 0)]

/// The book, read for the rate (10% a year in these tests).
fn book_at(rate: Int) -> Input {
  let d: Data = Book { shares: 100, shards: 1, rate, rate_at: t0 }
  Input {
    output_reference: OutputReference { transaction_id: #"b0", output_index: 0 },
    output: Output {
      address: Address {
        payment_credential: Script(#"b00c"),
        stake_credential: None,
      },
      value: assets.from_lovelace(2_000_000) |> assets.add(#"bb", "BOOK", 1),
      datum: InlineDatum(d),
      reference_script: None,
    },
  }
}

/// The book with its rate set at a given time (for windows far from t0).
fn book_set_at(rate: Int, rate_at: Int) -> Input {
  let d: Data = Book { shares: 100, shards: 1, rate, rate_at }
  Input {
    output_reference: OutputReference { transaction_id: #"b0", output_index: 0 },
    output: Output {
      address: Address {
        payment_credential: Script(#"b00c"),
        stake_credential: None,
      },
      value: assets.from_lovelace(2_000_000) |> assets.add(#"bb", "BOOK", 1),
      datum: InlineDatum(d),
      reference_script: None,
    },
  }
}

fn pool_input(n: Int) -> Input {
  Input {
    output_reference: OutputReference { transaction_id: #"0b", output_index: 0 },
    output: pool_at(n),
  }
}

fn between(from: Int, to: Int) -> Interval {
  Interval {
    lower_bound: IntervalBound { bound_type: Finite(from), is_inclusive: True },
    upper_bound: IntervalBound { bound_type: Finite(to), is_inclusive: False },
  }
}

fn tx(outputs: List<Output>, signers: List<VerificationKeyHash>) -> Transaction {
  Transaction {
    ..transaction.placeholder,
    inputs: [
      Input {
        output_reference: ref,
        output: utxo(at(drep_a), pos(drep_a), ada100),
      },
    ],
    outputs,
    extra_signatories: signers,
    // With no output back here the position closes, so its token is burned.
    mint: if outputs == [] {
      burn_one
    } else {
      assets.zero
    },
  }
}

/// A transaction spending `held` (a position worth `lovelace`) with the pool
/// and a fresh price of 0.70, valid from t0 to `to`.
fn loan_tx(
  held: Position,
  lovelace: Int,
  pool_in: Int,
  outputs: List<Output>,
  to: Int,
) -> Transaction {
  Transaction {
    ..transaction.placeholder,
    inputs: [
      Input { output_reference: ref, output: utxo(at(drep_a), held, lovelace) },
      pool_input(pool_in),
    ],
    reference_inputs: [book_at(1_000)],
    redeemers: priced(700_000, t0),
    withdrawals: adapter_run,
    outputs,
    extra_signatories: [me],
    validity_range: between(t0, to),
  }
}

fn run(action: Action, self: Transaction) -> Bool {
  spend_t(cfg, Some(pos(drep_a)), action, ref, self)
}

fn run_with(held: Position, action: Action, self: Transaction) -> Bool {
  spend_t(cfg, Some(held), action, ref, self)
}

const later = t0 + 60_000

// ---------------------------------------------------------------------------
// Positions without a loan

test owner_can_withdraw() {
  run(Withdraw, tx([], [me]))
}

test stranger_cannot_withdraw() fail {
  run(Withdraw, tx([], [#"ff"]))
}

test adjust_keeps_the_full_address() {
  run(Adjust, tx([utxo(at(drep_a), pos(drep_a), 150_000_000)], [me]))
}

test adjust_to_another_vault_is_refused() fail {
  run(Adjust, tx([utxo(at(drep_b), pos(drep_a), ada100)], [me]))
}

test adjust_to_a_key_stake_part_is_refused() fail {
  let address = Address {
    payment_credential: lend,
    stake_credential: Some(Inline(VerificationKey(me))),
  }
  run(Adjust, tx([utxo(address, pos(drep_a), ada100)], [me]))
}

test adjust_with_no_stake_part_is_refused() fail {
  let address = Address { payment_credential: lend, stake_credential: None }
  run(Adjust, tx([utxo(address, pos(drep_a), ada100)], [me]))
}

test adjust_cannot_rewrite_the_datum() fail {
  run(Adjust, tx([utxo(at(drep_a), pos(drep_b), ada100)], [me]))
}

test move_to_the_genuine_vault() {
  run(
    Move { drep: drep_b, approved_pools: [pool_x] },
    tx([utxo(at(drep_b), pos(drep_b), ada100)], [me]),
  )
}

// Changing stake pool is a move to the same DRep's vault for the other pool.
test move_to_another_pool_keeps_the_drep() {
  let next = Position { ..pos(drep_a), approved_pools: [pool_y] }
  let there = Address {
    payment_credential: lend,
    stake_credential: Some(
      Inline(
        Script(
          identity.vault_script_hash(t, VerificationKey(me), drep_a, [pool_y]),
        ),
      ),
    ),
  }
  run(
    Move { drep: drep_a, approved_pools: [pool_y] },
    tx([utxo(there, next, ada100)], [me]),
  )
}

test move_to_a_vault_with_no_pool_is_refused() fail {
  let next = Position { ..pos(drep_b), approved_pools: [] }
  let there = Address {
    payment_credential: lend,
    stake_credential: Some(
      Inline(
        Script(identity.vault_script_hash(t, VerificationKey(me), drep_b, [])),
      ),
    ),
  }
  run(
    Move { drep: drep_b, approved_pools: [] },
    tx([utxo(there, next, ada100)], [me]),
  )
}

test move_to_a_vault_with_two_pools_is_refused() fail {
  let next = Position { ..pos(drep_b), approved_pools: [pool_x, pool_y] }
  let there = Address {
    payment_credential: lend,
    stake_credential: Some(
      Inline(
        Script(
          identity.vault_script_hash(
            t,
            VerificationKey(me),
            drep_b,
            [pool_x, pool_y],
          ),
        ),
      ),
    ),
  }
  run(
    Move { drep: drep_b, approved_pools: [pool_x, pool_y] },
    tx([utxo(there, next, ada100)], [me]),
  )
}

test move_with_mismatched_vault_is_refused() fail {
  run(
    Move { drep: drep_b, approved_pools: [pool_x] },
    tx([utxo(at(drep_a), pos(drep_b), ada100)], [me]),
  )
}

test two_continuing_outputs_are_refused() fail {
  run(
    Adjust,
    tx(
      [
        utxo(at(drep_a), pos(drep_a), 50_000_000),
        utxo(at(drep_a), pos(drep_a), 50_000_000),
      ],
      [me],
    ),
  )
}

test tokens_in_a_position_are_refused() fail {
  let out = Output {
    ..utxo(at(drep_a), pos(drep_a), ada100),
    value: assets.add(assets.from_lovelace(ada100), #"cc", #"", 1),
  }
  run(Adjust, tx([out], [me]))
}

test two_position_inputs_are_refused() fail {
  let second = Input {
    output_reference: OutputReference { transaction_id: #"01", output_index: 0 },
    output: utxo(at(drep_a), pos(drep_a), ada100),
  }
  let base = tx([utxo(at(drep_a), pos(drep_a), 200_000_000)], [me])
  run(Adjust, Transaction { ..base, inputs: [second, ..base.inputs] })
}

/// Whatever stake credential an attacker supplies, Adjust accepts only the vault's.
test prop_adjust_only_to_own_vault(h via fuzz.bytearray_fixed(28)) {
  let address = Address {
    payment_credential: lend,
    stake_credential: Some(Inline(Script(h))),
  }
  run(Adjust, tx([utxo(address, pos(drep_a), ada100)], [me])) == (
    h == identity.vault_script_hash(t, VerificationKey(me), drep_a, [])
  )
}

// ---------------------------------------------------------------------------
// Loans

test borrow_within_ltv() {
  run(
    Borrow { amount: 30_000_000 },
    loan_tx(
      pos(drep_a),
      ada100,
      100_000_000,
      [
        utxo(at(drep_a), loan(30_000_000, later), ada100),
        pool_after(70_000_000, 30_000_000),
      ],
      later,
    ),
  )
}

test borrow_over_ltv_is_refused() fail {
  run(
    Borrow { amount: 36_000_000 },
    loan_tx(
      pos(drep_a),
      ada100,
      100_000_000,
      [utxo(at(drep_a), loan(36_000_000, later), ada100), pool_at(64_000_000)],
      later,
    ),
  )
}

test borrow_must_take_it_from_the_pool() fail {
  run(
    Borrow { amount: 30_000_000 },
    loan_tx(
      pos(drep_a),
      ada100,
      100_000_000,
      [utxo(at(drep_a), loan(30_000_000, later), ada100), pool_at(90_000_000)],
      later,
    ),
  )
}

// Pool shards: the pool can be several UTxOs, each holding one pool token, so
// several loans fit in one block. A loan transaction must use exactly one.

fn pool_shard_input(n: Int, i: Int) -> Input {
  Input {
    output_reference: OutputReference { transaction_id: #"0b", output_index: i },
    output: pool_at(n),
  }
}

test borrow_from_any_one_shard() {
  let self = Transaction {
    ..loan_tx(
      pos(drep_a),
      ada100,
      100_000_000,
      [
        utxo(at(drep_a), loan(30_000_000, later), ada100),
        pool_after(20_000_000, 30_000_000),
      ],
      later,
    ),
    inputs: [
      Input {
        output_reference: ref,
        output: utxo(at(drep_a), pos(drep_a), ada100),
      },
      pool_shard_input(50_000_000, 3),
    ],
  }
  run(Borrow { amount: 30_000_000 }, self)
}

test borrow_across_two_shards_is_refused() fail {
  let self = Transaction {
    ..loan_tx(
      pos(drep_a),
      ada100,
      100_000_000,
      [
        utxo(at(drep_a), loan(30_000_000, later), ada100),
        pool_at(0),
        pool_at(20_000_000),
      ],
      later,
    ),
    inputs: [
      Input {
        output_reference: ref,
        output: utxo(at(drep_a), pos(drep_a), ada100),
      },
      pool_shard_input(30_000_000, 1),
      pool_shard_input(20_000_000, 2),
    ],
  }
  run(Borrow { amount: 30_000_000 }, self)
}

test borrow_cannot_merge_shards() fail {
  let self = Transaction {
    ..loan_tx(
      pos(drep_a),
      ada100,
      100_000_000,
      [
        utxo(at(drep_a), loan(30_000_000, later), ada100),
        Output {
          ..pool_at(70_000_000),
          value: assets.from_lovelace(2_000_000)
            |> assets.add(#"bb", "POOL", 2)
            |> assets.add(usd.policy, usd.name, 70_000_000),
        },
      ],
      later,
    ),
    inputs: [
      Input {
        output_reference: ref,
        output: utxo(at(drep_a), pos(drep_a), ada100),
      },
      pool_shard_input(50_000_000, 1),
      pool_shard_input(50_000_000, 2),
    ],
  }
  run(Borrow { amount: 30_000_000 }, self)
}

test borrow_with_a_stale_price_is_refused() fail {
  let to = t0 + cfg.max_age + 1
  run(
    Borrow { amount: 30_000_000 },
    loan_tx(
      pos(drep_a),
      ada100,
      100_000_000,
      [
        utxo(at(drep_a), loan(30_000_000, to), ada100),
        pool_after(70_000_000, 30_000_000),
      ],
      to,
    ),
  )
}

test borrow_cannot_understate_the_debt() fail {
  run(
    Borrow { amount: 30_000_000 },
    loan_tx(
      pos(drep_a),
      ada100,
      100_000_000,
      [utxo(at(drep_a), loan(20_000_000, later), ada100), pool_at(70_000_000)],
      later,
    ),
  )
}

test borrow_cannot_drain_other_pool_value() fail {
  let drained = Output {
    ..pool_at(70_000_000),
    value: assets.add(pool_at(70_000_000).value, #"", #"", -1_000_000),
  }
  run(
    Borrow { amount: 30_000_000 },
    loan_tx(
      pos(drep_a),
      ada100,
      100_000_000,
      [utxo(at(drep_a), loan(30_000_000, later), ada100), drained],
      later,
    ),
  )
}

/// One year at 10% on 30 tUSD: 33 tUSD owed.
test interest_accrues_for_a_year() {
  owed(cfg, loan(30_000_000, t0), t0 + year_ms) == 33_000_000
}

test interest_rounds_up() {
  owed(cfg, loan(1, t0), t0 + 1) == 2
}

test repay_in_full_then_withdraw() {
  let held = loan(30_000_000, t0 - year_ms)
  and {
    run_with(
      held,
      Repay { amount: 33_000_006 },
      loan_tx(
        held,
        ada100,
        70_000_000,
        [
          utxo(at(drep_a), loan(0, later), ada100),
          pool_after(103_000_006, -30_000_000),
        ],
        later,
      ),
    ),
    // A year and a minute at 10% on 30 tUSD.
    owed(cfg, held, later) == 33_000_006,
  }
}

test repay_more_than_owed_is_refused() fail {
  let held = loan(30_000_000, t0)
  run_with(
    held,
    Repay { amount: 40_000_000 },
    loan_tx(
      held,
      ada100,
      70_000_000,
      [utxo(at(drep_a), loan(-9_999_658, later), ada100), pool_at(110_000_000)],
      later,
    ),
  )
}

// Paying a loan down never needs a price: with the collateral untouched the
// position can only get safer, so a stalled feed must not trap a borrower.
test partial_repay_needs_no_price() {
  let held = loan(30_000_000, t0)
  let left = owed(cfg, held, later) - 10_000_000
  run_with(
    held,
    Repay { amount: 10_000_000 },
    Transaction {
      ..loan_tx(
        held,
        ada100,
        70_000_000,
        [
          utxo(at(drep_a), loan(left, later), ada100),
          pool_after(80_000_000, left - 30_000_000),
        ],
        later,
      ),
      redeemers: [],
      withdrawals: [],
    },
  )
}

test partial_repay_with_a_stale_price() {
  let held = loan(30_000_000, t0)
  let left = owed(cfg, held, later) - 10_000_000
  run_with(
    held,
    Repay { amount: 10_000_000 },
    Transaction {
      ..loan_tx(
        held,
        ada100,
        70_000_000,
        [
          utxo(at(drep_a), loan(left, later), ada100),
          pool_after(80_000_000, left - 30_000_000),
        ],
        later,
      ),
      redeemers: priced(700_000, 0),
    },
  )
}

// Taking collateral out while repaying is a different matter: that needs a
// fresh price, and without one it is refused.
test repay_while_removing_collateral_needs_a_price() fail {
  let held = loan(30_000_000, t0)
  let left = owed(cfg, held, later) - 10_000_000
  run_with(
    held,
    Repay { amount: 10_000_000 },
    Transaction {
      ..loan_tx(
        held,
        ada100,
        70_000_000,
        [
          utxo(at(drep_a), loan(left, later), ada100 - 1_000_000),
          pool_at(80_000_000),
        ],
        later,
      ),
      redeemers: [],
      withdrawals: [],
    },
  )
}

test withdraw_with_a_loan_is_refused() fail {
  let held = loan(30_000_000, t0)
  run_with(
    held,
    Withdraw,
    Transaction {
      ..tx([], [me]),
      inputs: [
        Input { output_reference: ref, output: utxo(at(drep_a), held, ada100) },
      ],
    },
  )
}

test withdraw_cannot_touch_the_pool() fail {
  run(
    Withdraw,
    Transaction {
      ..tx([pool_at(0)], [me]),
      inputs: [
        Input {
          output_reference: ref,
          output: utxo(at(drep_a), pos(drep_a), ada100),
        },
        pool_input(100_000_000),
      ],
    },
  )
}

test adjust_down_with_a_loan_stays_healthy() {
  let held = loan(30_000_000, t0)
  run_with(
    held,
    Adjust,
    Transaction {
      ..loan_tx(held, ada100, 0, [utxo(at(drep_a), held, 90_000_000)], later),
      inputs: [
        Input { output_reference: ref, output: utxo(at(drep_a), held, ada100) },
      ],
    },
  )
}

test adjust_down_past_ltv_is_refused() fail {
  let held = loan(30_000_000, t0)
  run_with(
    held,
    Adjust,
    Transaction {
      ..loan_tx(held, ada100, 0, [utxo(at(drep_a), held, 80_000_000)], later),
      inputs: [
        Input { output_reference: ref, output: utxo(at(drep_a), held, ada100) },
      ],
    },
  )
}

test move_keeps_the_loan() {
  let held = loan(30_000_000, t0)
  run_with(
    held,
    Move { drep: drep_b, approved_pools: [pool_x] },
    Transaction {
      ..tx([utxo(at(drep_b), Position { ..held, drep: drep_b }, ada100)], [me]),
      inputs: [
        Input { output_reference: ref, output: utxo(at(drep_a), held, ada100) },
      ],
    },
  )
}

test move_cannot_drop_the_loan() fail {
  let held = loan(30_000_000, t0)
  run_with(
    held,
    Move { drep: drep_b, approved_pools: [pool_x] },
    Transaction {
      ..tx(
        [utxo(at(drep_b), Position { ..held, drep: drep_b, debt: 0 }, ada100)],
        [me],
      ),
      inputs: [
        Input { output_reference: ref, output: utxo(at(drep_a), held, ada100) },
      ],
    },
  )
}

// ---------------------------------------------------------------------------
// Forged positions

/// A position paid in with debt of -50 tUSD tries to borrow 80 tUSD against
/// 100 ADA (room for 35). Without the input check, the new debt would be
/// 30 tUSD and the borrow would pass.
test forged_negative_debt_cannot_borrow() fail {
  let held = loan(-50_000_000, later)
  run_with(
    held,
    Borrow { amount: 80_000_000 },
    loan_tx(
      held,
      ada100,
      100_000_000,
      [
        utxo(at(drep_a), loan(30_000_000, later), ada100),
        pool_after(20_000_000, 30_000_000),
      ],
      later,
    ),
  )
}

test forged_negative_debt_cannot_adjust() fail {
  let held = loan(-1, t0)
  run_with(
    held,
    Adjust,
    Transaction {
      ..tx([utxo(at(drep_a), held, ada100)], [me]),
      inputs: [
        Input { output_reference: ref, output: utxo(at(drep_a), held, ada100) },
      ],
    },
  )
}

test negative_since_is_refused() fail {
  let held = loan(0, -1)
  run_with(
    held,
    Withdraw,
    Transaction {
      ..tx([], [me]),
      inputs: [
        Input { output_reference: ref, output: utxo(at(drep_a), held, ada100) },
      ],
    },
  )
}

/// Any negative starting debt is refused for a borrow that would otherwise fit.
test prop_negative_debt_never_borrows(
  d via fuzz.int_between(-1_000_000_000, -1),
) {
  let held = loan(d, later)
  let amount = 35_000_000 - d
  !run_with(
    held,
    Borrow { amount },
    loan_tx(
      held,
      ada100,
      2_000_000_000,
      [
        utxo(at(drep_a), loan(35_000_000, later), ada100),
        pool_at(2_000_000_000 - amount),
      ],
      later,
    ),
  )
}

/// Any borrow amount is accepted exactly when it fits the test LTV (35 tUSD
/// against 100 ADA at 0.70).
test prop_borrow_only_within_ltv(n via fuzz.int_between(1, 70_000_000)) {
  run(
    Borrow { amount: n },
    loan_tx(
      pos(drep_a),
      ada100,
      100_000_000,
      [utxo(at(drep_a), loan(n, later), ada100), pool_after(100_000_000 - n, n)],
      later,
    ),
  ) == ( n <= 35_000_000 )
}

// ---------------------------------------------------------------------------
// Liquidation. Test values: max LTV 50%, liquidation at 65%, 5% bonus, close
// factor 50%. The position: 100 ADA with 45 tUSD borrowed at t0; by `later`
// (one minute on) 9 units of interest are owed, so due = 45_000_009.

const due45 = 45_000_009

fn liq_tx(
  price: Int,
  posted: Int,
  pool_in: Int,
  outputs: List<Output>,
) -> Transaction {
  Transaction {
    ..transaction.placeholder,
    inputs: [
      Input {
        output_reference: ref,
        output: utxo(at(drep_a), loan(45_000_000, t0), ada100),
      },
      pool_input(pool_in),
    ],
    reference_inputs: [book_at(1_000)],
    redeemers: priced(price, posted),
    withdrawals: adapter_run,
    outputs,
    extra_signatories: [],
    validity_range: between(t0, later),
  }
}

fn liq(repay: Int, self: Transaction) -> Bool {
  run_with(loan(45_000_000, t0), Liquidate { repay }, self)
}

test liquidate_part_once_past_the_threshold() {
  // At 0.60 the loan is 75% of the collateral. Repaying 22.5 takes
  // 22.5 * 1.05 / 0.60 = 39.375 ADA; 60.625 ADA stays with 22.500009 owed.
  liq(
    22_500_000,
    liq_tx(
      600_000,
      t0,
      100_000_000,
      [
        utxo(at(drep_a), loan(due45 - 22_500_000, later), 60_625_000),
        pool_after(122_500_000, due45 - 22_500_000 - 45_000_000),
      ],
    ),
  )
}

test liquidate_a_healthy_loan_is_refused() fail {
  // At 0.70 the loan is about 64% of the collateral: under the 65% threshold.
  liq(
    22_500_000,
    liq_tx(
      700_000,
      t0,
      100_000_000,
      [
        utxo(at(drep_a), loan(due45 - 22_500_000, later), 66_250_000),
        pool_after(122_500_000, due45 - 22_500_000 - 45_000_000),
      ],
    ),
  )
}

test liquidate_more_than_the_close_factor_is_refused() fail {
  liq(
    30_000_000,
    liq_tx(
      600_000,
      t0,
      100_000_000,
      [
        utxo(at(drep_a), loan(due45 - 30_000_000, later), 47_500_000),
        pool_at(130_000_000),
      ],
    ),
  )
}

test liquidator_cannot_take_more_than_the_bonus() fail {
  liq(
    22_500_000,
    liq_tx(
      600_000,
      t0,
      100_000_000,
      [
        utxo(at(drep_a), loan(due45 - 22_500_000, later), 60_000_000),
        pool_after(122_500_000, due45 - 22_500_000 - 45_000_000),
      ],
    ),
  )
}

test liquidate_with_a_stale_price_is_refused() fail {
  liq(
    22_500_000,
    liq_tx(
      600_000,
      t0 - 700_000,
      100_000_000,
      [
        utxo(at(drep_a), loan(due45 - 22_500_000, later), 60_625_000),
        pool_after(122_500_000, due45 - 22_500_000 - 45_000_000),
      ],
    ),
  )
}

test liquidation_must_pay_the_pool() fail {
  liq(
    22_500_000,
    liq_tx(
      600_000,
      t0,
      100_000_000,
      [
        utxo(at(drep_a), loan(due45 - 22_500_000, later), 60_625_000),
        pool_at(100_000_000),
      ],
    ),
  )
}

test liquidation_cannot_move_the_collateral() fail {
  liq(
    22_500_000,
    liq_tx(
      600_000,
      t0,
      100_000_000,
      [
        utxo(at(drep_b), loan(due45 - 22_500_000, later), 60_625_000),
        pool_after(122_500_000, due45 - 22_500_000 - 45_000_000),
      ],
    ),
  )
}

test liquidation_cannot_forgive_the_rest_of_the_loan() fail {
  liq(
    22_500_000,
    liq_tx(
      600_000,
      t0,
      100_000_000,
      [
        utxo(at(drep_a), loan(0, later), 60_625_000),
        pool_after(122_500_000, due45 - 22_500_000 - 45_000_000),
      ],
    ),
  )
}

test liquidate_underwater_takes_everything() {
  // At 0.40 the collateral (40 tUSD) no longer covers the loan plus the
  // bonus. Repaying 38.1 takes 38.1 * 1.05 / 0.40 = 100.0125 ADA, more than
  // there is: the position closes and the rest is written off.
  liq(
    38_100_000,
    Transaction {
      ..liq_tx(400_000, t0, 100_000_000, [pool_after(138_100_000, -45_000_000)]),
      mint: burn_one,
    },
  )
}

test liquidate_everything_must_burn_the_token() fail {
  // As above, but the position token is not burned, so it could leave and
  // mark a forged position later.
  liq(
    38_100_000,
    liq_tx(400_000, t0, 100_000_000, [pool_after(138_100_000, -45_000_000)]),
  )
}

test underwater_partial_that_makes_it_worse_is_refused() fail {
  // Repaying 20 at 0.40 takes 52.5 ADA and leaves 25 owed on 47.5 ADA (19 tUSD):
  // worse than before, so it is refused.
  liq(
    20_000_000,
    liq_tx(
      400_000,
      t0,
      100_000_000,
      [
        utxo(at(drep_a), loan(due45 - 20_000_000, later), 47_500_000),
        pool_at(120_000_000),
      ],
    ),
  )
}

test liquidation_needs_no_owner_signature() {
  // Same as the first case: liq_tx carries no signatures at all.
  liq(
    22_500_000,
    liq_tx(
      600_000,
      t0,
      100_000_000,
      [
        utxo(at(drep_a), loan(due45 - 22_500_000, later), 60_625_000),
        pool_after(122_500_000, due45 - 22_500_000 - 45_000_000),
      ],
    ),
  )
}

test other_actions_still_need_the_owner() fail {
  run_with(
    loan(45_000_000, t0),
    Adjust,
    Transaction {
      ..liq_tx(
        600_000,
        t0,
        100_000_000,
        [utxo(at(drep_a), loan(45_000_000, t0), ada100)],
      ),
      inputs: [
        Input {
          output_reference: ref,
          output: utxo(at(drep_a), loan(45_000_000, t0), ada100),
        },
      ],
    },
  )
}

test prop_liquidation_never_leaves_it_worse(
  r via fuzz.int_between(1_000_000, 22_500_000),
) {
  // Any partial repay within the close factor at 0.60, taking exactly the
  // allowed collateral, passes and improves the loan-to-value.
  let seize = r * 1_000_000 * 10_500 / ( 600_000 * 10_000 )
  liq(
    r,
    liq_tx(
      600_000,
      t0,
      100_000_000,
      [
        utxo(at(drep_a), loan(due45 - r, later), ada100 - seize),
        pool_after(100_000_000 + r, due45 - r - 45_000_000),
      ],
    ),
  )
}

// ---------------------------------------------------------------------------
// The price adapter is the only price source.

test borrow_with_a_claim_but_no_adapter_run_is_refused() fail {
  // The redeemer is there, but the adapter's withdrawal is not, so its script
  // never ran and the claim is unproven.
  run(
    Borrow { amount: 30_000_000 },
    Transaction {
      ..loan_tx(
        pos(drep_a),
        ada100,
        100_000_000,
        [
          utxo(at(drep_a), loan(30_000_000, later), ada100),
          pool_after(70_000_000, 30_000_000),
        ],
        later,
      ),
      withdrawals: [],
    },
  )
}

test borrow_with_another_adapters_price_is_refused() fail {
  let other = #"bebebebebebebebebebebebebebebebebebebebebebebebebebebebe"
  let d: Data = PriceFeed { price: 700_000, posted_at: t0 }
  run(
    Borrow { amount: 30_000_000 },
    Transaction {
      ..loan_tx(
        pos(drep_a),
        ada100,
        100_000_000,
        [
          utxo(at(drep_a), loan(30_000_000, later), ada100),
          pool_after(70_000_000, 30_000_000),
        ],
        later,
      ),
      redeemers: [Pair(transaction.Withdraw(Script(other)), d)],
      withdrawals: [Pair(Script(other), 0)],
    },
  )
}

// ---------------------------------------------------------------------------
// The interest clock: a loan action's validity window is at most max_window,
// so its `since` cannot be set far ahead of real time.

test repay_with_a_long_validity_window_is_refused() fail {
  let held = loan(30_000_000, t0)
  let far = t0 + 3_600_000
  let left = owed(cfg, held, far) - 10_000_000
  run_with(
    held,
    Repay { amount: 10_000_000 },
    Transaction {
      ..loan_tx(
        held,
        ada100,
        70_000_000,
        [
          utxo(at(drep_a), loan(left, far), ada100),
          pool_after(80_000_000, left - 30_000_000),
        ],
        far,
      ),
      redeemers: [],
      withdrawals: [],
    },
  )
}

test repay_within_the_window_passes() {
  let held = loan(30_000_000, t0)
  let to = t0 + 1_200_000
  let left = owed(cfg, held, to) - 10_000_000
  run_with(
    held,
    Repay { amount: 10_000_000 },
    Transaction {
      ..loan_tx(
        held,
        ada100,
        70_000_000,
        [
          utxo(at(drep_a), loan(left, to), ada100),
          pool_after(80_000_000, left - 30_000_000),
        ],
        to,
      ),
      redeemers: [],
      withdrawals: [],
    },
  )
}

// ---------------------------------------------------------------------------
// Owner as a script (open decision: owner as a script, decided yes)

const agent = #"0000000000000000000000000000000000000000000000000000cccc"

fn agent_owned() -> Position {
  Position { ..pos(drep_a), owner: Script(agent) }
}

test a_script_owner_acts_by_running() {
  run_with(
    agent_owned(),
    Withdraw,
    Transaction { ..tx([], []), withdrawals: [Pair(Script(agent), 0)] },
  )
}

test a_script_owner_that_did_not_run_is_refused() fail {
  run_with(agent_owned(), Withdraw, tx([], []))
}

test a_key_signature_under_the_scripts_hash_is_refused() fail {
  run_with(agent_owned(), Withdraw, tx([], [agent]))
}

test a_script_owner_can_borrow_by_running() {
  let after = Position { ..agent_owned(), debt: 10_000_000, since: later }
  let base = loan_tx(
    agent_owned(),
    ada100,
    100_000_000,
    [utxo(at_agent(drep_a), after, ada100), pool_after(90_000_000, 10_000_000)],
    later,
  )
  run_with(
    agent_owned(),
    Borrow { amount: 10_000_000 },
    Transaction {
      ..base,
      extra_signatories: [],
      withdrawals: list.concat(base.withdrawals, [Pair(Script(agent), 0)]),
    },
  )
}

fn at_agent(drep: Credential) -> Address {
  Address {
    payment_credential: lend,
    stake_credential: Some(
      Inline(
        Script(identity.vault_script_hash(t, Script(agent), drep, [pool_x])),
      ),
    ),
  }
}

// ---------------------------------------------------------------------------
// The position token (audit, November 20, 2026: a forged datum paid here by
// hand could write off pool debt it never took)

/// A UTxO here without the position token: a datum nobody checked.
fn forged(p: Position, lovelace: Int) -> Output {
  let d: Data = p
  Output {
    address: at(drep_a),
    value: assets.from_lovelace(lovelace),
    datum: InlineDatum(d),
    reference_script: None,
  }
}

fn forged_liquidation(burn: Bool) -> Transaction {
  Transaction {
    ..transaction.placeholder,
    inputs: [
      Input {
        output_reference: ref,
        output: forged(loan(1_000_000_000_000, t0), 2_000_000),
      },
      pool_input(100_000_000),
    ],
    redeemers: priced(700_000, t0),
    withdrawals: adapter_run,
    outputs: [pool_after(101_333_334, -1_000_000_000_000)],
    mint: if burn {
      burn_one
    } else {
      assets.zero
    },
    validity_range: between(t0, later),
  }
}

test forged_position_cannot_write_off_pool_debt() fail {
  run_with(
    loan(1_000_000_000_000, t0),
    Liquidate { repay: 1_333_334 },
    forged_liquidation(False),
  )
}

test forged_position_cannot_write_off_pool_debt_even_burning() fail {
  run_with(
    loan(1_000_000_000_000, t0),
    Liquidate { repay: 1_333_334 },
    forged_liquidation(True),
  )
}

test forged_position_cannot_borrow() fail {
  let self = Transaction {
    ..transaction.placeholder,
    inputs: [
      Input { output_reference: ref, output: forged(pos(drep_a), ada100) },
      pool_input(100_000_000),
    ],
    redeemers: priced(700_000, t0),
    withdrawals: adapter_run,
    outputs: [
      utxo(at(drep_a), loan(10_000_000, later), ada100),
      pool_after(90_000_000, 10_000_000),
    ],
    extra_signatories: [me],
    validity_range: between(t0, later),
  }
  run(Borrow { amount: 10_000_000 }, self)
}

test owner_can_take_back_ada_paid_here_without_a_token() {
  let self = Transaction {
    ..transaction.placeholder,
    inputs: [
      Input {
        output_reference: ref,
        output: forged(loan(5_000_000, t0), ada100),
      },
    ],
    extra_signatories: [me],
  }
  run_with(loan(5_000_000, t0), Withdraw, self)
}

test stranger_cannot_take_ada_paid_here_without_a_token() fail {
  let self = Transaction {
    ..transaction.placeholder,
    inputs: [
      Input { output_reference: ref, output: forged(pos(drep_a), ada100) },
    ],
    extra_signatories: [#"ff"],
  }
  run(Withdraw, self)
}

test withdraw_must_burn_the_token() fail {
  run(Withdraw, Transaction { ..tx([], [me]), mint: assets.zero })
}

test adjust_cannot_take_the_token_out() fail {
  let out = utxo(at(drep_a), pos(drep_a), ada100)
  run(Adjust, tx([Output { ..out, value: assets.from_lovelace(ada100) }], [me]))
}

// Minting

const open_mint = assets.from_asset(lend_hash, position_name, 1)

fn open_tx(outputs: List<Output>, mint: Assets) -> Transaction {
  Transaction { ..transaction.placeholder, outputs, mint }
}

fn mints(self: Transaction) -> Bool {
  lending.mint(cfg, Void, lend_hash, self)
}

test open_a_position_with_no_loan() {
  mints(open_tx([utxo(at(drep_a), pos(drep_a), ada100)], open_mint))
}

test open_with_a_loan_is_refused() fail {
  mints(open_tx([utxo(at(drep_a), loan(1, t0), ada100)], open_mint))
}

test open_at_another_vault_address_is_refused() fail {
  // The datum names drep_b, but the address is drep_a's vault.
  mints(open_tx([utxo(at(drep_a), pos(drep_b), ada100)], open_mint))
}

test open_two_at_once_is_refused() fail {
  let out = utxo(at(drep_a), pos(drep_a), ada100)
  mints(
    open_tx(
      [
        Output {
          ..out,
          value: assets.add(out.value, lend_hash, position_name, 1),
        },
      ],
      assets.from_asset(lend_hash, position_name, 2),
    ),
  )
}

test open_while_spending_a_position_is_refused() fail {
  mints(
    Transaction {
      ..open_tx([utxo(at(drep_a), pos(drep_a), ada100)], open_mint),
      inputs: [
        Input {
          output_reference: ref,
          output: utxo(at(drep_a), pos(drep_a), ada100),
        },
      ],
    },
  )
}

test mint_the_token_to_a_wallet_is_refused() fail {
  let out = utxo(at(drep_a), pos(drep_a), ada100)
  mints(
    open_tx(
      [
        Output {
          ..out,
          address: Address {
            payment_credential: VerificationKey(me),
            stake_credential: None,
          },
        },
      ],
      open_mint,
    ),
  )
}

test mint_another_token_name_is_refused() fail {
  mints(
    open_tx(
      [utxo(at(drep_a), pos(drep_a), ada100)],
      assets.from_asset(lend_hash, "other", 1),
    ),
  )
}

test burning_is_left_to_the_spend() {
  mints(open_tx([], burn_one))
}

// ---------------------------------------------------------------------------
// The interest split, the reserve, and Accrue (docs/interest-and-reserve.md)

/// The settled split: 15% to the DRep pot, 10% to the reserve.
const split = Config { ..cfg, drep_bps: 1_500, treasury_bps: 1_000 }

/// A shard as an input or output with all three figures.
fn shard_with(n: Int, debt: Int, drep_due: Int, reserve: Int) -> Output {
  let d: Data = Shard { ..pool_state.empty_shard, debt, drep_due, reserve }
  Output { ..pool_at(n), datum: InlineDatum(d) }
}

/// One year: 10 tUSD at 10% a year owes 11 tUSD, so 1 tUSD of interest.
const a_year = t0 + 31_536_000_000

fn year_tx(
  held: Position,
  pool: Output,
  outputs: List<Output>,
  to: Int,
  book: Int,
) {
  Transaction {
    ..transaction.placeholder,
    inputs: [
      Input { output_reference: ref, output: utxo(at(drep_a), held, ada100) },
      Input {
        output_reference: OutputReference {
          transaction_id: #"0b",
          output_index: 0,
        },
        output: pool,
      },
    ],
    reference_inputs: [book_set_at(book, to - 60_000)],
    redeemers: priced(700_000, to - 60_000),
    withdrawals: adapter_run,
    outputs,
    extra_signatories: [me],
    validity_range: between(to - 60_000, to),
  }
}

test repaying_interest_shares_it_with_the_pot_and_the_reserve() {
  // 10 owed a year ago is 11 now. Repaying 11 closes it: of the 1 of
  // interest, 0.15 is owed to the DRep pot and 0.10 joins the reserve.
  let held = loan(10_000_000, t0)
  let after = Position { ..held, debt: 0, since: a_year }
  spend_t(
    split,
    Some(held),
    Repay { amount: 11_000_000 },
    ref,
    year_tx(
      held,
      pool_at(50_000_000),
      [
        utxo(at(drep_a), after, ada100),
        shard_with(61_000_000, -10_000_000, 150_000, 100_000),
      ],
      a_year,
      1_000,
    ),
  )
}

test the_split_cannot_be_left_out() fail {
  let held = loan(10_000_000, t0)
  let after = Position { ..held, debt: 0, since: a_year }
  spend_t(
    split,
    Some(held),
    Repay { amount: 11_000_000 },
    ref,
    year_tx(
      held,
      pool_at(50_000_000),
      [
        utxo(at(drep_a), after, ada100),
        shard_with(61_000_000, -10_000_000, 0, 0),
      ],
      a_year,
      1_000,
    ),
  )
}

test the_drep_share_cannot_pass_fifteen_percent() fail {
  let greedy = Config { ..cfg, drep_bps: 1_600, treasury_bps: 0 }
  let held = loan(10_000_000, t0)
  let after = Position { ..held, debt: 0, since: a_year }
  spend_t(
    greedy,
    Some(held),
    Repay { amount: 11_000_000 },
    ref,
    year_tx(
      held,
      pool_at(50_000_000),
      [
        utxo(at(drep_a), after, ada100),
        shard_with(61_000_000, -10_000_000, 160_000, 0),
      ],
      a_year,
      1_000,
    ),
  )
}

test a_touch_moves_the_loan_onto_the_books_rate() {
  // Borrow 1 more after a year at 10%: 11 owed + 1, and from now on 25%.
  let held = loan(10_000_000, t0)
  let after = Position { ..held, debt: 12_000_000, since: a_year, rate: 2_500 }
  spend_t(
    cfg,
    Some(held),
    Borrow { amount: 1_000_000 },
    ref,
    year_tx(
      held,
      pool_at(50_000_000),
      [utxo(at(drep_a), after, ada100), shard_with(49_000_000, 2_000_000, 0, 0)],
      a_year,
      2_500,
    ),
  )
}

test a_touch_cannot_keep_the_old_rate() fail {
  let held = loan(10_000_000, t0)
  let after = Position { ..held, debt: 12_000_000, since: a_year }
  spend_t(
    cfg,
    Some(held),
    Borrow { amount: 1_000_000 },
    ref,
    year_tx(
      held,
      pool_at(50_000_000),
      [utxo(at(drep_a), after, ada100), shard_with(49_000_000, 2_000_000, 0, 0)],
      a_year,
      2_500,
    ),
  )
}

test a_loan_action_needs_the_book() fail {
  let held = loan(10_000_000, t0)
  let after = Position { ..held, debt: 0, since: a_year }
  spend_t(
    cfg,
    Some(held),
    Repay { amount: 11_000_000 },
    ref,
    Transaction {
      ..year_tx(
        held,
        pool_at(50_000_000),
        [
          utxo(at(drep_a), after, ada100),
          shard_with(61_000_000, -10_000_000, 0, 0),
        ],
        a_year,
        1_000,
      ),
      reference_inputs: [],
    },
  )
}

test anyone_may_accrue_a_loan_onto_the_current_rate() {
  // No owner signature; collateral and cash unchanged; the shard records the
  // interest and its split.
  let held = loan(10_000_000, t0)
  let after = Position { ..held, debt: 11_000_000, since: a_year, rate: 4_000 }
  spend_t(
    split,
    Some(held),
    Accrue,
    ref,
    Transaction {
      ..year_tx(
        held,
        pool_at(50_000_000),
        [
          utxo(at(drep_a), after, ada100),
          shard_with(50_000_000, 1_000_000, 150_000, 100_000),
        ],
        a_year,
        4_000,
      ),
      extra_signatories: [],
    },
  )
}

test accrue_cannot_take_collateral() fail {
  let held = loan(10_000_000, t0)
  let after = Position { ..held, debt: 11_000_000, since: a_year, rate: 4_000 }
  spend_t(
    split,
    Some(held),
    Accrue,
    ref,
    Transaction {
      ..year_tx(
        held,
        pool_at(50_000_000),
        [
          utxo(at(drep_a), after, ada100 - 1),
          shard_with(50_000_000, 1_000_000, 150_000, 100_000),
        ],
        a_year,
        4_000,
      ),
      extra_signatories: [],
    },
  )
}

test accrue_cannot_move_the_pools_cash() fail {
  let held = loan(10_000_000, t0)
  let after = Position { ..held, debt: 11_000_000, since: a_year, rate: 4_000 }
  spend_t(
    split,
    Some(held),
    Accrue,
    ref,
    Transaction {
      ..year_tx(
        held,
        pool_at(50_000_000),
        [
          utxo(at(drep_a), after, ada100),
          shard_with(49_000_000, 1_000_000, 150_000, 100_000),
        ],
        a_year,
        4_000,
      ),
      extra_signatories: [],
    },
  )
}

test accrue_on_a_loan_of_nothing_is_refused() fail {
  let held = loan(0, t0)
  let after = Position { ..held, since: a_year, rate: 4_000 }
  spend_t(
    split,
    Some(held),
    Accrue,
    ref,
    year_tx(
      held,
      pool_at(50_000_000),
      [utxo(at(drep_a), after, ada100), shard_with(50_000_000, 0, 0, 0)],
      a_year,
      4_000,
    ),
  )
}

/// A write-off: 100 ADA at 0.70 backs a loan of 80, past everything. The
/// liquidator repays 67 and takes all the collateral (67 * 1.05 / 0.70 is
/// more than 100 ADA); 13 of recorded debt is lost. A reserve of 5 takes 5
/// of it; with 20 it takes all 13 and keeps 7.
fn write_off(reserve_before: Int, reserve_after: Int) -> Bool {
  let held = loan(80_000_000, t0)
  spend_t(
    split,
    Some(held),
    Liquidate { repay: 67_000_000 },
    ref,
    Transaction {
      ..year_tx(
        held,
        shard_with(10_000_000, 80_000_000, 0, reserve_before),
        [shard_with(77_000_000, 0, 0, reserve_after)],
        t0 + 60_000,
        1_000,
      ),
      extra_signatories: [],
      mint: burn_one,
    },
  )
}

test a_write_off_comes_out_of_the_reserve_first() {
  write_off(5_000_000, 0)
}

test a_reserve_large_enough_covers_the_whole_loss() {
  write_off(20_000_000, 7_000_000)
}

test a_write_off_cannot_skip_the_reserve() fail {
  write_off(5_000_000, 5_000_000)
}

// ---------------------------------------------------------------------------
// The loan's weight in interest not yet counted (concredo/pool_state)

test a_borrow_must_record_the_loans_weight() fail {
  // The same borrow as borrow_within_ltv, with the shard's accrual figures
  // left as they were: refused.
  lending.spend(
    cfg,
    Some(pos(drep_a)),
    Borrow { amount: 30_000_000 },
    ref,
    loan_tx(
      pos(drep_a),
      ada100,
      100_000_000,
      [
        utxo(at(drep_a), loan(30_000_000, later), ada100),
        pool_after(70_000_000, 30_000_000),
      ],
      later,
    ),
  )
}

test a_borrow_records_the_loans_weight() {
  let next = Position { ..loan(30_000_000, later), rate: 1_000 }
  lending.spend(
    cfg,
    Some(pos(drep_a)),
    Borrow { amount: 30_000_000 },
    ref,
    loan_tx(
      pos(drep_a),
      ada100,
      100_000_000,
      [
        utxo(at(drep_a), next, ada100),
        touched(pool_after(70_000_000, 30_000_000), pos(drep_a), next),
      ],
      later,
    ),
  )
}

// The book's rate must be fresh (review M1): set no longer than rate_max_age
// before the transaction's lower bound.

fn borrow_with_book_set_at(rate_at: Int) -> Bool {
  let held = loan(10_000_000, t0)
  let after = Position { ..held, debt: 12_000_000, since: a_year, rate: 2_500 }
  let self = year_tx(
    held,
    pool_at(50_000_000),
    [utxo(at(drep_a), after, ada100), shard_with(49_000_000, 2_000_000, 0, 0)],
    a_year,
    2_500,
  )
  spend_t(
    cfg,
    Some(held),
    Borrow { amount: 1_000_000 },
    ref,
    Transaction { ..self, reference_inputs: [book_set_at(2_500, rate_at)] },
  )
}

test a_loan_takes_a_book_rate_set_up_to_the_limit_ago() {
  borrow_with_book_set_at(a_year - 60_000 - 3_600_000)
}

test a_loan_refuses_a_stale_book_rate() fail {
  borrow_with_book_set_at(a_year - 60_000 - 3_600_001)
}

// A stale book never blocks paying down or liquidating part of a loan (review
// C3, option B): the loan keeps its own rate (10%). A fresh book
// still sets the rate, and the book must always be shown.

const stale_book_at = t0 - 3_600_001

/// Repay 10 of a 30 loan, the book at 25%, set at `rate_at`; the loan comes
/// out at `rate`. Leave the book out with `book: False`.
fn repay_with_book(rate_at: Int, rate: Int, book: Bool) -> Bool {
  let held = loan(30_000_000, t0)
  let left = owed(cfg, held, later) - 10_000_000
  let self = loan_tx(
    held,
    ada100,
    70_000_000,
    [
      utxo(at(drep_a), Position { ..loan(left, later), rate }, ada100),
      pool_after(80_000_000, left - 30_000_000),
    ],
    later,
  )
  run_with(
    held,
    Repay { amount: 10_000_000 },
    Transaction {
      ..self,
      reference_inputs: if book {
        [book_set_at(2_500, rate_at)]
      } else {
        []
      },
    },
  )
}

test repay_with_a_stale_book_keeps_the_loans_rate() {
  repay_with_book(stale_book_at, 1_000, True)
}

test repay_with_a_stale_book_cannot_take_its_rate() fail {
  repay_with_book(stale_book_at, 2_500, True)
}

test repay_with_a_fresh_book_takes_its_rate() {
  repay_with_book(t0 - 3_600_000, 2_500, True)
}

test repay_with_a_fresh_book_cannot_keep_the_old_rate() fail {
  repay_with_book(t0 - 3_600_000, 1_000, True)
}

test repay_without_the_book_is_refused() fail {
  repay_with_book(t0, 1_000, False)
}

/// Liquidate 22.5 of the 45 loan at 0.60, the book at 25%, set at `rate_at`;
/// the loan comes out at `rate`.
fn liquidate_with_book(rate_at: Int, rate: Int) -> Bool {
  let self = liq_tx(
    600_000,
    t0,
    100_000_000,
    [
      utxo(
        at(drep_a),
        Position { ..loan(due45 - 22_500_000, later), rate },
        60_625_000,
      ),
      pool_after(122_500_000, due45 - 22_500_000 - 45_000_000),
    ],
  )
  liq(
    22_500_000,
    Transaction { ..self, reference_inputs: [book_set_at(2_500, rate_at)] },
  )
}

test partial_liquidation_with_a_stale_book_keeps_the_loans_rate() {
  liquidate_with_book(stale_book_at, 1_000)
}

test partial_liquidation_with_a_stale_book_cannot_take_its_rate() fail {
  liquidate_with_book(stale_book_at, 2_500)
}

test partial_liquidation_with_a_fresh_book_takes_its_rate() {
  liquidate_with_book(t0, 2_500)
}

/// Accrue still needs a fresh book: moving a loan onto the current rate waits.
fn accrue_with_book(rate_at: Int) -> Bool {
  let held = loan(30_000_000, t0)
  let self = loan_tx(
    held,
    ada100,
    70_000_000,
    [
      utxo(
        at(drep_a),
        Position { ..loan(owed(cfg, held, later), later), rate: 2_500 },
        ada100,
      ),
      pool_after(70_000_000, owed(cfg, held, later) - 30_000_000),
    ],
    later,
  )
  run_with(
    held,
    Accrue,
    Transaction { ..self, reference_inputs: [book_set_at(2_500, rate_at)] },
  )
}

test accrue_with_a_fresh_book() {
  accrue_with_book(t0)
}

test accrue_refuses_a_stale_book() fail {
  accrue_with_book(stale_book_at)
}
