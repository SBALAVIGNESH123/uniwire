/**
 * UniWire — Audit Trail
 *
 * Immutable audit log for compliance and forensics.
 * Records every query with user, backend, operation, latency,
 * and outcome (success/denied/error/timeout).
 *
 * The audit trail is stored in-memory with configurable max
 * entries and can be queried via the HTTP control plane.
 */

import { logger } from './logger';

export type AuditOutcome = 'success' | 'denied' | 'error' | 'timeout' | 'rate_limited' | 'circuit_open';

export interface AuditEntry {
  id: number;
  timestamp: string;
  user: string;
  database: string;
  backend: string;
  operation: string;
  query: string;
  outcome: AuditOutcome;
  latencyMs: number;
  error?: string;
}

export interface AuditStats {
  totalEntries: number;
  byOutcome: Record<AuditOutcome, number>;
  avgLatencyMs: number;
}

export class AuditTrail {
  private entries: AuditEntry[] = [];
  private counter = 0;
  private readonly maxEntries: number;
  private outcomeCounts: Record<AuditOutcome, number> = {
    success: 0,
    denied: 0,
    error: 0,
    timeout: 0,
    rate_limited: 0,
    circuit_open: 0,
  };
  private totalLatency = 0;

  constructor(maxEntries = 10_000) {
    this.maxEntries = maxEntries;
  }

  /**
   * Record a query execution in the audit trail.
   */
  record(entry: Omit<AuditEntry, 'id' | 'timestamp'>): void {
    const auditEntry: AuditEntry = {
      ...entry,
      id: ++this.counter,
      timestamp: new Date().toISOString(),
    };

    // Truncate query for storage
    if (auditEntry.query.length > 500) {
      auditEntry.query = auditEntry.query.substring(0, 497) + '...';
    }

    this.entries.push(auditEntry);
    this.outcomeCounts[entry.outcome]++;
    this.totalLatency += entry.latencyMs;

    // Evict oldest if over capacity
    if (this.entries.length > this.maxEntries) {
      this.entries.shift();
    }

    // Log denied/error entries at warn level for monitoring
    if (entry.outcome !== 'success') {
      logger.warn('Audit trail', {
        id: auditEntry.id,
        user: entry.user,
        operation: entry.operation,
        backend: entry.backend,
        outcome: entry.outcome,
        error: entry.error,
      });
    }
  }

  /**
   * Get recent audit entries.
   * @param limit Maximum entries to return (default: 50)
   * @param filter Optional outcome filter
   */
  getRecent(limit = 50, filter?: AuditOutcome): AuditEntry[] {
    let entries = this.entries;
    if (filter) {
      entries = entries.filter((e) => e.outcome === filter);
    }
    return entries.slice(-limit).reverse();
  }

  /**
   * Get entries for a specific user.
   */
  getByUser(user: string, limit = 50): AuditEntry[] {
    return this.entries
      .filter((e) => e.user === user)
      .slice(-limit)
      .reverse();
  }

  /**
   * Get audit statistics.
   */
  getStats(): AuditStats {
    const total = this.counter;
    return {
      totalEntries: total,
      byOutcome: { ...this.outcomeCounts },
      avgLatencyMs: total > 0 ? Math.round(this.totalLatency / total) : 0,
    };
  }

  /**
   * Clear the audit trail (admin action).
   */
  clear(): void {
    const count = this.entries.length;
    this.entries = [];
    logger.warn('Audit trail cleared', { entries: count });
  }
}
