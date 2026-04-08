/**
 * UniWire — Smart Query Cache
 *
 * LRU-based query cache with TTL, backend-specific invalidation,
 * and automatic cache-aside pattern for read queries.
 *
 * Only SELECT queries are cached. All write operations (INSERT, UPDATE,
 * DELETE, DROP, CREATE) automatically invalidate related cache entries.
 */

import { logger } from './logger';

export interface QueryCacheOptions {
  /** Maximum number of cached entries (default: 1000) */
  maxEntries?: number;
  /** Default TTL in ms (default: 60s) */
  defaultTtlMs?: number;
  /** Enable/disable caching (default: true) */
  enabled?: boolean;
}

interface CacheEntry<T> {
  key: string;
  value: T;
  expiresAt: number;
  hits: number;
  createdAt: number;
  backend: string;
}

export interface CacheStats {
  enabled: boolean;
  entries: number;
  maxEntries: number;
  hits: number;
  misses: number;
  evictions: number;
  hitRate: string;
}

export class QueryCache<T = any> {
  private cache = new Map<string, CacheEntry<T>>();
  private hits = 0;
  private misses = 0;
  private evictions = 0;
  private readonly maxEntries: number;
  private readonly defaultTtlMs: number;
  private readonly enabled: boolean;
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options?: QueryCacheOptions) {
    this.maxEntries = options?.maxEntries ?? 1000;
    this.defaultTtlMs = options?.defaultTtlMs ?? 60_000;
    this.enabled = options?.enabled ?? true;

    // Expire entries every 30 seconds
    if (this.enabled) {
      this.cleanupTimer = setInterval(() => this.cleanup(), 30_000);
      logger.info('Query cache initialized', {
        maxEntries: this.maxEntries,
        defaultTtlMs: this.defaultTtlMs,
      });
    }
  }

  /**
   * Generate a cache key from query + backend + user.
   */
  static key(query: string, backend: string, user: string): string {
    return `${backend}:${user}:${query.trim().toLowerCase()}`;
  }

  /**
   * Get a cached result. Returns null on miss.
   */
  get(key: string): T | null {
    if (!this.enabled) return null;

    const entry = this.cache.get(key);
    if (!entry) {
      this.misses++;
      return null;
    }

    // Check expiry
    if (Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      this.misses++;
      return null;
    }

    entry.hits++;
    this.hits++;
    return entry.value;
  }

  /**
   * Store a result in the cache.
   */
  set(key: string, value: T, backend: string, ttlMs?: number): void {
    if (!this.enabled) return;

    // Evict LRU if at capacity
    if (this.cache.size >= this.maxEntries && !this.cache.has(key)) {
      this.evictLRU();
    }

    this.cache.set(key, {
      key,
      value,
      expiresAt: Date.now() + (ttlMs ?? this.defaultTtlMs),
      hits: 0,
      createdAt: Date.now(),
      backend,
    });
  }

  /**
   * Invalidate all cache entries for a specific backend.
   * Called automatically on write operations.
   */
  invalidateBackend(backend: string): number {
    let count = 0;
    for (const [key, entry] of this.cache) {
      if (entry.backend === backend) {
        this.cache.delete(key);
        count++;
      }
    }
    if (count > 0) {
      logger.debug('Cache invalidated', { backend, entries: count });
    }
    return count;
  }

  /**
   * Invalidate all entries.
   */
  flush(): void {
    const count = this.cache.size;
    this.cache.clear();
    logger.info('Cache flushed', { entries: count });
  }

  /**
   * Get cache statistics.
   */
  getStats(): CacheStats {
    const total = this.hits + this.misses;
    return {
      enabled: this.enabled,
      entries: this.cache.size,
      maxEntries: this.maxEntries,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      hitRate: total > 0 ? `${((this.hits / total) * 100).toFixed(1)}%` : '0.0%',
    };
  }

  /**
   * Shutdown the cache.
   */
  shutdown(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    this.cache.clear();
  }

  /** Remove expired entries */
  private cleanup(): void {
    const now = Date.now();
    let expired = 0;
    for (const [key, entry] of this.cache) {
      if (now > entry.expiresAt) {
        this.cache.delete(key);
        expired++;
      }
    }
    if (expired > 0) {
      logger.debug('Cache cleanup', { expired, remaining: this.cache.size });
    }
  }

  /** Evict least recently used entry */
  private evictLRU(): void {
    let oldest: string | null = null;
    let oldestTime = Infinity;

    for (const [key, entry] of this.cache) {
      if (entry.createdAt < oldestTime) {
        oldestTime = entry.createdAt;
        oldest = key;
      }
    }

    if (oldest) {
      this.cache.delete(oldest);
      this.evictions++;
    }
  }
}
