//// Vault creation mint (open question 2: how registration is guarded).
////
//// One token per vault creation, named by the vault's script hash. Minting is
//// allowed only when
////   (a) the token name is the hash of the genuine bucket_stake script for the
////       DRep and pools in the redeemer, rebuilt on chain (concredo/identity),
////       so no look-alike script can be passed off as a vault, and
////   (b) the same transaction delegates that vault's stake credential to both
////       its own DRep and its own pool, in one certificate or in two (one to
////       the pool, one to the DRep). A vault is never created without a pool. A certificate naming a script
////       credential runs that script, so bucket_stake's own rules (own DRep,
////       own pool) are enforced in the same transaction.
////
//// Several creation paths are accepted, because anyone can register a script
//// stake credential through the legacy certificate, which runs no script
//// (Pondora v2 audit, POND2-001). If someone does that to a vault before we
//// create it, the combined register-and-delegate certificate fails, so:
////   - not yet registered: RegisterAndDelegateCredential
////   - already registered: DelegateCredential (recovers the vault)
////   - hardware wallets: the legacy registration (no script runs) followed by
////     a pool delegation and a DRep delegation as two certificates. Hardware
////     wallets do not sign the combined Conway certificates (CIP-21; Trezor
////     firmware has none of them, Ledger only from app v8), so this is the path
////     every wallet can sign. Each delegation runs bucket_stake, which allows
////     only the vault's own DRep and pool.
////
//// Open points:
////   - The token can be minted again by a later re-delegation of the same vault.
////     That is harmless for proving a vault is genuine (the hash does that), but
////     an index of vaults should key on the token name, not count tokens.
////   - Burning is refused until vault retirement exists.
////   - Where the token lives: the owner's wallet today; a registry output is
////     under consideration.

use aiken/collection/dict
use aiken/collection/list
use cardano/address.{Credential, Script, VerificationKey}
use cardano/assets.{PolicyId}
use cardano/certificate.{
  Certificate, Delegate, DelegateBlockProduction, DelegateBoth,
  DelegateCredential, DelegateRepresentative, DelegateVote,
  RegisterAndDelegateCredential, Registered, StakePoolId,
}
use cardano/transaction.{Transaction}
use concredo/identity.{Template}

pub type CreateVault {
  owner: Credential,
  drep: Credential,
  approved_pools: List<StakePoolId>,
}

validator vault_mint(template: Template) {
  mint(redeemer: CreateVault, policy_id: PolicyId, self: Transaction) {
    let vault = identity.vault_script_hash(
      template,
      redeemer.owner,
      redeemer.drep,
      redeemer.approved_pools,
    )
    expect [Pair(name, 1)] = dict.to_pairs(assets.tokens(self.mint, policy_id))
    expect [pool] = redeemer.approved_pools
    let delegations = list.filter_map(
      self.certificates,
      fn(c) { delegation_of(c, vault) },
    )
    and {
      name == vault,
      or {
        list.any(delegations, fn(d) { pairs(d, redeemer.drep, pool) }),
        and {
          list.any(delegations, fn(d) { votes_for(d, redeemer.drep) }),
          list.any(delegations, fn(d) { stakes_with(d, pool) }),
        },
      },
    }
  }

  else(_) {
    fail
  }
}

/// The delegation a certificate makes for the vault's credential, with or
/// without registering it in the same certificate.
fn delegation_of(c: Certificate, vault: ByteArray) -> Option<Delegate> {
  when c is {
    RegisterAndDelegateCredential { credential: Script(h), delegate, .. } ->
      if h == vault {
        Some(delegate)
      } else {
        None
      }
    DelegateCredential { credential: Script(h), delegate } ->
      if h == vault {
        Some(delegate)
      } else {
        None
      }
    _ -> None
  }
}

fn votes_for(delegate: Delegate, drep: Credential) -> Bool {
  when delegate is {
    DelegateVote { delegate_representative } ->
      is_drep(delegate_representative, drep)
    _ -> False
  }
}

fn stakes_with(delegate: Delegate, pool: StakePoolId) -> Bool {
  when delegate is {
    DelegateBlockProduction { stake_pool } -> stake_pool == pool
    _ -> False
  }
}

fn pairs(delegate: Delegate, drep: Credential, pool: StakePoolId) -> Bool {
  when delegate is {
    DelegateBoth { stake_pool, delegate_representative } ->
      stake_pool == pool && is_drep(delegate_representative, drep)
    _ -> False
  }
}

fn is_drep(target: DelegateRepresentative, drep: Credential) -> Bool {
  when target is {
    Registered(c) -> c == drep
    _ -> False
  }
}

// ---------------------------------------------------------------------------
// Test fixtures: a stand-in template. The real one comes from the blueprint;
// the off-chain tests check the rebuilt hash against the real script.

const t = Template { prefix: [#"01", #"01"], middle: #"4c01", suffix: #"01" }

const drep_a: Credential =
  address.VerificationKey(
    #"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  )

const drep_b: Credential =
  address.VerificationKey(
    #"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  )

const owner_a: Credential =
  VerificationKey(#"0000000000000000000000000000000000000000000000000000aaaa")

const pool_a: StakePoolId =
  #"11111111111111111111111111111111111111111111111111111111"

const pool_b: StakePoolId =
  #"22222222222222222222222222222222222222222222222222222222"

fn both(drep: Credential, pool: StakePoolId) -> Delegate {
  DelegateBoth { stake_pool: pool, delegate_representative: Registered(drep) }
}

const policy: PolicyId =
  #"dddddddddddddddddddddddddddddddddddddddddddddddddddddddd"

fn tx_with(name: ByteArray, qty: Int, certs: List<Certificate>) -> Transaction {
  Transaction {
    ..transaction.placeholder,
    mint: assets.from_asset(policy, name, qty),
    certificates: certs,
  }
}

fn try(tx: Transaction) -> Bool {
  vault_mint.mint(
    t,
    CreateVault { owner: owner_a, drep: drep_a, approved_pools: [pool_a] },
    policy,
    tx,
  )
}

fn vault_a() -> ByteArray {
  identity.vault_script_hash(t, owner_a, drep_a, [pool_a])
}

// ---------------------------------------------------------------------------
// Unit tests

test mint_with_register_and_delegate() {
  try(
    tx_with(
      vault_a(),
      1,
      [
        RegisterAndDelegateCredential {
          credential: Script(vault_a()),
          delegate: both(drep_a, pool_a),
          deposit: 2_000_000,
        },
      ],
    ),
  )
}

test mint_when_already_registered() {
  try(
    tx_with(
      vault_a(),
      1,
      [
        DelegateCredential {
          credential: Script(vault_a()),
          delegate: both(drep_a, pool_a),
        },
      ],
    ),
  )
}

test mint_without_certificate_is_refused() fail {
  try(tx_with(vault_a(), 1, []))
}

test mint_for_lookalike_script_is_refused() fail {
  let fake = #"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
  try(
    tx_with(
      fake,
      1,
      [
        RegisterAndDelegateCredential {
          credential: Script(fake),
          delegate: both(drep_a, pool_a),
          deposit: 2_000_000,
        },
      ],
    ),
  )
}

test mint_with_other_drep_is_refused() fail {
  try(
    tx_with(
      vault_a(),
      1,
      [
        DelegateCredential {
          credential: Script(vault_a()),
          delegate: both(drep_b, pool_a),
        },
      ],
    ),
  )
}

test mint_with_a_vote_only_is_refused() fail {
  try(
    tx_with(
      vault_a(),
      1,
      [
        RegisterAndDelegateCredential {
          credential: Script(vault_a()),
          delegate: DelegateVote(Registered(drep_a)),
          deposit: 2_000_000,
        },
      ],
    ),
  )
}

test mint_with_other_pool_is_refused() fail {
  try(
    tx_with(
      vault_a(),
      1,
      [
        DelegateCredential {
          credential: Script(vault_a()),
          delegate: both(drep_a, pool_b),
        },
      ],
    ),
  )
}

test mint_for_a_vault_with_no_pool_is_refused() fail {
  let bare = identity.vault_script_hash(t, owner_a, drep_a, [])
  vault_mint.mint(
    t,
    CreateVault { owner: owner_a, drep: drep_a, approved_pools: [] },
    policy,
    tx_with(
      bare,
      1,
      [
        RegisterAndDelegateCredential {
          credential: Script(bare),
          delegate: DelegateVote(Registered(drep_a)),
          deposit: 2_000_000,
        },
      ],
    ),
  )
}

test mint_for_another_owners_vault_is_refused() fail {
  // The token is named for owner_a's vault; the redeemer claims another owner.
  vault_mint.mint(
    t,
    CreateVault {
      owner: VerificationKey(
        #"0000000000000000000000000000000000000000000000000000bbbb",
      ),
      drep: drep_a,
      approved_pools: [pool_a],
    },
    policy,
    tx_with(
      vault_a(),
      1,
      [
        DelegateCredential {
          credential: Script(vault_a()),
          delegate: both(drep_a, pool_a),
        },
      ],
    ),
  )
}

test mint_two_is_refused() fail {
  try(
    tx_with(
      vault_a(),
      2,
      [
        DelegateCredential {
          credential: Script(vault_a()),
          delegate: both(drep_a, pool_a),
        },
      ],
    ),
  )
}

// Hardware wallets: two separate certificates, the way Ledger and Trezor sign.

fn vote(drep: Credential) -> Certificate {
  DelegateCredential {
    credential: Script(vault_a()),
    delegate: DelegateVote(Registered(drep)),
  }
}

fn stake(pool: StakePoolId) -> Certificate {
  DelegateCredential {
    credential: Script(vault_a()),
    delegate: DelegateBlockProduction(pool),
  }
}

test mint_with_separate_pool_and_drep_certificates() {
  try(tx_with(vault_a(), 1, [stake(pool_a), vote(drep_a)]))
}

test mint_with_separate_certificates_in_either_order() {
  try(tx_with(vault_a(), 1, [vote(drep_a), stake(pool_a)]))
}

test mint_with_a_pool_certificate_only_is_refused() fail {
  try(tx_with(vault_a(), 1, [stake(pool_a)]))
}

test mint_with_a_drep_certificate_only_is_refused() fail {
  try(tx_with(vault_a(), 1, [vote(drep_a)]))
}

test mint_with_separate_certificates_to_another_drep_is_refused() fail {
  try(tx_with(vault_a(), 1, [stake(pool_a), vote(drep_b)]))
}

test mint_with_separate_certificates_to_another_pool_is_refused() fail {
  try(tx_with(vault_a(), 1, [stake(pool_b), vote(drep_a)]))
}

test mint_with_separate_certificates_for_another_credential_is_refused() fail {
  let other = #"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"
  try(
    tx_with(
      vault_a(),
      1,
      [
        DelegateCredential {
          credential: Script(other),
          delegate: DelegateBlockProduction(pool_a),
        },
        vote(drep_a),
      ],
    ),
  )
}

test burn_is_refused() fail {
  try(tx_with(vault_a(), -1, []))
}

// Owner as a script: a script owner gets its own vault, distinct from a key
// owner with the same hash.
test a_script_owner_and_a_key_owner_get_different_vaults() {
  let h = #"0000000000000000000000000000000000000000000000000000aaaa"
  identity.vault_script_hash(t, Script(h), drep_a, [pool_a]) != identity.vault_script_hash(
    t,
    VerificationKey(h),
    drep_a,
    [pool_a],
  )
}
