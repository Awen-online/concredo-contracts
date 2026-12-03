/// The pool's redeemer (validators/pool.ak). Shared so that drep_share reads
/// the same constructors the pool decodes.
pub type PoolAction {
  Lend
  Supply
  Lender
  Collect
}
