// writeTextAtomic (audit 2026-11-30 O8, O9): whole content or none, and no
// temporary file left behind.

import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { writeJsonAtomic, writeTextAtomic } from "../src/preprod-loans.js";

describe("atomic writes", () => {
  it("replaces the file and leaves no temporary file", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "concredo-atomic-"));
    const f = path.join(dir, "r.json");
    writeTextAtomic(f, "first\n");
    writeJsonAtomic(f, { a: 1 });
    expect(JSON.parse(readFileSync(f, "utf8"))).toEqual({ a: 1 });
    expect(readdirSync(dir)).toEqual(["r.json"]);
  });
});
