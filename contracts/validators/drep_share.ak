//// The DRep share payout (docs/drep-share.md).
////
//// The pool's Collect sends each shard's `drep_due` here, as plain outputs
//// with no datum: the pot. Once an epoch is over, open code computes from
//// public chain data what each DRep earned (interest on loans against its
//// Assemblies, at one rate, only if it met the voting rule, capped) and the
//// result is committed here as a Merkle root. Four actions:
////
////   Post   : the poster key spends pot outputs and makes one Payout holding
////            exactly the epoch's total, with the root. Whatever it does not
////            allocate goes back to lenders in the same transaction, through
////            the pool's Supply (stablecoin added to a shard, no new shares).
////   Claim  : after the challenge window, a DRep takes its amount once. The
////            leaf (epoch, index, DRep, amount) must be in the root, its bit
////            in the claimed set must be clear, the amount may not pass
////            `cap_bps` of what the Post took from the pot, and the DRep must
////            witness the claim: its key signs, or it votes in the same
////            transaction (the vote proof, which also covers script DReps).
////   Cancel : during the window only, the guardian key sends the Payout back
////            to the pot, so a corrected root can be posted.
////   Close  : after the claim period, anyone returns what is left to lenders
////            through the pool's Supply.
////
//// A Payout is genuine only if it holds the payout token (policy = this
//// script's own hash, name "payout"). Post mints exactly one into the Payout,
//// Claim keeps it, Cancel and Close burn it, and the mint handler allows no
//// other minting or burning. The pool's Collect also refuses to count an
//// output with a datum toward the pot, so a forged Payout cannot be made from
//// the pool's stablecoin (audit C1, November 30, 2026).
////
//// What it trusts: the poster to post the root the open algorithm gives
//// (anyone can rebuild it during the window, and the guardian can cancel).
//// What it does not: no key can send the pot anywhere but to a Payout, back
//// to the pot, to lenders, or to a DRep that witnesses its own claim, and no
//// DRep can take more than the cap.

use aiken/collection/dict
use aiken/collection/list
use aiken/collection/pairs
use aiken/interval.{Finite}
use aiken/option
use aiken/primitive/bytearray
use cardano/address.{Address, Credential, Inline, Script, VerificationKey}
use cardano/assets
use cardano/governance.{DelegateRepresentative}
use cardano/transaction.{
  InlineDatum, Input, NoDatum, Output, OutputReference, Spend, Transaction,
}
use concredo/asset.{Asset}
use concredo/merkle.{Step}
use concredo/pool_action.{Collect, Lend, Lender, PoolAction, Supply}

/// One posted epoch.
pub type Payout {
  epoch: Int,
  root: ByteArray,
  /// Number of leaves; the claimed set has this many bits.
  count: Int,
  /// Stablecoin the Post took from the pot; the cap is a share of this.
  gross: Int,
  claimed: ByteArray,
  /// POSIX ms: claims are allowed from here (the end of the challenge window).
  open_at: Int,
  /// POSIX ms: claims end here, and Close may run after it.
  close_at: Int,
}

pub type ShareAction {
  Post { epoch: Int, root: ByteArray, count: Int, total: Int }
  Claim { index: Int, drep: Credential, amount: Int, proof: List<Step> }
  Cancel
  Close
}

/// The bytes a leaf commits to: epoch (8 bytes), index (4), credential kind
/// (0 key, 1 script), credential hash, amount (16), all big-endian.
pub fn leaf(epoch: Int, index: Int, drep: Credential, amount: Int) -> ByteArray {
  let (kind, hash) = when drep is {
    VerificationKey(h) -> (0, h)
    Script(h) -> (1, h)
  }
  bytearray.from_int_big_endian(epoch, 8)
    |> bytearray.concat(bytearray.from_int_big_endian(index, 4))
    |> bytearray.concat(bytearray.push(hash, kind))
    |> bytearray.concat(bytearray.from_int_big_endian(amount, 16))
}

/// The DRep witnesses this transaction: it votes in it, or its key signs.
pub fn witnessed(self: Transaction, drep: Credential) -> Bool {
  or {
    pairs.has_key(self.votes, DelegateRepresentative(drep)),
    when drep is {
      VerificationKey(h) -> list.has(self.extra_signatories, h)
      Script(_) -> False
    },
  }
}

/// Stablecoin this transaction gives to lenders: what one pool shard gains in
/// a pure Supply. It counts only when the transaction spends exactly one
/// input holding any token of the pool tokens policy (so no book, which holds
/// the book token from the same policy, and no second shard), that input is a
/// shard running the pool's Supply, and nothing is minted under that policy
/// (so no new shard). Otherwise it is 0.
///
/// Why: a shard's stablecoin also rises on a lender deposit (the book mints
/// shares for it), on a new shard (AddShard, the same), and on a loan
/// repayment or liquidation (debt is cleared). None of these gives lenders
/// anything, so paired with a Post or Close they must not count as returning
/// the pot (found in review, November 28, 2026). Supply alone adds stablecoin
/// and changes nothing else, so lenders' value rises by exactly that amount.
///
/// Shards are recognized by the pool token, not by the pool's script hash: the
/// pool's own `drep_pot` parameter is this script's address, so naming the
/// pool's hash here would make each hash depend on the other. Pool tokens are
/// minted only into shards at the pool address (pool_tokens.ak, book.ak) and
/// every pool action keeps them there.
fn to_lenders(self: Transaction, pool_token: Asset, stable: Asset) -> Int {
  let ours = fn(v: assets.Assets) {
    !dict.is_empty(assets.tokens(v, pool_token.policy))
  }
  let held = fn(o: Output) {
    if asset.quantity(o.value, pool_token) > 0 {
      asset.quantity(o.value, stable)
    } else {
      0
    }
  }
  let supply: Data = Supply
  when list.filter(self.inputs, fn(i) { ours(i.output.value) }) is {
    [shard] ->
      if and {
        asset.quantity(shard.output.value, pool_token) == 1,
        pairs.get_first(self.redeemers, Spend(shard.output_reference)) == Some(
          supply,
        ),
        dict.is_empty(assets.tokens(self.mint, pool_token.policy)),
      } {
        list.foldl(self.outputs, 0, fn(o, acc) { acc + held(o) }) - held(
          shard.output,
        )
      } else {
        0
      }
    _ -> 0
  }
}

fn upper(self: Transaction) -> Int {
  expect Finite(t) = self.validity_range.upper_bound.bound_type
  t
}

fn lower(self: Transaction) -> Int {
  expect Finite(t) = self.validity_range.lower_bound.bound_type
  t
}

/// The payout token's asset name.
const payout_name = "payout"

/// What a Payout (or the pot it falls back to) may hold besides ADA: exactly
/// `amount` of the stablecoin and, when `token` is true, exactly one payout
/// token; nothing else.
fn only_stable(
  value: assets.Assets,
  stable: Asset,
  amount: Int,
  token: Option<ByteArray>,
) -> Bool {
  let coin = if amount == 0 {
    assets.zero
  } else {
    assets.from_asset(stable.policy, stable.name, amount)
  }
  assets.without_lovelace(value) == when token is {
    Some(policy) ->
      assets.merge(coin, assets.from_asset(policy, payout_name, 1))
    None -> coin
  }
}

/// This script's hash, from the payment credential of the output it guards.
fn own_policy(own: Output) -> ByteArray {
  expect Script(h) = own.address.payment_credential
  h
}

/// The payout token quantity in a value.
fn token_in(value: assets.Assets, policy: ByteArray) -> Int {
  assets.quantity_of(value, policy, payout_name)
}

/// What this transaction mints or burns under this script's policy: the token
/// quantity, and whether anything else under the policy moves.
fn minted(self: Transaction, policy: ByteArray) -> (Int, Bool) {
  let t = assets.tokens(self.mint, policy)
  (dict.get(t, payout_name) |> option.or_else(0), dict.size(t) <= 1)
}

/// Claims open at least a challenge window after the transaction, and at most
/// this many windows after it (so a poster cannot park a Payout for years).
const max_open_windows = 2

validator drep_share(
  stable: Asset,
  pool_token: Asset,
  poster: ByteArray,
  guardian: ByteArray,
  window_ms: Int,
  claim_ms: Int,
  cap_bps: Int,
) {
  spend(
    datum: Option<Data>,
    action: ShareAction,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    expect Some(own_input) = transaction.find_input(self.inputs, own_ref)
    let own = own_input.output
    let mine = fn(a: Address) {
      a.payment_credential == own.address.payment_credential
    }
    let own_inputs = list.filter(self.inputs, fn(i) { mine(i.output.address) })
    let own_outputs = list.filter(self.outputs, fn(o) { mine(o.address) })
    let policy = own_policy(own)
    // What happens to the payout token in this transaction.
    let (flow, alone) = minted(self, policy)
    when action is {
      Post { epoch, root, count, total } -> {
        // Every pot input is unallocated (no datum); a Payout is never re-posted.
        let gross = list.foldl(
          own_inputs,
          0,
          fn(i, acc) {
            expect NoDatum = i.output.datum
            acc + asset.quantity(i.output.value, stable)
          },
        )
        expect [out] = own_outputs
        expect InlineDatum(raw) = out.datum
        expect p: Payout = raw
        and {
          datum == None,
          // Exactly one payout token is minted, and it is the Payout's.
          flow == 1,
          alone,
          out.address == own.address,
          list.has(self.extra_signatories, poster),
          count >= 0,
          total >= 0,
          total <= gross,
          total == 0 || count > 0,
          p == Payout {
            epoch,
            root,
            count,
            gross,
            claimed: merkle.empty_bitmap(count),
            open_at: p.open_at,
            close_at: p.open_at + claim_ms,
          },
          p.open_at >= upper(self) + window_ms,
          p.open_at <= upper(self) + max_open_windows * window_ms,
          only_stable(out.value, stable, total, Some(policy)),
          out.reference_script == None,
          gross - total == 0 || to_lenders(self, pool_token, stable) >= gross - total,
        }
      }

      Claim { index, drep, amount, proof } -> {
        expect Some(raw) = datum
        expect p: Payout = raw
        expect [_] = own_inputs
        expect [out] = own_outputs
        and {
          // Only a Payout made by a Post holds the token; it stays in it.
          token_in(own.value, policy) == 1,
          flow == 0,
          alone,
          out.address == own.address,
          index >= 0,
          index < p.count,
          !merkle.is_set(p.claimed, index),
          amount > 0,
          amount * 10_000 <= p.gross * cap_bps,
          merkle.root_of(leaf(p.epoch, index, drep, amount), proof) == p.root,
          lower(self) >= p.open_at,
          upper(self) <= p.close_at,
          witnessed(self, drep),
          out.datum == InlineDatum(
            Payout { ..p, claimed: merkle.set(p.claimed, index) },
          ),
          out.value == asset.shifted(own.value, stable, -amount),
          out.reference_script == own.reference_script,
        }
      }

      Cancel -> {
        expect Some(raw) = datum
        expect p: Payout = raw
        expect [_] = own_inputs
        expect [out] = own_outputs
        and {
          token_in(own.value, policy) == 1,
          // The token is burned: a pot output holds none.
          flow == -1,
          alone,
          out.address == own.address,
          list.has(self.extra_signatories, guardian),
          upper(self) <= p.open_at,
          out.datum == NoDatum,
          only_stable(
            out.value,
            stable,
            asset.quantity(own.value, stable),
            None,
          ),
          out.reference_script == None,
        }
      }

      Close -> {
        expect Some(raw) = datum
        expect p: Payout = raw
        expect [_] = own_inputs
        let left = asset.quantity(own.value, stable)
        and {
          token_in(own.value, policy) == 1,
          flow == -1,
          alone,
          lower(self) > p.close_at,
          left == 0 || to_lenders(self, pool_token, stable) >= left,
        }
      }
    }
  }

  /// The payout token's policy. It may be minted only by a Post, into the
  /// Payout that Post makes, and burned only as a Cancel or Close spends the
  /// Payout holding it. The spend handler does the detailed checks of each
  /// action; this handler makes sure one of them runs and nothing else
  /// rides along.
  mint(_redeemer: Data, policy_id: ByteArray, self: Transaction) {
    let (flow, alone) = minted(self, policy_id)
    let own_inputs = list.filter(
      self.inputs,
      fn(i) { i.output.address.payment_credential == Script(policy_id) },
    )
    let holding = list.filter(
      self.outputs,
      fn(o) { token_in(o.value, policy_id) != 0 },
    )
    alone && when flow is {
      1 -> {
        // Mint: a Post. The poster signs; there is at least one pot input (so
        // the spend handler, which runs the Post checks, runs); every own
        // input is a plain pot output; the one token lands in the one Payout.
        expect [out] = holding
        and {
          list.has(self.extra_signatories, poster),
          !list.is_empty(own_inputs),
          list.all(
            own_inputs,
            fn(i) {
              and {
                i.output.datum == NoDatum,
                token_in(i.output.value, policy_id) == 0,
              }
            },
          ),
          out.address.payment_credential == Script(policy_id),
          token_in(out.value, policy_id) == 1,
          when out.datum is {
            InlineDatum(raw) -> {
              expect _: Payout = raw
              True
            }
            _ -> False
          },
        }
      }
      -1 ->
        // Burn: a token-holding Payout is spent (its spend handler is then
        // Cancel or Close, which require exactly this burn), and no output
        // holds a token.
        and {
          list.any(
            own_inputs,
            fn(i) { token_in(i.output.value, policy_id) == 1 },
          ),
          list.is_empty(holding),
        }
      _ -> False
    }
  }

  else(_) {
    fail
  }
}

// ---------------------------------------------------------------------------
// Tests

const usd = Asset { policy: #"aa", name: "tUSD" }

const pool_tok = Asset { policy: #"bb", name: "POOL" }

const pool_hash = #"0909"

const share_hash = #"5e5e"

const poster_key = #"90"

const guardian_key = #"91"

const window = 1_000

const claim_period = 10_000

const cap = 1_000

const pot_addr =
  Address { payment_credential: Script(share_hash), stake_credential: None }

const shard_addr =
  Address { payment_credential: Script(pool_hash), stake_credential: None }

const drep_k = VerificationKey(#"d1")

const drep_s = Script(#"5c")

const ref0 = OutputReference { transaction_id: #"00", output_index: 0 }

const ref1 = OutputReference { transaction_id: #"00", output_index: 1 }

const ref_shard = OutputReference { transaction_id: #"00", output_index: 9 }

fn usd_value(n: Int) -> assets.Assets {
  asset.shifted(assets.from_lovelace(2_000_000), usd, n)
}

fn pot_out(n: Int) -> Output {
  Output {
    address: pot_addr,
    value: usd_value(n),
    datum: NoDatum,
    reference_script: None,
  }
}

const payout_token = "payout"

fn token_value(q: Int) -> assets.Assets {
  assets.from_asset(share_hash, payout_token, q)
}

/// A genuine Payout: the datum and the payout token.
fn payout_out(p: Payout, n: Int) -> Output {
  Output {
    ..pot_out(n),
    value: assets.merge(usd_value(n), token_value(1)),
    datum: InlineDatum(p),
  }
}

/// A look-alike: a Payout datum with no token.
fn forged_out(p: Payout, n: Int) -> Output {
  Output { ..pot_out(n), datum: InlineDatum(p) }
}

fn shard(n: Int) -> Output {
  Output {
    address: shard_addr,
    value: asset.shifted(usd_value(n), pool_tok, 1),
    datum: InlineDatum(0),
    reference_script: None,
  }
}

fn run(datum: Option<Data>, action: ShareAction, self: Transaction) -> Bool {
  drep_share.spend(
    usd,
    pool_tok,
    poster_key,
    guardian_key,
    window,
    claim_period,
    cap,
    datum,
    action,
    ref0,
    self,
  )
}

// A three-leaf tree over (epoch 7): DRep k 100, DRep s 50, DRep k2 30.
const epoch = 7

fn leaves() -> List<ByteArray> {
  [
    leaf(epoch, 0, drep_k, 100),
    leaf(epoch, 1, drep_s, 50),
    leaf(epoch, 2, VerificationKey(#"d2"), 30),
  ]
}

// Root of [l0, l1, l2] built as node(node(l0, l1), node(l2, l2)), the
// off-chain builder's rule for an odd level (the last node pairs with itself).
fn tree_root() -> ByteArray {
  expect [l0, l1, l2] = list.map(leaves(), merkle.leaf_hash)
  merkle.node_hash(merkle.node_hash(l0, l1), merkle.node_hash(l2, l2))
}

fn proof_for(i: Int) -> List<Step> {
  expect [l0, l1, l2] = list.map(leaves(), merkle.leaf_hash)
  when i is {
    0 -> [Step(l1, False), Step(merkle.node_hash(l2, l2), False)]
    1 -> [Step(l0, True), Step(merkle.node_hash(l2, l2), False)]
    _ -> [Step(l2, False), Step(merkle.node_hash(l0, l1), True)]
  }
}

fn posted() -> Payout {
  Payout {
    epoch,
    root: tree_root(),
    count: 3,
    gross: 1_000,
    claimed: merkle.empty_bitmap(3),
    open_at: 2_000,
    close_at: 12_000,
  }
}

// Post: the pot holds 1,000; 180 is allocated, 820 goes back to a shard.
fn post_tx(
  payout: Payout,
  allocated: Int,
  returned: Int,
  signers: List<ByteArray>,
) -> Transaction {
  Transaction {
    ..transaction.placeholder,
    inputs: [
      Input { output_reference: ref0, output: pot_out(600) },
      Input { output_reference: ref1, output: pot_out(400) },
      Input { output_reference: ref_shard, output: shard(5_000) },
    ],
    outputs: [payout_out(payout, allocated), shard(5_000 + returned)],
    extra_signatories: signers,
    validity_range: interval.between(0, 1_000),
    redeemers: shard_runs(Supply),
    mint: token_value(1),
  }
}

/// The shard input's redeemer, as the pool sees it.
fn shard_runs(action: PoolAction) -> Pairs<transaction.ScriptPurpose, Data> {
  let d: Data = action
  [Pair(Spend(ref_shard), d)]
}

fn post(p: Payout, total: Int) -> ShareAction {
  Post { epoch: p.epoch, root: p.root, count: p.count, total }
}

test post_allocates_and_returns_the_rest_to_lenders() {
  run(None, post(posted(), 180), post_tx(posted(), 180, 820, [poster_key]))
}

test post_needs_the_poster() fail {
  run(None, post(posted(), 180), post_tx(posted(), 180, 820, [guardian_key]))
}

test post_must_return_all_it_does_not_allocate() fail {
  run(None, post(posted(), 180), post_tx(posted(), 180, 819, [poster_key]))
}

test post_cannot_allocate_more_than_the_pot() fail {
  let p = Payout { ..posted(), gross: 1_000 }
  run(None, post(p, 1_001), post_tx(p, 1_001, 0, [poster_key]))
}

test post_records_the_true_gross() fail {
  let p = Payout { ..posted(), gross: 10_000 }
  run(None, post(p, 180), post_tx(p, 180, 820, [poster_key]))
}

test post_must_leave_the_full_challenge_window() fail {
  let p = Payout { ..posted(), open_at: 1_999, close_at: 11_999 }
  run(None, post(p, 180), post_tx(p, 180, 820, [poster_key]))
}

test post_starts_with_nothing_claimed() fail {
  let p = Payout { ..posted(), claimed: #"80" }
  run(None, post(p, 180), post_tx(p, 180, 820, [poster_key]))
}

test a_payout_cannot_be_reposted() fail {
  let tx = post_tx(posted(), 180, 820, [poster_key])
  let tx = Transaction {
    ..tx,
    inputs: [
      Input { output_reference: ref0, output: payout_out(posted(), 600) },
      ..list.drop(tx.inputs, 1)
    ],
  }
  run(some(posted()), post(posted(), 180), tx)
}

// Claim

fn claim_tx(
  p: Payout,
  held: Int,
  next: Payout,
  left: Int,
  range: interval.Interval,
  signers: List<ByteArray>,
) -> Transaction {
  Transaction {
    ..transaction.placeholder,
    inputs: [Input { output_reference: ref0, output: payout_out(p, held) }],
    outputs: [payout_out(next, left)],
    extra_signatories: signers,
    validity_range: range,
  }
}

fn claim(i: Int, drep: Credential, amount: Int) -> ShareAction {
  Claim { index: i, drep, amount, proof: proof_for(i) }
}

fn claimed(i: Int) -> Payout {
  Payout { ..posted(), claimed: merkle.set(posted().claimed, i) }
}

const open = interval.between(2_000, 3_000)

test a_key_drep_claims_with_its_signature() {
  run(
    some(posted()),
    claim(0, drep_k, 100),
    claim_tx(posted(), 180, claimed(0), 80, open, [#"d1"]),
  )
}

test a_script_drep_claims_by_voting_in_the_transaction() {
  let tx = claim_tx(posted(), 180, claimed(1), 130, open, [])
  let action = governance.GovernanceActionId {
    transaction: #"aa",
    proposal_procedure: 0,
  }
  run(
    some(posted()),
    claim(1, drep_s, 50),
    Transaction {
      ..tx,
      votes: [
        Pair(DelegateRepresentative(drep_s), [Pair(action, governance.Yes)]),
      ],
    },
  )
}

test a_claim_without_the_dreps_witness_is_refused() fail {
  run(
    some(posted()),
    claim(0, drep_k, 100),
    claim_tx(posted(), 180, claimed(0), 80, open, [#"d2"]),
  )
}

test a_claim_cannot_take_more_than_its_leaf() fail {
  run(
    some(posted()),
    Claim { index: 0, drep: drep_k, amount: 101, proof: proof_for(0) },
    claim_tx(posted(), 180, claimed(0), 79, open, [#"d1"]),
  )
}

test a_claim_cannot_be_made_twice() fail {
  run(
    some(claimed(0)),
    claim(0, drep_k, 100),
    claim_tx(claimed(0), 80, claimed(0), -20, open, [#"d1"]),
  )
}

test a_claim_must_mark_itself_claimed() fail {
  run(
    some(posted()),
    claim(0, drep_k, 100),
    claim_tx(posted(), 180, posted(), 80, open, [#"d1"]),
  )
}

test a_claim_must_leave_the_rest_in_the_payout() fail {
  run(
    some(posted()),
    claim(0, drep_k, 100),
    claim_tx(posted(), 180, claimed(0), 70, open, [#"d1"]),
  )
}

test no_claim_during_the_challenge_window() fail {
  run(
    some(posted()),
    claim(0, drep_k, 100),
    claim_tx(
      posted(),
      180,
      claimed(0),
      80,
      interval.between(1_999, 3_000),
      [#"d1"],
    ),
  )
}

test no_claim_after_the_claim_period() fail {
  run(
    some(posted()),
    claim(0, drep_k, 100),
    claim_tx(
      posted(),
      180,
      claimed(0),
      80,
      interval.between(11_000, 12_001),
      [#"d1"],
    ),
  )
}

test no_leaf_passes_the_cap_even_in_the_root() fail {
  // gross 1,000 at a 10% cap allows 100; a root that gives 101 is refused.
  let big = leaf(epoch, 0, drep_k, 101)
  let p = Payout {
    ..posted(),
    root: merkle.leaf_hash(big),
    count: 1,
    claimed: merkle.empty_bitmap(1),
  }
  run(
    some(p),
    Claim { index: 0, drep: drep_k, amount: 101, proof: [] },
    claim_tx(
      p,
      200,
      Payout { ..p, claimed: merkle.set(p.claimed, 0) },
      99,
      open,
      [#"d1"],
    ),
  )
}

test a_leaf_for_another_epoch_is_refused() fail {
  let p = Payout { ..posted(), epoch: 8 }
  run(
    some(p),
    claim(0, drep_k, 100),
    claim_tx(
      p,
      180,
      Payout { ..p, claimed: merkle.set(p.claimed, 0) },
      80,
      open,
      [#"d1"],
    ),
  )
}

test the_last_leaf_of_an_odd_tree_is_claimable() {
  let d2 = VerificationKey(#"d2")
  run(
    some(posted()),
    claim(2, d2, 30),
    claim_tx(posted(), 180, claimed(2), 150, open, [#"d2"]),
  )
}

// Cancel and Close

fn single_tx(
  input: Output,
  outputs: List<Output>,
  range: interval.Interval,
  signers: List<ByteArray>,
) -> Transaction {
  Transaction {
    ..transaction.placeholder,
    inputs: [
      Input { output_reference: ref0, output: input },
      Input { output_reference: ref_shard, output: shard(5_000) },
    ],
    outputs,
    extra_signatories: signers,
    validity_range: range,
    redeemers: shard_runs(Supply),
    mint: token_value(-1),
  }
}

test the_guardian_cancels_during_the_window() {
  run(
    some(posted()),
    Cancel,
    single_tx(
      payout_out(posted(), 180),
      [pot_out(180), shard(5_000)],
      interval.between(0, 2_000),
      [guardian_key],
    ),
  )
}

test no_cancel_once_claims_are_open() fail {
  run(
    some(posted()),
    Cancel,
    single_tx(
      payout_out(posted(), 180),
      [pot_out(180), shard(5_000)],
      interval.between(0, 2_001),
      [guardian_key],
    ),
  )
}

test a_cancel_keeps_everything_in_the_pot() fail {
  run(
    some(posted()),
    Cancel,
    single_tx(
      payout_out(posted(), 180),
      [pot_out(179), shard(5_000)],
      interval.between(0, 2_000),
      [guardian_key],
    ),
  )
}

test the_poster_cannot_cancel() fail {
  run(
    some(posted()),
    Cancel,
    single_tx(
      payout_out(posted(), 180),
      [pot_out(180), shard(5_000)],
      interval.between(0, 2_000),
      [poster_key],
    ),
  )
}

test anyone_closes_after_the_claim_period_back_to_lenders() {
  run(
    some(posted()),
    Close,
    single_tx(
      payout_out(posted(), 80),
      [shard(5_080)],
      interval.between(12_001, 13_000),
      [],
    ),
  )
}

test close_must_return_everything_left() fail {
  run(
    some(posted()),
    Close,
    single_tx(
      payout_out(posted(), 80),
      [shard(5_079)],
      interval.between(12_001, 13_000),
      [],
    ),
  )
}

test no_close_while_claims_are_open() fail {
  run(
    some(posted()),
    Close,
    single_tx(
      payout_out(posted(), 80),
      [shard(5_080)],
      interval.between(12_000, 13_000),
      [],
    ),
  )
}

fn some(p: Payout) -> Option<Data> {
  let d: Data = p
  Some(d)
}

// The same three leaves hashed by offchain/src/drep-share.ts give this root:
// the contract and the off-chain builder agree byte for byte.
test the_offchain_builder_and_the_contract_agree() {
  tree_root() == #"06fe380e72ed2a7d245ea8c3341f489e43f34022aa62c185074f535dad11743e"
}

// A shard's stablecoin also rises on a lender deposit or a loan repayment, which
// give lenders nothing. Paired with a Close or Post, that rise must not count
// as returning the pot to lenders (found in review, November 28, 2026).

fn close_beside(action: PoolAction) -> Transaction {
  Transaction {
    ..single_tx(
      payout_out(posted(), 80),
      [shard(5_080)],
      interval.between(12_001, 13_000),
      [],
    ),
    redeemers: shard_runs(action),
  }
}

test close_beside_a_lender_deposit_returns_nothing() fail {
  run(some(posted()), Close, close_beside(Lender))
}

test close_beside_a_loan_repayment_returns_nothing() fail {
  run(some(posted()), Close, close_beside(Lend))
}

test close_beside_a_collect_returns_nothing() fail {
  run(some(posted()), Close, close_beside(Collect))
}

test close_with_no_shard_redeemer_returns_nothing() fail {
  run(
    some(posted()),
    Close,
    Transaction { ..close_beside(Supply), redeemers: [] },
  )
}

test post_beside_a_loan_repayment_returns_nothing() fail {
  run(
    None,
    post(posted(), 180),
    Transaction {
      ..post_tx(posted(), 180, 820, [poster_key]),
      redeemers: shard_runs(Lend),
    },
  )
}

test post_beside_a_lender_deposit_returns_nothing() fail {
  run(
    None,
    post(posted(), 180),
    Transaction {
      ..post_tx(posted(), 180, 820, [poster_key]),
      redeemers: shard_runs(Lender),
    },
  )
}

test post_with_everything_allocated_needs_no_shard() {
  // Nothing goes back to lenders, so no shard is spent and no Supply is needed.
  let p = Payout { ..posted(), gross: 1_000 }
  run(
    None,
    post(p, 1_000),
    Transaction {
      ..post_tx(p, 1_000, 0, [poster_key]),
      inputs: [
        Input { output_reference: ref0, output: pot_out(600) },
        Input { output_reference: ref1, output: pot_out(400) },
      ],
      outputs: [payout_out(p, 1_000)],
      redeemers: [],
    },
  )
}

test close_beside_a_new_shard_returns_nothing() fail {
  // Book AddShard: a pool token is minted into a new shard holding the
  // stablecoin, and shares are minted for it; no shard is spent.
  run(
    some(posted()),
    Close,
    Transaction {
      ..transaction.placeholder,
      inputs: [
        Input { output_reference: ref0, output: payout_out(posted(), 80) },
      ],
      outputs: [shard(80)],
      mint: assets.merge(
        assets.from_asset(pool_tok.policy, pool_tok.name, 1),
        token_value(-1),
      ),
      validity_range: interval.between(12_001, 13_000),
    },
  )
}

test close_beside_a_book_deposit_on_a_supply_shard_returns_nothing() fail {
  // The shard runs Supply while the book (holding the book token from the
  // pool tokens policy) runs Deposit and mints shares for the same stablecoin.
  let book = Output {
    address: Address {
      payment_credential: Script(#"b00c"),
      stake_credential: None,
    },
    value: assets.from_asset(pool_tok.policy, "BOOK", 1),
    datum: InlineDatum(0),
    reference_script: None,
  }
  let base = close_beside(Supply)
  run(
    some(posted()),
    Close,
    Transaction {
      ..base,
      inputs: list.concat(
        base.inputs,
        [
          Input {
            output_reference: OutputReference {
              transaction_id: #"00",
              output_index: 7,
            },
            output: book,
          },
        ],
      ),
    },
  )
}

test post_beside_a_book_deposit_on_a_supply_shard_returns_nothing() fail {
  let base = post_tx(posted(), 180, 820, [poster_key])
  run(
    None,
    post(posted(), 180),
    Transaction {
      ..base,
      inputs: list.concat(
        base.inputs,
        [
          Input {
            output_reference: OutputReference {
              transaction_id: #"00",
              output_index: 7,
            },
            output: Output {
              ..shard(0),
              value: assets.from_asset(pool_tok.policy, "BOOK", 1),
            },
          },
        ],
      ),
    },
  )
}

test close_beside_supply_alone_still_counts() {
  run(some(posted()), Close, close_beside(Supply))
}

// ---------------------------------------------------------------------------
// The payout token and the forged Payout (audit C1, November 30, 2026).
// A Payout is genuine only with the token, which only a Post can mint.

fn run_mint(self: Transaction) -> Bool {
  drep_share.mint(
    usd,
    pool_tok,
    poster_key,
    guardian_key,
    window,
    claim_period,
    cap,
    0,
    share_hash,
    self,
  )
}

fn minting(n: Int) -> Transaction {
  Transaction {
    ..post_tx(posted(), 180, 820, [poster_key]),
    mint: token_value(n),
  }
}

fn moved_addr() -> Address {
  Address {
    payment_credential: Script(share_hash),
    stake_credential: Some(Inline(VerificationKey(#"ee"))),
  }
}

test post_mints_exactly_one_token() {
  let tx = post_tx(posted(), 180, 820, [poster_key])
  and {
    run(None, post(posted(), 180), tx),
    run_mint(tx),
  }
}

test post_without_a_mint_is_refused() fail {
  run(
    None,
    post(posted(), 180),
    Transaction {
      ..post_tx(posted(), 180, 820, [poster_key]),
      mint: assets.zero,
    },
  )
}

test post_cannot_mint_two() fail {
  run(None, post(posted(), 180), minting(2))
}

test the_mint_handler_refuses_a_double_mint() fail {
  run_mint(minting(2))
}

test the_mint_handler_refuses_a_burn_beside_a_post() fail {
  run_mint(minting(-1))
}

test minting_needs_the_poster() fail {
  run_mint(Transaction { ..minting(1), extra_signatories: [guardian_key] })
}

test minting_with_no_pot_input_is_refused() fail {
  // The poster alone mints a token into a forged Payout: no own input is
  // spent, so no spend handler (and no Post check) would run.
  run_mint(
    Transaction {
      ..transaction.placeholder,
      outputs: [payout_out(posted(), 1_000)],
      extra_signatories: [poster_key],
      mint: token_value(1),
    },
  )
}

test minting_beside_a_spent_payout_is_refused() fail {
  let tx = minting(1)
  run_mint(
    Transaction {
      ..tx,
      inputs: [
        Input { output_reference: ref0, output: payout_out(posted(), 600) },
        ..list.drop(tx.inputs, 1)
      ],
    },
  )
}

test minting_into_an_output_without_a_payout_datum_is_refused() fail {
  let tx = minting(1)
  run_mint(
    Transaction {
      ..tx,
      outputs: [
        Output { ..payout_out(posted(), 180), datum: NoDatum },
        shard(5_820),
      ],
    },
  )
}

test minting_into_a_foreign_address_is_refused() fail {
  let tx = minting(1)
  run_mint(
    Transaction {
      ..tx,
      outputs: [
        Output { ..payout_out(posted(), 180), address: shard_addr },
        shard(5_820),
      ],
    },
  )
}

test the_mint_handler_allows_a_burn_with_a_payout_spent() {
  run_mint(
    single_tx(
      payout_out(posted(), 180),
      [pot_out(180), shard(5_000)],
      interval.between(0, 2_000),
      [guardian_key],
    ),
  )
}

test burning_with_no_token_input_is_refused() fail {
  run_mint(
    Transaction {
      ..transaction.placeholder,
      inputs: [Input { output_reference: ref0, output: pot_out(180) }],
      mint: token_value(-1),
    },
  )
}

test a_burn_cannot_leave_a_token_in_an_output() fail {
  run_mint(
    single_tx(
      payout_out(posted(), 180),
      [payout_out(posted(), 180), shard(5_000)],
      interval.between(0, 2_000),
      [guardian_key],
    ),
  )
}

test a_claim_on_a_payout_without_the_token_is_refused() fail {
  let tx = claim_tx(posted(), 180, claimed(0), 80, open, [#"d1"])
  run(
    some(posted()),
    claim(0, drep_k, 100),
    Transaction {
      ..tx,
      inputs: [
        Input { output_reference: ref0, output: forged_out(posted(), 180) },
      ],
      outputs: [forged_out(claimed(0), 80)],
    },
  )
}

test a_claim_keeps_the_token() {
  let tx = claim_tx(posted(), 180, claimed(0), 80, open, [#"d1"])
  and {
    list.any(
      tx.outputs,
      fn(o) { assets.quantity_of(o.value, share_hash, payout_token) == 1 },
    ),
    run(some(posted()), claim(0, drep_k, 100), tx),
  }
}

test a_claim_cannot_drop_the_token() fail {
  let tx = claim_tx(posted(), 180, claimed(0), 80, open, [#"d1"])
  run(
    some(posted()),
    claim(0, drep_k, 100),
    Transaction { ..tx, outputs: [forged_out(claimed(0), 80)] },
  )
}

test a_claim_cannot_mint_or_burn() fail {
  let tx = claim_tx(posted(), 180, claimed(0), 80, open, [#"d1"])
  run(
    some(posted()),
    claim(0, drep_k, 100),
    Transaction { ..tx, mint: token_value(-1) },
  )
}

test a_claim_cannot_move_the_payout_to_another_stake_part() fail {
  let tx = claim_tx(posted(), 180, claimed(0), 80, open, [#"d1"])
  run(
    some(posted()),
    claim(0, drep_k, 100),
    Transaction {
      ..tx,
      outputs: [Output { ..payout_out(claimed(0), 80), address: moved_addr() }],
    },
  )
}

test cancel_burns_the_token() {
  let tx = single_tx(
    payout_out(posted(), 180),
    [pot_out(180), shard(5_000)],
    interval.between(0, 2_000),
    [guardian_key],
  )
  and {
    tx.mint == token_value(-1),
    run(some(posted()), Cancel, tx),
  }
}

test cancel_without_a_burn_is_refused() fail {
  let tx = single_tx(
    payout_out(posted(), 180),
    [pot_out(180), shard(5_000)],
    interval.between(0, 2_000),
    [guardian_key],
  )
  run(some(posted()), Cancel, Transaction { ..tx, mint: assets.zero })
}

test cancel_cannot_carry_the_token_into_the_pot() fail {
  run(
    some(posted()),
    Cancel,
    single_tx(
      payout_out(posted(), 180),
      [Output { ..payout_out(posted(), 180), datum: NoDatum }, shard(5_000)],
      interval.between(0, 2_000),
      [guardian_key],
    ),
  )
}

test cancel_of_a_payout_without_the_token_is_refused() fail {
  run(
    some(posted()),
    Cancel,
    single_tx(
      forged_out(posted(), 180),
      [pot_out(180), shard(5_000)],
      interval.between(0, 2_000),
      [guardian_key],
    ),
  )
}

test close_burns_the_token() {
  let tx = single_tx(
    payout_out(posted(), 80),
    [shard(5_080)],
    interval.between(12_001, 13_000),
    [],
  )
  and {
    tx.mint == token_value(-1),
    run(some(posted()), Close, tx),
  }
}

test close_without_a_burn_is_refused() fail {
  let tx = single_tx(
    payout_out(posted(), 80),
    [shard(5_080)],
    interval.between(12_001, 13_000),
    [],
  )
  run(some(posted()), Close, Transaction { ..tx, mint: assets.zero })
}

test close_of_a_payout_without_the_token_is_refused() fail {
  run(
    some(posted()),
    Close,
    single_tx(
      forged_out(posted(), 80),
      [shard(5_080)],
      interval.between(12_001, 13_000),
      [],
    ),
  )
}

test post_cannot_park_a_payout_beyond_the_open_bound() fail {
  // upper 1,000 plus 2 windows of 1,000 is the latest allowed open_at.
  let p = Payout { ..posted(), open_at: 3_001, close_at: 13_001 }
  run(None, post(p, 180), post_tx(p, 180, 820, [poster_key]))
}

test post_may_open_at_the_bound() {
  let p = Payout { ..posted(), open_at: 3_000, close_at: 13_000 }
  run(None, post(p, 180), post_tx(p, 180, 820, [poster_key]))
}

test post_cannot_put_the_payout_at_another_stake_part() fail {
  let tx = post_tx(posted(), 180, 820, [poster_key])
  run(
    None,
    post(posted(), 180),
    Transaction {
      ..tx,
      outputs: [
        Output { ..payout_out(posted(), 180), address: moved_addr() },
        shard(5_820),
      ],
    },
  )
}

// The attack: the pool's Collect pays a forged Payout to this address and a
// Claim takes it. Whatever the pool does, the Claim must fail without the
// token (pool.ak also no longer counts such an output toward the pot).
test the_forged_payout_attack_fails_end_to_end() fail {
  let forged = Payout {
    epoch: 1,
    root: merkle.leaf_hash(leaf(1, 0, drep_k, 1_000)),
    count: 1,
    gross: 10_000,
    claimed: merkle.empty_bitmap(1),
    open_at: 0,
    close_at: 1_000_000,
  }
  let after = Payout { ..forged, claimed: merkle.set(forged.claimed, 0) }
  let tx = claim_tx(forged, 1_000, after, 0, interval.between(1, 2), [#"d1"])
  run(
    some(forged),
    Claim { index: 0, drep: drep_k, amount: 1_000, proof: [] },
    Transaction {
      ..tx,
      inputs: [
        Input { output_reference: ref0, output: forged_out(forged, 1_000) },
      ],
      outputs: [forged_out(after, 0)],
    },
  )
}
