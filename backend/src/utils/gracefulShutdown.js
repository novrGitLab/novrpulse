/**
 * Build the process shutdown handler.
 *
 * Order matters: stop timers, stop accepting HTTP work, drain/stop background
 * workers, and only then close the database pool they may still be using.
 * A second signal is ignored so the sequence cannot run twice.
 */
export function createGracefulShutdown({
  server,
  prisma,
  worker,
  stopWorker,
  clearTimers = [],
  logger,
  exit = (code) => process.exit(code),
} = {}) {
  let shuttingDown = false;
  return async function shutdown(signal) {
    if (shuttingDown) return false;
    shuttingDown = true;
    let failure = null;
    try {
      for (const clear of clearTimers) clear?.();
      logger?.info?.({ signal }, 'Shutting down gracefully');
      server?.close?.();
    } catch (error) {
      failure = error;
    }
    try {
      await stopWorker?.(worker);
    } catch (error) {
      failure ??= error;
    }
    try {
      await prisma?.$disconnect?.();
    } catch (error) {
      failure ??= error;
    }
    exit(0);
    if (failure) throw failure;
    return true;
  };
}

export default createGracefulShutdown;
