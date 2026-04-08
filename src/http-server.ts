/**
 * UniWire — HTTP Control Plane
 *
 * Exposes health, metrics, and admin endpoints over HTTP
 * alongside the PG TCP wire protocol server.
 *
 * Endpoints:
 *   GET  /healthz      — Liveness probe (200 if process alive)
 *   GET  /readyz       — Readiness probe (200 if ≥1 backend connected)
 *   GET  /metrics      — Prometheus exposition format
 *   GET  /backends     — JSON status of all backends + circuit breakers
 *   GET  /connections  — Active PG wire connections
 *   POST /drain        — Initiate graceful shutdown
 */

import * as http from 'http';
import { renderMetrics } from './metrics';
import { isDraining, initiateShutdown } from './shutdown';
import { logger } from './logger';
import { renderDashboardHTML } from './dashboard';
import { AuditTrail } from './audit';
import { QueryCache } from './query-cache';
import { RateLimiter } from './rate-limiter';

export interface ControlPlaneOptions {
  host: string;
  port: number;
  /** Callback to get backend status */
  getBackends: () => BackendStatus[];
  /** Callback to get active connections */
  getConnections: () => ConnectionStatus[];
  /** Audit trail instance */
  audit?: AuditTrail;
  /** Query cache instance */
  cache?: QueryCache;
  /** Rate limiter instance */
  rateLimiter?: RateLimiter;
}

export interface BackendStatus {
  name: string;
  type: string;
  connected: boolean;
  circuitState?: string;
  circuitTrips?: number;
}

export interface ConnectionStatus {
  id: number;
  user: string;
  database: string;
  remoteAddress: string;
  state: string;
}

export class HttpControlPlane {
  private server: http.Server;
  private options: ControlPlaneOptions;
  private startTime = Date.now();

  constructor(options: ControlPlaneOptions) {
    this.options = options;
    this.server = http.createServer((req, res) => this.handleRequest(req, res));
  }

  async start(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.on('error', reject);
      this.server.listen(this.options.port, this.options.host, () => {
        logger.info('HTTP control plane started', {
          host: this.options.host,
          port: this.options.port,
          endpoints: ['/', '/healthz', '/readyz', '/metrics', '/backends', '/connections', '/audit', '/cache'],
        });
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    return new Promise((resolve) => {
      this.server.close(() => resolve());
    });
  }

  private handleRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = req.url || '/';
    const method = req.method || 'GET';

    // CORS headers for dashboard integration
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');

    if (method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      switch (url) {
        case '/':
        case '/dashboard':
          this.handleDashboard(res);
          break;

        case '/healthz':
          this.handleHealthz(res);
          break;

        case '/readyz':
          this.handleReadyz(res);
          break;

        case '/metrics':
          this.handleMetrics(res);
          break;

        case '/backends':
          this.handleBackends(res);
          break;

        case '/connections':
          this.handleConnections(res);
          break;

        case '/audit':
          this.handleAudit(res);
          break;

        case '/cache':
          this.handleCache(res);
          break;

        case '/rate':
          this.handleRate(res);
          break;

        case '/drain':
          if (method === 'POST') {
            this.handleDrain(res);
          } else {
            this.json(res, 405, { error: 'Method not allowed. Use POST.' });
          }
          break;

        default:
          this.json(res, 404, {
            error: 'Not found',
            endpoints: ['/', '/healthz', '/readyz', '/metrics', '/backends', '/connections', '/audit', '/cache', '/rate', '/drain'],
          });
      }
    } catch (err: any) {
      logger.error('HTTP control plane error', { url, error: err.message });
      this.json(res, 500, { error: 'Internal server error' });
    }
  }

  /**
   * GET /healthz — Liveness probe
   * Returns 200 if the process is alive. Always succeeds unless the process is dead.
   */
  private handleHealthz(res: http.ServerResponse): void {
    const uptime = Math.floor((Date.now() - this.startTime) / 1000);
    this.json(res, 200, {
      status: 'ok',
      uptime_seconds: uptime,
      draining: isDraining(),
    });
  }

  /**
   * GET /readyz — Readiness probe
   * Returns 200 if at least one backend is connected and not draining.
   * Returns 503 if draining or no backends are connected.
   */
  private handleReadyz(res: http.ServerResponse): void {
    if (isDraining()) {
      this.json(res, 503, { status: 'draining', ready: false });
      return;
    }

    const backends = this.options.getBackends();
    const connectedCount = backends.filter((b) => b.connected).length;

    if (connectedCount === 0) {
      this.json(res, 503, {
        status: 'no backends connected',
        ready: false,
        backends: backends.length,
        connected: 0,
      });
      return;
    }

    this.json(res, 200, {
      status: 'ok',
      ready: true,
      backends: backends.length,
      connected: connectedCount,
    });
  }

  /**
   * GET /metrics — Prometheus exposition format
   */
  private handleMetrics(res: http.ServerResponse): void {
    res.writeHead(200, {
      'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
    });
    res.end(renderMetrics());
  }

  /**
   * GET /backends — JSON status of all backends
   */
  private handleBackends(res: http.ServerResponse): void {
    const backends = this.options.getBackends();
    this.json(res, 200, {
      total: backends.length,
      connected: backends.filter((b) => b.connected).length,
      backends,
    });
  }

  /**
   * GET /connections — Active PG wire connections
   */
  private handleConnections(res: http.ServerResponse): void {
    const connections = this.options.getConnections();
    this.json(res, 200, {
      active: connections.length,
      connections,
    });
  }

  /**
   * POST /drain — Initiate graceful shutdown
   */
  private handleDrain(res: http.ServerResponse): void {
    if (isDraining()) {
      this.json(res, 200, { status: 'already draining' });
      return;
    }

    logger.warn('Graceful shutdown initiated via HTTP /drain');
    initiateShutdown();
    this.json(res, 200, { status: 'draining', message: 'Graceful shutdown initiated' });
  }

  /**
   * GET / — Real-time web dashboard
   */
  private handleDashboard(res: http.ServerResponse): void {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(renderDashboardHTML());
  }

  /**
   * GET /audit — Query audit trail
   */
  private handleAudit(res: http.ServerResponse): void {
    if (!this.options.audit) {
      this.json(res, 200, { entries: [], total: 0, stats: null });
      return;
    }
    const entries = this.options.audit.getRecent(50);
    const stats = this.options.audit.getStats();
    this.json(res, 200, { entries, total: stats.totalEntries, stats });
  }

  /**
   * GET /cache — Query cache stats
   */
  private handleCache(res: http.ServerResponse): void {
    if (!this.options.cache) {
      this.json(res, 200, { enabled: false });
      return;
    }
    this.json(res, 200, this.options.cache.getStats());
  }

  /**
   * GET /rate — Rate limiter stats
   */
  private handleRate(res: http.ServerResponse): void {
    if (!this.options.rateLimiter) {
      this.json(res, 200, { enabled: false });
      return;
    }
    this.json(res, 200, this.options.rateLimiter.getStats());
  }

  /** Send a JSON response */
  private json(res: http.ServerResponse, statusCode: number, body: any): void {
    res.writeHead(statusCode, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body, null, 2));
  }
}
