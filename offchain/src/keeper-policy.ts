// The keeper's decisions that need no chain: when to post a price, whether a
// large move is real, and when the book's rate has drifted far enough to sync.
// Kept here, apart from scripts/keeper.ts, so they can be tested.

/** Refresh at this share of the price's maximum age at the latest, so the feed never lapses between posts. */
export const REFRESH_AT = 0.8;
/** A move this large needs a second reading before it is posted. */
export const MAX_MOVE = 0.2;
/** Two readings agree when they are within this share of each other. */
export const CONFIRM_WITHIN = 0.01;

/** Whether the posted price is old enough to replace. */
export function priceDue(ageMs: number, priceEveryMs: number, maxAgeMs: number): boolean {
  return ageMs >= Math.min(priceEveryMs, maxAgeMs * REFRESH_AT);
}

/** The share a new price moves from the posted one. */
export function moveOf(posted: bigint, next: bigint): number {
  return posted > 0n ? Math.abs(Number(next - posted)) / Number(posted) : 0;
}

export type PriceCall =
  | { post: true; price: bigint; confirmed: boolean }
  | { post: false; reason: string };

/**
 * Decide whether to post `first`. A move over `maxMove` is posted only when a
 * second reading (`second`, taken a little later) agrees with it, so one bad
 * reading cannot move the feed but a real crash does not freeze liquidations.
 */
export function decidePrice(posted: bigint, first: bigint, second: bigint | undefined, maxMove = MAX_MOVE): PriceCall {
  if (moveOf(posted, first) <= maxMove) return { post: true, price: first, confirmed: false };
  if (second === undefined) return { post: false, reason: "large move, waiting for a second reading" };
  if (moveOf(first, second) > CONFIRM_WITHIN)
    return { post: false, reason: `large move not confirmed: readings ${first} and ${second} disagree` };
  return { post: true, price: second, confirmed: true };
}

/** The loans to move onto the book's rate: those with debt whose own rate is
 *  `thresholdBps` or more from it, furthest first, at most `limit`. */
export function toAccrue<T>(loans: { item: T; debt: bigint; rate: bigint }[], bookRate: bigint, thresholdBps: bigint, limit: number): T[] {
  return loans
    .filter((x) => x.debt > 0n && syncDue(x.rate, bookRate, thresholdBps))
    .sort((a, b) => {
      const ga = a.rate > bookRate ? a.rate - bookRate : bookRate - a.rate;
      const gb = b.rate > bookRate ? b.rate - bookRate : bookRate - b.rate;
      return ga === gb ? 0 : ga > gb ? -1 : 1;
    })
    .slice(0, limit)
    .map((x) => x.item);
}

/** Whether to Sync the book: its rate is far enough from the shards' rate
 *  (basis points), or, given its age (ms since the rate was set, and the
 *  oldest a loan accepts), it is past half that limit, so loans never meet a
 *  stale book (review M1). Without an age, only the gap counts. */
export function syncDue(bookRate: bigint, shardsRate: bigint, thresholdBps: bigint, age?: { ms: number; maxMs: number }): boolean {
  if (age && age.ms >= age.maxMs / 2) return true;
  const gap = bookRate > shardsRate ? bookRate - shardsRate : shardsRate - bookRate;
  return gap >= thresholdBps;
}
