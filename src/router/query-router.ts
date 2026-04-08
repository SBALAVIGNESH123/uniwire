/**
 * UniWire — Query Router
 * 
 * Routes incoming queries to the correct backend adapter based on
 * the database name from the PG connection and config mapping.
 */

import { BaseAdapter } from '../backends/base-adapter';
import { SqliteAdapter } from '../backends/sqlite-adapter';
import { MongodbAdapter } from '../backends/mongodb-adapter';
import { RedisAdapter } from '../backends/redis-adapter';
import { MysqlAdapter } from '../backends/mysql-adapter';
import { PostgresqlAdapter } from '../backends/postgresql-adapter';
import { UniWireConfig, BackendConfig } from '../config';
import { parseSQL } from '../parser/sql-parser';
import { QueryResult, createColumn } from '../protocol/pg-types';
import { CircuitBreaker, CircuitOpenError, CircuitState } from '../circuit-breaker';
import { withTimeout, DEFAULT_QUERY_TIMEOUT_MS, QueryTimeoutError } from '../timeout';
import { RBACEngine, AccessControlConfig } from '../rbac';
import { metrics } from '../metrics';
import { logger } from '../logger';

export class QueryRouter {
  private adapters: Map<string, BaseAdapter> = new Map();
  private circuits: Map<string, CircuitBreaker> = new Map();
  private rbac: RBACEngine;
  private defaultBackend: string;

  constructor(private config: UniWireConfig) {
    this.defaultBackend = config.default_backend;
    this.rbac = new RBACEngine((config as any).access_control as AccessControlConfig | undefined);
  }

  /**
   * Initialize all configured backend adapters.
   * Returns list of [name, success, error] for each backend.
   */
  async initialize(): Promise<[string, boolean, string?][]> {
    const results: [string, boolean, string?][] = [];

    for (const [name, backendConfig] of Object.entries(this.config.backends)) {
      try {
        const adapter = this.createAdapter(name, backendConfig);
        await adapter.connect();
        this.adapters.set(name, adapter);

        // Create circuit breaker for each backend
        this.circuits.set(name, new CircuitBreaker({
          name: `cb_${name}`,
          failureThreshold: 5,
          resetTimeoutMs: 30_000,
          halfOpenMaxAttempts: 3,
        }));

        results.push([name, true]);
      } catch (err: any) {
        results.push([name, false, err.message]);
      }
    }

    return results;
  }

  /**
   * Shutdown all backends gracefully.
   */
  async shutdown(): Promise<void> {
    for (const [, adapter] of this.adapters) {
      try {
        await adapter.disconnect();
      } catch {
        // Ignore shutdown errors
      }
    }
    this.adapters.clear();
  }

  /**
   * Route and execute a query.
   * @param query Raw SQL string from the client
   * @param database Database name from the PG connection
   * @param user User from the PG connection
   */
  async executeQuery(query: string, database: string, user: string): Promise<QueryResult> {
    // Determine which backend to use
    const backendName = this.resolveBackend(database);
    const adapter = this.adapters.get(backendName);

    if (!adapter) {
      throw new Error(
        `Backend '${backendName}' not found or not connected. Available: ${Array.from(this.adapters.keys()).join(', ')}`
      );
    }

    // Parse the SQL
    const parsed = parseSQL(query);

    // Handle special UniWire commands
    if (parsed.isMetaCommand && parsed.metaCommand === 'list_databases') {
      return this.listBackends();
    }

    if (parsed.isMetaCommand && parsed.metaCommand === 'unknown') {
      throw new Error(`Unsupported command: ${query}`);
    }

    // ── RBAC Check ─────────────────────────────────────────────
    const operation = parsed.type?.toUpperCase() || 'SELECT';
    const accessCheck = this.rbac.check(user, operation, backendName);
    if (!accessCheck.allowed) {
      throw new Error(accessCheck.reason || 'Access denied');
    }

    // ── Circuit Breaker + Timeout ──────────────────────────────
    const circuit = this.circuits.get(backendName);
    const timeoutMs = (this.config.backends[backendName] as any)?.query_timeout_ms ?? DEFAULT_QUERY_TIMEOUT_MS;

    const executeWithProtection = async (): Promise<QueryResult> => {
      return withTimeout(
        parsed.isMetaCommand ? adapter.handleMetaCommand(parsed) : adapter.execute(parsed),
        timeoutMs
      );
    };

    try {
      if (circuit) {
        return await circuit.execute(executeWithProtection);
      }
      return await executeWithProtection();
    } catch (err) {
      if (err instanceof CircuitOpenError) {
        metrics.backendErrorTotal.inc();
        throw new Error(`Backend "${backendName}" is temporarily unavailable (circuit breaker open)`);
      }
      if (err instanceof QueryTimeoutError) {
        metrics.queriesErrorTotal.inc();
        throw new Error(`Query timed out after ${(err as QueryTimeoutError).timeoutMs}ms`);
      }
      throw err;
    }
  }

  /**
   * Resolve which backend to use for a given database name.
   */
  private resolveBackend(database: string): string {
    // Direct match
    if (database && this.adapters.has(database)) {
      return database;
    }

    // Check if any backend has a matching database config
    for (const [name, config] of Object.entries(this.config.backends)) {
      if (config.database === database) {
        return name;
      }
    }

    // Fall back to default
    return this.defaultBackend;
  }

  /**
   * List all configured backends (for \l command).
   */
  private listBackends(): QueryResult {
    const rows: (string | null)[][] = [];
    for (const [name, config] of Object.entries(this.config.backends)) {
      const adapter = this.adapters.get(name);
      const status = adapter?.isConnected() ? 'connected' : 'disconnected';
      rows.push([name, config.type, status, 'uniwire']);
    }

    return {
      columns: [
        createColumn('name', '', 0),
        createColumn('type', '', 1),
        createColumn('status', '', 2),
        createColumn('owner', '', 3),
      ],
      rows,
      rowCount: rows.length,
      command: 'SELECT',
    };
  }

  /**
   * Create an adapter instance based on backend type.
   */
  private createAdapter(name: string, config: BackendConfig): BaseAdapter {
    switch (config.type) {
      case 'sqlite':
        return new SqliteAdapter(name, config);
      case 'mongodb':
        return new MongodbAdapter(name, config);
      case 'redis':
        return new RedisAdapter(name, config);
      case 'mysql':
        return new MysqlAdapter(name, config);
      case 'postgresql':
        return new PostgresqlAdapter(name, config);
      default:
        throw new Error(`Unknown backend type: ${config.type}`);
    }
  }

  /** Get list of connected backend names */
  getConnectedBackends(): string[] {
    return Array.from(this.adapters.entries())
      .filter(([, a]) => a.isConnected())
      .map(([name]) => name);
  }

  /** Get backend statuses for HTTP control plane */
  getBackendStatuses(): { name: string; type: string; connected: boolean; circuitState?: string; circuitTrips?: number }[] {
    return Object.entries(this.config.backends).map(([name, config]) => {
      const adapter = this.adapters.get(name);
      const circuit = this.circuits.get(name);
      const stats = circuit?.getStats();
      return {
        name,
        type: config.type,
        connected: adapter?.isConnected() ?? false,
        circuitState: stats?.state,
        circuitTrips: stats?.totalTrips,
      };
    });
  }

  /** Get RBAC engine instance */
  getRBAC(): RBACEngine {
    return this.rbac;
  }
}
