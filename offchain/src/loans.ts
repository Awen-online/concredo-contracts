// Transaction builders for the pool and loans: test tokens, pool, test price feed,
// borrow and repay. Shared by scripts/loans.ts, scripts/position.ts and the
// Emulator tests, so the tests run exactly what goes to preprod.

import { Constr, Data, mintingPolicyToId, validatorToAddress, validatorToRewardAddress, validatorToScriptHash, type LucidEvolution, type Network, type Script, type TxBuilder, type UTxO } from "@lucid-evolution/lucid";
import { type BucketParams } from "./blueprint.js";
import {
  bookLimitsOf,
  stepRate,
  Action,
  owed,
  PoolAction,
  positionDatum,
  readPosition,
  readPriceFeed,
  priceFeedDatum,
  testTokens,
  unit,
  type LoanConfig,
  positionFields,
  liquidationTerms,
  lendingScript,
  poolScript,
  poolAddress,
  priceAdapterScript,
  bookScript,
  bookTokenOf,
  shardDatum,
  readShard,
  bookDatum,
  readBook,
  RATE_MAX_AGE_DEFAULT_MS,
  BookAction,
  BookMint,
  SHARE_NAME,
  closePosition,
  positionValue,
  poolTokensScript,
  withTokenSeed,
  stableSymbol,
  curveOf,
  rateFor,
  nextShard,
  pendingForLenders,
  shardFiguresDatum,
  splitOf,
} from "./lending.js";

export interface Loans {
  cfg: LoanConfig;
  lending: Script;
  pool: Script;
  poolAddress: string;
  /** The price adapter and its reward address (registered when the pool opens). */
  adapter: Script;
  adapterReward: string;
  /** The pool's book (lender shares) and the share token's unit. */
  book: Script;
  bookAddress: string;
  shareUnit: string;
  /** The pool_tokens policy, when the config is bound to a seed. */
  tokens?: Script;
}

/** Every script and address of one lending deployment, from its config. */
export function loansFor(cfg: LoanConfig, network: Network): Loans {
  const lending = lendingScript(cfg);
  const pool = poolScript(cfg, lending);
  const adapter = priceAdapterScript(cfg);
  const book = bookScript(cfg, pool);
  return {
    cfg, lending, pool, poolAddress: poolAddress(network, pool), adapter, adapterReward: validatorToRewardAddress(network, adapter),
    book, bookAddress: validatorToAddress(network, book), shareUnit: validatorToScriptHash(book) + SHARE_NAME,
    tokens: cfg.tokenSeed ? poolTokensScript(cfg.tokenSeed) : undefined,
  };
}

/** Prove the price for this transaction: read the feed and run the adapter
 *  with a zero withdrawal whose redeemer is the feed's own datum. */
export const withPrice = (tx: TxBuilder, l: Loans, oracle: UTxO) =>
  tx.readFrom([oracle]).withdraw(l.adapterReward, 0n, oracle.datum!).attach.WithdrawalValidator(l.adapter);

/** The start of the slot holding `ms`: the time a script sees for a bound set at `ms`. */
const slotStart = (lucid: LucidEvolution, ms: number) => lucid.slotToUnixTime(lucid.unixTimeToSlot(ms));

/** ADA held by every shard and the book, fixed for life: their datums grow
 *  as debt and shares change, and the scripts refuse any change in ADA, so it
 *  must stay above the minimum-ADA requirement as they do. */
const HOLD = 3_000_000n;

/** Open the pool and post the first price, in two transactions:
 *  1. mint the oracle token (native policy, test only), register the price
 *     adapter's reward account and post the first price. When the stablecoin
 *     is the test tUSD, also mint `supply` plus `spare` of it (`spare` stays in
 *     the wallet, to pay interest with). Any other stablecoin (USDCx) cannot be
 *     minted: the wallet must already hold `supply` of it, and `spare` is not used;
 *  2. open the book: spend a seed UTxO (an ADA-only output of the first
 *     transaction), which binds the pool_tokens policy, and mint the one book
 *     token and one pool token per shard under it. The pool is `shards`
 *     UTxOs, each with one pool token, an equal part of the supply and debt 0;
 *     the supply buys the first lender shares, held by whoever opens it.
 *  They are separate because Lucid 0.8.6 drops a Plutus mint's script witness
 *  when a native mint shares the transaction (found in the emulator). The
 *  lending, pool and book scripts depend on the seed, so `base` gives the
 *  rest of the config and the returned Loans is the deployment. `send`
 *  submits a transaction, waits until it is on chain, and returns its hash. */
export async function openPool(
  lucid: LucidEvolution, testWalletKeyHash: string, oracleAddress: string, base: LoanConfig, network: Network,
  supply: bigint, spare: bigint, price: bigint, now: number, shards: number,
  send: (tx: TxBuilder) => Promise<string>,
  /** Where Collect pays the DRep share, worked out from the final config. The
   *  drep_share contract is parameterized by the pool token, which is fixed
   *  only here (by the seed), so its address cannot be in `base`. */
  drepPotFor?: (cfg: LoanConfig) => string,
): Promise<Loans> {
  const lim = bookLimitsOf(base);
  if (!Number.isInteger(shards) || shards < 1 || shards > lim.maxShards) throw new Error(`shards must be a whole number from 1 to ${lim.maxShards}`);
  if (supply < BigInt(lim.shareFloor)) throw new Error(`the opening supply must be at least the share floor (${lim.shareFloor})`);
  const t = testTokens(testWalletKeyHash);
  const [stable, oracle] = [unit(base.stable), unit(base.oracleToken)];
  const testPolicy = mintingPolicyToId(t.policy);
  if (!oracle.startsWith(testPolicy)) throw new Error("the loan config's oracle token is not under this admin key's policy");
  const mintStable = stable.startsWith(testPolicy);
  if (!mintStable) {
    const held = (await lucid.wallet().getUtxos()).reduce((s, u) => s + (u.assets[stable] ?? 0n), 0n);
    if (held < supply) throw new Error(`the wallet holds ${held} units of ${stableSymbol(base)} and opening needs ${supply}; this stablecoin cannot be minted here, so bridge more first`);
  }
  const adapter = priceAdapterScript(base);
  const first = await send(lucid.newTx()
    .mintAssets(mintStable ? { [stable]: supply + spare, [oracle]: 1n } : { [oracle]: 1n })
    .attach.MintingPolicy(t.policy)
    // The price adapter's reward account, so transactions can run it with a
    // zero withdrawal. A plain registration: no script runs.
    .register.Stake(validatorToRewardAddress(network, adapter))
    .pay.ToAddressWithData(oracleAddress, { kind: "inline", value: priceFeedDatum(price, BigInt(slotStart(lucid, now))) }, { [oracle]: 1n })
    // An ADA-only output to bind the pool_tokens policy to (the change may hold stablecoin).
    .pay.ToAddress(oracleAddress, { lovelace: SEED_ADA })
    .addSigner(oracleAddress));
  const seed = await seedFrom(lucid, first);
  const seeded = withTokenSeed(base, seed);
  const l = loansFor(drepPotFor ? { ...seeded, drepPot: drepPotFor(seeded) } : seeded, network);
  const [pool, bookTok] = [unit(l.cfg.poolToken), unit(bookTokenOf(l.cfg))];
  // The book's rate is set when the opening can first land (book.ak Open).
  const openedAt = lenderWindow(lucid, now).from;
  const n = BigInt(shards);
  let open = lucid.newTx()
    .collectFrom([seed])
    .mintAssets({ [bookTok]: 1n, [pool]: n }, Data.void())
    .attach.MintingPolicy(l.tokens!)
    .mintAssets({ [l.shareUnit]: supply }, BookMint.open())
    .attach.MintingPolicy(l.book)
    .pay.ToContract(l.bookAddress, { kind: "inline", value: bookDatum(supply, n, BigInt(curveOf(l.cfg).base), BigInt(openedAt)) }, { lovelace: HOLD, [bookTok]: 1n })
    .validFrom(openedAt)
    .validTo(openedAt + 600_000);
  for (let i = 0n; i < n; i++) {
    const part = supply / n + (i === 0n ? supply % n : 0n);
    open = open.pay.ToContract(l.poolAddress, { kind: "inline", value: shardDatum(0n) }, { lovelace: HOLD, [pool]: 1n, [stable]: part });
  }
  await send(open);
  return l;
}

/** An ADA-only wallet output of transaction `txHash`, to bind the pool_tokens
 *  policy to. Taken from that transaction so it cannot be one the provider
 *  still lists after it was spent. */
const SEED_ADA = 2_000_000n;

async function seedFrom(lucid: LucidEvolution, txHash: string): Promise<UTxO> {
  for (let i = 0; i < 30; i++) {
    const own = (await lucid.wallet().getUtxos()).filter((u) => u.txHash === txHash && Object.keys(u.assets).length === 1 && u.assets.lovelace === SEED_ADA);
    if (own.length) return own[0]!;
    await new Promise((r) => setTimeout(r, 5_000));
  }
  throw new Error(`no ADA-only output of ${txHash} found in the wallet to use as the seed`);
}

/** Test only: mint more tUSD to the test wallet, to put in a new shard.
 *  Returns undefined for a stablecoin this key cannot mint (USDCx): the
 *  wallet must already hold it. */
export function addShardMint(lucid: LucidEvolution, testWalletKeyHash: string, l: Loans, supply: bigint) {
  const t = testTokens(testWalletKeyHash);
  if (!unit(l.cfg.stable).startsWith(mintingPolicyToId(t.policy))) return undefined;
  return lucid.newTx().mintAssets({ [unit(l.cfg.stable)]: supply }).attach.MintingPolicy(t.policy);
}

/** Add one shard through the book, reading every existing shard, for shares at
 *  the current price. Its pool token is minted here, under the pool_tokens
 *  policy, which allows it because the book is spent. */
export function addShard(lucid: LucidEvolution, l: Loans, supply: bigint, s: { book: UTxO; shards: UTxO[]; now?: number }) {
  const lim = bookLimitsOf(l.cfg);
  if (supply < BigInt(lim.minShard)) throw new Error(`a new shard needs at least ${lim.minShard} of the stablecoin`);
  if (s.shards.length >= lim.maxShards) throw new Error(`the book already holds its most shards (${lim.maxShards})`);
  if (!l.tokens) throw new Error("this deployment's pool tokens are not from the pool_tokens policy; open a new one");
  const [stable, pool] = [unit(l.cfg.stable), unit(l.cfg.poolToken)];
  const b = readBook(s.book.datum!);
  const { from, to, next } = bookStep(lucid, l, b, s.now);
  const minted = sharesFor(l, b.shares, poolValue(l, s.shards, to), supply);
  const fresh = { ...s.shards[0]!, datum: shardDatum(0n), assets: { lovelace: HOLD, [pool]: 1n, [stable]: supply } } as UTxO;
  return readAll(lucid.newTx()
    .collectFrom([s.book], BookAction.addShard()), s.shards)
    .attach.SpendingValidator(l.book)
    .mintAssets({ [l.shareUnit]: minted }, BookMint.trade())
    .attach.MintingPolicy(l.book)
    .mintAssets({ [pool]: 1n }, Data.void())
    .attach.MintingPolicy(l.tokens)
    .pay.ToContract(l.poolAddress, { kind: "inline", value: shardDatum(0n) }, { lovelace: HOLD, [pool]: 1n, [stable]: supply })
    .pay.ToContract(s.book.address, { kind: "inline", value: next(b.shares + minted, b.shards + 1n, rateOver(l, [...s.shards, fresh])) }, s.book.assets)
    .validFrom(from)
    .validTo(to);
}

/** A lender action's validity window. The book values the pool at its end for
 *  a deposit (the most a depositor pays) and at its start for a redemption. */
function lenderWindow(lucid: LucidEvolution, now = Date.now()) {
  return { from: windowStart(lucid, now), to: slotStart(lucid, now + 600_000) };
}

/** How far before now a validity window starts. A node judges the window by
 *  its last block, and preprod can go more than a minute without one: with a
 *  one-minute lead the keeper's syncs were refused as not yet valid (December
 *  2, 2026, node tip 66 s behind). Three minutes keeps every window well inside
 *  lending.ak's max_window (20 minutes) with the ten-minute end. */
export const WINDOW_LEAD_MS = 180_000;

/** The start of a validity window: WINDOW_LEAD_MS before now, never before the
 *  start of this Lucid's slot clock (an emulator's Lucid starts it when made). */
function windowStart(lucid: LucidEvolution, now: number): number {
  const zero = (lucid.config() as { slotConfig?: { zeroTime: number } }).slotConfig?.zeroTime ?? 0;
  return slotStart(lucid, Math.max(now - WINDOW_LEAD_MS, zero));
}

/** A book action's window: a lender window that starts no earlier than when
 *  the book's rate was last set (book.ak requires it), and the book it leaves:
 *  the rate stepped toward `target` from that time (pool_state.step_rate). */
function bookStep(lucid: LucidEvolution, l: Loans, book: { rate: bigint; rateAt: bigint }, now: number | undefined) {
  const w = lenderWindow(lucid, now);
  const from = Math.max(w.from, Number(book.rateAt));
  const to = Math.max(w.to, from + 60_000);
  const next = (shares: bigint, shards: bigint, target: bigint) =>
    bookDatum(shares, shards, stepRate(book.rate, target, BigInt(from) - book.rateAt, bookLimitsOf(l.cfg).maxMove), BigInt(from));
  return { from, to, next };
}

/** `u` with its stablecoin changed by `delta` (to work out the rate after a lender action). */
function shifted(l: Loans, u: UTxO, delta: bigint): UTxO {
  const stable = unit(l.cfg.stable);
  return { ...u, assets: { ...u.assets, [stable]: (u.assets[stable] ?? 0n) + delta } };
}

/** The rate the book must record, from these shards (mirrors pool_state.rate_over). */
export function rateOver(l: Loans, shards: UTxO[]): bigint {
  const debt = shards.reduce((t, u) => t + readShard(u.datum!).debt, 0n);
  const cash = shards.reduce((t, u) => t + (u.assets[unit(l.cfg.stable)] ?? 0n), 0n);
  return rateFor(curveOf(l.cfg), debt, cash);
}

/** Bring the book's rate up to date: read every shard, change nothing else. Anyone may. */
export function sync(lucid: LucidEvolution, l: Loans, s: { book: UTxO; shards: UTxO[]; now?: number }) {
  const b = readBook(s.book.datum!);
  const target = rateOver(l, s.shards);
  const w = bookStep(lucid, l, b, s.now);
  const datum = w.next(b.shares, b.shards, target);
  return {
    /** The rate recorded: toward `target`, within the book's hourly limit. */
    rate: readBook(datum).rate,
    target,
    tx: readAll(lucid.newTx().collectFrom([s.book], BookAction.sync()), s.shards)
      .attach.SpendingValidator(l.book)
      .pay.ToContract(s.book.address, { kind: "inline", value: datum }, s.book.assets)
      .validFrom(w.from)
      .validTo(w.to),
  };
}

/** Pay what one shard owes outside the lenders: all its DRep share to the pot,
 *  and its reserve above the floor to the treasury. Anyone may. Returns
 *  undefined when there is nothing to pay or the shard lacks the cash. */
export function collect(lucid: LucidEvolution, l: Loans, shard: UTxO) {
  const f = readShard(shard.datum!);
  const floor = BigInt(splitOf(l.cfg).reserveFloor);
  const toDrep = f.drepDue > 0n ? f.drepDue : 0n;
  const toTreasury = f.reserve > floor ? f.reserve - floor : 0n;
  const stable = unit(l.cfg.stable);
  const cash = shard.assets[stable] ?? 0n;
  if (toDrep + toTreasury === 0n || cash < toDrep + toTreasury) return undefined;
  const left = { ...shard.assets, [stable]: cash - toDrep - toTreasury };
  if (left[stable] === 0n) delete left[stable];
  let tx = lucid.newTx()
    .collectFrom([shard], PoolAction.collect())
    .attach.SpendingValidator(l.pool)
    .pay.ToContract(shard.address, { kind: "inline", value: shardDatum(f.debt, f.drepDue - toDrep, f.reserve - toTreasury, f.slope, f.intercept) }, left);
  if (l.cfg.drepPot === l.cfg.treasury) tx = tx.pay.ToAddress(l.cfg.drepPot!, { [stable]: toDrep + toTreasury });
  else {
    if (toDrep > 0n) tx = tx.pay.ToAddress(l.cfg.drepPot!, { [stable]: toDrep });
    if (toTreasury > 0n) tx = tx.pay.ToAddress(l.cfg.treasury!, { [stable]: toTreasury });
  }
  return { toDrep, toTreasury, tx };
}

/** Read these shards (Lucid refuses an empty read). */
const readAll = (tx: TxBuilder, shards: UTxO[]) => (shards.length ? tx.readFrom(shards) : tx);

/** The pool's value to lenders at `now` (POSIX ms): every shard's stablecoin
 *  plus the debt it records, less what it owes the DRep pot and holds as
 *  reserve, plus lenders' share of interest accrued but not yet counted
 *  (mirrors pool_state.total_at). */
export const poolValue = (l: Loans, shards: UTxO[], now: number) => {
  const figures = shards.map((u) => readShard(u.datum!));
  const recorded = shards.reduce((t, u, i) => {
    const f = figures[i]!;
    return t + (u.assets[unit(l.cfg.stable)] ?? 0n) + f.debt - f.drepDue - f.reserve;
  }, 0n);
  return recorded + pendingForLenders(l.cfg, figures, BigInt(now));
};

/** Shares bought by `amount` stablecoin (mirrors book.ak, rounded down). */
export const sharesFor = (_l: Loans, shares: bigint, value: bigint, amount: bigint) => (shares === 0n ? amount : (amount * shares) / value);

/** Stablecoin `shares` are worth (mirrors book.ak, rounded down). */
export const worthOf = (shares: bigint, totalShares: bigint, value: bigint) => (shares * value) / totalShares;

/** Lend `amount` stablecoin into one shard for shares. Reads every other shard. */
export function deposit(lucid: LucidEvolution, l: Loans, s: { book: UTxO; shards: UTxO[]; into: UTxO; amount: bigint; now?: number }) {
  const b = readBook(s.book.datum!);
  const { from, to, next } = bookStep(lucid, l, b, s.now);
  const minted = sharesFor(l, b.shares, poolValue(l, s.shards, to), s.amount);
  const after = s.shards.map((u) => (u === s.into ? shifted(l, u, s.amount) : u));
  if (minted <= 0n) throw new Error("that deposit buys no shares");
  const stable = unit(l.cfg.stable);
  return {
    minted,
    tx: readAll(lucid.newTx()
      .collectFrom([s.book], BookAction.deposit())
      .collectFrom([s.into], PoolAction.lender()), s.shards.filter((u) => u !== s.into))
      .attach.SpendingValidator(l.book)
      .attach.SpendingValidator(l.pool)
      .mintAssets({ [l.shareUnit]: minted }, BookMint.trade())
      .attach.MintingPolicy(l.book)
      .pay.ToContract(s.into.address, { kind: "inline", value: s.into.datum! }, { ...s.into.assets, [stable]: (s.into.assets[stable] ?? 0n) + s.amount })
      .pay.ToContract(s.book.address, { kind: "inline", value: next(b.shares + minted, b.shards, rateOver(l, after)) }, s.book.assets)
      .validFrom(from)
      .validTo(to),
  };
}

/** Burn `shares` for their worth in stablecoin, paid from one shard. */
export function redeem(lucid: LucidEvolution, l: Loans, s: { book: UTxO; shards: UTxO[]; from: UTxO; shares: bigint; now?: number }) {
  const b = readBook(s.book.datum!);
  const floor = BigInt(bookLimitsOf(l.cfg).shareFloor);
  if (b.shares - s.shares < floor) throw new Error(`a redemption may not take the book below its share floor (${floor}); at most ${b.shares - floor} shares now`);
  const w = bookStep(lucid, l, b, s.now);
  const paid = worthOf(s.shares, b.shares, poolValue(l, s.shards, w.from));
  const after = s.shards.map((u) => (u === s.from ? shifted(l, u, -paid) : u));
  const stable = unit(l.cfg.stable);
  const left = (s.from.assets[stable] ?? 0n) - paid;
  if (left < 0n) throw new Error(`that shard holds too little; it can pay ${s.from.assets[stable] ?? 0n} of ${paid}`);
  const assets = { ...s.from.assets, [stable]: left };
  if (left === 0n) delete assets[stable];
  return {
    paid,
    tx: readAll(lucid.newTx()
      .collectFrom([s.book], BookAction.redeem())
      .collectFrom([s.from], PoolAction.lender()), s.shards.filter((u) => u !== s.from))
      .attach.SpendingValidator(l.book)
      .attach.SpendingValidator(l.pool)
      .mintAssets({ [l.shareUnit]: -s.shares }, BookMint.trade())
      .attach.MintingPolicy(l.book)
      .pay.ToContract(s.from.address, { kind: "inline", value: s.from.datum! }, assets)
      .pay.ToContract(s.book.address, { kind: "inline", value: w.next(b.shares - s.shares, b.shards, rateOver(l, after)) }, s.book.assets)
      .validFrom(w.from)
      .validTo(w.to),
  };
}

/** The pool's shards: every UTxO at the pool address holding exactly one pool token. */
export const shardsOf = (l: Loans, utxos: UTxO[]) => utxos.filter((u) => u.assets[unit(l.cfg.poolToken)] === 1n);

/** Stablecoin held by one shard. */
export const shardHolds = (l: Loans, u: UTxO) => u.assets[unit(l.cfg.stable)] ?? 0n;

/** The shard for the pre-borrow check that a loan just over the LTV is refused.
 *  The test loan must fit in one shard, or it fails for lack of funds before the
 *  script runs, which proves nothing. Returns the largest shard that can pay
 *  `test`, or why the check cannot run. */
export function overLimitShard(l: Loans, shards: UTxO[], test: bigint): { shard: UTxO } | { cannot: string } {
  const most = shards.reduce<UTxO | undefined>((m, u) => (!m || shardHolds(l, u) > shardHolds(l, m) ? u : m), undefined);
  if (most && shardHolds(l, most) >= test) return { shard: most };
  return { cannot: `the test loan of ${test} units does not fit in any shard (the largest holds ${most ? shardHolds(l, most) : 0n})` };
}

/** Choose a shard for a loan transaction. A borrow needs a shard holding at
 *  least `need`; a repay can use any. Among those that qualify, pick at random
 *  so two people acting in the same block rarely choose the same shard.
 *  `avoid` lists shards known to be in use (txHash#index). */
export function pickShard(l: Loans, shards: UTxO[], need = 0n, avoid: Set<string> = new Set(), rand: () => number = Math.random): UTxO {
  const ok = shards.filter((u) => shardHolds(l, u) >= need);
  if (!ok.length) {
    const most = shards.reduce((m, u) => (shardHolds(l, u) > m ? shardHolds(l, u) : m), 0n);
    throw new Error(`no pool shard holds ${need} units; the largest holds ${most}`);
  }
  const free = ok.filter((u) => !avoid.has(`${u.txHash}#${u.outputIndex}`));
  const from = free.length ? free : ok;
  return from[Math.floor(rand() * from.length)]!;
}

/** Post a new price to the preprod test feed. The oracle UTxO sits at the feed key's address. */
export function postPrice(lucid: LucidEvolution, oracle: UTxO, l: Loans, price: bigint, now: number) {
  return lucid.newTx()
    .collectFrom([oracle])
    .pay.ToAddressWithData(oracle.address, { kind: "inline", value: priceFeedDatum(price, BigInt(slotStart(lucid, now))) }, { [unit(l.cfg.oracleToken)]: 1n });
}

/** A validity window the oracle price covers: from the later of its post time
 *  and WINDOW_LEAD_MS ago, to the earlier of ten minutes ahead and its expiry. */
export function window(lucid: LucidEvolution, l: Loans, oracle: UTxO, now: number) {
  const { postedAt } = readPriceFeed(oracle.datum!);
  const from = Math.max(Number(postedAt), windowStart(lucid, now));
  const to = slotStart(lucid, Math.min(now + 600_000, Number(postedAt) + l.cfg.maxAgeMs));
  if (to <= now) throw new Error(`oracle price posted ${new Date(Number(postedAt)).toISOString()} is too old; post a new one`);
  return { from, to };
}

interface Step {
  position: UTxO;
  vault: BucketParams;
  owner: string; // owner's address, the required signer
  ownerKeyHash: string;
  poolUtxo: UTxO;
  oracle: UTxO;
  /** The book, read for the pool's current rate. */
  book: UTxO;
  now: number;
  /** Override the recorded debt (for refusal checks). */
  claimDebt?: bigint;
}

/** The rate a loan carries after a repayment or a partial liquidation, as
 *  lending.ak book_rate_or checks it (review C3): the book's rate
 *  when it was set no longer than rateMaxAgeMs before `from` (the transaction's
 *  lower bound), else the loan's own rate. Borrow and Accrue need a fresh book
 *  and use the book's rate as is. */
export function rateAfterPaydown(l: Loans, book: UTxO, from: number, held: bigint): bigint {
  const b = readBook(book.datum!);
  return b.rateAt >= BigInt(from) - BigInt(l.cfg.rateMaxAgeMs ?? RATE_MAX_AGE_DEFAULT_MS) ? b.rate : held;
}

/** Borrow `amount` tUSD: the position's loan grows by it (plus interest so far). */
export function borrow(lucid: LucidEvolution, l: Loans, s: Step & { amount: bigint }) {
  const { from, to } = window(lucid, l, s.oracle, s.now);
  const p = readPosition(s.position.datum!);
  const due = owed(l.cfg, p.debt, p.since, BigInt(to), p.rate);
  const debt = s.claimDebt ?? due + s.amount;
  return lending(lucid, l, s, Action.borrow(s.amount), -s.amount, debt, due - p.debt, from, to);
}

/** Repay `amount` tUSD, or everything owed when `amount` is "all".
 *  The collateral is left as it is, so the script asks for no price: a repay
 *  goes through with a stale price feed, or with none. */
export function repay(lucid: LucidEvolution, l: Loans, s: Step & { amount: bigint | "all" }) {
  const from = windowStart(lucid, s.now);
  const to = slotStart(lucid, s.now + 600_000);
  const p = readPosition(s.position.datum!);
  const due = owed(l.cfg, p.debt, p.since, BigInt(to), p.rate);
  const amount = s.amount === "all" ? due : s.amount;
  return { amount, tx: lending(lucid, l, s, Action.repay(amount), amount, s.claimDebt ?? due - amount, due - p.debt, from, to, false, true) };
}

/** Fold the interest so far into a loan and move it onto the book's current
 *  rate. Anyone may: no owner signature, collateral and the pool's cash do not
 *  change, and no price is read. */
export function accrue(lucid: LucidEvolution, l: Loans, s: { position: UTxO; poolUtxo: UTxO; book: UTxO; now: number }) {
  const from = windowStart(lucid, s.now);
  const to = slotStart(lucid, s.now + 600_000);
  const f = positionFields(s.position.datum!);
  if (f.debt === 0n) throw new Error("this position has no loan to accrue");
  const due = owed(l.cfg, f.debt, f.since, BigInt(to), f.rate);
  const rate = readBook(s.book.datum!).rate;
  const next = Data.to(new Constr(0, [f.owner, f.drep, f.pools, due, BigInt(to), rate]));
  const shard = nextShard(l.cfg, readShard(s.poolUtxo.datum!), due - f.debt, due - f.debt, 0n,
    { debt: f.debt, rate: f.rate, since: f.since }, { debt: due, rate, since: BigInt(to) });
  return {
    due, rate,
    tx: lucid.newTx()
      .collectFrom([s.position], Action.accrue())
      .collectFrom([s.poolUtxo], PoolAction.lend())
      .readFrom([s.book])
      .attach.SpendingValidator(l.lending)
      .attach.SpendingValidator(l.pool)
      .pay.ToContract(s.position.address, { kind: "inline", value: next }, s.position.assets)
      .pay.ToContract(s.poolUtxo.address, { kind: "inline", value: shardFiguresDatum(shard) }, s.poolUtxo.assets)
      .validFrom(from)
      .validTo(to),
  };
}

/** Change the collateral to `lovelace`. Adding collateral, or any change with
 *  no loan open, needs no price. Taking collateral out while a loan is open is
 *  checked by the script against a fresh price, so that transaction reads the
 *  oracle and is valid only while its price is. */
export function adjust(lucid: LucidEvolution, l: Loans, s: Pick<Step, "position" | "vault" | "owner" | "ownerKeyHash" | "now"> & { oracle?: UTxO; lovelace: bigint }) {
  const p = readPosition(s.position.datum!);
  const needsPrice = p.debt > 0n && s.lovelace < s.position.assets.lovelace;
  const tx = lucid.newTx()
    .collectFrom([s.position], Action.adjust())
    .pay.ToContract(s.position.address, { kind: "inline", value: positionDatum(s.ownerKeyHash, s.vault, p.debt, p.since, p.rate) }, positionValue(l.lending, s.lovelace))
    .attach.SpendingValidator(l.lending)
    .addSigner(s.owner);
  if (!needsPrice) return { needsPrice, tx };
  if (!s.oracle) throw new Error("taking collateral out while a loan is open needs a price, and the pool has none");
  const { from, to } = window(lucid, l, s.oracle, s.now);
  return { needsPrice, tx: withPrice(tx, l, s.oracle).validFrom(from).validTo(to) };
}

/** Liquidate a position past the threshold: repay `repay` to one pool shard
 *  and take collateral worth that plus the bonus. Needs no owner signature;
 *  whoever submits keeps the seized ADA (it goes to their change). If the
 *  seized amount reaches the whole collateral, the position closes. */
export function liquidate(lucid: LucidEvolution, l: Loans, s: { position: UTxO; poolUtxo: UTxO; oracle: UTxO; book: UTxO; now: number; repay: bigint }) {
  const { from, to } = window(lucid, l, s.oracle, s.now);
  const f = positionFields(s.position.datum!);
  const { price } = readPriceFeed(s.oracle.datum!);
  const terms = liquidationTerms(l.cfg, s.position.assets.lovelace, f.debt, f.since, price, BigInt(to), f.rate);
  const closes = terms.seizeFor(s.repay) >= s.position.assets.lovelace;
  const held = { debt: f.debt, rate: f.rate, since: f.since };
  const bookRate = rateAfterPaydown(l, s.book, from, f.rate);
  const shard = closes
    ? nextShard(l.cfg, readShard(s.poolUtxo.datum!), -f.debt, 0n, f.debt - s.repay, held, { debt: 0n, rate: 0n, since: BigInt(to) })
    : nextShard(l.cfg, readShard(s.poolUtxo.datum!), terms.due - s.repay - f.debt, terms.due - f.debt, 0n, held,
      { debt: terms.due - s.repay, rate: bookRate, since: BigInt(to) });
  const seize = terms.seizeFor(s.repay);
  const stable = unit(l.cfg.stable);
  const poolAssets = { ...s.poolUtxo.assets, [stable]: (s.poolUtxo.assets[stable] ?? 0n) + s.repay };
  let tx = withPrice(lucid.newTx()
    .collectFrom([s.position], Action.liquidate(s.repay))
    .collectFrom([s.poolUtxo], PoolAction.lend()), l, s.oracle)
    .readFrom([s.book])
    .attach.SpendingValidator(l.lending)
    .attach.SpendingValidator(l.pool)
    .pay.ToContract(s.poolUtxo.address, { kind: "inline", value: shardFiguresDatum(shard) }, poolAssets)
    .validFrom(from)
    .validTo(to);
  if (seize < s.position.assets.lovelace) {
    const next = Data.to(new Constr(0, [f.owner, f.drep, f.pools, terms.due - s.repay, BigInt(to), bookRate]));
    tx = tx.pay.ToContract(s.position.address, { kind: "inline", value: next }, positionValue(l.lending, s.position.assets.lovelace - seize));
  } else {
    tx = closePosition(tx, l.lending);
  }
  return { tx, seize, closes: seize >= s.position.assets.lovelace, ...terms };
}

function lending(lucid: LucidEvolution, l: Loans, s: Step, action: string, poolDelta: bigint, debt: bigint, interest: bigint, from: number, to: number, readPrice = true, paydown = false) {
  const stable = unit(l.cfg.stable);
  const poolAssets = { ...s.poolUtxo.assets, [stable]: (s.poolUtxo.assets[stable] ?? 0n) + poolDelta };
  if (poolAssets[stable] === 0n) delete poolAssets[stable];
  // The shard records the change in the position's debt, and the split of the interest folded in.
  const p = readPosition(s.position.datum!);
  const rate = paydown ? rateAfterPaydown(l, s.book, from, p.rate) : readBook(s.book.datum!).rate;
  const shard = nextShard(l.cfg, readShard(s.poolUtxo.datum!), debt - p.debt, interest > 0n ? interest : 0n, 0n,
    { debt: p.debt, rate: p.rate, since: p.since }, { debt, rate, since: BigInt(to) });
  const tx = lucid.newTx()
    .collectFrom([s.position], action)
    .collectFrom([s.poolUtxo], PoolAction.lend())
    .readFrom([s.book]);
  return (readPrice ? withPrice(tx, l, s.oracle) : tx)
    .attach.SpendingValidator(l.lending)
    .attach.SpendingValidator(l.pool)
    .pay.ToContract(s.position.address, { kind: "inline", value: positionDatum(s.ownerKeyHash, s.vault, debt, BigInt(to), rate) }, positionValue(l.lending, s.position.assets.lovelace))
    .pay.ToContract(s.poolUtxo.address, { kind: "inline", value: shardFiguresDatum(shard) }, poolAssets)
    .addSigner(s.owner)
    .validFrom(from)
    .validTo(to);
}
