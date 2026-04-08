/**
 * UniWire — PostgreSQL Wire Protocol TCP Server (Production)
 * 
 * Implements both Simple Query Protocol and Extended Query Protocol (v3).
 * Accepts connections from any PG-compatible client (psql, JDBC, ORMs,
 * Python psycopg, Go pgx, Rust tokio-postgres, etc.)
 *
 * Extended Query Protocol flow:
 *   Parse → Bind → Describe → Execute → Sync
 *   (with Close for cleanup)
 *
 * Reference: https://www.postgresql.org/docs/current/protocol-flow.html
 */

import * as net from 'net';
import { EventEmitter } from 'events';
import {
  parseStartupMessage,
  parseQueryMessage,
  parseParseMessage,
  parseBindMessage,
  parseDescribeMessage,
  parseExecuteMessage,
  parseCloseMessage,
  buildAuthenticationOk,
  buildBackendKeyData,
  buildReadyForQuery,
  buildRowDescription,
  buildDataRow,
  buildCommandComplete,
  buildErrorResponse,
  buildEmptyQueryResponse,
  buildStartupParameters,
  buildParseComplete,
  buildBindComplete,
  buildCloseComplete,
  buildNoData,
  buildParameterDescription,
  buildPortalSuspended,
  StartupMessage,
} from './pg-messages';
import { ConnectionState, TransactionStatus, QueryResult, PgColumn, PgOid } from './pg-types';

/** Handler function type for incoming queries */
export type QueryHandler = (
  query: string,
  database: string,
  user: string
) => Promise<QueryResult>;

/** Connection metadata */
export interface ConnectionInfo {
  id: number;
  user: string;
  database: string;
  remoteAddress: string;
  connectedAt: Date;
  state: ConnectionState;
}

// ── Prepared Statements & Portals (per-connection) ─────────────────────────

interface PreparedStatement {
  name: string;
  query: string;
  parameterTypes: number[];
}

interface Portal {
  name: string;
  statementName: string;
  query: string;
  parameterValues: (string | null)[];
  resultFormatCodes: number[];
  result?: QueryResult;
  rowIndex?: number; // for cursor-style Execute with maxRows
}

interface PgConnectionContext {
  id: number;
  socket: net.Socket;
  state: ConnectionState;
  user: string;
  database: string;
  buffer: Buffer;
  startupReceived: boolean;
  /** Named + unnamed prepared statements */
  statements: Map<string, PreparedStatement>;
  /** Named + unnamed portals */
  portals: Map<string, Portal>;
}

export class PgWireServer extends EventEmitter {
  private server: net.Server;
  private connections: Map<number, PgConnectionContext> = new Map();
  private nextConnId = 1;
  private queryHandler: QueryHandler;

  constructor(private host: string, private port: number) {
    super();
    this.queryHandler = async () => ({
      columns: [],
      rows: [],
      rowCount: 0,
      command: 'SELECT',
    });
    this.server = net.createServer((socket) => this.handleConnection(socket));
  }

  /** Set the query handler that processes incoming SQL */
  setQueryHandler(handler: QueryHandler): void {
    this.queryHandler = handler;
  }

  /** Start listening for connections */
  async start(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.on('error', reject);
      this.server.listen(this.port, this.host, () => {
        this.emit('listening', { host: this.host, port: this.port });
        resolve();
      });
    });
  }

  /** Stop the server */
  async stop(): Promise<void> {
    for (const [, ctx] of this.connections) {
      ctx.socket.destroy();
    }
    this.connections.clear();
    return new Promise((resolve) => {
      this.server.close(() => resolve());
    });
  }

  /** Get active connection info */
  getConnections(): ConnectionInfo[] {
    return Array.from(this.connections.values()).map((ctx) => ({
      id: ctx.id,
      user: ctx.user,
      database: ctx.database,
      remoteAddress: ctx.socket.remoteAddress || 'unknown',
      connectedAt: new Date(),
      state: ctx.state,
    }));
  }

  private handleConnection(socket: net.Socket): void {
    const ctx: PgConnectionContext = {
      id: this.nextConnId++,
      socket,
      state: ConnectionState.STARTUP,
      user: '',
      database: '',
      buffer: Buffer.alloc(0),
      startupReceived: false,
      statements: new Map(),
      portals: new Map(),
    };

    this.connections.set(ctx.id, ctx);
    this.emit('connection', {
      id: ctx.id,
      address: socket.remoteAddress,
      port: socket.remotePort,
    });

    socket.on('data', (data: Buffer) => {
      ctx.buffer = Buffer.concat([ctx.buffer, data]);
      this.processBuffer(ctx);
    });

    socket.on('error', (err: Error) => {
      this.emit('connection_error', { id: ctx.id, error: err.message });
    });

    socket.on('close', () => {
      ctx.state = ConnectionState.CLOSED;
      ctx.statements.clear();
      ctx.portals.clear();
      this.connections.delete(ctx.id);
      this.emit('disconnect', { id: ctx.id });
    });
  }

  private processBuffer(ctx: PgConnectionContext): void {
    while (ctx.buffer.length > 0) {
      if (ctx.state === ConnectionState.STARTUP && !ctx.startupReceived) {
        // Startup message has no type byte
        if (ctx.buffer.length < 4) return; // need length
        const msgLen = ctx.buffer.readInt32BE(0);
        if (ctx.buffer.length < msgLen) return; // need full message

        const msgBody = ctx.buffer.subarray(4, msgLen);
        ctx.buffer = ctx.buffer.subarray(msgLen);

        // Check for SSL request (protocol version 80877103)
        const requestCode = msgBody.readInt32BE(0);
        if (requestCode === 80877103) {
          // SSL request — respond with 'N' (not supported)
          ctx.socket.write(Buffer.from('N'));
          continue;
        }

        // Check for cancel request
        if (requestCode === 80877102) {
          // Cancel request — ignore for now
          ctx.socket.destroy();
          return;
        }

        // Parse startup message
        const startup = parseStartupMessage(msgBody);
        this.handleStartup(ctx, startup);
        continue;
      }

      // Regular message: Byte1(type) + Int32(length) + payload
      if (ctx.buffer.length < 5) return;
      const msgType = ctx.buffer.readUInt8(0);
      const msgLen = ctx.buffer.readInt32BE(1);
      const totalLen = 1 + msgLen;

      if (ctx.buffer.length < totalLen) return;

      const payload = ctx.buffer.subarray(5, totalLen);
      ctx.buffer = ctx.buffer.subarray(totalLen);

      this.handleMessage(ctx, msgType, payload);
    }
  }

  private handleStartup(ctx: PgConnectionContext, startup: StartupMessage): void {
    ctx.startupReceived = true;
    ctx.user = startup.parameters['user'] || 'uniwire';
    ctx.database = startup.parameters['database'] || '';
    ctx.state = ConnectionState.AUTHENTICATION;

    this.emit('startup', {
      id: ctx.id,
      user: ctx.user,
      database: ctx.database,
      params: startup.parameters,
    });

    // Send auth OK (no password required)
    const buffers: Buffer[] = [
      buildAuthenticationOk(),
      ...buildStartupParameters(),
      buildBackendKeyData(process.pid, ctx.id),
      buildReadyForQuery(TransactionStatus.IDLE),
    ];

    // Override application_name if provided
    ctx.socket.write(Buffer.concat(buffers));
    ctx.state = ConnectionState.READY;
  }

  private handleMessage(ctx: PgConnectionContext, msgType: number, payload: Buffer): void {
    const typeChar = String.fromCharCode(msgType);

    switch (typeChar) {
      // ── Simple Query Protocol ──────────────────────────────────────────
      case 'Q': // Simple Query
        this.handleQuery(ctx, payload);
        break;

      // ── Extended Query Protocol ────────────────────────────────────────
      case 'P': // Parse
        this.handleParse(ctx, payload);
        break;

      case 'B': // Bind
        this.handleBind(ctx, payload);
        break;

      case 'D': // Describe
        this.handleDescribe(ctx, payload);
        break;

      case 'E': // Execute
        this.handleExecute(ctx, payload);
        break;

      case 'H': // Flush — send current output buffer
        // Nothing buffered on our side, this is a no-op
        break;

      case 'S': // Sync — end of extended query batch
        this.handleSync(ctx);
        break;

      case 'C': // Close (statement or portal)
        this.handleClose(ctx, payload);
        break;

      // ── Connection Lifecycle ───────────────────────────────────────────
      case 'X': // Terminate
        ctx.state = ConnectionState.CLOSED;
        ctx.socket.end();
        break;

      default:
        this.emit('unknown_message', { id: ctx.id, type: typeChar });
        break;
    }
  }

  // ═══════════════════════════════════════════════════════════════════════
  // Simple Query Protocol
  // ═══════════════════════════════════════════════════════════════════════

  private async handleQuery(ctx: PgConnectionContext, payload: Buffer): Promise<void> {
    const { query } = parseQueryMessage(payload);
    ctx.state = ConnectionState.QUERY;

    this.emit('query', { id: ctx.id, query, database: ctx.database, user: ctx.user });

    // Handle empty query
    if (!query.trim()) {
      ctx.socket.write(Buffer.concat([
        buildEmptyQueryResponse(),
        buildReadyForQuery(TransactionStatus.IDLE),
      ]));
      ctx.state = ConnectionState.READY;
      return;
    }

    try {
      const result = await this.queryHandler(query, ctx.database, ctx.user);

      const buffers: Buffer[] = [];

      if (result.columns.length > 0) {
        // SELECT-like query with results
        buffers.push(buildRowDescription(result.columns));
        for (const row of result.rows) {
          buffers.push(buildDataRow(row));
        }
      }

      // Build command tag
      const tag = this.buildCommandTag(result);

      buffers.push(buildCommandComplete(tag));
      buffers.push(buildReadyForQuery(TransactionStatus.IDLE));

      ctx.socket.write(Buffer.concat(buffers));
      
      this.emit('query_complete', {
        id: ctx.id,
        query,
        rowCount: result.rowCount,
        command: result.command,
      });
    } catch (err: any) {
      this.sendError(ctx, err.message || 'Internal error');
      this.emit('query_error', { id: ctx.id, query, error: err.message });
    }

    ctx.state = ConnectionState.READY;
  }

  // ═══════════════════════════════════════════════════════════════════════
  // Extended Query Protocol
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * Parse (P) — Prepare a named or unnamed statement.
   * Client sends: SQL text + parameter type hints.
   * Server responds: ParseComplete or ErrorResponse.
   */
  private handleParse(ctx: PgConnectionContext, payload: Buffer): void {
    try {
      const msg = parseParseMessage(payload);

      // Store the prepared statement
      const stmt: PreparedStatement = {
        name: msg.statementName,
        query: msg.query,
        parameterTypes: msg.parameterTypes,
      };

      // Close existing statement with same name (unnamed is replaced each time)
      ctx.statements.set(msg.statementName, stmt);

      ctx.socket.write(buildParseComplete());

      this.emit('parse', {
        id: ctx.id,
        statementName: msg.statementName || '(unnamed)',
        query: msg.query,
        numParams: msg.parameterTypes.length,
      });
    } catch (err: any) {
      this.sendErrorNoRFQ(ctx, err.message || 'Parse failed', 'ERROR', '42601');
    }
  }

  /**
   * Bind (B) — Bind parameter values to a prepared statement, creating a portal.
   * Client sends: portal name, statement name, parameter values.
   * Server responds: BindComplete or ErrorResponse.
   */
  private handleBind(ctx: PgConnectionContext, payload: Buffer): void {
    try {
      const msg = parseBindMessage(payload);

      // Look up the prepared statement
      const stmt = ctx.statements.get(msg.statementName);
      if (!stmt) {
        this.sendErrorNoRFQ(ctx,
          `Prepared statement "${msg.statementName || '(unnamed)'}" does not exist`,
          'ERROR', '26000');
        return;
      }

      // Convert binary parameter values to strings for our query handler
      const paramValues: (string | null)[] = msg.parameterValues.map((val, i) => {
        if (val === null) return null;
        const formatCode = msg.parameterFormatCodes.length === 0
          ? 0 // default = text
          : msg.parameterFormatCodes.length === 1
            ? msg.parameterFormatCodes[0] // single code applies to all
            : (msg.parameterFormatCodes[i] ?? 0); // per-parameter

        if (formatCode === 0) {
          // Text format
          return val.toString('utf-8');
        } else {
          // Binary format — decode based on type OID
          return this.decodeBinaryParam(val, stmt.parameterTypes[i] || 0);
        }
      });

      // Create the portal
      const portal: Portal = {
        name: msg.portalName,
        statementName: msg.statementName,
        query: stmt.query,
        parameterValues: paramValues,
        resultFormatCodes: msg.resultFormatCodes,
      };

      ctx.portals.set(msg.portalName, portal);
      ctx.socket.write(buildBindComplete());

      this.emit('bind', {
        id: ctx.id,
        portalName: msg.portalName || '(unnamed)',
        statementName: msg.statementName || '(unnamed)',
        numParams: paramValues.length,
      });
    } catch (err: any) {
      this.sendErrorNoRFQ(ctx, err.message || 'Bind failed', 'ERROR', '42000');
    }
  }

  /**
   * Describe (D) — Request description of a statement's parameters or a portal's columns.
   * For a Statement: responds with ParameterDescription + RowDescription (or NoData).
   * For a Portal: responds with RowDescription (or NoData).
   */
  private async handleDescribe(ctx: PgConnectionContext, payload: Buffer): Promise<void> {
    try {
      const msg = parseDescribeMessage(payload);

      if (msg.type === 'S') {
        // Describe statement → ParameterDescription + RowDescription
        const stmt = ctx.statements.get(msg.name);
        if (!stmt) {
          this.sendErrorNoRFQ(ctx,
            `Prepared statement "${msg.name || '(unnamed)'}" does not exist`,
            'ERROR', '26000');
          return;
        }

        // Send parameter description
        const paramOids = stmt.parameterTypes.length > 0
          ? stmt.parameterTypes
          : []; // No params = empty
        ctx.socket.write(buildParameterDescription(paramOids));

        // Try to determine column info by executing a describe-only query
        // For DML (INSERT/UPDATE/DELETE), respond with NoData
        const upperQuery = stmt.query.trim().toUpperCase();
        if (upperQuery.startsWith('SELECT') || upperQuery.startsWith('WITH') || upperQuery.startsWith('VALUES')) {
          // We need to run the query to get columns — execute with empty params
          try {
            const result = await this.queryHandler(stmt.query, ctx.database, ctx.user);
            if (result.columns.length > 0) {
              ctx.socket.write(buildRowDescription(result.columns));
            } else {
              ctx.socket.write(buildNoData());
            }
          } catch {
            // If query fails with params placeholder, send NoData
            ctx.socket.write(buildNoData());
          }
        } else {
          ctx.socket.write(buildNoData());
        }

      } else {
        // Describe portal → RowDescription
        const portal = ctx.portals.get(msg.name);
        if (!portal) {
          this.sendErrorNoRFQ(ctx,
            `Portal "${msg.name || '(unnamed)'}" does not exist`,
            'ERROR', '34000');
          return;
        }

        // If we already have a cached result, use its columns
        if (portal.result && portal.result.columns.length > 0) {
          ctx.socket.write(buildRowDescription(portal.result.columns));
        } else {
          ctx.socket.write(buildNoData());
        }
      }
    } catch (err: any) {
      this.sendErrorNoRFQ(ctx, err.message || 'Describe failed', 'ERROR', '42000');
    }
  }

  /**
   * Execute (E) — Execute a bound portal.
   * maxRows = 0 means "return all rows".
   * maxRows > 0 means cursor-mode (return N rows, then PortalSuspended).
   */
  private async handleExecute(ctx: PgConnectionContext, payload: Buffer): Promise<void> {
    try {
      const msg = parseExecuteMessage(payload);
      ctx.state = ConnectionState.QUERY;

      const portal = ctx.portals.get(msg.portalName);
      if (!portal) {
        this.sendErrorNoRFQ(ctx,
          `Portal "${msg.portalName || '(unnamed)'}" does not exist`,
          'ERROR', '34000');
        return;
      }

      // Substitute parameters into the query
      const execQuery = this.substituteParams(portal.query, portal.parameterValues);

      this.emit('query', { id: ctx.id, query: execQuery, database: ctx.database, user: ctx.user });

      // Execute if we haven't cached the result yet
      if (!portal.result) {
        portal.result = await this.queryHandler(execQuery, ctx.database, ctx.user);
        portal.rowIndex = 0;
      }

      const result = portal.result;
      const startRow = portal.rowIndex || 0;
      const buffers: Buffer[] = [];

      if (result.columns.length > 0 && startRow === 0) {
        // Only send RowDescription on first Execute of this portal
        // (In extended protocol, Describe typically handles this, but some clients
        // expect it here if they skipped Describe)
      }

      // Send data rows
      if (msg.maxRows === 0) {
        // Return all remaining rows
        for (let i = startRow; i < result.rows.length; i++) {
          buffers.push(buildDataRow(result.rows[i]));
        }
        portal.rowIndex = result.rows.length;

        // Command complete
        const tag = this.buildCommandTag(result);
        buffers.push(buildCommandComplete(tag));

        this.emit('query_complete', {
          id: ctx.id,
          query: execQuery,
          rowCount: result.rowCount,
          command: result.command,
        });
      } else {
        // Cursor mode — return up to maxRows
        const endRow = Math.min(startRow + msg.maxRows, result.rows.length);
        for (let i = startRow; i < endRow; i++) {
          buffers.push(buildDataRow(result.rows[i]));
        }
        portal.rowIndex = endRow;

        if (endRow >= result.rows.length) {
          // All rows sent — CommandComplete
          const tag = this.buildCommandTag(result);
          buffers.push(buildCommandComplete(tag));
        } else {
          // More rows available — PortalSuspended
          buffers.push(buildPortalSuspended());
        }
      }

      if (buffers.length > 0) {
        ctx.socket.write(Buffer.concat(buffers));
      }
    } catch (err: any) {
      this.sendErrorNoRFQ(ctx, err.message || 'Execute failed');
      this.emit('query_error', { id: ctx.id, query: '', error: err.message });
    }

    ctx.state = ConnectionState.READY;
  }

  /**
   * Sync (S) — End of an extended query batch.
   * Server responds with ReadyForQuery.
   */
  private handleSync(ctx: PgConnectionContext): void {
    ctx.socket.write(buildReadyForQuery(TransactionStatus.IDLE));
  }

  /**
   * Close (C) — Close a prepared statement or portal.
   * Server responds with CloseComplete.
   */
  private handleClose(ctx: PgConnectionContext, payload: Buffer): void {
    try {
      const msg = parseCloseMessage(payload);

      if (msg.type === 'S') {
        ctx.statements.delete(msg.name);
      } else {
        ctx.portals.delete(msg.name);
      }

      ctx.socket.write(buildCloseComplete());
    } catch (err: any) {
      this.sendErrorNoRFQ(ctx, err.message || 'Close failed');
    }
  }

  // ═══════════════════════════════════════════════════════════════════════
  // Helpers
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * Substitute $1, $2, ... parameter placeholders with actual values.
   * Uses proper quoting: strings get single-quoted, NULLs become NULL.
   */
  private substituteParams(query: string, params: (string | null)[]): string {
    if (params.length === 0) return query;

    return query.replace(/\$(\d+)/g, (_, indexStr) => {
      const index = parseInt(indexStr, 10) - 1; // $1 → index 0
      if (index < 0 || index >= params.length) return `$${indexStr}`;
      const val = params[index];
      if (val === null) return 'NULL';
      // Escape single quotes for SQL safety
      const escaped = val.replace(/'/g, "''");
      return `'${escaped}'`;
    });
  }

  /**
   * Decode a binary-format parameter value to a string.
   */
  private decodeBinaryParam(buf: Buffer, typeOid: number): string {
    switch (typeOid) {
      case PgOid.INT2:
        return String(buf.readInt16BE(0));
      case PgOid.INT4:
        return String(buf.readInt32BE(0));
      case PgOid.INT8:
        return String(buf.readBigInt64BE(0));
      case PgOid.FLOAT4:
        return String(buf.readFloatBE(0));
      case PgOid.FLOAT8:
        return String(buf.readDoubleBE(0));
      case PgOid.BOOL:
        return buf[0] !== 0 ? 'true' : 'false';
      default:
        // Text fallback for all other types
        return buf.toString('utf-8');
    }
  }

  /**
   * Build a PG-format command tag string from a query result.
   */
  private buildCommandTag(result: QueryResult): string {
    switch (result.command.toUpperCase()) {
      case 'SELECT':
        return `SELECT ${result.rowCount}`;
      case 'INSERT':
        return `INSERT 0 ${result.rowCount}`;
      case 'UPDATE':
        return `UPDATE ${result.rowCount}`;
      case 'DELETE':
        return `DELETE ${result.rowCount}`;
      default:
        return result.command;
    }
  }

  /** Send error with ReadyForQuery (simple query protocol) */
  private sendError(
    ctx: PgConnectionContext,
    message: string,
    severity = 'ERROR',
    code = '42000',
    detail?: string,
    hint?: string
  ): void {
    ctx.socket.write(Buffer.concat([
      buildErrorResponse(message, severity, code, detail, hint),
      buildReadyForQuery(TransactionStatus.IDLE),
    ]));
  }

  /** Send error WITHOUT ReadyForQuery (extended query protocol — Sync sends RFQ) */
  private sendErrorNoRFQ(
    ctx: PgConnectionContext,
    message: string,
    severity = 'ERROR',
    code = '42000',
    detail?: string,
    hint?: string
  ): void {
    ctx.socket.write(
      buildErrorResponse(message, severity, code, detail, hint),
    );
  }
}
