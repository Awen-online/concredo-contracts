// The preprod deployment record matches the code (audit 2026-11-30 C4): every
// recorded hash rebuilds from the record's own parameters and the committed
// blueprint, the Assembly template rebuilds every recorded vault, and the
// interest split adds up. A contract change fails this until the redeploy
// records the new hashes in deployments/preprod.json.

import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../src/config.js";
import { deploymentProblems, type DeploymentRecord } from "../src/deployment-check.js";

const preprod = JSON.parse(readFileSync(path.join(REPO_ROOT, "deployments", "preprod.json"), "utf8")) as DeploymentRecord;

describe("deployment record (C4)", () => {
  it("preprod: every hash rebuilds from the record and the code, and the split adds up", () => {
    expect(deploymentProblems(preprod, "Preprod")).toEqual([]);
  });

  it("catches a book built with a different lender share", () => {
    const l = preprod.loans!;
    const wrong = { ...preprod, loans: { ...l, config: { ...l.config, treasuryBps: (l.config.treasuryBps ?? 1_000) + 1 } } };
    const problems = deploymentProblems(wrong, "Preprod");
    expect(problems.some((p) => p.startsWith("book"))).toBe(true);
    expect(problems.some((p) => p.startsWith("lending"))).toBe(true);
  });

  it("catches a split that does not add up, and a DRep share over the limit", () => {
    const l = preprod.loans!;
    const over = { ...preprod, loans: { ...l, config: { ...l.config, drepBps: 9_000, treasuryBps: 2_000 } } };
    const problems = deploymentProblems(over, "Preprod");
    expect(problems.some((p) => p.includes("does not add up"))).toBe(true);
    expect(problems.some((p) => p.includes("outside 0 to 1500"))).toBe(true);
  });

  it("catches a vault the template does not rebuild", () => {
    const v = preprod.vaults![0]!;
    const problems = deploymentProblems({ vaults: [{ ...v, approvedPools: ["22".repeat(28)] }] }, "Preprod");
    expect(problems.some((p) => p.includes("rebuilt from the template"))).toBe(true);
  });
});
