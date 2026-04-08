/**
 * UniWire — Prometheus Metrics (Production)
 *
 * In-process counters, gauges, and histograms for self-observability.
 * Same pattern as AgentFlow — render in Prometheus exposition format.
 */

// ── Counter ────────────────────────────────────────────────────────────────

class Counter {
  private value = 0;
  constructor(readonly name: string, readonly help: string) {}

  inc(amount = 1): void { this.value += amount; }
  get(): number { return this.value; }

  toPrometheus(): string {
    return `# HELP ${this.name} ${this.help}\n# TYPE ${this.name} counter\n${this.name} ${this.value}`;
  }
}

// ── Gauge ──────────────────────────────────────────────────────────────────

class Gauge {
  private value = 0;
  constructor(readonly name: string, readonly help: string) {}

  set(value: number): void { this.value = value; }
  inc(amount = 1): void { this.value += amount; }
  dec(amount = 1): void { this.value -= amount; }
  get(): number { return this.value; }

  toPrometheus(): string {
    return `# HELP ${this.name} ${this.help}\n# TYPE ${this.name} gauge\n${this.name} ${this.value}`;
  }
}

// ── Histogram ──────────────────────────────────────────────────────────────

class Histogram {
  private buckets: Map<number, number>;
  private sum = 0;
  private count = 0;
  constructor(readonly name: string, readonly help: string, bucketBounds: number[]) {
    this.buckets = new Map(bucketBounds.map((b) => [b, 0]));
  }

  observe(value: number): void {
    this.sum += value;
    this.count++;
    for (const [bound] of this.buckets) {
      if (value <= bound) {
        this.buckets.set(bound, (this.buckets.get(bound) || 0) + 1);
      }
    }
  }

  toPrometheus(): string {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`];
    let cumulative = 0;
    for (const [bound, count] of Array.from(this.buckets.entries()).sort((a, b) => a[0] - b[0])) {
      cumulative += count;
      lines.push(`${this.name}_bucket{le="${bound}"} ${cumulative}`);
    }
    lines.push(`${this.name}_bucket{le="+Inf"} ${this.count}`);
    lines.push(`${this.name}_sum ${this.sum}`);
    lines.push(`${this.name}_count ${this.count}`);
    return lines.join('\n');
  }
}

// ============================================================================
// Metrics Registry
// ============================================================================

export const metrics = {
  // ── Connections ──────────────────────────────────────────────────────────
  connectionsTotal: new Counter(
    'uniwire_connections_total',
    'Total number of client connections accepted',
  ),
  connectionsActive: new Gauge(
    'uniwire_connections_active',
    'Number of currently active client connections',
  ),

  // ── Queries ─────────────────────────────────────────────────────────────
  queriesTotal: new Counter(
    'uniwire_queries_total',
    'Total number of queries processed',
  ),
  queriesErrorTotal: new Counter(
    'uniwire_queries_error_total',
    'Total number of queries that returned errors',
  ),
  queryLatencyMs: new Histogram(
    'uniwire_query_latency_ms',
    'Query processing latency in milliseconds',
    [1, 5, 10, 25, 50, 100, 250, 500, 1000, 5000],
  ),

  // ── Backends ────────────────────────────────────────────────────────────
  backendsConnected: new Gauge(
    'uniwire_backends_connected',
    'Number of currently connected backend databases',
  ),
  backendQueryTotal: new Counter(
    'uniwire_backend_query_total',
    'Total number of queries sent to backend databases',
  ),
  backendErrorTotal: new Counter(
    'uniwire_backend_error_total',
    'Total number of backend query failures',
  ),
  backendLatencyMs: new Histogram(
    'uniwire_backend_latency_ms',
    'Backend query latency in milliseconds',
    [1, 5, 10, 25, 50, 100, 250, 500, 1000, 5000, 10000],
  ),

  // ── Protocol ────────────────────────────────────────────────────────────
  bytesReceived: new Counter(
    'uniwire_bytes_received_total',
    'Total bytes received from clients',
  ),
  bytesSent: new Counter(
    'uniwire_bytes_sent_total',
    'Total bytes sent to clients',
  ),
  sslRequestsTotal: new Counter(
    'uniwire_ssl_requests_total',
    'Total number of SSL negotiation requests (declined)',
  ),
  protocolErrorsTotal: new Counter(
    'uniwire_protocol_errors_total',
    'Total number of wire protocol parse errors',
  ),

  // ── SQL Parser ──────────────────────────────────────────────────────────
  parseSuccessTotal: new Counter(
    'uniwire_parse_success_total',
    'Total number of SQL statements successfully parsed',
  ),
  parseFailTotal: new Counter(
    'uniwire_parse_fail_total',
    'Total number of SQL parse failures (fallback used)',
  ),

  // ── Enterprise: Circuit Breaker ─────────────────────────────────────────
  circuitTripsTotal: new Counter(
    'uniwire_circuit_trips_total',
    'Total number of circuit breaker trips',
  ),
  circuitRejectsTotal: new Counter(
    'uniwire_circuit_rejects_total',
    'Total queries rejected by open circuit breakers',
  ),

  // ── Enterprise: Query Timeouts ──────────────────────────────────────────
  queryTimeoutsTotal: new Counter(
    'uniwire_query_timeouts_total',
    'Total number of queries that timed out',
  ),

  // ── Enterprise: RBAC ────────────────────────────────────────────────────
  rbacDeniedTotal: new Counter(
    'uniwire_rbac_denied_total',
    'Total number of queries denied by RBAC',
  ),

  // ── Enterprise: Authentication ──────────────────────────────────────────
  authSuccessTotal: new Counter(
    'uniwire_auth_success_total',
    'Total successful authentications',
  ),
  authFailTotal: new Counter(
    'uniwire_auth_fail_total',
    'Total failed authentication attempts',
  ),

  // ── Game Changer: Query Cache ───────────────────────────────────────────
  cacheHitsTotal: new Counter(
    'uniwire_cache_hits_total',
    'Total query cache hits',
  ),
  cacheMissesTotal: new Counter(
    'uniwire_cache_misses_total',
    'Total query cache misses',
  ),

  // ── Game Changer: Rate Limiter ──────────────────────────────────────────
  rateLimitedTotal: new Counter(
    'uniwire_rate_limited_total',
    'Total queries rejected by rate limiter',
  ),

  // ── Game Changer: Audit ─────────────────────────────────────────────────
  auditEntriesTotal: new Counter(
    'uniwire_audit_entries_total',
    'Total audit trail entries recorded',
  ),
};

/**
 * Render all metrics in Prometheus exposition format.
 */
export function renderMetrics(): string {
  const processMetrics = [
    '# HELP process_uptime_seconds Process uptime in seconds',
    '# TYPE process_uptime_seconds gauge',
    `process_uptime_seconds ${Math.round(process.uptime())}`,
    '',
    '# HELP process_heap_bytes Process heap memory usage in bytes',
    '# TYPE process_heap_bytes gauge',
    `process_heap_bytes ${process.memoryUsage().heapUsed}`,
    '',
    '# HELP process_rss_bytes Process RSS memory in bytes',
    '# TYPE process_rss_bytes gauge',
    `process_rss_bytes ${process.memoryUsage().rss}`,
  ];

  const allMetrics = Object.values(metrics).map((m) => m.toPrometheus());

  return [...processMetrics, '', ...allMetrics, ''].join('\n');
}
