// Pyth Pro (Lazer) prices for the lending scripts.
//
// The on-chain side is contracts/validators/pyth_feed.ak (the adapter) and
// contracts/lib/concredo/pyth.ak (the parser). A transaction that reads a
// price carries Pyth's signed update as the redeemer of a zero withdrawal from
// Pyth's withdraw script, reads Pyth's state UTxO, and withdraws zero from our
// adapter with the claim the update supports. The lending script trusts the
// adapter's hash and checks the claim's age itself.
//
// Fetching signed updates needs a Pyth API key, which lives only in a relay
// service of ours (never in the browser, never in this repository). This
// module takes the updates as hex strings, however they were fetched.

import { applyParamsToScript, Constr, Data, validatorToRewardAddress, type Network, type Script, type TxBuilder, type UTxO } from "@lucid-evolution/lucid";
import { compiledCode, loadBlueprint } from "./blueprint.js";

const PYTH_FEED = "pyth_feed.pyth_feed.withdraw";

/** Pyth's deployment policy ids (Pyth's contract addresses page, read
 *  November 19, 2026). */
export const PYTH_POLICY: Record<"Preprod" | "Mainnet", string> = {
  Preprod: "c7d51d897fdfceb7682f4a1a9ef428a027ec0582cadee158429f7e45",
  Mainnet: "c935c937d0deda8975142c7b77aeef8f8cd48791e89a8ca7a0edc154",
};

/** The adapter's parameters (see pyth_feed.ak). */
export interface PythConfig {
  policy: string;
  /** ADA/USD feed id. */
  adaFeed: number;
  /** Refuse a price whose confidence is wider than this share of it (100 = 1%). */
  maxConfBps: number;
  /** A stablecoin/USD feed (for example USDC/USD) to price in stablecoin units; absent means 1 stablecoin = 1 USD. */
  pegFeed?: number;
  /** How far the stablecoin may sit from one dollar, in basis points, before prices are refused. */
  pegBandBps: number;
  /** Refuse a feed whose own price is older than its update by more than this (Pyth carries prices forward). */
  maxLagMs: number;
}

export function pythAdapterScript(p: PythConfig, bp = loadBlueprint()): Script {
  const peg = p.pegFeed === undefined ? new Constr(1, []) : new Constr(0, [BigInt(p.pegFeed)]);
  return {
    type: "PlutusV3",
    script: applyParamsToScript(compiledCode(PYTH_FEED, bp), [p.policy, BigInt(p.adaFeed), BigInt(p.maxConfBps), peg, BigInt(p.pegBandBps), BigInt(p.maxLagMs)]),
  };
}

export interface PythFeed {
  feedId: number;
  price?: bigint;
  exponent?: number;
  confidence?: bigint;
  /** When this feed's price last changed (microseconds). */
  updatedUs?: bigint;
}

export interface PythUpdate {
  timestampUs: bigint;
  feeds: PythFeed[];
}

// --- byte parsing, the same rules as contracts/lib/concredo/pyth.ak ---

const MESSAGE_MAGIC = "b9011a82";
const UPDATE_MAGIC = "75d3c793";

const bytes = (hex: string) => Uint8Array.from(hex.match(/../g) ?? [], (h) => parseInt(h, 16));

function uint(b: Uint8Array, at: number, n: number): bigint {
  if (b.length < at + n) throw new Error("Pyth update is truncated");
  let x = 0n;
  for (let i = n - 1; i >= 0; i--) x = (x << 8n) | BigInt(b[at + i]!);
  return x;
}
const signed = (x: bigint, n: number) => (x >= 1n << BigInt(8 * n - 1) ? x - (1n << BigInt(8 * n)) : x);
const nonzero = (x: bigint) => (x === 0n ? undefined : x);

/** The signed payload of one message (magic, signature, key, length, payload). */
export function pythPayload(messageHex: string): Uint8Array {
  const m = bytes(messageHex);
  if (messageHex.slice(0, 8).toLowerCase() !== MESSAGE_MAGIC) throw new Error("not a Pyth message (magic)");
  const size = Number(uint(m, 100, 2));
  if (m.length !== 102 + size) throw new Error("Pyth message length does not match its payload");
  return m.slice(102);
}

export function parsePythUpdate(p: Uint8Array): PythUpdate {
  const magic = Array.from(p.slice(0, 4), (x) => x.toString(16).padStart(2, "0")).join("");
  if (magic !== UPDATE_MAGIC) throw new Error("not a Pyth price update (magic)");
  const timestampUs = uint(p, 4, 8);
  const count = Number(uint(p, 13, 1));
  let at = 14;
  const feeds: PythFeed[] = [];
  for (let i = 0; i < count; i++) {
    const f: PythFeed = { feedId: Number(uint(p, at, 4)) };
    const props = Number(uint(p, at + 4, 1));
    at += 5;
    for (let j = 0; j < props; j++) {
      const id = Number(uint(p, at, 1));
      const v = at + 1;
      if (id === 0) [f.price, at] = [nonzero(signed(uint(p, v, 8), 8)), v + 8];
      else if (id === 4) [f.exponent, at] = [Number(signed(uint(p, v, 2), 2)), v + 2];
      else if (id === 5) [f.confidence, at] = [nonzero(signed(uint(p, v, 8), 8)), v + 8];
      else if ([1, 2, 10, 11].includes(id)) at = v + 8;
      else if (id === 3 || id === 9) at = v + 2;
      else if (id === 12) {
        if (uint(p, v, 1) === 0n) at = v + 1;
        else [f.updatedUs, at] = [uint(p, v + 1, 8), v + 9];
      } else if ([6, 7, 8].includes(id)) at = uint(p, v, 1) === 0n ? v + 1 : v + 9;
      else throw new Error(`unknown Pyth feed property ${id}`);
    }
    feeds.push(f);
  }
  if (at !== p.length) throw new Error("Pyth update has trailing bytes");
  return { timestampUs, feeds };
}

const pow10 = (n: number) => 10n ** BigInt(Math.max(0, n));
const scaled = (a: bigint, k: number, b: bigint) => (k >= 0 ? (a * pow10(k)) / b : a / (b * pow10(-k)));

function sound(f: PythFeed, maxConfBps: number): [bigint, number] {
  if (f.price === undefined || f.exponent === undefined || f.confidence === undefined) throw new Error(`Pyth feed ${f.feedId} lacks price, exponent or confidence`);
  if (f.price <= 0n || f.confidence <= 0n) throw new Error(`Pyth feed ${f.feedId} is not positive`);
  if (f.confidence * 10_000n > f.price * BigInt(maxConfBps)) throw new Error(`Pyth feed ${f.feedId} is too uncertain`);
  return [f.price, f.exponent];
}

/** The one update carrying feed `id` (the adapter refuses none, or more than one). */
function theUpdate(us: PythUpdate[], id: number): [PythUpdate, PythFeed] {
  const found = us.flatMap((u) => u.feeds.filter((x) => x.feedId === id).map((f) => [u, f] as [PythUpdate, PythFeed]));
  if (found.length === 0) throw new Error(`no Pyth feed ${id} in the update`);
  if (found.length > 1) throw new Error(`Pyth feed ${id} appears in ${found.length} updates; send exactly one`);
  return found[0]!;
}

/** The feed's own price is no older than its update by more than maxLagMs. */
function current(u: PythUpdate, f: PythFeed, maxLagMs: number) {
  if (f.updatedUs === undefined) throw new Error(`Pyth feed ${f.feedId} has no update time; subscribe to the feed update time property`);
  if (f.updatedUs > u.timestampUs || u.timestampUs - f.updatedUs > BigInt(maxLagMs) * 1000n)
    throw new Error(`Pyth feed ${f.feedId} carries a price ${Number(u.timestampUs - f.updatedUs) / 1e6} s old`);
}

/** The claim the adapter will accept for these updates: stablecoin smallest
 *  units per ADA, and the price's own time in POSIX milliseconds (the ADA
 *  feed's update time, or the older of it and the peg feed's; audit C2).
 *  Throws where the adapter would refuse. */
export function pythClaim(messages: string[], p: PythConfig): { price: bigint; postedAt: bigint } {
  const us = messages.map((m) => parsePythUpdate(pythPayload(m)));
  const [u, ada] = theUpdate(us, p.adaFeed);
  current(u, ada, p.maxLagMs);
  const [pr, e] = sound(ada, p.maxConfBps);
  let price: bigint;
  let at = ada.updatedUs!;
  if (p.pegFeed === undefined) price = scaled(pr, e + 6, 1n);
  else {
    // The same update as the ADA price, so both share one time.
    const stable = u.feeds.find((x) => x.feedId === p.pegFeed);
    if (!stable) throw new Error(`Pyth feed ${p.pegFeed} is not in the same update as the ADA price`);
    current(u, stable, p.maxLagMs);
    const [q, eq] = sound(stable, p.maxConfBps);
    if (eq > 0) throw new Error("Pyth peg feed exponent is positive");
    const one = pow10(-eq);
    const off = q > one ? q - one : one - q;
    if (off * 10_000n > one * BigInt(p.pegBandBps)) throw new Error(`stablecoin is off its peg (${Number(q) / Number(one)} USD)`);
    price = scaled(pr, e - eq + 6, q);
    if (stable.updatedUs! < at) at = stable.updatedUs!;
  }
  if (price <= 0n) throw new Error("Pyth price rounds to zero");
  return { price, postedAt: at / 1000n };
}

export const claimDatum = (c: { price: bigint; postedAt: bigint }) => Data.to(new Constr(0, [c.price, c.postedAt]));

/** Pyth's side of a priced transaction: its state UTxO, its withdraw script
 *  (attached, or read from a UTxO that holds it as a reference script), and
 *  the signed updates. */
export interface PythInputs {
  state: UTxO;
  withdrawScript: Script;
  /** A UTxO holding the withdraw script as a reference script, if there is one. */
  scriptRef?: UTxO;
  messages: string[];
}

/** Add a Pyth-proven price to a transaction: Pyth's zero withdrawal with the
 *  updates, and ours with the claim. The transaction's validity range must
 *  start no earlier than the claim's time (the lending script checks). */
export function withPythPrice(tx: TxBuilder, network: Network, adapter: Script, p: PythConfig, py: PythInputs): TxBuilder {
  const claim = pythClaim(py.messages, p);
  const updates = Data.to(py.messages as unknown as Data);
  let t = tx.readFrom(py.scriptRef ? [py.state, py.scriptRef] : [py.state]).withdraw(validatorToRewardAddress(network, py.withdrawScript), 0n, updates);
  if (!py.scriptRef) t = t.attach.WithdrawalValidator(py.withdrawScript);
  return t.withdraw(validatorToRewardAddress(network, adapter), 0n, claimDatum(claim)).attach.WithdrawalValidator(adapter);
}
