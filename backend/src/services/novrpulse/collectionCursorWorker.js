import loggerDefault from '../../utils/logger.js';
import { prisma as prismaDefault } from '../../utils/prisma.js';
import {
  PILOT_TICK_SECONDS,
  PILOT_PAGE_SIZE,
  PILOT_MAX_PAGES,
  PILOT_MAX_STALE_RETRIES,
  PILOT_ID_PATTERN,
  PILOT_ENTITY_CODE_PATTERN,
  pilotPolicyError,
  validatePilotManifest,
  readPilotManifest,
  assertPilotRuntimeIdentity,
  assertPilotWindow,
  validatePilotInventory,
  assertPilotPageItems,
} from './collectionPilotPolicy.js';
import { pullCursorItems } from './collectionCursorPull.js';
import { createCollectionClient } from './collectionClient.js';

/**
 * Minute-pilot durable cursor worker.
 *
 * It is OFF unless the caller supplies a fully-enabled config object. It never
 * reads process.env directly, never posts to the collector, and never advances a
 * cursor identity of its own. Every page is checked against the frozen manifest
 * before storage, and any configuration/auth/inventory/provenance/hash/page
 * failure latches a sanitized halt code so no further ticks are scheduled.
 */

const DEFAULT_TICK_MS = PILOT_TICK_SECONDS * 1000;
const TICK_BUDGET_MS = 50_000;
const DEFAULT_COOLDOWN_MS = 60_000;

function resolveNow(deps) {
  if (typeof deps.now === 'function') return deps.now;
  if (deps.clock && typeof deps.clock.now === 'function') return () => deps.clock.now();
  if (typeof deps.clock === 'function') return deps.clock;
  return () => Date.now();
}

function resolveTimers(deps) {
  const source = deps.timers ?? {};
  return {
    setInterval: source.setInterval ?? setInterval,
    clearInterval: source.clearInterval ?? clearInterval,
    setTimeout: source.setTimeout ?? setTimeout,
    clearTimeout: source.clearTimeout ?? clearTimeout,
  };
}

function assertWorkerConfig(config) {
  if (!config || typeof config !== 'object') {
    throw pilotPolicyError('worker config is required', 'PILOT_CONFIG_INVALID');
  }
  if (config.enabled !== true || config.cursorEnabled !== true || config.bootstrapCompleted !== true) {
    throw pilotPolicyError('worker config is not fully enabled', 'PILOT_CONFIG_DISABLED');
  }
  if (typeof config.deploymentId !== 'string' || !PILOT_ID_PATTERN.test(config.deploymentId)) {
    throw pilotPolicyError('worker deploymentId is invalid', 'PILOT_IDENTITY_INVALID');
  }
  if (typeof config.entityCode !== 'string' || !PILOT_ENTITY_CODE_PATTERN.test(config.entityCode)) {
    throw pilotPolicyError('worker entityCode is invalid', 'PILOT_IDENTITY_INVALID');
  }
}

function loadWorkerManifest(config, deps) {
  if (config.manifest && typeof config.manifest === 'object') {
    return validatePilotManifest(config.manifest);
  }
  if (typeof config.manifestPath === 'string' && config.manifestPath.trim()) {
    return readPilotManifest({ path: config.manifestPath, readFile: deps.readFile });
  }
  throw pilotPolicyError('worker manifest is not configured', 'PILOT_MANIFEST_INVALID');
}

function errorCode(error) {
  return error && typeof error.code === 'string' ? error.code : '';
}

/**
 * Map a failure to a fixed sanitized halt code. `null` means transient.
 * Raw error text is never returned or logged.
 */
function classifyHalt(error) {
  if (!error || error.aborted === true || error.name === 'AbortError') return null;
  const code = errorCode(error);
  if (code === 'PILOT_NOT_STARTED' || code === 'PILOT_EXPIRED') return 'HALT_WINDOW';
  if (error.configError === true) return 'HALT_CONFIG';
  if (/^(PILOT_IDENTITY|PILOT_MANIFEST|PILOT_CLOCK|PILOT_CONFIG)/.test(code)) return 'HALT_CONFIG';
  if (/^PILOT_(SCHEMA|ID|ENTITY|TIMESTAMP|DURATION|SCHEDULER|CURSOR|SOURCES_COUNT|SOURCE_ENTITY|SOURCE_CODE|SOURCE_REQUEST|INTERVAL|ATTEMPT|DUPLICATE|URL|UNKNOWN_FIELD)/.test(code)) return 'HALT_CONFIG';
  if (code === 'CURSOR_DISABLED' || code === 'CURSOR_IDENTITY_INVALID' || code === 'INVALID_MAX_STALE_RETRIES') {
    return 'HALT_CONFIG';
  }
  if (/^(PILOT_UNKNOWN_SOURCE|PILOT_PUBLISHED_AT)/.test(code) || code === 'INVALID_SOURCE') return 'HALT_PROVENANCE';
  if (/HASH/.test(code)) return 'HALT_HASH';
  if (/SOURCE|INVENTORY/.test(code)) return 'HALT_INVENTORY';
  if (/PAGE|INVALID_RESPONSE|CURSOR_REGRESSED|CURSOR_CONTENTION|STALE_CURSOR/.test(code)) return 'HALT_PAGE';
  if (error.status === 401 || error.status === 403 || /AUTH|UNAUTHORIZED|FORBIDDEN/.test(code)) return 'HALT_AUTH';
  if (code.startsWith('PILOT_')) return 'HALT_CONFIG';
  return null;
}

export class CollectionCursorWorker {
  constructor(config, deps = {}) {
    this.config = config;
    this.deps = deps;
    this.now = resolveNow(deps);
    this.timers = resolveTimers(deps);
    this.logger = deps.logger ?? loggerDefault;
    this.prisma = deps.prisma ?? prismaDefault;
    this.pull = deps.pull ?? pullCursorItems;
    this.timer = null;
    this.stopped = false;
    this.halt = null;
    this.cooldownAt = 0;
    this.manifest = null;
    this.lastResult = null;
    this._inflight = null;
    this._controller = null;
    this._timedOut = false;
    this._stopPromise = null;
  }

  start() {
    if (this.stopped || this.halt || this.timer !== null) return this;
    this.timer = this.timers.setInterval(() => {
      if (this.stopped || this.halt) return;
      if (this._inflight) return;
      void this.runTick();
    }, DEFAULT_TICK_MS);
    if (typeof this.timer?.unref === 'function') this.timer.unref();
    return this;
  }

  runTick() {
    if (this.stopped || this.halt) return Promise.resolve();
    if (this._inflight) return this._inflight;
    const tick = this._tick();
    this._inflight = tick;
    return tick.finally(() => {
      if (this._inflight === tick) this._inflight = null;
    });
  }

  async _tick() {
    const controller = new AbortController();
    this._controller = controller;
    this._timedOut = false;
    const timeout = this.timers.setTimeout(() => {
      this._timedOut = true;
      controller.abort();
    }, TICK_BUDGET_MS);

    try {
      const now = this.now();
      assertWorkerConfig(this.config);

      const manifest = loadWorkerManifest(this.config, this.deps);
      this.manifest = manifest;
      assertPilotRuntimeIdentity(manifest, {
        deploymentId: this.config.deploymentId,
        entityCode: this.config.entityCode,
      });

      // Not started yet: no work, keep the schedule running. Expired (or any
      // other window error) is a halt via classifyHalt.
      if (now < manifest.startsAtMs) return;
      assertPilotWindow(manifest, now);

      if (this.cooldownAt > now) return;

      const client = this._client(controller.signal);
      const inventory = await this._inventory(client, controller.signal);
      validatePilotInventory(manifest, inventory);

      const assertActive = () => {
        if (this.stopped) {
          const error = new Error('worker stopped');
          error.aborted = true;
          throw error;
        }
        assertPilotWindow(manifest, this.now());
      };

      const result = await this.pull({
        commit: true,
        enabled: true,
        deploymentId: this.config.deploymentId,
        entityCode: this.config.entityCode,
        pageSize: PILOT_PAGE_SIZE,
        maxPages: PILOT_MAX_PAGES,
        maxStaleRetries: PILOT_MAX_STALE_RETRIES,
        client,
        db: this.prisma,
        logger: this.logger,
        providedSources: inventory,
        signal: controller.signal,
        assertActive,
        pageGuard: (items) => assertPilotPageItems(manifest, items),
      });

      this.cooldownAt = 0;
      this.lastResult = result;
      this.logger.info?.(
        { status: result.status, pages: result.pages, items: result.items },
        'collection cursor worker tick completed',
      );
    } catch (error) {
      if (this.stopped) return;
      if (this._timedOut || controller.signal.aborted) {
        this._setCooldown(this.now() + DEFAULT_COOLDOWN_MS);
        return;
      }
      const haltCode = classifyHalt(error);
      if (haltCode) {
        this._halt(haltCode);
        return;
      }
      this._setCooldownFromError(error, this.now());
    } finally {
      this.timers.clearTimeout(timeout);
      if (this._controller === controller) this._controller = null;
      this._timedOut = false;
    }
  }

  _client(signal) {
    if (this.deps.client) return this.deps.client;
    const collectionConfig = this.config.collectionConfig ?? this.config.collection;
    return createCollectionClient(collectionConfig, {
      retry: false,
      maxRetries: 0,
      logger: this.logger,
      now: this.now,
      signal,
    });
  }

  async _inventory(client, signal) {
    const provided = this.config.inventory ?? this.config.inventoryRows
      ?? this.deps.inventory ?? this.deps.inventoryRows;
    if (provided !== undefined) return provided;
    return client.listSources({ signal });
  }

  _setCooldown(at) {
    this.cooldownAt = at;
    this.logger.warn?.({ cooldownAt: at }, 'collection cursor worker cooldown');
  }

  _setCooldownFromError(error, now) {
    const retryAt = Number.isSafeInteger(error?.retryAt) ? error.retryAt : null;
    const retryAfter = Number.isSafeInteger(error?.retryAfterMs) ? now + error.retryAfterMs : null;
    const candidate = retryAt ?? retryAfter;
    if (candidate !== null && candidate > now) {
      this._setCooldown(Math.max(candidate, now + 1000));
      return;
    }
    this._setCooldown(now + DEFAULT_COOLDOWN_MS);
  }

  _halt(code) {
    this.halt = Object.freeze({ code });
    if (this.timer !== null) {
      this.timers.clearInterval(this.timer);
      this.timer = null;
    }
    this.logger.warn?.({ code }, 'collection cursor worker halted');
  }

  stop() {
    if (this._stopPromise) return this._stopPromise;
    this.stopped = true;
    if (this.timer !== null) {
      this.timers.clearInterval(this.timer);
      this.timer = null;
    }
    this._stopPromise = (async () => {
      if (this._controller) this._controller.abort();
      if (this._inflight) {
        try {
          await this._inflight;
        } catch {
          // The tick latches its own state; stop only drains it.
        }
      }
    })();
    return this._stopPromise;
  }
}

let defaultWorker = null;

export function startCollectionCursorWorker(config, deps = {}) {
  const worker = new CollectionCursorWorker(config, deps);
  defaultWorker = worker;
  // Default-OFF: do not even create a timer unless every activation gate is
  // explicitly satisfied. runTick remains available for deterministic tests.
  if (
    config?.enabled === true
    && config?.cursorEnabled === true
    && config?.bootstrapCompleted === true
  ) {
    worker.start();
  }
  return worker;
}

export function runWorkerTick(workerOrConfig, deps = {}) {
  const worker = workerOrConfig instanceof CollectionCursorWorker
    ? workerOrConfig
    : new CollectionCursorWorker(workerOrConfig, deps);
  return worker.runTick();
}

export function stop(worker = defaultWorker) {
  if (!worker) return Promise.resolve();
  const stopped = worker.stop();
  if (worker === defaultWorker) defaultWorker = null;
  return stopped;
}

export default startCollectionCursorWorker;
