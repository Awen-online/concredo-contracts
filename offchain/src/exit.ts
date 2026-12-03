// End a script without tripping libuv on Windows. Calling process.exit while
// fetch still holds a keep-alive socket sometimes aborts Node 24 with
// "Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)". Closing fetch's
// shared dispatcher first lets those sockets shut down before the exit.

const DISPATCHER = Symbol.for("undici.globalDispatcher.1");

/** Close fetch's shared sockets; call right before process.exit. */
export async function settle(): Promise<void> {
  const d = (globalThis as Record<symbol, { close?: () => Promise<void> } | undefined>)[DISPATCHER];
  try {
    if (d?.close) await Promise.race([d.close(), new Promise((r) => setTimeout(r, 2_000))]);
  } catch {
    // exiting anyway
  }
}
