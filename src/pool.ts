/**
 * UniWire — Connection Pool
 *
 * Generic connection pool with FIFO wait queue, idle timeout,
 * health-check pings, and observability metrics.
 *
 * Each backend adapter can wrap its native connections in this pool
 * to handle high-concurrency workloads.
 */

import { logger } from './logger';

export interface PoolOptions<T> {
  /** Name for logging/metrics */
  name: string;
  /** Minimum idle connections to maintain */
  min: number;
  /** Maximum total connections */
  max: number;
  /** Idle timeout in ms — connections idle longer than this are destroyed (default: 60s) */
  idleTimeoutMs?: number;
  /** Acquire timeout in ms — how long to wait when pool is exhausted (default: 10s) */
  acquireTimeoutMs?: number;
  /** Factory: create a new connection */
  create: () => Promise<T>;
  /** Factory: destroy a connection */
  destroy: (conn: T) => Promise<void>;
  /** Factory: validate a connection is alive (optional health check) */
  validate?: (conn: T) => Promise<boolean>;
}

interface PooledConnection<T> {
  conn: T;
  createdAt: number;
  lastUsedAt: number;
  lastValidatedAt: number;
}

interface WaitingRequest<T> {
  resolve: (conn: T) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface PoolStats {
  name: string;
  size: number;
  idle: number;
  active: number;
  waiting: number;
  totalCreated: number;
  totalDestroyed: number;
}

export class ConnectionPool<T> {
  private idle: PooledConnection<T>[] = [];
  private active = new Set<T>();
  private waiting: WaitingRequest<T>[] = [];
  private totalCreated = 0;
  private totalDestroyed = 0;
  private closed = false;
  private evictionTimer: ReturnType<typeof setInterval> | null = null;

  private readonly name: string;
  private readonly min: number;
  private readonly max: number;
  private readonly idleTimeoutMs: number;
  private readonly acquireTimeoutMs: number;
  private readonly factory: {
    create: () => Promise<T>;
    destroy: (conn: T) => Promise<void>;
    validate?: (conn: T) => Promise<boolean>;
  };

  constructor(options: PoolOptions<T>) {
    this.name = options.name;
    this.min = options.min;
    this.max = options.max;
    this.idleTimeoutMs = options.idleTimeoutMs ?? 60_000;
    this.acquireTimeoutMs = options.acquireTimeoutMs ?? 10_000;
    this.factory = {
      create: options.create,
      destroy: options.destroy,
      validate: options.validate,
    };

    // Start idle eviction every 15 seconds
    this.evictionTimer = setInterval(() => this.evictIdle(), 15_000);

    logger.debug('Connection pool created', {
      name: this.name,
      min: this.min,
      max: this.max,
      idleTimeoutMs: this.idleTimeoutMs,
    });
  }

  /**
   * Initialize the pool with minimum connections.
   */
  async initialize(): Promise<void> {
    const promises: Promise<void>[] = [];
    for (let i = 0; i < this.min; i++) {
      promises.push(this.addConnection());
    }
    await Promise.all(promises);
    logger.info('Connection pool initialized', { name: this.name, size: this.idle.length });
  }

  /**
   * Acquire a connection from the pool.
   * If no idle connections are available:
   * - If under max, creates a new one
   * - If at max, waits in FIFO queue until acquireTimeoutMs
   */
  async acquire(): Promise<T> {
    if (this.closed) throw new Error(`Pool "${this.name}" is closed`);

    // Try to get from idle pool (validate first)
    while (this.idle.length > 0) {
      const pooled = this.idle.pop()!;

      // Validate if we have a validator
      if (this.factory.validate) {
        try {
          const valid = await this.factory.validate(pooled.conn);
          if (!valid) {
            await this.destroyConnection(pooled);
            continue;
          }
        } catch {
          await this.destroyConnection(pooled);
          continue;
        }
      }

      this.active.add(pooled.conn);
      pooled.lastUsedAt = Date.now();
      return pooled.conn;
    }

    // No idle connections — can we grow?
    const totalSize = this.active.size + this.idle.length;
    if (totalSize < this.max) {
      const conn = await this.createConnection();
      this.active.add(conn);
      return conn;
    }

    // At max — wait in queue
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiting.findIndex((w) => w.resolve === resolve);
        if (idx !== -1) this.waiting.splice(idx, 1);
        reject(new Error(`Pool "${this.name}" acquire timeout (${this.acquireTimeoutMs}ms)`));
      }, this.acquireTimeoutMs);

      this.waiting.push({ resolve, reject, timer });
    });
  }

  /**
   * Release a connection back to the pool.
   */
  release(conn: T): void {
    if (!this.active.has(conn)) return;
    this.active.delete(conn);

    // If there are waiting requests, hand off directly
    if (this.waiting.length > 0) {
      const waiter = this.waiting.shift()!;
      clearTimeout(waiter.timer);
      this.active.add(conn);
      waiter.resolve(conn);
      return;
    }

    // Return to idle pool
    if (!this.closed) {
      this.idle.push({
        conn,
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
        lastValidatedAt: Date.now(),
      });
    } else {
      // Pool is closing — destroy instead of returning
      this.factory.destroy(conn).catch(() => {});
      this.totalDestroyed++;
    }
  }

  /**
   * Shutdown the pool — destroy all connections.
   */
  async shutdown(): Promise<void> {
    this.closed = true;

    if (this.evictionTimer) {
      clearInterval(this.evictionTimer);
      this.evictionTimer = null;
    }

    // Reject all waiting requests
    for (const waiter of this.waiting) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`Pool "${this.name}" is closing`));
    }
    this.waiting = [];

    // Destroy all idle connections
    for (const pooled of this.idle) {
      await this.destroyConnection(pooled);
    }
    this.idle = [];

    logger.info('Connection pool closed', {
      name: this.name,
      activeRemaining: this.active.size,
      totalCreated: this.totalCreated,
      totalDestroyed: this.totalDestroyed,
    });
  }

  /** Get pool statistics */
  getStats(): PoolStats {
    return {
      name: this.name,
      size: this.active.size + this.idle.length,
      idle: this.idle.length,
      active: this.active.size,
      waiting: this.waiting.length,
      totalCreated: this.totalCreated,
      totalDestroyed: this.totalDestroyed,
    };
  }

  /** Evict connections that have been idle too long */
  private evictIdle(): void {
    const now = Date.now();
    const before = this.idle.length;

    this.idle = this.idle.filter((pooled) => {
      const age = now - pooled.lastUsedAt;
      if (age > this.idleTimeoutMs && this.idle.length > this.min) {
        this.factory.destroy(pooled.conn).catch(() => {});
        this.totalDestroyed++;
        return false;
      }
      return true;
    });

    const evicted = before - this.idle.length;
    if (evicted > 0) {
      logger.debug('Pool idle eviction', { name: this.name, evicted, remaining: this.idle.length });
    }
  }

  /** Create a new connection via factory */
  private async createConnection(): Promise<T> {
    const conn = await this.factory.create();
    this.totalCreated++;
    return conn;
  }

  /** Destroy a pooled connection */
  private async destroyConnection(pooled: PooledConnection<T>): Promise<void> {
    try {
      await this.factory.destroy(pooled.conn);
    } catch {
      // Ignore destruction errors
    }
    this.totalDestroyed++;
  }

  /** Add a connection to the idle pool */
  private async addConnection(): Promise<void> {
    try {
      const conn = await this.createConnection();
      this.idle.push({
        conn,
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
        lastValidatedAt: Date.now(),
      });
    } catch (err: any) {
      logger.warn('Failed to create pool connection', { name: this.name, error: err.message });
    }
  }
}
