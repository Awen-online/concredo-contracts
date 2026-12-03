# contracts

On-chain code: Aiken, Plutus V3. Built by Ian McCullough (Awen).

## Toolchain

- Aiken **v1.1.24** (pinned in `aiken.toml`), with the dependencies locked in `aiken.lock`.
- Install the release binary from https://github.com/aiken-lang/aiken/releases.

## Commands

```
aiken fmt            # format
aiken check -D       # unit and property tests; -D also fails on warnings
aiken build          # writes plutus.json; commit it, and it must match the code
```

## Layout

| Path | What |
|---|---|
| `validators/bucket_stake.ak` | The Assembly stake script (owner, DRep and pool as parameters) |
| `validators/vault_mint.ak` | Assembly creation mint |
| `validators/lending.ak` | Positions and loans at each Assembly's full address |
| `validators/pool.ak`, `book.ak`, `pool_tokens.ak` | The stablecoin pool, its shards, lender shares and tokens |
| `validators/drep_share.ak` | The DRep share payout |
| `validators/vote_proof.ak` | A script that sees a DRep's vote in the same transaction |
| `validators/price_feed.ak`, `charli3_feed.ak`, `pyth_feed.ak` | Price adapters |
| `lib/concredo/` | Shared rules |
| `plutus.json` | Committed blueprint, the source of script bytes for `offchain/` |
