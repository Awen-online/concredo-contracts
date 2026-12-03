//// Stablecoin pool.
////
//// One UTxO at this script holds the pool token and the stablecoin that
//// borrowers draw. It can be spent two ways:
////   Lend   : alongside a lending position. The lending validator checks the
////            pool's continuing output and that the stablecoin moved by exactly
////            the amount borrowed or repaid.
////   Supply : by anyone, to add stablecoin. Nothing else may change.
////   Lender : alongside a spend of the book (book.ak), which checks lender
////            deposits and redemptions against shares.
//// A loan action and a lender action never share a transaction: each checks
//// the shard's stablecoin change on its own, so together one payment could be
//// counted twice (once as a repayment, once as a deposit buying shares).
////   Collect: by anyone, alone: one shard pays what it owes outside the
////            lenders. Up to its `drep_due` goes to the DRep pot address, and
////            its reserve above `reserve_floor` to the treasury address, both
////            fixed here. Only outputs with no datum and no reference script
////            count as paid. Nothing else changes (docs/interest-and-reserve.md).
//// There is no admin key: stablecoin leaves only through a loan, a lender
//// redemption checked by the book, or Collect to those two addresses.

use aiken/collection/list
use cardano/address.{Address, Script, VerificationKey}
use cardano/assets
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Transaction,
}
use concredo/asset.{Asset}
use concredo/pool_action.{Collect, Lend, Lender, PoolAction, Supply}
use concredo/pool_state.{Shard}

validator pool(
  lending: ByteArray,
  stable: Asset,
  pool_token: Asset,
  book_token: Asset,
  drep_pot: Address,
  treasury: Address,
  reserve_floor: Int,
) {
  spend(
    _datum: Option<Data>,
    action: PoolAction,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    expect Some(own_input) = transaction.find_input(self.inputs, own_ref)
    let own = own_input.output
    and {
      asset.quantity(own.value, pool_token) == 1,
      when action is {
        Lend -> and {
            list.any(
              self.inputs,
              fn(i) { i.output.address.payment_credential == Script(lending) },
            ),
            !list.any(
              self.inputs,
              fn(i) { asset.quantity(i.output.value, book_token) == 1 },
            ),
          }
        Lender -> and {
            list.any(
              self.inputs,
              fn(i) { asset.quantity(i.output.value, book_token) == 1 },
            ),
            !list.any(
              self.inputs,
              fn(i) { i.output.address.payment_credential == Script(lending) },
            ),
          }
        Collect -> {
          // The only shard, the only pool or book input, no loan alongside.
          expect [_] = list.filter(
            self.inputs,
            fn(i) { asset.quantity(i.output.value, pool_token) > 0 },
          )
          expect [out] = list.filter(
            self.outputs,
            fn(o) { asset.quantity(o.value, pool_token) > 0 },
          )
          expect InlineDatum(raw_in) = own.datum
          expect was: Shard = raw_in
          expect InlineDatum(raw_out) = out.datum
          expect next: Shard = raw_out
          let to_drep = was.drep_due - next.drep_due
          let to_treasury = was.reserve - next.reserve
          // Only plain outputs count: the full address (stake part too), no
          // datum and no reference script. An output with a datum is not pot
          // money: the DRep share contract reads a datum at its address as a
          // Payout, and a forged one would let anyone take the share (audit
          // C1, November 30, 2026).
          let paid = fn(a: Address) {
            list.foldl(
              self.outputs,
              0,
              fn(o, acc) {
                if and {
                  o.address == a,
                  o.datum == NoDatum,
                  o.reference_script == None,
                } {
                  acc + asset.quantity(o.value, stable)
                } else {
                  acc
                }
              },
            )
          }
          and {
            !list.any(
              self.inputs,
              fn(i) {
                or {
                  i.output.address.payment_credential == Script(lending),
                  asset.quantity(i.output.value, book_token) == 1,
                }
              },
            ),
            out.address == own.address,
            out.reference_script == own.reference_script,
            next.debt == was.debt,
            next.slope == was.slope,
            next.intercept == was.intercept,
            to_drep >= 0,
            to_treasury >= 0,
            to_drep + to_treasury > 0,
            next.drep_due >= 0,
            // Only the reserve above the floor may leave.
            to_treasury == 0 || next.reserve >= reserve_floor,
            out.value == asset.shifted(
              own.value,
              stable,
              -(to_drep + to_treasury),
            ),
            if drep_pot == treasury {
              paid(drep_pot) >= to_drep + to_treasury
            } else {
              and {
                paid(drep_pot) >= to_drep,
                paid(treasury) >= to_treasury,
              }
            },
          }
        }
        Supply -> {
          expect [out] = list.filter(
            self.outputs,
            fn(o) { asset.quantity(o.value, pool_token) > 0 },
          )
          let delta = asset.quantity(out.value, stable) - asset.quantity(
            own.value,
            stable,
          )
          and {
            delta > 0,
            out.address == own.address,
            out.datum == own.datum,
            out.reference_script == own.reference_script,
            out.value == asset.shifted(own.value, stable, delta),
          }
        }
      },
    }
  }

  else(_) {
    fail
  }
}

// ---------------------------------------------------------------------------
// Tests

const usd = Asset { policy: #"aa", name: "tUSD" }

const tok = Asset { policy: #"bb", name: "POOL" }

const book_tok = Asset { policy: #"bb", name: "BOOK" }

const lend_hash = #"1e1e"

const here =
  Address { payment_credential: Script(#"0909"), stake_credential: None }

const ref = OutputReference { transaction_id: #"00", output_index: 0 }

const pot =
  Address { payment_credential: VerificationKey(#"d0"), stake_credential: None }

const vault =
  Address { payment_credential: VerificationKey(#"7e"), stake_credential: None }

fn holding(n: Int) -> Output {
  Output {
    address: here,
    value: assets.from_lovelace(2_000_000)
      |> assets.add(tok.policy, tok.name, 1)
      |> assets.add(usd.policy, usd.name, n),
    datum: InlineDatum(Void),
    reference_script: None,
  }
}

fn spend(action: PoolAction, extra: List<Input>, outputs: List<Output>) -> Bool {
  let self = Transaction {
    ..transaction.placeholder,
    inputs: [Input { output_reference: ref, output: holding(100) }, ..extra],
    outputs,
  }
  pool.spend(
    lend_hash,
    usd,
    tok,
    book_tok,
    pot,
    vault,
    10,
    None,
    action,
    ref,
    self,
  )
}

test supply_adds_stablecoin() {
  spend(Supply, [], [holding(150)])
}

test supply_cannot_take_stablecoin() fail {
  spend(Supply, [], [holding(50)])
}

test supply_cannot_move_the_pool() fail {
  spend(
    Supply,
    [],
    [
      Output {
        ..holding(150),
        address: Address {
          payment_credential: VerificationKey(#"ff"),
          stake_credential: None,
        },
      },
    ],
  )
}

test lend_needs_a_lending_input() fail {
  spend(Lend, [], [holding(50)])
}

test lend_with_a_lending_input() {
  let position = Input {
    output_reference: OutputReference { transaction_id: #"01", output_index: 0 },
    output: Output {
      ..holding(0),
      address: Address {
        payment_credential: Script(lend_hash),
        stake_credential: None,
      },
    },
  }
  spend(Lend, [position], [holding(50)])
}

// A loan action and a lender action in one transaction (audit, November 20, 2026).

const book_input =
  Input {
    output_reference: OutputReference { transaction_id: #"b0", output_index: 0 },
    output: Output {
      address: Address {
        payment_credential: Script(#"b00c"),
        stake_credential: None,
      },
      value: assets.from_lovelace(2_000_000)
        |> assets.add(book_tok.policy, book_tok.name, 1),
      datum: InlineDatum(Void),
      reference_script: None,
    },
  }

const lending_input =
  Input {
    output_reference: OutputReference { transaction_id: #"1e", output_index: 0 },
    output: Output {
      address: Address {
        payment_credential: Script(lend_hash),
        stake_credential: None,
      },
      value: assets.from_lovelace(2_000_000),
      datum: InlineDatum(Void),
      reference_script: None,
    },
  }

test lend_with_a_position() {
  spend(Lend, [lending_input], [])
}

test lender_with_the_book() {
  spend(Lender, [book_input], [])
}

test lend_alongside_the_book_is_refused() fail {
  spend(Lend, [lending_input, book_input], [])
}

test lender_alongside_a_position_is_refused() fail {
  spend(Lender, [book_input, lending_input], [])
}

// Collect: a shard with 100 cash that owes 6 to the DRep pot and holds 25 of
// reserve, against a floor of 10.

fn owing(cash: Int, drep_due: Int, reserve: Int) -> Output {
  let d: Data = Shard { ..pool_state.empty_shard, debt: 40, drep_due, reserve }
  Output { ..holding(cash), datum: InlineDatum(d) }
}

fn pay(a: Address, n: Int) -> Output {
  Output {
    address: a,
    value: assets.from_lovelace(1_500_000)
      |> assets.add(usd.policy, usd.name, n),
    datum: NoDatum,
    reference_script: None,
  }
}

fn collect(outputs: List<Output>, extra: List<Input>) -> Bool {
  let self = Transaction {
    ..transaction.placeholder,
    inputs: [
      Input { output_reference: ref, output: owing(100, 6, 25) },
      ..extra
    ],
    outputs,
  }
  pool.spend(
    lend_hash,
    usd,
    tok,
    book_tok,
    pot,
    vault,
    10,
    None,
    Collect,
    ref,
    self,
  )
}

test collect_pays_the_pot_and_the_reserve_above_the_floor() {
  collect([owing(79, 0, 10), pay(pot, 6), pay(vault, 15)], [])
}

test collect_may_pay_the_pot_alone() {
  collect([owing(94, 0, 25), pay(pot, 6)], [])
}

test collect_cannot_take_the_reserve_below_the_floor() fail {
  collect([owing(78, 0, 9), pay(pot, 6), pay(vault, 16)], [])
}

test collect_cannot_keep_what_it_takes() fail {
  collect([owing(79, 0, 10), pay(pot, 6)], [])
}

test collect_cannot_pay_anyone_else() fail {
  collect([owing(79, 0, 10), pay(pot, 6), pay(here, 15)], [])
}

test collect_cannot_change_the_debt() fail {
  let d: Data = Shard { ..pool_state.empty_shard, reserve: 25 }
  collect([Output { ..holding(94), datum: InlineDatum(d) }, pay(pot, 6)], [])
}

test collect_cannot_ride_on_a_loan() fail {
  collect([owing(94, 0, 25), pay(pot, 6)], [lending_input])
}

test collect_cannot_overpay_the_pot() fail {
  collect([owing(93, -1, 25), pay(pot, 7)], [])
}

test collect_cannot_change_the_pending_interest_figures() fail {
  let d: Data = Shard {
    ..pool_state.empty_shard,
    debt: 40,
    drep_due: 0,
    reserve: 10,
    intercept: 1,
  }
  collect(
    [
      Output { ..holding(79), datum: InlineDatum(d) },
      pay(pot, 6),
      pay(vault, 15),
    ],
    [],
  )
}

// Audit C1 (November 30, 2026): an output with a datum or a reference script
// at the pot or treasury address is not a payment. Otherwise a forged Payout
// could be paid to the DRep share contract and claimed.

fn forged(a: Address, n: Int) -> Output {
  let d: Data = 0
  Output { ..pay(a, n), datum: InlineDatum(d) }
}

test collect_with_plain_outputs_passes() {
  collect([owing(79, 0, 10), pay(pot, 6), pay(vault, 15)], [])
}

test collect_cannot_pay_the_pot_with_an_inline_datum() fail {
  collect([owing(79, 0, 10), forged(pot, 6), pay(vault, 15)], [])
}

test collect_cannot_pay_the_pot_with_a_datum_hash() fail {
  collect(
    [
      owing(79, 0, 10),
      Output { ..pay(pot, 6), datum: transaction.DatumHash(#"cc") },
      pay(vault, 15),
    ],
    [],
  )
}

test collect_cannot_pay_the_treasury_with_a_datum() fail {
  collect([owing(79, 0, 10), pay(pot, 6), forged(vault, 15)], [])
}

test collect_cannot_pay_the_pot_with_a_reference_script() fail {
  collect(
    [
      owing(79, 0, 10),
      Output { ..pay(pot, 6), reference_script: Some(#"dd") },
      pay(vault, 15),
    ],
    [],
  )
}

test collect_counts_a_plain_output_beside_a_forged_one() {
  // The forged output is ignored, not fatal: the plain one still pays.
  collect([owing(79, 0, 10), forged(pot, 1), pay(pot, 6), pay(vault, 15)], [])
}

test collect_does_not_count_a_forged_output_toward_the_share() fail {
  collect([owing(79, 0, 10), forged(pot, 3), pay(pot, 3), pay(vault, 15)], [])
}

test collect_cannot_pay_a_pot_with_another_stake_part() fail {
  let other = Address {
    payment_credential: pot.payment_credential,
    stake_credential: Some(address.Inline(VerificationKey(#"ee"))),
  }
  collect([owing(79, 0, 10), pay(other, 6), pay(vault, 15)], [])
}
