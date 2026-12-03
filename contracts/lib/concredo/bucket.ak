//// Certificate rules for a Concredo vault stake credential.
////
//// A vault is one DRep paired with one stake pool. Its stake script reads the
//// certificate itself and approves only
////   (a) vote delegation to the vault's own DRep,
////   (b) block-production delegation to the vault's own pool.
//// Everything else is refused, including Always Abstain and Always No
//// Confidence. Because every approved certificate sets the vault to the one
//// state it is meant to be in, it does not matter who submits it: nobody can
//// change what a vault votes through or where it is staked.
////
//// The pool is carried as a list so the script parameters keep their layout,
//// and the list must hold exactly one pool. A vault built with none, or with
//// several, approves no certificate at all.
////
//// This module holds the pure decision logic so it can be unit and property
//// tested without building a full transaction.
////
//// Still to do before any mainnet deployment:
////   - allow deregistration only when the vault holds no collateral,
////   - the reward claim in the withdraw handler.

use cardano/address.{Credential}
use cardano/certificate.{
  Certificate, Delegate, DelegateBlockProduction, DelegateBoth,
  DelegateCredential, DelegateRepresentative, DelegateVote,
  RegisterAndDelegateCredential, Registered, StakePoolId,
}

/// A DRep target is allowed only when it is the vault's own DRep.
/// Always Abstain, Always No Confidence and any other DRep are refused.
pub fn drep_allowed(
  own_drep: Credential,
  target: DelegateRepresentative,
) -> Bool {
  when target is {
    Registered(credential) -> credential == own_drep
    _ -> False
  }
}

/// A stake pool target is allowed only when it is the vault's one pool.
pub fn pool_allowed(
  approved_pools: List<StakePoolId>,
  pool: StakePoolId,
) -> Bool {
  approved_pools == [pool]
}

/// True when the vault names exactly one pool.
pub fn is_pair(approved_pools: List<StakePoolId>) -> Bool {
  when approved_pools is {
    [_] -> True
    _ -> False
  }
}

/// Check a delegation (vote, block production, or both).
pub fn delegate_allowed(
  own_drep: Credential,
  approved_pools: List<StakePoolId>,
  delegate: Delegate,
) -> Bool {
  when delegate is {
    DelegateVote { delegate_representative } ->
      drep_allowed(own_drep, delegate_representative)
    DelegateBlockProduction { stake_pool } ->
      pool_allowed(approved_pools, stake_pool)
    DelegateBoth { stake_pool, delegate_representative } ->
      pool_allowed(approved_pools, stake_pool) && drep_allowed(
        own_drep,
        delegate_representative,
      )
  }
}

/// Decide whether the vault stake script approves a certificate.
///
/// Approved: DelegateCredential and RegisterAndDelegateCredential whose
/// delegation passes `delegate_allowed`, on a vault that names exactly one pool.
/// Not handled here: UnregisterCredential, which the vault script allows to its owner.
/// plain RegisterCredential (registration must go through the combined
/// register-and-delegate certificate so the script runs), and every DRep,
/// pool or committee certificate, which a vault never issues.
pub fn certificate_allowed(
  own_drep: Credential,
  approved_pools: List<StakePoolId>,
  certificate: Certificate,
) -> Bool {
  is_pair(approved_pools) && when certificate is {
    DelegateCredential { delegate, .. } ->
      delegate_allowed(own_drep, approved_pools, delegate)
    RegisterAndDelegateCredential { delegate, .. } ->
      delegate_allowed(own_drep, approved_pools, delegate)
    _ -> False
  }
}
