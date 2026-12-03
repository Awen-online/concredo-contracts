//// A binary Merkle tree over byte strings, and a claimed-set bitmap.
////
//// Leaves and inner nodes are hashed with different prefixes (0x00 for a
//// leaf, 0x01 for a node), so an inner node can never pass as a leaf. A proof
//// lists the sibling hashes from the leaf up, each with the side it sits on.
//// The off-chain builder (offchain/src/drep-share.ts) hashes the same way.

use aiken/collection/list
use aiken/crypto.{blake2b_256}
use aiken/primitive/bytearray

/// One step of a proof: the sibling's hash, and whether it is on the left.
pub type Step {
  sibling: ByteArray,
  left: Bool,
}

pub fn leaf_hash(leaf: ByteArray) -> ByteArray {
  blake2b_256(bytearray.push(leaf, 0))
}

pub fn node_hash(left: ByteArray, right: ByteArray) -> ByteArray {
  blake2b_256(bytearray.push(bytearray.concat(left, right), 1))
}

/// The root a proof leads to from a leaf.
pub fn root_of(leaf: ByteArray, proof: List<Step>) -> ByteArray {
  list.foldl(
    proof,
    leaf_hash(leaf),
    fn(step, h) {
      if step.left {
        node_hash(step.sibling, h)
      } else {
        node_hash(h, step.sibling)
      }
    },
  )
}

/// A bitmap of `count` bits, all clear.
pub fn empty_bitmap(count: Int) -> ByteArray {
  bytearray.replicate(( count + 7 ) / 8, 0)
}

/// Whether bit `ix` is set (bit 0 is the top bit of the first byte).
pub fn is_set(bits: ByteArray, ix: Int) -> Bool {
  bytearray.test_bit(bits, ix)
}

/// `bits` with bit `ix` set. `ix` must be within the bitmap and clear.
pub fn set(bits: ByteArray, ix: Int) -> ByteArray {
  let at = ix / 8
  let byte = bytearray.at(bits, at)
  let mask = bit_mask(ix % 8)
  bytearray.take(bits, at)
    |> bytearray.concat(
        bytearray.push(bytearray.drop(bits, at + 1), byte + mask),
      )
}

fn bit_mask(i: Int) -> Int {
  when i is {
    0 -> 128
    1 -> 64
    2 -> 32
    3 -> 16
    4 -> 8
    5 -> 4
    6 -> 2
    _ -> 1
  }
}

// ---------------------------------------------------------------------------
// Tests

test a_set_bit_reads_back_and_others_stay_clear() {
  let b = set(empty_bitmap(20), 9)
  and {
    bytearray.length(b) == 3,
    is_set(b, 9),
    !is_set(b, 8),
    !is_set(b, 10),
    b == #"004000",
  }
}

test setting_two_bits_in_one_byte() {
  set(set(empty_bitmap(8), 0), 7) == #"81"
}

test a_two_leaf_proof_reaches_the_root() {
  let a = "alpha"
  let b = "beta"
  let root = node_hash(leaf_hash(a), leaf_hash(b))
  and {
    root_of(a, [Step { sibling: leaf_hash(b), left: False }]) == root,
    root_of(b, [Step { sibling: leaf_hash(a), left: True }]) == root,
  }
}

test a_node_cannot_pass_as_a_leaf() {
  let a = leaf_hash("alpha")
  let b = leaf_hash("beta")
  root_of(bytearray.concat(a, b), []) != node_hash(a, b)
}
