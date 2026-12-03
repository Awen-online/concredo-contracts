import type { Assets, UTxO } from "@lucid-evolution/lucid";
// Small Koios helpers shared by the preprod scripts.

import type { Config } from "./config.js";

/** Answers worth trying again: rate limited, or the service briefly down. */
const RETRY = new Set([429, 502, 503, 504]);

/**
 * fetch with backoff (audit 2026-11-30 O6). Every Koios call here is a read,
 * so trying again is safe. On 429 or a 502 to 504, or a network error or
 * timeout, wait (Retry-After if Koios sends it, up to 60 s; else 2, 4, 8 s)
 * and try again, `tries` times in all. Any other HTTP error is final.
 */
export async function fetchWithBackoff(
  url: string,
  init: Omit<RequestInit, "signal">,
  opts: { tries?: number; timeoutMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<Response> {
  const { tries = 4, timeoutMs = 20_000, sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) } = opts;
  for (let i = 1; ; i++) {
    let res: Response | undefined, err: unknown;
    try {
      res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      err = e;
    }
    if (res && !RETRY.has(res.status)) return res;
    if (i >= tries) {
      if (res) return res;
      throw err;
    }
    const after = Number(res?.headers.get("retry-after"));
    await sleep(Number.isFinite(after) && after > 0 ? Math.min(after, 60) * 1000 : 2000 * 2 ** (i - 1));
  }
}

export function koios(cfg: Config) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (cfg.koios.token) headers.authorization = `Bearer ${cfg.koios.token}`;

  async function post(endpoint: string, body: unknown): Promise<any> {
    const res = await fetchWithBackoff(`${cfg.koios.url}/${endpoint}`, { method: "POST", headers, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`POST ${cfg.koios.url}/${endpoint} -> HTTP ${res.status}`);
    return res.json();
  }

  async function get(query: string): Promise<any> {
    const res = await fetchWithBackoff(`${cfg.koios.url}/${query}`, { headers });
    if (!res.ok) throw new Error(`GET ${cfg.koios.url}/${query} -> HTTP ${res.status}`);
    return res.json();
  }

  return {
    post,
    get,
    /** Registration status, DRep and pool of a stake address. */
    async accountInfo(stakeAddress: string): Promise<{ status: string; delegated_drep?: string; delegated_pool?: string } | undefined> {
      const [row] = await post("account_info", { _stake_addresses: [stakeAddress] });
      return row;
    },
    /** The pool's key hash in hex, which is what the vault script parameter holds. */
    async poolHexId(bech32: string): Promise<string> {
      const [p] = (await post("pool_info", { _pool_bech32_ids: [bech32] })) as Array<{ pool_id_hex: string; pool_status: string }>;
      if (!p || p.pool_status !== "registered") throw new Error(`pool ${bech32} is not registered on ${cfg.network}`);
      return p.pool_id_hex;
    },
    /** Poll until the stake address reaches the wanted state (Lucid's awaitTx can misparse Koios). */
    async waitFor(stakeAddress: string, done: (a: { status: string; delegated_drep?: string } | undefined) => boolean, tries = 30) {
      let a = await this.accountInfo(stakeAddress);
      for (let i = 0; i < tries && !done(a); i++) {
        await new Promise((r) => setTimeout(r, 10_000));
        a = await this.accountInfo(stakeAddress);
      }
      return a;
    },
    /** Every UTxO whose payment part is this key or script hash, in Lucid's
     *  shape (inline datums only; no reference scripts are read). Built from
     *  Koios directly: Lucid's Koios provider refuses credential queries and
     *  fails to parse Koios's current tx_info. */
    async credentialUtxos(hash: string): Promise<UTxO[]> {
      type Row = {
        tx_hash: string; tx_index: number; address: string; value: string; datum_hash: string | null;
        inline_datum: { bytes: string } | null; asset_list: Array<{ policy_id: string; asset_name: string | null; quantity: string }> | null;
      };
      // Koios answers at most 1,000 rows a call: page until a short page (audit O6).
      const rows: Row[] = [];
      for (let offset = 0; ; offset += 1000) {
        const page = (await post(`credential_utxos?offset=${offset}&limit=1000`, { _payment_credentials: [hash], _extended: true })) as Row[];
        rows.push(...page);
        if (page.length < 1000) break;
      }
      return rows.map((r) => {
        const assets: Assets = { lovelace: BigInt(r.value) };
        for (const a of r.asset_list ?? []) assets[a.policy_id + (a.asset_name ?? "")] = BigInt(a.quantity);
        return { txHash: r.tx_hash, outputIndex: r.tx_index, address: r.address, assets, datumHash: r.inline_datum ? undefined : r.datum_hash ?? undefined, datum: r.inline_datum?.bytes, scriptRef: undefined };
      });
    },
    async txConfirmed(txHash: string, tries = 30): Promise<boolean> {
      for (let i = 0; i < tries; i++) {
        const rows = (await post("tx_status", { _tx_hashes: [txHash] })) as Array<{ num_confirmations: number | null }>;
        if (rows[0]?.num_confirmations) return true;
        await new Promise((r) => setTimeout(r, 10_000));
      }
      return false;
    },
  };
}
