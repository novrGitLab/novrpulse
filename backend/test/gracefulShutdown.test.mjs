import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGracefulShutdown } from '../src/utils/gracefulShutdown.js';

test('shutdown stops the worker before disconnecting Prisma and exits once', async () => {
  const order = [];
  const shutdown = createGracefulShutdown({
    server: { close: () => order.push('server.close') },
    prisma: { $disconnect: async () => order.push('prisma.disconnect') },
    worker: { id: 'worker' },
    stopWorker: async (worker) => {
      order.push(`worker.stop:${worker.id}`);
    },
    clearTimers: [() => order.push('timer.clear')],
    logger: { info: () => order.push('log') },
    exit: (code) => order.push(`exit:${code}`),
  });

  const first = await shutdown('SIGTERM');
  const second = await shutdown('SIGINT');

  assert.equal(first, true);
  assert.equal(second, false, 'a second signal must be ignored');
  assert.deepEqual(order, [
    'timer.clear',
    'log',
    'server.close',
    'worker.stop:worker',
    'prisma.disconnect',
    'exit:0',
  ]);
});

test('a worker stop failure still disconnects Prisma and exits', async () => {
  const order = [];
  const shutdown = createGracefulShutdown({
    server: { close: () => order.push('server.close') },
    prisma: { $disconnect: async () => order.push('prisma.disconnect') },
    stopWorker: async () => {
      order.push('worker.stop');
      throw new Error('drain failed');
    },
    logger: {},
    exit: (code) => order.push(`exit:${code}`),
  });

  await assert.rejects(() => shutdown('SIGTERM'), /drain failed/);
  assert.deepEqual(order, ['server.close', 'worker.stop', 'prisma.disconnect', 'exit:0']);
});
