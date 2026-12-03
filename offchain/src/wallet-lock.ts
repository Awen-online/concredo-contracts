// One wallet, several programs: the keeper and the epoch payout job both spend
// from the keeper's wallet. Two builders choosing the same wallet UTxOs make
// one of the transactions fail, so each holds this lock while it builds,
// submits and waits (audit O5).
//
// How it stays exclusive (audit 2026-11-30 O1):
// - The lock file is written in full to a private file first, then hard-linked
//   into place. Linking fails if the lock exists, so a reader never sees a
//   half-written lock.
// - The holder touches the file every so often (a heartbeat). A lock is stale
//   only when its holder's process is gone, or when nobody has touched it for
//   `staleMs`. A live holder that is merely slow keeps its lock; a hung one is
//   the watchdog's job (the keeper host restarts it).
// - A lock that cannot be read is stale only by its age, never at once.
// - Taking over moves the stale file aside with one rename, so of two waiters
//   only one wins; the winner checks it moved the file it judged stale, and puts
//   it back if a new holder had taken its place in between.

import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, linkSync, openSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeSync } from "node:fs";

export interface LockOpts {
  /** How long to wait for the lock before giving up, ms. */
  waitMs?: number;
  /** A lock nobody has touched for this long is taken over, ms. Its holder touches it every third of this, at most once a minute. */
  staleMs?: number;
  everyMs?: number;
  log?: (m: string) => void;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

const quiet = (f: () => void) => { try { f(); } catch { /* best effort */ } };

/** Create the lock with our token, whole or not at all. */
function tryTake(file: string, token: string): boolean {
  const tmp = `${file}.${process.pid}.${token}.new`;
  const fd = openSync(tmp, "w");
  try {
    writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), token }));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    linkSync(tmp, file);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  } finally {
    quiet(() => unlinkSync(tmp));
  }
}

/** The lock's content if it is stale, else undefined (also when it is gone: just try again). */
function staleContent(file: string, staleMs: number): string | undefined {
  let raw: string, mtime: number;
  try {
    raw = readFileSync(file, "utf8");
    mtime = statSync(file).mtimeMs;
  } catch {
    return undefined;
  }
  const untouched = Date.now() - mtime > staleMs;
  let pid: unknown;
  try { pid = (JSON.parse(raw) as { pid?: unknown }).pid; } catch { /* unreadable */ }
  if (typeof pid !== "number") return untouched ? raw : undefined;
  return !alive(pid) || untouched ? raw : undefined;
}

/** Move a stale lock aside; true if we removed exactly the content judged stale. */
function takeOver(file: string, raw: string): boolean {
  const aside = `${file}.stale.${process.pid}.${randomBytes(6).toString("hex")}`;
  try {
    renameSync(file, aside);
  } catch {
    return false; // another waiter moved it first
  }
  let moved = "";
  try { moved = readFileSync(aside, "utf8"); } catch { /* treat as different */ }
  if (moved !== raw) {
    // A new holder took the lock after we judged the old one stale: give it back.
    quiet(() => linkSync(aside, file));
    quiet(() => unlinkSync(aside));
    return false;
  }
  quiet(() => unlinkSync(aside));
  return true;
}

const ours = (file: string, token: string) => {
  try { return (JSON.parse(readFileSync(file, "utf8")) as { token?: string }).token === token; } catch { return false; }
};

/** Set by scripts/with-wallet-lock.ts for the command it runs: the lock at this
 *  path is already held for us, so taking it again would wait on ourselves. */
export const HELD_ENV = "CONCREDO_WALLET_LOCK_HELD";
const heldForUs = (file: string) => process.env[HELD_ENV] === file;

/** Take the lock at `file`; returns the function that releases it. Throws if the lock is not had within `waitMs`. */
export async function acquireWalletLock(file: string, opts: LockOpts = {}): Promise<() => void> {
  if (heldForUs(file)) return () => {};
  const { waitMs = 15 * 60_000, staleMs = 5 * 60_000, everyMs = 5_000, log = (m: string) => console.log(m) } = opts;
  const token = randomBytes(8).toString("hex");
  const until = Date.now() + waitMs;
  let said = false;
  for (;;) {
    if (tryTake(file, token)) break;
    const raw = staleContent(file, staleMs);
    if (raw !== undefined) {
      if (takeOver(file, raw)) log(`[lock] took over a stale wallet lock at ${file}`);
      continue;
    }
    if (Date.now() > until) throw new Error(`the wallet is busy (lock ${file}); try again later`);
    if (!said) { log(`[lock] waiting for the wallet (another program holds ${file})`); said = true; }
    await new Promise((r) => setTimeout(r, everyMs));
  }
  const beat = setInterval(() => {
    if (ours(file, token)) quiet(() => { const t = new Date(); utimesSync(file, t, t); });
  }, Math.max(10, Math.min(60_000, Math.floor(staleMs / 3))));
  beat.unref();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    clearInterval(beat);
    // Remove it only if it is still ours.
    if (ours(file, token)) quiet(() => unlinkSync(file));
  };
}

/** Run `fn` holding the lock at `file`. Throws if the lock is not had within `waitMs`. */
export async function withWalletLock<T>(file: string, fn: () => Promise<T>, opts: LockOpts = {}): Promise<T> {
  const release = await acquireWalletLock(file, opts);
  try {
    return await fn();
  } finally {
    release();
  }
}

/** Take the lock and keep it until this process exits (for scripts that submit
 *  from top-level code; audit 2026-11-30 O9). */
export async function holdWalletLockUntilExit(file: string, opts: LockOpts = {}): Promise<void> {
  const release = await acquireWalletLock(file, opts);
  process.on("exit", release);
}

/** The lock the keeper's wallet users share: CONCREDO_WALLET_LOCK, or `.wallet.lock` at the repo root. */
export const walletLockFile = (repoRoot: string) => process.env.CONCREDO_WALLET_LOCK ?? `${repoRoot}/.wallet.lock`;
