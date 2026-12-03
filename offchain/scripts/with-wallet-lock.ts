// Run a command while holding the keeper wallet's lock (src/wallet-lock.ts), so
// it never builds from the same wallet UTxOs as the keeper. Used by the epoch
// payout job on the keeper host:
//
//   npx tsx scripts/with-wallet-lock.ts <command> [args...]
//
// Exits with the command's exit code, or 75 (EX_TEMPFAIL) if the wallet stays busy.
// A SIGTERM, SIGINT or SIGHUP (from `timeout`, say) is passed on to the command.

import { spawn } from "node:child_process";
import { REPO_ROOT } from "../src/config.js";
import { HELD_ENV, walletLockFile, withWalletLock } from "../src/wallet-lock.js";

const [cmd, ...args] = process.argv.slice(2);
if (!cmd) {
  console.error("usage: with-wallet-lock <command> [args...]");
  process.exit(2);
}
try {
  const file = walletLockFile(REPO_ROOT);
  const code = await withWalletLock(file, () =>
    new Promise<number>((resolve, reject) => {
      // The command may take the lock itself (loans.ts, position.ts): tell it the lock is held for it.
      const child = spawn(cmd, args, { stdio: "inherit", shell: false, env: { ...process.env, [HELD_ENV]: file } });
      // Pass a stop signal on to the command and wait for it to end, so the lock
      // is released only once the command is gone (audit 2026-11-30 O1).
      const forward = (sig: NodeJS.Signals) => { if (child.exitCode === null) child.kill(sig); };
      for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(sig, forward);
      child.on("error", reject);
      child.on("exit", (c, sig) => resolve(c ?? (sig ? 128 + (({ SIGHUP: 1, SIGINT: 2, SIGTERM: 15 } as Record<string, number>)[sig] ?? 0) : 1)));
    }),
  );
  process.exit(code);
} catch (e) {
  console.error((e as Error).message);
  process.exit(75);
}
