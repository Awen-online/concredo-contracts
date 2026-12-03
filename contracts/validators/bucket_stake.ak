//// Vault stake validator.
////
//// One instance per depositor for each DRep and stake pool pair they use. The
//// owner's key hash, the DRep credential and the pool (a list holding exactly
//// one pool) are validator parameters, so they are part of the script hash:
//// anyone can rebuild the hash from this code plus the published parameters
//// and see whose it is and which DRep and pool it is bound to.
////
//// Delegation is fixed by the script and open to anyone to submit, because
//// every accepted certificate leads to the same state. Staking rewards land
//// in this credential's own account. The owner may withdraw them anywhere.
//// Anyone else may withdraw them only into the owner's sweep address (the
//// owner's credential as payment part, this vault as stake part), so they
//// reach the owner's wallet still staked and voting through this vault.
////
//// Handlers used by a stake credential under Plutus V3:
////   publish  : certificates naming this credential
////   withdraw : reward withdrawals from this credential
//// Everything else falls through to `else` and fails.

use aiken/collection/list
use aiken/collection/pairs
use aiken/fuzz
use cardano/address.{Address, Credential, Inline, Script, VerificationKey}
use cardano/assets
use cardano/certificate.{
  AlwaysAbstain, AlwaysNoConfidence, Certificate, DelegateBlockProduction,
  DelegateBoth, DelegateCredential, DelegateVote, RegisterAndDelegateCredential,
  RegisterCredential, Registered, StakePoolId, UnregisterCredential,
}
use cardano/transaction.{Output, Transaction}
use concredo/bucket
use concredo/identity.{Holder}
use concredo/owner

validator bucket_stake(holder: Holder, approved_pools: List<StakePoolId>) {
  publish(_redeemer: Data, certificate: Certificate, self: Transaction) {
    when certificate is {
      // Closing the vault returns its deposit; only the owner may. The ledger
      // refuses it while rewards are waiting. Positions left at the vault keep
      // their ADA but stop counting for the DRep, so the app refuses to build it
      // while the owner has one there.
      UnregisterCredential { .. } -> owner.approves(holder.owner, self)
      _ -> bucket.certificate_allowed(holder.drep, approved_pools, certificate)
    }
  }

  // The rewards are the owner's. The owner may take them anywhere. Anyone
  // (a keeper, a friend, the owner's own bot) may sweep them, but only to the
  // owner's sweep address and in full, so the protocol still has no path to
  // them. A zero withdrawal by a stranger is refused, so this script is
  // never an observer anyone can run for free.
  withdraw(_redeemer: Data, account: Credential, self: Transaction) {
    or {
      owner.approves(holder.owner, self),
      swept_to_owner(holder.owner, account, self),
    }
  }

  else(_) {
    fail
  }
}

/// The owner's sweep address: their credential pays, this vault stakes.
pub fn sweep_address(owner: Credential, vault: Credential) -> Address {
  Address { payment_credential: owner, stake_credential: Some(Inline(vault)) }
}

/// True when this transaction withdraws a positive amount from `vault` and
/// one output pays at least that much ADA to the owner's sweep address.
fn swept_to_owner(
  owner: Credential,
  vault: Credential,
  self: Transaction,
) -> Bool {
  when pairs.get_first(self.withdrawals, vault) is {
    Some(amount) -> {
      let to = sweep_address(owner, vault)
      and {
        amount > 0,
        list.any(
          self.outputs,
          fn(o) { o.address == to && assets.lovelace_of(o.value) >= amount },
        ),
      }
    }
    None -> False
  }
}

// ---------------------------------------------------------------------------
// Test fixtures

const drep_a: Credential =
  VerificationKey(#"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")

const drep_b: Credential =
  VerificationKey(#"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")

const owner_a = #"0000000000000000000000000000000000000000000000000000aaaa"

const holder_a = Holder { owner: VerificationKey(owner_a), drep: drep_a }

const pool_ok: StakePoolId =
  #"11111111111111111111111111111111111111111111111111111111"

const pool_bad: StakePoolId =
  #"22222222222222222222222222222222222222222222222222222222"

const self_cred: Credential =
  Script(#"cccccccccccccccccccccccccccccccccccccccccccccccccccccccc")

fn run(cert: Certificate) -> Bool {
  bucket_stake.publish(holder_a, [pool_ok], Void, cert, transaction.placeholder)
}

// ---------------------------------------------------------------------------
// Unit tests

test vote_to_own_drep_is_allowed() {
  run(
    DelegateCredential {
      credential: self_cred,
      delegate: DelegateVote(Registered(drep_a)),
    },
  )
}

test vote_to_other_drep_is_refused() fail {
  run(
    DelegateCredential {
      credential: self_cred,
      delegate: DelegateVote(Registered(drep_b)),
    },
  )
}

test always_abstain_is_refused() fail {
  run(
    DelegateCredential {
      credential: self_cred,
      delegate: DelegateVote(AlwaysAbstain),
    },
  )
}

test always_no_confidence_is_refused() fail {
  run(
    DelegateCredential {
      credential: self_cred,
      delegate: DelegateVote(AlwaysNoConfidence),
    },
  )
}

test approved_pool_is_allowed() {
  run(
    DelegateCredential {
      credential: self_cred,
      delegate: DelegateBlockProduction(pool_ok),
    },
  )
}

test unapproved_pool_is_refused() fail {
  run(
    DelegateCredential {
      credential: self_cred,
      delegate: DelegateBlockProduction(pool_bad),
    },
  )
}

test register_and_delegate_both_is_allowed() {
  run(
    RegisterAndDelegateCredential {
      credential: self_cred,
      delegate: DelegateBoth {
        stake_pool: pool_ok,
        delegate_representative: Registered(drep_a),
      },
      deposit: 2_000_000,
    },
  )
}

test delegate_both_with_bad_pool_is_refused() fail {
  run(
    DelegateCredential {
      credential: self_cred,
      delegate: DelegateBoth {
        stake_pool: pool_bad,
        delegate_representative: Registered(drep_a),
      },
    },
  )
}

test both_to_own_drep_and_pool_is_allowed() {
  run(
    DelegateCredential {
      credential: self_cred,
      delegate: DelegateBoth {
        stake_pool: pool_ok,
        delegate_representative: Registered(drep_a),
      },
    },
  )
}

test both_with_always_abstain_is_refused() fail {
  run(
    DelegateCredential {
      credential: self_cred,
      delegate: DelegateBoth {
        stake_pool: pool_ok,
        delegate_representative: AlwaysAbstain,
      },
    },
  )
}

// A vault must name exactly one pool. With none, or with two, it approves
// nothing, not even a vote for its own DRep.
test vault_with_no_pool_approves_nothing() fail {
  bucket_stake.publish(
    holder_a,
    [],
    Void,
    DelegateCredential {
      credential: self_cred,
      delegate: DelegateVote(Registered(drep_a)),
    },
    transaction.placeholder,
  )
}

test vault_with_two_pools_approves_nothing() fail {
  bucket_stake.publish(
    holder_a,
    [pool_ok, pool_bad],
    Void,
    DelegateCredential {
      credential: self_cred,
      delegate: DelegateBlockProduction(pool_ok),
    },
    transaction.placeholder,
  )
}

test deregistration_by_a_stranger_is_refused() fail {
  run(UnregisterCredential { credential: self_cred, refund: Never })
}

test the_owner_can_close_the_vault() {
  bucket_stake.publish(
    holder_a,
    [pool_ok],
    Void,
    UnregisterCredential { credential: self_cred, refund: Never },
    Transaction { ..transaction.placeholder, extra_signatories: [owner_a] },
  )
}

test plain_registration_is_refused() fail {
  run(RegisterCredential { credential: self_cred, deposit: Never })
}

fn claim(signers: List<ByteArray>) -> Bool {
  bucket_stake.withdraw(
    holder_a,
    [pool_ok],
    Void,
    self_cred,
    Transaction { ..transaction.placeholder, extra_signatories: signers },
  )
}

test owner_can_claim_rewards() {
  claim([owner_a])
}

test owner_can_claim_alongside_other_signers() {
  claim([#"ff", owner_a])
}

test stranger_cannot_claim_rewards() fail {
  claim([#"0000000000000000000000000000000000000000000000000000bbbb"])
}

test nobody_signing_cannot_claim_rewards() fail {
  claim([])
}

// A certificate needs no signature from anyone, the owner included: the
// script decides, and it only ever accepts the one DRep and the one pool.
test delegation_needs_no_owner_signature() {
  run(
    DelegateCredential {
      credential: self_cred,
      delegate: DelegateBoth {
        stake_pool: pool_ok,
        delegate_representative: Registered(drep_a),
      },
    },
  )
}

// ---------------------------------------------------------------------------
// Property tests

/// No DRep other than the bucket's own is ever accepted.
test prop_foreign_drep_always_refused(key via fuzz.bytearray_fixed(28)) {
  let target = VerificationKey(key)
  let cert = DelegateCredential {
    credential: self_cred,
    delegate: DelegateVote(Registered(target)),
  }
  run(cert) == ( target == drep_a )
}

/// Only the owner's signature ever releases the rewards.
test prop_only_the_owner_claims(key via fuzz.bytearray_fixed(28)) {
  claim([key]) == ( key == owner_a )
}

/// No pool other than the vault's own is ever accepted.
test prop_unlisted_pool_always_refused(pool via fuzz.bytearray_fixed(28)) {
  let cert = DelegateCredential {
    credential: self_cred,
    delegate: DelegateBlockProduction(pool),
  }
  run(cert) == ( pool == pool_ok )
}

// Owner as a script

const agent = #"0000000000000000000000000000000000000000000000000000cccc"

fn agent_claim(
  withdrawals: Pairs<Credential, Int>,
  signers: List<ByteArray>,
) -> Bool {
  bucket_stake.withdraw(
    Holder { owner: Script(agent), drep: drep_a },
    [pool_ok],
    Void,
    self_cred,
    Transaction {
      ..transaction.placeholder,
      withdrawals,
      extra_signatories: signers,
    },
  )
}

test a_script_owner_claims_rewards_by_running() {
  agent_claim([Pair(Script(agent), 0)], [])
}

test a_script_owner_that_did_not_run_cannot_claim() fail {
  agent_claim([], [agent])
}

// Reward sweep: anyone may withdraw, only into the owner's sweep address.

const owner_key = VerificationKey(owner_a)

fn sweep_tx(
  amount: Int,
  outputs: List<Output>,
  signers: List<ByteArray>,
) -> Bool {
  bucket_stake.withdraw(
    holder_a,
    [pool_ok],
    Void,
    self_cred,
    Transaction {
      ..transaction.placeholder,
      withdrawals: [Pair(self_cred, amount)],
      outputs,
      extra_signatories: signers,
    },
  )
}

fn pay(address: Address, lovelace: Int) -> Output {
  Output {
    address,
    value: assets.from_lovelace(lovelace),
    datum: transaction.NoDatum,
    reference_script: None,
  }
}

test a_stranger_may_sweep_rewards_to_the_owner() {
  sweep_tx(5_000_000, [pay(sweep_address(owner_key, self_cred), 5_000_000)], [])
}

test a_sweep_may_pay_the_owner_more_than_the_rewards() {
  sweep_tx(5_000_000, [pay(sweep_address(owner_key, self_cred), 7_000_000)], [])
}

test a_sweep_that_pays_the_owner_less_is_refused() fail {
  sweep_tx(5_000_000, [pay(sweep_address(owner_key, self_cred), 4_999_999)], [])
}

test a_sweep_to_the_owner_with_another_stake_part_is_refused() fail {
  sweep_tx(
    5_000_000,
    [
      pay(
        Address {
          payment_credential: owner_key,
          stake_credential: Some(Inline(VerificationKey(#"ee"))),
        },
        5_000_000,
      ),
    ],
    [],
  )
}

test a_sweep_to_the_owner_with_no_stake_part_is_refused() fail {
  sweep_tx(
    5_000_000,
    [
      pay(
        Address { payment_credential: owner_key, stake_credential: None },
        5_000_000,
      ),
    ],
    [],
  )
}

test a_sweep_to_someone_else_is_refused() fail {
  sweep_tx(
    5_000_000,
    [pay(sweep_address(VerificationKey(#"ee"), self_cred), 5_000_000)],
    [],
  )
}

test a_strangers_zero_withdrawal_is_refused() fail {
  sweep_tx(0, [pay(sweep_address(owner_key, self_cred), 0)], [])
}

test the_owner_may_still_take_rewards_anywhere() {
  sweep_tx(
    5_000_000,
    [
      pay(
        Address {
          payment_credential: VerificationKey(#"ee"),
          stake_credential: None,
        },
        5_000_000,
      ),
    ],
    [owner_a],
  )
}

test a_script_owner_is_swept_to_its_own_sweep_address() {
  bucket_stake.withdraw(
    Holder { owner: Script(agent), drep: drep_a },
    [pool_ok],
    Void,
    self_cred,
    Transaction {
      ..transaction.placeholder,
      withdrawals: [Pair(self_cred, 5_000_000)],
      outputs: [pay(sweep_address(Script(agent), self_cred), 5_000_000)],
    },
  )
}
