// Hardware wallet compatibility: what a Ledger or Trezor would refuse to sign.
//
// A hardware wallet does not sign the bytes a dApp hands it. The wallet
// software translates the transaction body into the device's own messages,
// the device re-serializes the body and signs the hash of that. So a body the
// device cannot express, or one whose bytes differ from the device's
// canonical serialization, cannot be signed (or yields a witness for a
// different body). CIP-21 lists the rules; the device firmware adds its own
// limits. This module checks a built transaction against both, so every
// action can be tested and the app can say so before asking for a signature.
//
// Sources (checked November 23, 2026):
//   CIP-21, "Transaction requirements for interoperability with hardware wallets"
//   Trezor firmware common/protob/messages-cardano.proto: certificate types
//     0, 1, 2, 3, 7, 8, 9 only (no combined Conway certificates)
//   Ledger app-cardano / ledgerjs: combined certificates only from app v8 with
//     an updated wallet, so they are treated as unsupported here.

import { CML } from "@lucid-evolution/lucid";

export interface HwIssue {
  rule: string;
  detail: string;
}

// ---------------------------------------------------------------------------
// A minimal CBOR reader that keeps the encoding details CIP-21 cares about.

interface Item {
  major: number;
  start: number;
  end: number;
  /** The argument: an integer value, a length, a count, or a tag number. */
  arg: bigint;
  indefinite: boolean;
  minimal: boolean;
  items?: Item[];
  entries?: [Item, Item][];
  tagged?: Item;
}

function read(b: Uint8Array, pos: number): Item {
  const start = pos;
  const ib = b[pos++]!;
  const major = ib >> 5;
  const ai = ib & 31;
  let arg = 0n;
  let minimal = true;
  let indefinite = false;
  if (ai < 24) arg = BigInt(ai);
  else if (ai >= 24 && ai <= 27) {
    const n = 1 << (ai - 24);
    for (let i = 0; i < n; i++) arg = (arg << 8n) | BigInt(b[pos++]!);
    const floor = ai === 24 ? 24n : ai === 25 ? 256n : ai === 26 ? 65536n : 4294967296n;
    if (major !== 7 && arg < floor) minimal = false;
  } else if (ai === 31) indefinite = true;
  else throw new Error(`reserved CBOR additional info ${ai}`);

  const item: Item = { major, start, end: pos, arg, indefinite, minimal };
  if (major === 2 || major === 3) {
    if (indefinite) {
      while (b[pos] !== 0xff) pos = read(b, pos).end;
      pos++;
    } else pos += Number(arg);
  } else if (major === 4) {
    item.items = [];
    if (indefinite) {
      while (b[pos] !== 0xff) { const x = read(b, pos); item.items.push(x); pos = x.end; }
      pos++;
    } else for (let i = 0n; i < arg; i++) { const x = read(b, pos); item.items.push(x); pos = x.end; }
  } else if (major === 5) {
    item.entries = [];
    const one = () => { const k = read(b, pos); pos = k.end; const v = read(b, pos); pos = v.end; item.entries!.push([k, v]); };
    if (indefinite) { while (b[pos] !== 0xff) one(); pos++; } else for (let i = 0n; i < arg; i++) one();
  } else if (major === 6) {
    item.tagged = read(b, pos);
    pos = item.tagged.end;
  }
  item.end = pos;
  return item;
}

const hex = (h: string) => Uint8Array.from(h.match(/../g)!.map((x) => parseInt(x, 16)));

/** RFC 7049 section 3.9 order: shorter keys first, then bytewise. */
function before(b: Uint8Array, x: Item, y: Item): boolean {
  const lx = x.end - x.start, ly = y.end - y.start;
  if (lx !== ly) return lx < ly;
  for (let i = 0; i < lx; i++) {
    const d = b[x.start + i]! - b[y.start + i]!;
    if (d) return d < 0;
  }
  return false; // equal: a duplicate key
}

const keyHex = (b: Uint8Array, k: Item) => Array.from(b.slice(k.start, Math.min(k.end, k.start + 12)), (x) => x.toString(16).padStart(2, "0")).join("") + (k.end - k.start > 12 ? "..." : "");

/** Walk every item: definite lengths, shortest encodings, sorted maps without
 *  duplicates, and no big integers. Byte strings (datums, scripts) are opaque. */
function walk(b: Uint8Array, it: Item, where: string, out: HwIssue[]) {
  if (it.indefinite) out.push({ rule: "canonical CBOR", detail: `indefinite-length item at ${where}` });
  if (!it.minimal) out.push({ rule: "canonical CBOR", detail: `integer or length not in its shortest form at ${where}` });
  if (it.major === 6 && (it.arg === 2n || it.arg === 3n)) out.push({ rule: "integers", detail: `big integer at ${where}` });
  it.items?.forEach((x, i) => walk(b, x, `${where}[${i}]`, out));
  if (it.entries) {
    for (let i = 1; i < it.entries.length; i++) {
      if (!before(b, it.entries[i - 1]![0], it.entries[i]![0]))
        out.push({ rule: "canonical CBOR", detail: `map keys out of order or duplicated at ${where} (${keyHex(b, it.entries[i - 1]![0])} before ${keyHex(b, it.entries[i]![0])})` });
    }
    it.entries.forEach(([k, v], i) => { walk(b, k, `${where}{${i}}`, out); walk(b, v, `${where}.${i}`, out); });
  }
  if (it.tagged) walk(b, it.tagged, `${where}#${it.arg}`, out);
}

// Body fields (CDDL keys).
const UPDATE = 6n, VOTING = 19n, PROPOSALS = 20n;
const SETS: Record<string, string> = { "0": "inputs", "4": "certificates", "13": "collateral inputs", "14": "required signers", "18": "reference inputs" };
const OPTIONAL: Record<string, string> = { "4": "certificates", "5": "withdrawals", "9": "mint", "13": "collateral inputs", "14": "required signers", "18": "reference inputs", "19": "voting procedures" };

/** CML certificate kinds a hardware wallet cannot sign (CIP-21, Trezor firmware). */
const COMBINED: Record<number, string> = {
  [CML.CertificateKind.StakeVoteDelegCert]: "stake_vote_deleg_cert (pool and DRep in one certificate)",
  [CML.CertificateKind.StakeRegDelegCert]: "stake_reg_deleg_cert (registration and pool delegation in one certificate)",
  [CML.CertificateKind.VoteRegDelegCert]: "vote_reg_deleg_cert (registration and DRep delegation in one certificate)",
  [CML.CertificateKind.StakeVoteRegDelegCert]: "stake_vote_reg_deleg_cert (registration, pool and DRep in one certificate)",
};

/** Everything in this transaction that a Ledger or Trezor would refuse. Empty means it follows CIP-21. */
export function hardwareWalletIssues(txCbor: string): HwIssue[] {
  const out: HwIssue[] = [];
  const tx = CML.Transaction.from_cbor_hex(txCbor);
  const bodyHex = tx.body().to_cbor_hex();
  const b = hex(bodyHex);
  const body = read(b, 0);
  if (body.major !== 5 || !body.entries) return [{ rule: "body", detail: "transaction body is not a map" }];
  walk(b, body, "body", out);

  const key = (k: Item) => (k.major === 0 ? k.arg : -1n);
  let tags: boolean | undefined;
  for (const [k, v] of body.entries) {
    const n = key(k);
    if (n === UPDATE) out.push({ rule: "unsupported entry", detail: "protocol parameter update (body key 6)" });
    if (n === PROPOSALS) out.push({ rule: "unsupported entry", detail: "governance proposals (body key 20)" });
    const name = OPTIONAL[String(n)];
    const inner = v.major === 6 ? v.tagged! : v;
    if (name && ((inner.items && inner.items.length === 0) || (inner.entries && inner.entries.length === 0)))
      out.push({ rule: "empty optional field", detail: `empty ${name}` });
    if (SETS[String(n)]) {
      const t = v.major === 6 && v.arg === 258n;
      if (tags === undefined) tags = t;
      else if (tags !== t) out.push({ rule: "tags in sets", detail: `${SETS[String(n)]} ${t ? "has" : "lacks"} the set tag 258 while another set ${t ? "lacks" : "has"} it` });
    }
    if (n === VOTING) {
      const voters = inner.entries ?? [];
      const votes = voters.reduce((s, [, x]) => s + ((x.major === 6 ? x.tagged! : x).entries?.length ?? 0), 0);
      if (voters.length !== 1 || votes !== 1) out.push({ rule: "voting procedures", detail: "more than one voter or vote" });
    }
  }

  const certs = tx.body().certs();
  if (certs) {
    for (let i = 0; i < certs.len(); i++) {
      const kind = certs.get(i).kind();
      if (COMBINED[kind]) out.push({ rule: "certificate", detail: `certificate ${i}: ${COMBINED[kind]}; use separate registration, pool and DRep certificates` });
    }
  }

  const outputs = tx.body().outputs();
  for (let i = 0; i < outputs.len(); i++) {
    const d = outputs.get(i).datum();
    if (d && d.as_datum() && d.as_datum()!.to_cbor_hex().length === 0) out.push({ rule: "outputs", detail: `output ${i} has an empty inline datum` });
  }
  return out;
}

/** One line for a person: either it follows CIP-21, or what a device would refuse. */
export function hardwareWalletSummary(txCbor: string): { ok: boolean; line: string; issues: HwIssue[] } {
  const issues = hardwareWalletIssues(txCbor);
  if (issues.length === 0) return { ok: true, line: "Hardware wallets: this transaction follows CIP-21, so a Ledger or Trezor can sign it.", issues };
  return { ok: false, line: `Hardware wallets: a Ledger or Trezor may refuse this transaction (${issues.map((x) => x.detail).join("; ")}). A software wallet can still sign it.`, issues };
}

// ---------------------------------------------------------------------------
// Canonical re-encoding.
//
// Lucid writes a value's policies and asset names in the order the code added
// them. The ledger does not care (a value is a map), but a hardware wallet
// re-serializes the body canonically and signs that, so its witness would not
// match the body we submit. Re-encoding the body canonically before it goes to
// any wallet fixes this for every action. It changes no content: outputs keep
// their order, datums and scripts are opaque bytes and are copied as they are,
// redeemers point at sorted inputs and policies either way, and the script
// data hash does not cover the body. Only the body hash changes, before anyone
// has signed.

function head(major: number, n: bigint): number[] {
  const m = major << 5;
  if (n < 24n) return [m | Number(n)];
  const bytes = n < 256n ? 1 : n < 65536n ? 2 : n < 4294967296n ? 4 : 8;
  const out = [m | (24 + Math.log2(bytes))];
  for (let i = bytes - 1; i >= 0; i--) out.push(Number((n >> BigInt(8 * i)) & 0xffn));
  return out;
}

function cmp(x: number[], y: number[]): number {
  if (x.length !== y.length) return x.length - y.length;
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return x[i]! - y[i]!;
  return 0;
}

function encode(b: Uint8Array, it: Item): number[] {
  switch (it.major) {
    case 0:
    case 1:
      return head(it.major, it.arg);
    case 2:
    case 3: {
      if (!it.indefinite) {
        const len = Number(it.arg);
        return [...head(it.major, it.arg), ...b.slice(it.end - len, it.end)];
      }
      // Join an indefinite string's chunks into one definite string.
      const parts: number[] = [];
      let pos = it.start + 1;
      while (b[pos] !== 0xff) {
        const c = read(b, pos);
        const len = Number(c.arg);
        parts.push(...b.slice(c.end - len, c.end));
        pos = c.end;
      }
      return [...head(it.major, BigInt(parts.length)), ...parts];
    }
    case 4:
      return [...head(4, BigInt(it.items!.length)), ...it.items!.flatMap((x) => encode(b, x))];
    case 5: {
      const entries = it.entries!.map(([k, v]) => [encode(b, k), encode(b, v)] as const).sort((x, y) => cmp(x[0], y[0]));
      return [...head(5, BigInt(entries.length)), ...entries.flatMap(([k, v]) => [...k, ...v])];
    }
    case 6:
      // Tag 24 wraps CBOR in a byte string (inline datums, scripts): copied as is.
      return [...head(6, it.arg), ...encode(b, it.tagged!)];
    default:
      return Array.from(b.slice(it.start, it.end));
  }
}

const toHex = (xs: number[] | Uint8Array) => Array.from(xs, (x) => x.toString(16).padStart(2, "0")).join("");

/** The same transaction with its body in canonical CBOR (CIP-21). Call it before
 *  signing: it changes the body hash. Witnesses and auxiliary data are kept. */
export function canonicalTx(txCbor: string): string {
  const b = hex(txCbor);
  const tx = read(b, 0);
  if (tx.major !== 4 || !tx.items || tx.items.length < 2) throw new Error("not a transaction");
  const body = tx.items[0]!;
  const rest = b.slice(body.end, tx.end);
  return toHex([...head(4, BigInt(tx.items.length)), ...encode(b, body), ...rest]);
}
