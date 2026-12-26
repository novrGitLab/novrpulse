import app from './app.js';
import { deliverStaffNotices } from './services/staffAccessMail.js';
import { config } from './config/env.js';
import {
  startCollectionCursorWorker,
  stop as stopCollectionCursorWorker,
} from './services/novrpulse/collectionCursorWorker.js';
import logger from './utils/logger.js';
import { createGracefulShutdown } from './utils/gracefulShutdown.js';
import prisma from './utils/prisma.js';

async function bootstrap() {
  await prisma.$connect().catch((err) => {
    logger.warn({ err: err.message }, 'Database not reachable at startup — continuing');
  });

  const server = app.listen(config.port, () => {
    logger.info(`API listening on http://localhost:${config.port} (${config.env})`);
  });

  // Default-OFF background cursor worker. `startCollectionCursorWorker` creates
  // no timer unless every activation gate (worker enabled, cursor enabled,
  // bootstrap completed) is explicit, so this is a no-op with the shipped flags.
  const worker = startCollectionCursorWorker({
    enabled: config.novrpulse.collection.cursorWorkerEnabled
      && Boolean(config.novrpulse.collection.pilotConfigPath),
    cursorEnabled: config.novrpulse.collection.cursorEnabled,
    bootstrapCompleted: config.novrpulse.collection.cursorBootstrapCompleted,
    deploymentId: config.novrpulse.collection.deploymentId,
    entityCode: config.novrpulse.collection.consumerId,
    manifestPath: config.novrpulse.collection.pilotConfigPath,
    collectionConfig: config.novrpulse.collection,
  }, { logger });

  let delivering = false;
  const mailTimer = setInterval(async () => {
    if (delivering) return;
    delivering = true;
    try { await deliverStaffNotices(); }
    catch { logger.warn('Staff access mail queue unavailable'); }
    finally { delivering = false; }
  }, 15000);
  mailTimer.unref();

  const shutdown = createGracefulShutdown({
    server,
    prisma,
    worker,
    stopWorker: stopCollectionCursorWorker,
    clearTimers: [() => clearInterval(mailTimer)],
    logger,
  });

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  // Crash on unhandled rejections rather than limping along
  process.on('unhandledRejection', (reason) => {
    logger.error({ reason }, 'Unhandled rejection');
    process.exit(1);
  });
}

bootstrap().catch((err) => {
  logger.error({ err }, 'Failed to start server');
  process.exit(1);
});
