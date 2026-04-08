/**
 * UniWire — Graceful Shutdown Handler (Production)
 *
 * Ensures clean disconnection from all backends on SIGTERM/SIGINT.
 * During drain period, new connections are rejected and the health
 * endpoint returns 503.
 */

import { logger } from './logger';

type ShutdownFn = () => Promise<void>;

const handlers: ShutdownFn[] = [];
let draining = false;

export function isDraining(): boolean {
  return draining;
}

export function onShutdown(fn: ShutdownFn): void {
  handlers.push(fn);
}

async function executeShutdown(signal: string): Promise<void> {
  if (draining) return; // Prevent double-shutdown
  draining = true;

  logger.info('Graceful shutdown initiated', { signal, handlers: handlers.length });

  // Give in-flight queries 10 seconds to complete (enterprise drain timeout)
  const drainTimeout = setTimeout(() => {
    logger.error('Shutdown drain timeout exceeded — forcing exit');
    process.exit(1);
  }, 10_000);

  for (const fn of handlers) {
    try {
      await fn();
    } catch (err) {
      logger.error('Shutdown handler failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  clearTimeout(drainTimeout);
  logger.info('Graceful shutdown complete');
  process.exit(0);
}

/** Programmatically initiate shutdown (e.g., from HTTP /drain) */
export function initiateShutdown(): void {
  executeShutdown('HTTP_DRAIN');
}

// Register signal handlers
process.on('SIGTERM', () => executeShutdown('SIGTERM'));
process.on('SIGINT', () => executeShutdown('SIGINT'));
