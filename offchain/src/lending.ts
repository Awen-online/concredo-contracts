// The lending validator v1 and the stablecoin pool (contracts/validators/lending.ak,
// pool.ak): positions held at each vault's full address, lending script payment
// part plus vault stake part, with stablecoin loans against them.

import {
  getAddressDetails,
  applyParamsToScript,
  Constr,
  credentialToAddress,
  Data,
  drepIDToCredential,
  fromText,
  mintingPolicyToId,
  scriptFromNative,
  validatorToAddress,
  validatorToScriptHash,
  type Network,
  type Script,
  type TxBuilder,
  type UTxO,
  toText,
} from "@lucid-evolution/lucid";
import { bucketIdentity, compiledCode, credentialData, loadBlueprint, ownerData, type BucketParams } from "./blueprint.js";
import { bucketTemplate, templateData } from "./vault-mint.js";

const LENDING = "lending.lending.spend";
const POOL = "pool.pool.spend";
const PRICE_FEED = "price_feed.price_feed.withdraw";
const BOOK = "book.book.spend";
const POOL_TOKENS = "pool_tokens.pool_tokens.mint";
export const YEAR_MS = 31_536_000_000n;

/** A token: policy id and hex asset name. */
export interface Asset { policy: string; name: string }

export const unit = (a: Asset) => a.policy + a.name;
const assetData = (a: Asset) => new Constr(0, [a.policy, a.name]);

/** The lending Config parameter. Every number is a test value on preprod (open question 6). */
export interface LoanConfig {
  stable: Asset;
  poolToken: Asset;
  oracleToken: Asset;
  /** The token that marks the pool's book (defaults to BOOK under the pool token's policy, same generation). */
  bookToken?: Asset;
  /** The UTxO the pool_tokens policy is bound to (spent when the book opens).
   *  When set, poolToken and bookToken are POOL and BOOK under that policy. */
  tokenSeed?: { txHash: string; outputIndex: number };
  maxAgeMs: number;
  maxLtvBps: number;
  /** The interest curve on pool utilization (defaults to CURVE_DEFAULTS). */
  curve?: RateCurve;
  /** The book's bounds (defaults to BOOK_LIMITS_DEFAULTS; book.ak BookLimits). */
  bookLimits?: BookLimits;
  /** Oldest book rate a loan action accepts, ms (defaults to RATE_MAX_AGE_DEFAULT_MS). */
  rateMaxAgeMs?: number;
  /** Share of interest owed to the DRep pot, in basis points (the contract refuses more than 1,500). */
  drepBps?: number;
  /** Share of interest kept as the reserve, in basis points. */
  treasuryBps?: number;
  /** Reserve each shard keeps before any of it may go to the treasury (stablecoin units). */
  reserveFloor?: number;
  /** Where the DRep share is paid on Collect (bech32): the drep_share script's address. */
  drepPot?: string;
  /** Where reserve above the floor is paid on Collect (bech32). */
  treasury?: string;
  /** Liquidation: loan-to-value above which anyone may liquidate (above maxLtvBps). */
  liqThresholdBps?: number;
  /** Liquidation bonus, in basis points of what the liquidator repays. */
  liqBonusBps?: number;
  /** Most of the loan one liquidation may repay, in basis points. */
  closeFactorBps?: number;
  /** A loan at or below this (stablecoin units) may be repaid in full at once. */
  dustUnits?: number;
}

/** The interest curve, in basis points: `base` when idle, up by `slope1` to
 *  `kink` utilization, then by `slope2` more to full use (pool_state.ak). */
export interface RateCurve { base: number; slope1: number; kink: number; slope2: number }

/** Test values (docs/interest-and-reserve.md): 2% idle, 10% at 80% use, 70% when full. */
export const CURVE_DEFAULTS: RateCurve = { base: 200, slope1: 800, kink: 8_000, slope2: 6_000 };
/** The settled split (open question 10) and a test reserve floor of 1 stablecoin per shard. */
/** The book's bounds (docs/review-2026-11-28.md, H1 and M2), in the
 *  stablecoin's smallest unit: at most 32 shards, a floor of 1 stablecoin of
 *  shares that never leaves, and 10 stablecoin for a new shard. */
export interface BookLimits { maxShards: number; shareFloor: number; minShard: number; maxMove: number }
export const BOOK_LIMITS_DEFAULTS: BookLimits = { maxShards: 32, shareFloor: 1_000_000, minShard: 10_000_000, maxMove: 300 };
/** The oldest book rate a loan accepts (lending Config.rate_max_age; review M1). */
export const RATE_MAX_AGE_DEFAULT_MS = 3_600_000;
export const bookLimitsOf = (c: LoanConfig): BookLimits => c.bookLimits ?? BOOK_LIMITS_DEFAULTS;

export const SPLIT_DEFAULTS = { drepBps: 1_500, treasuryBps: 1_000, reserveFloor: 1_000_000 };
export const curveOf = (c: LoanConfig): RateCurve => c.curve ?? CURVE_DEFAULTS;
export const splitOf = (c: LoanConfig) => ({
  drepBps: c.drepBps ?? SPLIT_DEFAULTS.drepBps,
  treasuryBps: c.treasuryBps ?? SPLIT_DEFAULTS.treasuryBps,
  reserveFloor: c.reserveFloor ?? SPLIT_DEFAULTS.reserveFloor,
});

/** The yearly rate in basis points for `debt` against `debt + cash` (mirrors pool_state.rate_for). */
export function rateFor(curve: RateCurve, debt: bigint, cash: bigint): bigint {
  const whole = debt + cash;
  const u = debt <= 0n || whole <= 0n ? 0n : debt >= whole ? 10_000n : (debt * 10_000n) / whole;
  const [base, s1, kink, s2] = [BigInt(curve.base), BigInt(curve.slope1), BigInt(curve.kink), BigInt(curve.slope2)];
  return u <= kink ? base + (s1 * u) / kink : base + s1 + (s2 * (u - kink)) / (10_000n - kink);
}

/** Test values for liquidation (open question 6), used when a config omits them. */
export const LIQ_DEFAULTS = { liqThresholdBps: 6_500, liqBonusBps: 500, closeFactorBps: 5_000, dustUnits: 1_000_000 };
export const liqOf = (c: LoanConfig) => ({ ...LIQ_DEFAULTS, ...Object.fromEntries(Object.entries({ liqThresholdBps: c.liqThresholdBps, liqBonusBps: c.liqBonusBps, closeFactorBps: c.closeFactorBps, dustUnits: c.dustUnits }).filter(([, v]) => v !== undefined)) });

/** The test tokens: tUSD, the pool token and the oracle token, under one
 *  native policy signed by the test admin key. Used only on preprod. */
/** Test tokens under one native policy signed by the admin key. Each preprod
 *  deployment gets its own pool and oracle names (`generation` 1 is POOL and
 *  ORACLE, 2 is POOL2 and ORACLE2), so a price posted for one deployment is
 *  never accepted by another. */
export function testTokens(testWalletKeyHash: string, generation = 1) {
  const policy = scriptFromNative({ type: "sig", keyHash: testWalletKeyHash });
  const id = mintingPolicyToId(policy);
  const g = generation > 1 ? String(generation) : "";
  return {
    policy,
    tUSD: { policy: id, name: fromText("tUSD") },
    pool: { policy: id, name: fromText(`POOL${g}`) },
    book: { policy: id, name: fromText(`BOOK${g}`) },
    oracle: { policy: id, name: fromText(`ORACLE${g}`) },
  };
}

/** Circle's USDCx on Cardano: USDC bridged through Circle's xReserve, minted
 *  on Cardano against USDC held on Ethereum. Policy and name checked on chain
 *  (Koios asset_info, November 21, 2026): both read back as "USDCx". */
export const USDCX: Record<"Preprod" | "Mainnet", Asset> = {
  Preprod: { policy: "31dde3db98ad05feb688d4dbb146b3b6054e1246cbcef98c79b0bf66", name: "5553444378" },
  Mainnet: { policy: "1f3aec8bfe7ea4fe14c5f121e2a92e301afe414147860d557cac7e34", name: "5553444378" },
};

/** The stablecoin's display name, from its asset name: "tUSD" or "USDCx". */
export function stableSymbol(c: { stable: Asset }): string {
  try {
    const s = toText(c.stable.name);
    return /^[\x20-\x7e]+$/.test(s) ? s : "stablecoin";
  } catch {
    return "stablecoin";
  }
}

/** The price adapter for the preprod test feed: a withdraw script that proves a
 *  price claim equals the datum of the UTxO holding the oracle token. The
 *  lending script trusts only this adapter's hash (contracts/lib/concredo/price.ak). */
export function priceAdapterScript(c: LoanConfig, bp = loadBlueprint()): Script {
  return { type: "PlutusV3", script: applyParamsToScript(compiledCode(PRICE_FEED, bp), [assetData(c.oracleToken)]) };
}

export function lendingScript(c: LoanConfig, bp = loadBlueprint()): Script {
  const cfg = new Constr(0, [
    templateData(bucketTemplate(bp)),
    assetData(c.stable),
    assetData(c.poolToken),
    assetData(bookTokenOf(c)),
    validatorToScriptHash(priceAdapterScript(c, bp)),
    BigInt(c.maxAgeMs),
    BigInt(c.maxLtvBps),
    BigInt(splitOf(c).drepBps),
    BigInt(splitOf(c).treasuryBps),
    BigInt(liqOf(c).liqThresholdBps),
    BigInt(liqOf(c).liqBonusBps),
    BigInt(liqOf(c).closeFactorBps),
    BigInt(liqOf(c).dustUnits),
    BigInt(c.rateMaxAgeMs ?? RATE_MAX_AGE_DEFAULT_MS),
  ]);
  return { type: "PlutusV3", script: applyParamsToScript(compiledCode(LENDING, bp), [cfg]) };
}

/** The pool's own token policy (pool_tokens.ak): one BOOK ever, bound to `seed`,
 *  and POOL only when the book opens or is spent. */
export function poolTokensScript(seed: { txHash: string; outputIndex: number }, bp = loadBlueprint()): Script {
  return { type: "PlutusV3", script: applyParamsToScript(compiledCode(POOL_TOKENS, bp), [new Constr(0, [seed.txHash, BigInt(seed.outputIndex)])]) };
}

/** A loan config whose pool and book tokens come from the pool_tokens policy bound to `seed`. */
export function withTokenSeed(c: LoanConfig, seed: { txHash: string; outputIndex: number }): LoanConfig {
  const policy = validatorToScriptHash(poolTokensScript(seed));
  return { ...c, poolToken: { policy, name: fromText("POOL") }, bookToken: { policy, name: fromText("BOOK") }, tokenSeed: { txHash: seed.txHash, outputIndex: seed.outputIndex } };
}

/** The book token: as configured, or BOOK with the pool token's generation suffix. */
export const bookTokenOf = (c: LoanConfig): Asset =>
  c.bookToken ?? { policy: c.poolToken.policy, name: fromText("BOOK" + toText(c.poolToken.name).slice(4)) };

/** An address as a script parameter (cardano/address.Address). */
export function addressData(bech32: string): Data {
  const d = getAddressDetails(bech32);
  const cred = (x: { type: "Key" | "Script"; hash: string }) => new Constr(x.type === "Key" ? 0 : 1, [x.hash]);
  const stake = d.stakeCredential ? new Constr(0, [new Constr(0, [cred(d.stakeCredential)])]) : new Constr(1, []);
  return new Constr(0, [cred(d.paymentCredential!), stake]);
}

export function poolScript(c: LoanConfig, lending: Script, bp = loadBlueprint()): Script {
  if (!c.drepPot || !c.treasury) throw new Error("the loan config needs drepPot and treasury addresses (where Collect pays)");
  const params = [
    validatorToScriptHash(lending), assetData(c.stable), assetData(c.poolToken), assetData(bookTokenOf(c)),
    addressData(c.drepPot), addressData(c.treasury), BigInt(splitOf(c).reserveFloor),
  ];
  return { type: "PlutusV3", script: applyParamsToScript(compiledCode(POOL, bp), params) };
}

export const poolAddress = (network: Network, pool: Script) => validatorToAddress(network, pool);

/** Where a position for this vault lives: lending payment part, vault stake part. */
export function positionAddress(network: Network, vault: BucketParams, lending: Script): string {
  const { scriptHash } = bucketIdentity(vault, network);
  return credentialToAddress(network, { type: "Script", hash: validatorToScriptHash(lending) }, { type: "Script", hash: scriptHash });
}

/** The pool's book and lender share policy (one script for both). */
export function bookScript(c: LoanConfig, pool: Script, bp = loadBlueprint()): Script {
  const k = curveOf(c);
  const curve = new Constr(0, [BigInt(k.base), BigInt(k.slope1), BigInt(k.kink), BigInt(k.slope2)]);
  const lim = bookLimitsOf(c);
  const limits = new Constr(0, [BigInt(lim.maxShards), BigInt(lim.shareFloor), BigInt(lim.minShard), BigInt(lim.maxMove)]);
  const params = [validatorToScriptHash(pool), assetData(c.stable), assetData(c.poolToken), assetData(bookTokenOf(c)), curve, BigInt(lenderBpsOf(c)), limits];
  return { type: "PlutusV3", script: applyParamsToScript(compiledCode(BOOK, bp), params) };
}

/** Lenders' share of interest in basis points: what the DRep pot and the reserve do not take. */
export const lenderBpsOf = (c: LoanConfig) => 10_000 - splitOf(c).drepBps - splitOf(c).treasuryBps;

/** Shard datum: Shard { debt, drep_due, reserve, slope, intercept }: the loan
 *  debt attributed to this shard, what it owes the DRep pot, the reserve it
 *  holds, and its part of the interest not yet counted (slope * now +
 *  intercept, summed over shards, scaled by 10,000 * YEAR_MS; pool_state.ak). */
export interface ShardFigures { debt: bigint; drepDue: bigint; reserve: bigint; slope: bigint; intercept: bigint }
export const shardDatum = (debt: bigint, drepDue = 0n, reserve = 0n, slope = 0n, intercept = 0n) =>
  Data.to(new Constr(0, [debt, drepDue, reserve, slope, intercept]));
export function readShard(datum: string): ShardFigures {
  const f = (Data.from(datum) as Constr<Data>).fields;
  const n = (i: number) => (f[i] as bigint | undefined) ?? 0n;
  return { debt: n(0), drepDue: n(1), reserve: n(2), slope: n(3), intercept: n(4) };
}

/** A loan's figures for weighing it in interest not yet counted. */
export interface LoanWeight { debt: bigint; rate: bigint; since: bigint }

/** Interest accrued on every loan since its last touch, at `now`, scaled by 10,000 * YEAR_MS (pool_state.pending_scaled). */
export const pendingScaled = (figures: ShardFigures[], now: bigint) => figures.reduce((t, f) => t + f.slope * now + f.intercept, 0n);

/** Lenders' share of the interest not yet counted, in stablecoin units, rounded down (part of pool_state.total_at). */
export function pendingForLenders(c: LoanConfig, figures: ShardFigures[], now: bigint): bigint {
  const p = pendingScaled(figures, now);
  return p > 0n ? (p * BigInt(lenderBpsOf(c))) / (10_000n * 10_000n * YEAR_MS) : 0n;
}
/** Book datum: Book { shares, shards, rate, rate_at } (rate_at: POSIX ms the rate was set). */
export const bookDatum = (shares: bigint, shards: bigint, rate: bigint, rateAt: bigint) => Data.to(new Constr(0, [shares, shards, rate, rateAt]));
export function readBook(datum: string): { shares: bigint; shards: bigint; rate: bigint; rateAt: bigint } {
  const c = Data.from(datum) as Constr<Data>;
  return { shares: c.fields[0] as bigint, shards: c.fields[1] as bigint, rate: (c.fields[2] as bigint | undefined) ?? 0n, rateAt: (c.fields[3] as bigint | undefined) ?? 0n };
}

/** The rate a book update records (pool_state.step_rate): toward `target`, by at
 *  most `maxMove` basis points per hour of `elapsedMs`. */
export function stepRate(old: bigint, target: bigint, elapsedMs: bigint, maxMove: number): bigint {
  const room = (BigInt(maxMove) * elapsedMs) / 3_600_000n;
  return target > old + room ? old + room : target < old - room ? old - room : target;
}
export const BookAction = {
  deposit: () => Data.to(new Constr(0, [])), redeem: () => Data.to(new Constr(1, [])),
  addShard: () => Data.to(new Constr(2, [])), sync: () => Data.to(new Constr(3, [])),
};
export const BookMint = { open: () => Data.to(new Constr(0, [])), trade: () => Data.to(new Constr(1, [])) };
export const SHARE_NAME = fromText("SHARE");

/** The position token: exactly one in every genuine position, under the
 *  lending script's own policy. Minted only when a position opens with no loan
 *  at its vault address, carried by every action, burned when it closes, so a
 *  datum paid to the script by hand never counts as a position. */
export const POSITION_NAME = fromText("position");
export const positionUnit = (lending: Script) => validatorToScriptHash(lending) + POSITION_NAME;
export const hasPositionToken = (u: UTxO, lending: Script) => (u.assets[positionUnit(lending)] ?? 0n) === 1n;
/** What a position output holds: its ADA and its token. */
export const positionValue = (lending: Script, lovelace: bigint) => ({ lovelace, [positionUnit(lending)]: 1n });

/** Open a position: mint its token into a new position output (no loan). */
export function openPosition(tx: TxBuilder, lending: Script, address: string, datum: string, lovelace: bigint): TxBuilder {
  return tx
    .mintAssets({ [positionUnit(lending)]: 1n }, Data.void())
    .attach.MintingPolicy(lending)
    .pay.ToContract(address, { kind: "inline", value: datum }, positionValue(lending, lovelace));
}

/** Close a position: burn its token (Withdraw, or a liquidation that takes everything). */
export const closePosition = (tx: TxBuilder, lending: Script): TxBuilder =>
  tx.mintAssets({ [positionUnit(lending)]: -1n }, Data.void()).attach.MintingPolicy(lending);

/** Inline datum: Position { owner, drep, approved_pools, debt, since, rate }. */
export function positionDatum(ownerKeyHash: string, vault: BucketParams, debt = 0n, since = 0n, rate = 0n): string {
  return Data.to(new Constr(0, [
    ownerData(ownerKeyHash), credentialData(drepIDToCredential(vault.drepId)), vault.approvedPoolKeyHashes, debt, since, rate,
  ]));
}

/** The owner as the tools compare it: a key owner's key hash, or `script:<hash>`
 *  for a script owner (which never equals a key hash). */
export function ownerOf(d: Data): string {
  const c = d as Constr<Data>;
  return c.index === 0 ? (c.fields[0] as string) : `script:${c.fields[0] as string}`;
}

export function readPosition(datum: string): { owner: string; debt: bigint; since: bigint; rate: bigint } {
  const c = Data.from(datum) as Constr<Data>;
  return { owner: ownerOf(c.fields[0]!), debt: c.fields[3] as bigint, since: c.fields[4] as bigint, rate: (c.fields[5] as bigint | undefined) ?? 0n };
}

/** Oracle datum: PriceFeed { price (stablecoin smallest units per 1 ADA), posted_at (ms) }. */
export const priceFeedDatum = (price: bigint, postedAt: bigint) => Data.to(new Constr(0, [price, postedAt]));

export function readPriceFeed(datum: string): { price: bigint; postedAt: bigint } {
  const c = Data.from(datum) as Constr<Data>;
  return { price: c.fields[0] as bigint, postedAt: c.fields[1] as bigint };
}

/** The loan with simple interest up to `now` at the position's own `rate`
 *  (basis points a year), rounded up (mirrors lending.ak `owed`). */
export function owed(_c: LoanConfig, debt: bigint, since: bigint, now: bigint, rate: bigint): bigint {
  if (debt === 0n) return 0n;
  const elapsed = now > since ? now - since : 0n;
  const den = 10_000n * YEAR_MS;
  return debt + (debt * rate * elapsed + den - 1n) / den;
}

/** Largest loan this collateral supports at this price. */
export const maxLoan = (c: LoanConfig, lovelace: bigint, price: bigint) =>
  (lovelace * price * BigInt(c.maxLtvBps)) / (10_000n * 1_000_000n);

/** Smallest collateral that keeps a loan of `debt` within the maximum at this price. */
export const minCollateral = (c: LoanConfig, debt: bigint, price: bigint) => {
  const den = price * BigInt(c.maxLtvBps);
  return (debt * 10_000n * 1_000_000n + den - 1n) / den;
};

export const Action = {
  withdraw: () => Data.to(new Constr(0, [])),
  adjust: () => Data.to(new Constr(1, [])),
  move: (to: BucketParams) =>
    Data.to(new Constr(2, [credentialData(drepIDToCredential(to.drepId)), to.approvedPoolKeyHashes])),
  borrow: (amount: bigint) => Data.to(new Constr(3, [amount])),
  repay: (amount: bigint) => Data.to(new Constr(4, [amount])),
  liquidate: (repay: bigint) => Data.to(new Constr(5, [repay])),
  accrue: () => Data.to(new Constr(6, [])),
};

/** The position datum's fields as stored, so a liquidation can continue it unchanged. */
export function positionFields(datum: string): { owner: Data; drep: Data; pools: Data; debt: bigint; since: bigint; rate: bigint } {
  const c = Data.from(datum) as Constr<Data>;
  return { owner: c.fields[0]!, drep: c.fields[1]!, pools: c.fields[2]!, debt: c.fields[3] as bigint, since: c.fields[4] as bigint, rate: (c.fields[5] as bigint | undefined) ?? 0n };
}

/** What a liquidation may do right now (mirrors lending.ak `liquidate`). */
export function liquidationTerms(c: LoanConfig, lovelace: bigint, debt: bigint, since: bigint, price: bigint, now: bigint, rate: bigint) {
  const q = liqOf(c);
  const due = owed(c, debt, since, now, rate);
  const value = lovelace * price;
  const liquidatable = due > 0n && due * 10_000n * 1_000_000n > value * BigInt(q.liqThresholdBps);
  const underwater = due * BigInt(10_000 + q.liqBonusBps) * 1_000_000n >= value * 10_000n;
  const maxRepay = underwater || due <= BigInt(q.dustUnits) ? due : (due * BigInt(q.closeFactorBps)) / 10_000n;
  const seizeFor = (repay: bigint) => (repay * 1_000_000n * BigInt(10_000 + q.liqBonusBps)) / (price * 10_000n);
  return { due, liquidatable, underwater, maxRepay, seizeFor };
}

export const PoolAction = {
  lend: () => Data.to(new Constr(0, [])),
  supply: () => Data.to(new Constr(1, [])),
  lender: () => Data.to(new Constr(2, [])),
  collect: () => Data.to(new Constr(3, [])),
};

/** A shard's figures after a loan touch (mirrors lending.ak `pool_flow`):
 *  the debt moves by `debtChange`; of `interest`, the DRep share and the
 *  treasury share are recorded; a write-off of `loss` takes the reserve first;
 *  and the loan's weight in interest not yet counted moves from `held` to
 *  `next` (pool_state.reweigh; a closed loan has next debt 0). */
export function nextShard(
  c: LoanConfig, was: ShardFigures, debtChange: bigint, interest: bigint, loss: bigint, held: LoanWeight, next: LoanWeight,
): ShardFigures {
  const s = splitOf(c);
  const reserve = was.reserve + (interest * BigInt(s.treasuryBps)) / 10_000n;
  const absorbed = loss <= 0n ? 0n : loss < reserve ? loss : reserve;
  return {
    debt: was.debt + debtChange,
    drepDue: was.drepDue + (interest * BigInt(s.drepBps)) / 10_000n,
    reserve: reserve - absorbed,
    slope: was.slope + next.debt * next.rate - held.debt * held.rate,
    intercept: was.intercept + held.debt * held.rate * held.since - next.debt * next.rate * next.since,
  };
}
export const shardFiguresDatum = (f: ShardFigures) => shardDatum(f.debt, f.drepDue, f.reserve, f.slope, f.intercept);
