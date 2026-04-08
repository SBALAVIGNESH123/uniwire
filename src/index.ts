/**
 * UniWire — Main Entry Point (Production)
 * 
 * Wires together the PG server, query router, backend adapters,
 * metrics, structured logging, and graceful shutdown.
 */

import { PgWireServer } from './protocol/pg-server';
import { QueryRouter } from './router/query-router';
import { UniWireConfig } from './config';
import { logger } from './logger';
import { metrics } from './metrics';
import { onShutdown, isDraining } from './shutdown';

export class UniWireProxy {
  private pgServer: PgWireServer;
  private router: QueryRouter;
  private config: UniWireConfig;
  private startedAt: number = 0;

  constructor(config: UniWireConfig) {
    this.config = config;
    this.pgServer = new PgWireServer(config.server.host, config.server.port);
    this.router = new QueryRouter(config);
  }

  /**
   * Start the proxy: connect backends, start PG server.
   * Returns initialization results for each backend.
   */
  async start(): Promise<{ backendResults: [string, boolean, string?][] }> {
    this.startedAt = Date.now();

    // Initialize backends
    const backendResults = await this.router.initialize();
    const connectedCount = backendResults.filter(([, ok]) => ok).length;
    metrics.backendsConnected.set(connectedCount);

    logger.info('Backends initialized', {
      total: backendResults.length,
      connected: connectedCount,
      failed: backendResults.length - connectedCount,
    });

    // Set query handler with metrics
    this.pgServer.setQueryHandler(async (query, database, user) => {
      const start = Date.now();
      metrics.queriesTotal.inc();
      metrics.backendQueryTotal.inc();

      try {
        const result = await this.router.executeQuery(query, database, user);
        metrics.queryLatencyMs.observe(Date.now() - start);
        metrics.backendLatencyMs.observe(Date.now() - start);
        return result;
      } catch (err) {
        metrics.queriesErrorTotal.inc();
        metrics.backendErrorTotal.inc();
        metrics.queryLatencyMs.observe(Date.now() - start);
        throw err;
      }
    });

    // Wire up events with structured logging
    this.pgServer.on('connection', (info: { id: number; address: string; port: number }) => {
      metrics.connectionsTotal.inc();
      metrics.connectionsActive.inc();
      logger.debug('Client connected', { connId: info.id, address: info.address });
    });

    this.pgServer.on('startup', (info: { id: number; user: string; database: string }) => {
      logger.info('Client authenticated', {
        connId: info.id,
        user: info.user,
        database: info.database,
      });
    });

    this.pgServer.on('query', (info: { id: number; query: string }) => {
      const truncated = info.query.length > 100
        ? info.query.substring(0, 100) + '...'
        : info.query;
      this.log('info', `[conn:${info.id}] ▶ ${truncated}`);
    });

    this.pgServer.on('query_complete', (info: { id: number; command: string; rowCount: number }) => {
      logger.debug('Query complete', {
        connId: info.id,
        command: info.command,
        rowCount: info.rowCount,
      });
    });

    this.pgServer.on('query_error', (info: { id: number; error: string }) => {
      logger.error('Query error', { connId: info.id, error: info.error });
    });

    this.pgServer.on('disconnect', (info: { id: number }) => {
      metrics.connectionsActive.dec();
      logger.debug('Client disconnected', { connId: info.id });
    });

    this.pgServer.on('connection_error', (info: { id: number; error: string }) => {
      metrics.protocolErrorsTotal.inc();
      logger.debug('Connection error', { connId: info.id, error: info.error });
    });

    // Register graceful shutdown
    onShutdown(async () => {
      logger.info('Shutting down UniWire proxy...');
      await this.stop();
    });

    // Start listening
    await this.pgServer.start();

    logger.info('UniWire proxy started', {
      host: this.config.server.host,
      port: this.config.server.port,
      backends: connectedCount,
    });

    return { backendResults };
  }

  /** Stop the proxy */
  async stop(): Promise<void> {
    await this.pgServer.stop();
    await this.router.shutdown();
    logger.info('UniWire proxy stopped');
  }

  /** Get server info */
  getInfo() {
    return {
      host: this.config.server.host,
      port: this.config.server.port,
      connections: this.pgServer.getConnections(),
      backends: this.router.getConnectedBackends(),
      uptime: this.startedAt > 0 ? Math.round((Date.now() - this.startedAt) / 1000) : 0,
      draining: isDraining(),
    };
  }

  /** Pretty log for CLI display */
  private log(level: string, message: string): void {
    const configLevel = this.config.logging?.level || 'info';
    const levels = ['debug', 'info', 'warn', 'error'];
    if (levels.indexOf(level) >= levels.indexOf(configLevel)) {
      const timestamp = new Date().toISOString().substr(11, 12);
      const prefix = level === 'error' ? '✗' : level === 'warn' ? '⚠' : '›';
      console.log(`  ${timestamp} ${prefix} ${message}`);
    }
  }
}
