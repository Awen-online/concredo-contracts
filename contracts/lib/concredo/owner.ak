//// Who may act for a vault or position owner.
////
//// An owner is a credential. A key owner approves by signing. A script owner
//// approves by running: the transaction withdraws (usually 0) from the
//// script's reward account, so the ledger runs that script, which decides for
//// itself what it allows (for example: repay and add collateral, never
//// withdraw). The script's stake credential must be registered for that.

use aiken/collection/list
use aiken/collection/pairs
use cardano/address.{Credential, Script, VerificationKey}
use cardano/transaction.{Transaction}

pub fn approves(owner: Credential, self: Transaction) -> Bool {
  when owner is {
    VerificationKey(key) -> list.has(self.extra_signatories, key)
    Script(hash) -> pairs.has_key(self.withdrawals, Script(hash))
  }
}

// ---------------------------------------------------------------------------
// Tests

const key = #"0000000000000000000000000000000000000000000000000000aaaa"

const agent = #"0000000000000000000000000000000000000000000000000000cccc"

test a_key_owner_approves_by_signing() {
  approves(
    VerificationKey(key),
    Transaction { ..transaction.placeholder, extra_signatories: [key] },
  )
}

test a_key_owner_without_a_signature_does_not() {
  !approves(VerificationKey(key), transaction.placeholder)
}

test a_script_owner_approves_by_running() {
  approves(
    Script(agent),
    Transaction {
      ..transaction.placeholder,
      withdrawals: [Pair(Script(agent), 0)],
    },
  )
}

test a_script_owner_that_did_not_run_does_not() {
  !approves(Script(agent), transaction.placeholder)
}

test a_signature_by_the_scripts_hash_is_not_the_script() {
  !approves(
    Script(agent),
    Transaction { ..transaction.placeholder, extra_signatories: [agent] },
  )
}

test another_scripts_withdrawal_is_not_the_owner() {
  !approves(
    Script(agent),
    Transaction {
      ..transaction.placeholder,
      withdrawals: [Pair(Script(key), 0)],
    },
  )
}

test a_key_withdrawal_under_the_same_hash_is_not_a_script_owner() {
  !approves(
    Script(agent),
    Transaction {
      ..transaction.placeholder,
      withdrawals: [Pair(VerificationKey(agent), 0)],
    },
  )
}
