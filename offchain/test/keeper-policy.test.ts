import { describe, expect, it } from "vitest";
import { decidePrice, moveOf, priceDue, syncDue, toAccrue } from "../src/keeper-policy.js";

const MIN = 60_000;

describe("keeper policy", () => {
  it("posts a price at the cadence, or before the feed nears its maximum age", () => {
    expect(priceDue(9 * MIN, 10 * MIN, 60 * MIN)).toBe(false);
    expect(priceDue(10 * MIN, 10 * MIN, 60 * MIN)).toBe(true);
    // A cadence longer than the feed allows still refreshes at 80% of the maximum age.
    expect(priceDue(48 * MIN, 90 * MIN, 60 * MIN)).toBe(true);
  });

  it("posts an ordinary move straight away", () => {
    expect(decidePrice(1_000_000n, 1_100_000n, undefined)).toEqual({ post: true, price: 1_100_000n, confirmed: false });
  });

  it("holds a large move until a second reading agrees, then posts it", () => {
    expect(decidePrice(1_000_000n, 700_000n, undefined).post).toBe(false);
    expect(decidePrice(1_000_000n, 700_000n, 650_000n).post).toBe(false);
    expect(decidePrice(1_000_000n, 700_000n, 703_000n)).toEqual({ post: true, price: 703_000n, confirmed: true });
  });

  it("measures a move against the posted price", () => {
    expect(moveOf(0n, 5n)).toBe(0);
    expect(moveOf(1_000_000n, 800_000n)).toBeCloseTo(0.2);
  });

  it("moves the loans furthest from the book's rate first, and skips loans with no debt", () => {
    const loans = [
      { item: "a", debt: 10n, rate: 400n },
      { item: "b", debt: 10n, rate: 900n },
      { item: "c", debt: 0n, rate: 2_000n },
      { item: "d", debt: 10n, rate: 345n },
    ];
    expect(toAccrue(loans, 342n, 25n, 5)).toEqual(["b", "a"]);
    expect(toAccrue(loans, 342n, 25n, 1)).toEqual(["b"]);
  });

  it("syncs only when the book's rate has drifted past the threshold", () => {
    expect(syncDue(414n, 342n, 25n)).toBe(true);
    expect(syncDue(342n, 414n, 25n)).toBe(true);
    expect(syncDue(350n, 342n, 25n)).toBe(false);
    // Age: past half the oldest rate a loan accepts, sync even with no gap.
    expect(syncDue(350n, 350n, 25n, { ms: 1_800_000, maxMs: 3_600_000 })).toBe(true);
    expect(syncDue(350n, 350n, 25n, { ms: 1_799_999, maxMs: 3_600_000 })).toBe(false);
  });
});
