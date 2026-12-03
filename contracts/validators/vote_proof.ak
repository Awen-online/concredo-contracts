//// Vote proof: shows a script can see a DRep's vote cast in the same
//// transaction, with no attester.
////
//// A DRep votes in a transaction that also withdraws 0 from this script's
//// reward account, with the claim (which DRep, which governance action) as
//// redeemer. The script passes only if the transaction itself carries that
//// DRep's vote on that action. The ledger refuses votes on actions that do not
//// exist or have expired, and requires the DRep's own witness (key signature,
//// or its script running), so the claim cannot be made for someone else or
//// for a dead action.
////
//// This is the base of the DRep-share design (spec section 6.5, option C).
////
//// `vote_proof_by` adds a time: the claim also names a deadline, and the
//// script passes only if the transaction cannot land after it (a finite
//// validity upper bound at or before the deadline). So "this DRep voted on
//// this action no later than D" is proven on chain. The deadline is the
//// claimer's own number: whoever reads the claim (the DRep share, when it
//// is built) must compare it with the deadline it requires.
////
//// What neither does yet: count each action once per DRep (a DRep may
//// re-cast a vote), or record the result in a state UTxO. That belongs to
//// the DRep share's own accounting and comes with it.

use aiken/collection/list
use aiken/collection/pairs
use aiken/interval.{Finite}
use cardano/address.{Credential, Script, VerificationKey}
use cardano/governance.{
  Abstain, DelegateRepresentative, GovernanceActionId, No, StakePool, Voter, Yes,
}
use cardano/transaction.{Transaction}

pub type VoteClaim {
  drep: Credential,
  action: GovernanceActionId,
}

/// True when `self` carries a vote by `drep` on `action`.
pub fn voted(
  self: Transaction,
  drep: Credential,
  action: GovernanceActionId,
) -> Bool {
  when pairs.get_first(self.votes, DelegateRepresentative(drep)) is {
    Some(on) -> pairs.has_key(on, action)
    None -> False
  }
}

pub type TimedVoteClaim {
  drep: Credential,
  action: GovernanceActionId,
  /// POSIX milliseconds: the transaction must not be able to land after this.
  deadline: Int,
}

/// True when `self` cannot land after `deadline`: its validity range ends,
/// and ends at or before it. The ledger refuses a transaction after its
/// validity range, so this bounds when the vote was cast.
pub fn lands_by(self: Transaction, deadline: Int) -> Bool {
  when self.validity_range.upper_bound.bound_type is {
    Finite(end) -> end <= deadline
    _ -> False
  }
}

validator vote_proof_by {
  withdraw(claim: TimedVoteClaim, _account: Credential, self: Transaction) {
    voted(self, claim.drep, claim.action) && lands_by(self, claim.deadline)
  }

  else(_) {
    fail
  }
}

validator vote_proof {
  withdraw(claim: VoteClaim, _account: Credential, self: Transaction) {
    voted(self, claim.drep, claim.action)
  }

  else(_) {
    fail
  }
}

// ---------------------------------------------------------------------------
// Tests

const action_a =
  GovernanceActionId { transaction: #"aa", proposal_procedure: 0 }

const action_b =
  GovernanceActionId { transaction: #"bb", proposal_procedure: 0 }

const drep_key = VerificationKey(#"d1")

fn prove(
  claim: VoteClaim,
  votes: Pairs<Voter, Pairs<GovernanceActionId, governance.Vote>>,
) -> Bool {
  vote_proof.withdraw(
    claim,
    Script(#"ad"),
    Transaction { ..transaction.placeholder, votes },
  )
}

test a_vote_in_the_transaction_is_proven() {
  prove(
    VoteClaim { drep: drep_key, action: action_a },
    [Pair(DelegateRepresentative(drep_key), [Pair(action_a, Yes)])],
  )
}

test any_vote_counts_including_no_and_abstain() {
  let claim = VoteClaim { drep: drep_key, action: action_a }
  and {
    prove(claim, [Pair(DelegateRepresentative(drep_key), [Pair(action_a, No)])]),
    prove(
      claim,
      [Pair(DelegateRepresentative(drep_key), [Pair(action_a, Abstain)])],
    ),
  }
}

test a_script_drep_is_proven_the_same_way() {
  let d = Script(#"5c")
  prove(
    VoteClaim { drep: d, action: action_b },
    [Pair(DelegateRepresentative(d), [Pair(action_a, Yes), Pair(action_b, No)])],
  )
}

test a_claim_on_another_action_is_refused() fail {
  prove(
    VoteClaim { drep: drep_key, action: action_b },
    [Pair(DelegateRepresentative(drep_key), [Pair(action_a, Yes)])],
  )
}

test a_claim_for_another_drep_is_refused() fail {
  prove(
    VoteClaim { drep: VerificationKey(#"d2"), action: action_a },
    [Pair(DelegateRepresentative(drep_key), [Pair(action_a, Yes)])],
  )
}

test a_pool_vote_with_the_same_hash_is_not_a_drep_vote() fail {
  prove(
    VoteClaim { drep: drep_key, action: action_a },
    [Pair(StakePool(#"d1"), [Pair(action_a, Yes)])],
  )
}

test no_votes_is_refused() fail {
  prove(VoteClaim { drep: drep_key, action: action_a }, [])
}

test one_proof_per_drep_among_many_voters() {
  let others = list.map(
    [#"01", #"02", #"03"],
    fn(h) {
      Pair(DelegateRepresentative(VerificationKey(h)), [Pair(action_b, Yes)])
    },
  )
  prove(
    VoteClaim { drep: drep_key, action: action_a },
    list.concat(
      others,
      [Pair(DelegateRepresentative(drep_key), [Pair(action_a, Yes)])],
    ),
  )
}

// ---------------------------------------------------------------------------
// Tests: vote_proof_by

fn prove_by(
  deadline: Int,
  range: interval.Interval,
  voted_on: GovernanceActionId,
) -> Bool {
  vote_proof_by.withdraw(
    TimedVoteClaim { drep: drep_key, action: action_a, deadline },
    Script(#"ad"),
    Transaction {
      ..transaction.placeholder,
      validity_range: range,
      votes: [Pair(DelegateRepresentative(drep_key), [Pair(voted_on, Yes)])],
    },
  )
}

test a_vote_that_must_land_before_the_deadline_is_proven() {
  prove_by(1_000, interval.between(100, 900), action_a)
}

test a_vote_ending_exactly_at_the_deadline_is_proven() {
  prove_by(1_000, interval.between(100, 1_000), action_a)
}

test a_vote_that_could_land_after_the_deadline_is_refused() fail {
  prove_by(1_000, interval.between(100, 1_001), action_a)
}

test a_vote_with_no_end_to_its_validity_is_refused() fail {
  prove_by(1_000, interval.after(100), action_a)
}

test a_timely_vote_on_another_action_is_refused() fail {
  prove_by(1_000, interval.between(100, 900), action_b)
}
