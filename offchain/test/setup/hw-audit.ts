// Every transaction a test submits to the emulator is also checked against the
// hardware wallet rules (CIP-21). Results go to test-results/hw-audit/, one file
// per test file, rewritten each run (audit 2026-11-30 O-T: one shared file was
// raced by parallel workers and grew forever), so the whole protocol's
// transactions can be reviewed at once; the dedicated tests in
// hw-compat.test.ts assert the paths users sign.

import { afterAll, expect } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { Emulator } from "@lucid-evolution/lucid";
import { CML } from "@lucid-evolution/lucid";
import { canonicalTx, hardwareWalletIssues } from "../../src/hw-compat.js";

const seen: { test: string; issues: string[]; afterCanonical: string[]; sameContent: boolean }[] = [];
const proto = Emulator.prototype as unknown as { submitTx: (cbor: string) => Promise<string>; __hw?: boolean };
if (!proto.__hw) {
  const original = proto.submitTx;
  proto.submitTx = async function (this: unknown, cbor: string) {
    const test = expect.getState().currentTestName ?? "(setup)";
    const fmt = (c: string) => { try { return hardwareWalletIssues(c).map((x) => `${x.rule}: ${x.detail}`); } catch (e) { return [`checker error: ${(e as Error).message}`]; } };
    const fixed = canonicalTx(cbor);
    // The canonical body must say exactly what the original said.
    const content = (c: string) => CML.Transaction.from_cbor_hex(c).body().to_canonical_cbor_hex();
    seen.push({ test: `${expect.getState().testPath?.split(/[\/]/).pop()} > ${test}`, issues: fmt(cbor), afterCanonical: fmt(fixed), sameContent: content(cbor) === content(fixed) });
    return original.call(this, cbor);
  };
  proto.__hw = true;
}

afterAll(() => {
  if (!seen.length) return;
  mkdirSync("test-results/hw-audit", { recursive: true });
  // Each entry's name starts with its test file's name ("x.test.ts > ...").
  const file = (seen[0]!.test.split(" > ")[0] || `worker-${process.pid}`).replace(/[^\w.-]/g, "_");
  writeFileSync(`test-results/hw-audit/${file}.json`, JSON.stringify(seen, null, 1));
});
