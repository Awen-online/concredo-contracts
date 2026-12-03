//// The pool's own tokens: one book token ("BOOK") and the pool tokens
//// ("POOL") that mark each shard.
////
//// Before November 20, 2026 both were minted under a native policy held by the
//// test key, so whoever held it could mint a second book (whose lender shares
//// would share a name with the first book's) or extra pool tokens for shards
//// the book never counted. This policy takes that power away:
////
////   BOOK : exactly one, ever. Minting it must spend `seed`, a UTxO chosen when
////          the pool opens, which can only be spent once.
////   POOL : only in the transaction that mints BOOK (the opening), or in one
////          that spends the book (book.ak decides how many: one for AddShard,
////          none for Deposit or Redeem, one per shard at the opening).
////   Never burned; no other names.
////
//// The opening transaction is the deployer's, once, and public: anyone can
//// check that the book and every first shard landed where book.ak requires
//// (the book's Open handler checks it whenever it runs).

use aiken/collection/dict
use aiken/collection/list
use cardano/address.{Address, VerificationKey}
use cardano/assets.{Assets, PolicyId}
use cardano/transaction.{Input, NoDatum, Output, OutputReference, Transaction}

pub const book_name = "BOOK"

pub const pool_name = "POOL"

validator pool_tokens(seed: OutputReference) {
  mint(_redeemer: Data, me: PolicyId, self: Transaction) {
    let book_minted = assets.quantity_of(self.mint, me, book_name)
    let pools_minted = assets.quantity_of(self.mint, me, pool_name)
    and {
      list.all(
        dict.to_pairs(assets.tokens(self.mint, me)),
        fn(p) {
          let Pair(name, q) = p
          and {
            or {
              name == book_name,
              name == pool_name,
            },
            q > 0,
          }
        },
      ),
      or {
        book_minted == 0,
        and {
          book_minted == 1,
          list.any(self.inputs, fn(i) { i.output_reference == seed }),
        },
      },
      or {
        pools_minted == 0,
        book_minted == 1,
        list.any(
          self.inputs,
          fn(i) { assets.quantity_of(i.output.value, me, book_name) == 1 },
        ),
      },
    }
  }

  else(_) {
    fail
  }
}

// ---------------------------------------------------------------------------
// Tests

const seed_ref = OutputReference { transaction_id: #"5eed", output_index: 0 }

const me_h = #"70c5"

fn input(r: OutputReference, value: Assets) -> Input {
  Input {
    output_reference: r,
    output: Output {
      address: Address {
        payment_credential: VerificationKey(#"00"),
        stake_credential: None,
      },
      value,
      datum: NoDatum,
      reference_script: None,
    },
  }
}

fn mints(inputs: List<Input>, mint: Assets) -> Bool {
  pool_tokens.mint(
    seed_ref,
    Void,
    me_h,
    Transaction { ..transaction.placeholder, inputs, mint },
  )
}

const ada = assets.from_lovelace(5_000_000)

const other_ref = OutputReference { transaction_id: #"0123", output_index: 1 }

test open_mints_the_book_and_first_pool_tokens() {
  mints(
    [input(seed_ref, ada)],
    assets.from_asset(me_h, book_name, 1) |> assets.add(me_h, pool_name, 3),
  )
}

test book_without_the_seed_is_refused() fail {
  mints([input(other_ref, ada)], assets.from_asset(me_h, book_name, 1))
}

test two_books_are_refused() fail {
  mints([input(seed_ref, ada)], assets.from_asset(me_h, book_name, 2))
}

test pool_token_with_the_book_spent() {
  mints(
    [input(other_ref, assets.add(ada, me_h, book_name, 1))],
    assets.from_asset(me_h, pool_name, 1),
  )
}

test pool_token_without_the_book_is_refused() fail {
  mints([input(other_ref, ada)], assets.from_asset(me_h, pool_name, 1))
}

test other_names_are_refused() fail {
  mints([input(seed_ref, ada)], assets.from_asset(me_h, "SHARE", 1))
}

test burning_is_refused() fail {
  mints(
    [input(other_ref, assets.add(ada, me_h, book_name, 1))],
    assets.from_asset(me_h, pool_name, -1),
  )
}
