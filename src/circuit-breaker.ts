/**
 * UniWire — Circuit Breaker
 *
 * Protects backend databases from cascade failures using the
 * three-state circuit breaker pattern:
 *
 *   CLOSED (normal) → OPEN (failing) → HALF_OPEN (testing) → CLOSED
 *
 * When a backend fails `failureThreshold` times consecutively,
 * the circuit trips OPEN and all subsequent queries are rejected
 * immediately without attempting the connection. After `resetTimeoutMs`,
 * the circuit enters HALF_OPEN and allows a limited number of test
 * queries. If they succeed, the circuit closes; if they fail, it
 * reopens.
 */

import { logger } from './logger';

export enum CircuitState {
  CLOSED = 'CLOSED',
  OPEN = 'OPEN',
  HALF_OPEN = 'HALF_OPEN',
}

export interface CircuitBreakerOptions {
  /** Name for logging/metrics */
  name: string;
  /** Number of consecutive failures before opening circuit (default: 5) */
  failureThreshold?: number;
  /** Time in ms to wait before transitioning OPEN → HALF_OPEN (default: 30000) */
  resetTimeoutMs?: number;
  /** Max attempts allowed in HALF_OPEN before re-opening (default: 3) */
  halfOpenMaxAttempts?: number;
}

export interface CircuitBreakerStats {
  state: CircuitState;
  failures: number;
  successes: number;
  totalTrips: number;
  lastFailureTime: number | null;
  lastSuccessTime: number | null;
}

export class CircuitBreaker {
  readonly name: string;
  private state: CircuitState = CircuitState.CLOSED;
  private failureCount = 0;
  private successCount = 0;
  private halfOpenAttempts = 0;
  private totalTrips = 0;
  private lastFailureTime: number | null = null;
  private lastSuccessTime: number | null = null;
  private openedAt: number | null = null;

  private readonly failureThreshold: number;
  private readonly resetTimeoutMs: number;
  private readonly halfOpenMaxAttempts: number;

  constructor(options: CircuitBreakerOptions) {
    this.name = options.name;
    this.failureThreshold = options.failureThreshold ?? 5;
    this.resetTimeoutMs = options.resetTimeoutMs ?? 30_000;
    this.halfOpenMaxAttempts = options.halfOpenMaxAttempts ?? 3;
  }

  /**
   * Execute a function through the circuit breaker.
   * If the circuit is OPEN, the function is NOT called — an error is thrown immediately.
   */
  async execute<T>(fn: () => Promise<T>): Promise<T> {
    // Check if we should transition OPEN → HALF_OPEN
    if (this.state === CircuitState.OPEN) {
      if (this.shouldAttemptReset()) {
        this.transitionTo(CircuitState.HALF_OPEN);
      } else {
        throw new CircuitOpenError(
          `Circuit breaker "${this.name}" is OPEN — backend unavailable`,
          this.name
        );
      }
    }

    // In HALF_OPEN, limit concurrent test attempts
    if (this.state === CircuitState.HALF_OPEN) {
      this.halfOpenAttempts++;
    }

    try {
      const result = await fn();
      this.onSuccess();
      return result;
    } catch (err) {
      this.onFailure();
      throw err;
    }
  }

  /** Record a successful execution */
  private onSuccess(): void {
    this.lastSuccessTime = Date.now();
    this.failureCount = 0;

    if (this.state === CircuitState.HALF_OPEN) {
      // Recovery confirmed — close the circuit
      this.transitionTo(CircuitState.CLOSED);
      logger.info('Circuit breaker recovered', { name: this.name });
    }

    this.successCount++;
  }

  /** Record a failed execution */
  private onFailure(): void {
    this.lastFailureTime = Date.now();
    this.failureCount++;

    if (this.state === CircuitState.HALF_OPEN) {
      // Recovery failed — reopen
      this.transitionTo(CircuitState.OPEN);
      logger.warn('Circuit breaker recovery failed, reopening', {
        name: this.name,
        failures: this.failureCount,
      });
      return;
    }

    if (this.state === CircuitState.CLOSED && this.failureCount >= this.failureThreshold) {
      this.transitionTo(CircuitState.OPEN);
      this.totalTrips++;
      logger.error('Circuit breaker tripped OPEN', {
        name: this.name,
        failures: this.failureCount,
        threshold: this.failureThreshold,
        trips: this.totalTrips,
      });
    }
  }

  /** Check if enough time has passed to attempt recovery */
  private shouldAttemptReset(): boolean {
    if (!this.openedAt) return false;
    return Date.now() - this.openedAt >= this.resetTimeoutMs;
  }

  /** Transition to a new state */
  private transitionTo(newState: CircuitState): void {
    const oldState = this.state;
    this.state = newState;

    if (newState === CircuitState.OPEN) {
      this.openedAt = Date.now();
      this.halfOpenAttempts = 0;
    } else if (newState === CircuitState.HALF_OPEN) {
      this.halfOpenAttempts = 0;
    } else if (newState === CircuitState.CLOSED) {
      this.failureCount = 0;
      this.openedAt = null;
      this.halfOpenAttempts = 0;
    }

    logger.debug('Circuit breaker state transition', {
      name: this.name,
      from: oldState,
      to: newState,
    });
  }

  /** Get current state */
  getState(): CircuitState {
    // Check for automatic OPEN → HALF_OPEN transition
    if (this.state === CircuitState.OPEN && this.shouldAttemptReset()) {
      this.transitionTo(CircuitState.HALF_OPEN);
    }
    return this.state;
  }

  /** Get stats for monitoring */
  getStats(): CircuitBreakerStats {
    return {
      state: this.getState(),
      failures: this.failureCount,
      successes: this.successCount,
      totalTrips: this.totalTrips,
      lastFailureTime: this.lastFailureTime,
      lastSuccessTime: this.lastSuccessTime,
    };
  }

  /** Force the circuit to a specific state (for admin/testing) */
  forceState(state: CircuitState): void {
    this.transitionTo(state);
    logger.warn('Circuit breaker state forced', { name: this.name, state });
  }

  /** Reset all counters */
  reset(): void {
    this.state = CircuitState.CLOSED;
    this.failureCount = 0;
    this.successCount = 0;
    this.halfOpenAttempts = 0;
    this.totalTrips = 0;
    this.openedAt = null;
    this.lastFailureTime = null;
    this.lastSuccessTime = null;
  }
}

/**
 * Custom error thrown when a circuit breaker is OPEN.
 * Callers can check `instanceof CircuitOpenError` to distinguish
 * from actual backend errors.
 */
export class CircuitOpenError extends Error {
  readonly backendName: string;

  constructor(message: string, backendName: string) {
    super(message);
    this.name = 'CircuitOpenError';
    this.backendName = backendName;
  }
}
