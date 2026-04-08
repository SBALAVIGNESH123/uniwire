/**
 * UniWire — Rate Limiter
 *
 * Token bucket rate limiter for per-user and per-backend
 * query throttling. Prevents abuse and protects backends
 * from being overwhelmed.
 *
 * Algorithm: Token Bucket
 *   - Tokens are added at a fixed rate (refillRate per second)
 *   - Each query consumes one token
 *   - If no tokens remain, the query is rejected with 429
 *   - Bucket size caps the burst capacity
 */

import { logger } from './logger';

export interface RateLimitConfig {
  /** Enable/disable rate limiting (default: false) */
  enabled?: boolean;
  /** Maximum tokens per bucket (burst capacity, default: 100) */
  maxTokens?: number;
  /** Tokens added per second (default: 20) */
  refillRate?: number;
}

interface Bucket {
  tokens: number;
  lastRefill: number;
}

export interface RateLimitStats {
  enabled: boolean;
  buckets: number;
  totalAllowed: number;
  totalRejected: number;
}

export class RateLimiter {
  private buckets = new Map<string, Bucket>();
  private readonly enabled: boolean;
  private readonly maxTokens: number;
  private readonly refillRate: number;
  private totalAllowed = 0;
  private totalRejected = 0;

  constructor(config?: RateLimitConfig) {
    this.enabled = config?.enabled ?? false;
    this.maxTokens = config?.maxTokens ?? 100;
    this.refillRate = config?.refillRate ?? 20;

    if (this.enabled) {
      logger.info('Rate limiter initialized', {
        maxTokens: this.maxTokens,
        refillRate: this.refillRate,
      });
    }
  }

  /**
   * Check if a request is allowed under the rate limit.
   * @param key - Rate limit key (e.g., "user:analyst" or "backend:my_mongo")
   * @returns true if allowed, false if rate limited
   */
  allow(key: string): boolean {
    if (!this.enabled) {
      this.totalAllowed++;
      return true;
    }

    const bucket = this.getBucket(key);
    this.refill(bucket);

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      this.totalAllowed++;
      return true;
    }

    this.totalRejected++;
    logger.warn('Rate limit exceeded', { key, tokens: bucket.tokens });
    return false;
  }

  /**
   * Get remaining tokens for a key.
   */
  remaining(key: string): number {
    if (!this.enabled) return this.maxTokens;
    const bucket = this.getBucket(key);
    this.refill(bucket);
    return Math.floor(bucket.tokens);
  }

  /** Get rate limiter stats */
  getStats(): RateLimitStats {
    return {
      enabled: this.enabled,
      buckets: this.buckets.size,
      totalAllowed: this.totalAllowed,
      totalRejected: this.totalRejected,
    };
  }

  /** Reset all buckets */
  reset(): void {
    this.buckets.clear();
    this.totalAllowed = 0;
    this.totalRejected = 0;
  }

  private getBucket(key: string): Bucket {
    let bucket = this.buckets.get(key);
    if (!bucket) {
      bucket = { tokens: this.maxTokens, lastRefill: Date.now() };
      this.buckets.set(key, bucket);
    }
    return bucket;
  }

  private refill(bucket: Bucket): void {
    const now = Date.now();
    const elapsed = (now - bucket.lastRefill) / 1000;
    const tokensToAdd = elapsed * this.refillRate;

    bucket.tokens = Math.min(this.maxTokens, bucket.tokens + tokensToAdd);
    bucket.lastRefill = now;
  }
}
