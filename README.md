# Concredo contracts

On-chain code and off-chain transaction builders for **Concredo**, Cardano's DeFi governance layer. Built by Ian McCullough (Awen).

A holder's ADA sits in their own vault, an **Assembly**: a Plutus V3 stake script bound to one owner, one DRep and one stake pool. The ADA stays delegated to that DRep and pool, and keeps earning staking rewards for its owner, while it backs a stablecoin loan. The Assembly is the base layer; lending is the first module built on it. The DRep and pool are parameters of the script, so they are part of its hash: anyone can rebuild the hash from this code and check which DRep an Assembly follows, and no key can re-point it. (The owner can still deregister the Assembly, which leaves the ADA delegated to nobody; see [What it trusts](#what-it-trusts).) DReps can be paid a capped share of borrower interest, at one rate for every DRep, while they keep voting; nothing is paid for being chosen. On mainnet the DRep share launches at 0%: the payout is built and ships switched off. Whether a DRep voted is computed off chain by open code, posted on chain, and open to challenge before pay unlocks.

> **Status: preprod only.** Not audited. Not deployed on mainnet, and the off-chain code refuses to run on mainnet. Test values only. Do not use with real funds. Live test deployment: [concredo.finance/testnet](https://concredo.finance/testnet/).

## Contents

- [How it works](#how-it-works)
- [What it trusts](#what-it-trusts)
- [Contracts](#contracts)
- [Off-chain code](#off-chain-code)
- [Build and test](#build-and-test)
- [Run it on preprod](#run-it-on-preprod)
- [The preprod deployment](#the-preprod-deployment)
- [Verify the preprod deployment](#verify-the-preprod-deployment)
- [Not built yet](#not-built-yet)
- [Security](#security)
- [Design references](#design-references)
- [License](#license)

## How it works

**The Assembly.** `bucket_stake` is a stake script whose parameters are its owner (a key or a script), one DRep and one stake pool. Its certificate branch allows only delegation to that DRep and that pool. Always Abstain, Always No Confidence, every other DRep and every other pool are refused, and there is no approved list to add to. The owner keeps every staking reward: the owner may withdraw them to any address, and anyone may sweep them, but only in full and only to the owner's sweep address (the owner's key pays, the Assembly stakes), so the rewards keep voting through the same Assembly. `vault_mint` mints one token per Assembly creation, named by the Assembly's script hash. It rebuilds that hash on chain and requires the delegation to the Assembly's DRep and pool in the same transaction. Hardware wallets are supported through the older two-certificate path, since they do not sign the combined Conway certificates. The owner may deregister the Assembly's stake credential (which refunds its deposit). Its ADA then delegates to nobody until the Assembly is delegated again, which is possible only to its own DRep and pool. The contracts do not yet refuse deregistration while a loan is open.

**Lending.** A loan position is one UTxO at its Assembly's full address: the lending script is the payment part (who can spend it) and the Assembly is the stake part (where it is staked and whose DRep it follows). Any continuing output must carry exactly the stake part of the genuine Assembly for its datum, rebuilt on chain, so no redeemer, batch or key can point collateral anywhere else. Each position holds one position token minted by the lending script, so a datum paid there by hand can never borrow or be liquidated against the pool. The lending script checks that the stake part is the genuine Assembly's script, not that the Assembly is registered or delegated.

| Action | Who | What |
|---|---|---|
| Withdraw | Owner | Takes the position out. Only with no loan. |
| Adjust | Owner | Adds or removes ADA. With a loan open, collateral may go down only if the position stays within the borrow limit at a fresh price. |
| Move | Owner | Moves the position, with its loan, to the owner's Assembly for another DRep or pool. |
| Borrow | Owner | Draws stablecoin from one pool shard, within the borrow limit at a fresh price. |
| Repay | Owner | Returns stablecoin, interest first. Never blocked by a stale price or rate. |
| Liquidate | Anyone | Once a loan is past the liquidation threshold at a fresh price: repays up to half of it (all of it when the loan is small) and takes collateral worth that much plus a bonus. |
| Accrue | Anyone | Folds interest so far into the loan and moves it onto the pool's current rate. |

Interest is simple interest at the yearly rate the loan records, folded in at every touch. The rate follows a curve on how much of the pool is lent out. At each touch the interest is split: a share is owed to the DRep pot (at most 15%, a ceiling written in the contract), a share goes to the reserve, and lenders keep the rest. A write-off draws on the reserve before lenders.

**The pool and the book.** Stablecoin sits in several pool shards, so many loans can be served at once. Lenders deposit into one shard for lender shares and redeem shares from one shard, at the value of the whole pool (cash plus loans, including interest owed but not yet counted) divided by the shares. The book (`book.ak`) records the shares, the number of shards and the pool's current rate, and reads every shard on each lender action. Anyone may add stablecoin to a shard, and anyone may run Sync to bring the book's rate up to date. A shard pays out only beside a loan action checked by the lending script, a lender action checked by the book, or Collect, which anyone may run: it pays the shard's DRep share to the DRep pot address and its reserve above a fixed floor to the treasury address. Both addresses are parameters of the pool script. There is no admin key.

**The DRep share payout.** `drep_share.ak` holds the DRep pot. Once an epoch is over, open code (`offchain/src/drep-share.ts`) computes from public chain data what each DRep earned: interest on loans against its Assemblies, at one rate, only if it met the voting rule, capped. The result is committed as a Merkle root.

| Action | Who | What |
|---|---|---|
| Post | Poster key | Spends pot outputs into one Payout holding exactly the epoch's total, with the root. What it does not allocate goes back to lenders in the same transaction. |
| Cancel | Guardian key | During the challenge window only: sends the Payout back to the pot, so a corrected root can be posted. |
| Claim | The DRep | After the window: takes its amount once, proven against the root, never more than the cap. The DRep must witness the claim: its key signs, or it votes in the same transaction (`vote_proof.ak`), which also covers script DReps. |
| Close | Anyone | After the claim period: returns what is left to lenders. |

**Prices.** The lending script reads a price claim through a price adapter, run as a zero withdrawal, and checks its age itself. On preprod the adapter is `price_feed.ak`, which reads one UTxO holding a test oracle token. The Pyth and Charli3 adapters make the same claim from those oracles, so mainnet can use Pyth, with a second source, without any change to the lending script.

**Fixed parameters.** Every number above (borrow limit, liquidation threshold and bonus, interest curve, split, caps, windows, addresses) is a parameter of a deployed script, so it is part of that script's hash. No key can pause a deployment, change a fee, move collateral or re-point an Assembly. A change is a new deployment, published in advance, that holders choose to move to.

## What it trusts

Every privileged role in this code, and what it cannot do:

| Role | Can | Cannot |
|---|---|---|
| Poster key | Post each epoch's payout root. | Send the pot anywhere but to a Payout, back to the pot, or to lenders. Change any DRep's cap. |
| Guardian key | Cancel a Payout during its challenge window, back to the pot. | Cancel after the window, take funds, or post a root. |
| Oracle (preprod: the holder of the test oracle token) | Set the price loans are checked against. | Move collateral or stablecoin directly. A price older than the limit is refused for borrowing and liquidating. |
| Treasury address | Receive each shard's reserve above its floor, through Collect. | Take the reserve below the floor, or anything owed to lenders or the DRep pot. |
| Assembly owner | Deregister its own Assembly, so its ADA delegates to nobody, even with a loan open. | Delegate it to any other DRep or pool, or move collateral out of a position with a loan beyond the borrow limit. |
| Pool opener (once, at deployment) | Mint the book token and the first pool tokens. The contract does not yet limit that mint to one pool token per opening shard or require the book's opening checks to run, so the opening is trusted. | Mint pool tokens after the opening: each later shard needs the book's AddShard, which mints exactly one. |

Anyone can check a deployment's opening: its transaction should mint exactly one pool token per shard it creates, beside the book's Open. On preprod the pool token supply equals the number of shards (three). Anyone can rebuild an epoch's root from public data during the challenge window. On preprod the guardian and the treasury are the test wallet, and the poster is the keeper's wallet (recorded in `deployments/preprod.json`). The keeper (`offchain/scripts/keeper.ts`) has no special rights: liquidation, Accrue, Sync and Collect are open to anyone.

## Contracts

| Path | What |
|---|---|
| `contracts/validators/bucket_stake.ak` | The Assembly stake script, one per owner, DRep and pool. Its certificate branch allows only delegation to its own DRep and pool; Always Abstain, Always No Confidence and every other DRep or pool are refused. |
| `contracts/validators/vault_mint.ak` | Assembly creation mint: one token per genuine Assembly, named by its script hash. Rebuilds the hash on chain and requires the delegation in the same transaction. |
| `contracts/validators/lending.ak` | Lending: each position is one UTxO at its Assembly's full address (lending script as payment part, the Assembly as stake part), with interest, liquidation and the DRep and reserve shares of interest. |
| `contracts/validators/pool.ak` | Stablecoin pool, split into shards. Pays out only beside a loan or a lender action checked by the book; anyone may add stablecoin; Collect pays the DRep share and the reserve above its floor to fixed addresses. No admin key. |
| `contracts/validators/book.ak` | The pool's book and lender shares: deposits, redemptions, new shards and the pool's rate. |
| `contracts/validators/pool_tokens.ak` | The book token and the pool tokens that mark each shard, from a one-shot policy. |
| `contracts/validators/drep_share.ak` | The DRep share payout: a posted Merkle root of each DRep's amount, a challenge window in which the guardian key may cancel, capped claims witnessed by the DRep, and the rest back to lenders. |
| `contracts/validators/vote_proof.ak` | Shows a script can see a DRep's vote in the same transaction, with no attester. |
| `contracts/validators/price_feed.ak`, `charli3_feed.ak`, `pyth_feed.ak` | Price adapters: the preprod test feed, and adapters for Charli3 and Pyth that make the same claim. |
| `contracts/lib/concredo/` | Shared rules: certificates, Assembly identity and owner, assets, pool state, prices, Merkle proofs. |
| `contracts/plutus.json` | Committed blueprint. `aiken build` reproduces it exactly. |
| `deployments/preprod.json` | The preprod deployment: script hashes, parameters, compiler version and transaction hashes. |
| `deployments/scripts/lending-v0.json` | The first lending script's bytes (v0), kept so positions opened under it can still be read and moved. |

## Off-chain code

TypeScript on [Lucid Evolution](https://github.com/Anastasia-Labs/lucid-evolution), in `offchain/`.

| Path | What |
|---|---|
| `src/blueprint.ts` | Reads `plutus.json` and applies parameters: `bucketIdentity` rebuilds an Assembly's hash and addresses. |
| `src/vault-mint.ts`, `src/rewards.ts` | Creating an Assembly, and claiming or sweeping its rewards. |
| `src/lending.ts`, `src/loans.ts` | The lending, pool and book scripts (`lendingScript`, `poolScript`, `bookScript`) and the loan and lender transactions. |
| `src/drep-share.ts`, `src/drep-base.ts`, `src/procedure.ts` | The open payout algorithm: each DRep's base and voting record from chain data, and the epoch's Merkle tree. |
| `src/drep-payout.ts` | The payout transactions (Post, Claim, Cancel, Close) and `drepShareScript`. |
| `src/keeper.ts`, `src/keeper-policy.ts` | Liquidation planning and when to post a price, sync the book or accrue a loan. |
| `src/deployment-check.ts` | Rebuilds every hash in a deployment record from the code. |
| `src/koios.ts`, `src/provider.ts` | Chain reads (Koios, Blockfrost or Kupo and Ogmios), with retries and a fallback provider. |
| `scripts/` | Command line tools, run with `npm run` (below). |
| `test/` | Unit tests and Emulator tests that run the real scripts under the ledger's rules. |

## Build and test

Requires Aiken **v1.1.24** (pinned in `contracts/aiken.toml`) and Node 22 or later.

```
cd contracts
aiken check          # unit and property tests
aiken build          # writes plutus.json; it should match the committed file

cd ../offchain
npm ci
npm run typecheck
npm test             # off-chain and emulator tests, and the deployment check below
```

`npm test` needs no network, wallet or keys.

## Run it on preprod

Copy `offchain/.env.example` to `offchain/.env`. Every variable is optional; with none set, the tools use the Koios public tier on preprod. Then:

```
npm run wallet:new        # make a test wallet (keys/ is gitignored); fund it from the preprod faucet
npm run tip               # chain tip and the wallet's UTxOs
npm run vault:mint -- drep1... --pool pool1...   # create an Assembly and mint its token
npm run vault:check       # rebuild and check the recorded Assemblies
npm run position -- list  # deposit, adjust, move, borrow, repay, accrue or withdraw a position
npm run loans -- status   # the pool and the book: open, add a shard, price, sync, collect, redeem
npm run keeper            # the liquidation keeper, as a dry run
npm run drep-base         # each DRep's base for an epoch, from chain data (read only)
npm run record            # an epoch's voting record (read only unless --post)
npm run payout -- status  # the DRep share payout: post, claim, cancel, close
```

Each script lists its commands and options at the top of its file. Tools that send transactions build and check them as a dry run, and send only with `--submit`. The stablecoin on preprod is Circle's USDCx, bridged from Sepolia USDC (`npm run xreserve`, with a throwaway Sepolia key).

## The preprod deployment

`deployments/preprod.json` holds the live preprod scripts and every earlier generation:

| Entry | What |
|---|---|
| `vaults`, `vaultMint` | The current Assemblies (owner, DRep, pool, script hash, stake address, creating transaction) and the mint policy. |
| `loans` | The lending, pool and book scripts, the pool tokens policy, and their `config`. |
| `drepShare` | The DRep share payout script, its `params` and its address. |
| `lending` | The first lending script (v0) and its log. |
| `vaultsHistory`, `vaultMintHistory`, `loansHistory` | Earlier generations, each marked with what replaced it. |

The current test values (from `loans.config` and `drepShare.params`):

| Parameter | Preprod value |
|---|---|
| Borrow limit | 40% of collateral value |
| Liquidation | past 65%, 5% bonus, up to half a loan at a time |
| Price age limit | 1 hour |
| Interest curve | 2% when idle, 10% at 80% lent out, 70% when fully lent out |
| Interest split | 15% to the DRep pot, 10% to the reserve, the rest to lenders |
| Payout challenge window | 1 day |
| Payout claim period | 10 days |
| Payout cap | 20% of what each Post takes from the pot, per DRep |

These are test values, not proposals for mainnet. On mainnet the DRep share starts at 0%.

## Verify the preprod deployment

1. Run `aiken build` and check that `contracts/plutus.json` is unchanged.
2. Each Assembly in `deployments/preprod.json` lists its owner, DRep, pool, script hash, stake address and the transaction that created it. Look the transaction up on [preprod.cardanoscan.io](https://preprod.cardanoscan.io).
3. To rebuild an Assembly's hash, apply its owner, DRep and pool to `bucket_stake` (`bucketIdentity` in `offchain/src/blueprint.ts`) and compare with `scriptHash`.
4. The `loans` entry records the lending, pool and book scripts and the pool tokens policy. `lendingScript`, `poolScript` and `bookScript` in `offchain/src/lending.ts` rebuild each from the recorded `config`; compare with `lendingHash`, `poolHash` and `bookHash`. Entries under `loansHistory` were built from earlier commits.
5. The `drepShare` entry records the DRep share payout script, deployed on preprod since December 1, 2026. `drepShareScript` in `offchain/src/drep-payout.ts` rebuilds it from the recorded `params`; compare with `scriptHash`. Each epoch's payout is posted to the recorded `address`, where its transactions can be looked up.

`npm test` runs steps 3 and 4 for the current deployment (`offchain/test/deployment-check.test.ts`) and fails if any hash does not rebuild from the code.

## Not built yet

- A mainnet deployment, and the mainnet price source (Pyth with a second source).
- Deposit caps per pool.
- Retiring an Assembly: its token cannot be burned yet.
- Refusing deregistration of an Assembly that holds collateral, and binding the pool opening to the book's checks (both planned for the next deployment).
- An independent audit.

## Security

This code has not been audited. Please report a vulnerability privately through this repository's **Security** tab ("Report a vulnerability"), not in a public issue.

## Design references

Some comments refer to design documents (`docs/...`), numbered open questions and review findings (such as "review C3" or "audit O2"). The specification and the reviews that define them will be published in this repository before the audit.

## License

Copyright 2026 Awen LLC. Licensed under the Apache License 2.0; see `LICENSE` and `NOTICE`.
