// Koios answers at most 1,000 rows a call; position discovery must page (audit O6).

import { afterEach, describe, expect, it, vi } from "vitest";
import { koios } from "../src/koios.js";
import type { Config } from "../src/config.js";

const row = (i: number) => ({ tx_hash: i.toString(16).padStart(64, "0"), tx_index: 0, address: "addr_test1", value: "2000000", datum_hash: null, inline_datum: null, asset_list: [] });

describe("credentialUtxos", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("reads every page until a short one", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);
      const offset = Number(new URL(url).searchParams.get("offset"));
      const n = offset < 2000 ? 1000 : 3;
      return new Response(JSON.stringify(Array.from({ length: n }, (_, i) => row(offset + i))), { status: 200 });
    });
    const k = koios({ koios: { url: "https://koios.test/api/v1" } } as unknown as Config);
    const us = await k.credentialUtxos("ab");
    expect(us).toHaveLength(2003);
    expect(urls.map((u) => new URL(u).searchParams.get("offset"))).toEqual(["0", "1000", "2000"]);
  });
});
