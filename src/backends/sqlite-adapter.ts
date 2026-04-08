/**
 * UniWire — SQLite Backend Adapter
 * 
 * Zero-config local database. Perfect for demos and testing.
 * Uses sql.js (Emscripten-compiled SQLite) — no native dependencies.
 */

import * as path from 'path';
import * as fs from 'fs';
import { BaseAdapter, ColumnInfo } from './base-adapter';
import { BackendConfig } from '../config';
import { ParsedQuery } from '../parser/sql-parser';
import { QueryResult, createColumn, serializePgValue } from '../protocol/pg-types';

let initSqlJs: any;

export class SqliteAdapter extends BaseAdapter {
  readonly name: string;
  readonly type = 'sqlite';
  private db: any = null;
  private dbPath: string;

  constructor(name: string, config: BackendConfig) {
    super(config);
    this.name = name;
    this.dbPath = path.resolve(config.path || './data/demo.db');
  }

  async connect(): Promise<void> {
    if (!initSqlJs) {
      const sqljs = require('sql.js');
      initSqlJs = sqljs.default || sqljs;
    }

    const dir = path.dirname(this.dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }

    const SQL = await initSqlJs();

    // Load existing DB or create new
    if (fs.existsSync(this.dbPath)) {
      const fileBuffer = fs.readFileSync(this.dbPath);
      this.db = new SQL.Database(fileBuffer);
    } else {
      this.db = new SQL.Database();
    }

    this.connected = true;
  }

  async disconnect(): Promise<void> {
    if (this.db) {
      // Save to disk before closing
      this.saveToFile();
      this.db.close();
      this.db = null;
    }
    this.connected = false;
  }

  private saveToFile(): void {
    if (!this.db) return;
    try {
      const data = this.db.export();
      const buffer = Buffer.from(data);
      fs.writeFileSync(this.dbPath, buffer);
    } catch {
      // Ignore save errors
    }
  }

  async execute(parsed: ParsedQuery): Promise<QueryResult> {
    if (parsed.isMetaCommand) {
      return this.handleMetaCommand(parsed);
    }

    // Handle SET/DISCARD (no-op for SQLite)
    if (parsed.type === 'set') {
      return { columns: [], rows: [], rowCount: 0, command: 'SET' };
    }

    // Handle SHOW
    if (parsed.type === 'show') {
      return this.handleShow(parsed.raw);
    }

    const sql = parsed.raw.replace(/;\s*$/, '');

    try {
      if (parsed.type === 'select' || parsed.type === 'unknown') {
        // Try as a query that returns rows
        try {
          const stmt = this.db.prepare(sql);
          const columnNames: string[] = stmt.getColumnNames();
          const rows: (string | null)[][] = [];

          while (stmt.step()) {
            const rowData = stmt.get();
            rows.push(rowData.map((v: any) => serializePgValue(v)));
          }
          stmt.free();

          const columns = columnNames.map((name: string, i: number) =>
            createColumn(name, undefined, i)
          );

          return {
            columns,
            rows,
            rowCount: rows.length,
            command: 'SELECT',
          };
        } catch (e: any) {
          // Not a SELECT — try as a statement
          if (parsed.type === 'unknown') {
            this.db.run(sql);
            const changes = this.db.getRowsModified();
            this.saveToFile();
            return {
              columns: [],
              rows: [],
              rowCount: changes,
              command: detectCommand(sql),
            };
          }
          throw e;
        }
      }

      // Non-SELECT statements (INSERT, UPDATE, DELETE, CREATE, DROP, etc.)
      this.db.run(sql);
      const changes = this.db.getRowsModified();
      this.saveToFile();

      return {
        columns: [],
        rows: [],
        rowCount: changes,
        command: detectCommand(sql),
      };
    } catch (err: any) {
      throw new Error(`SQLite error: ${err.message}`);
    }
  }

  async getTables(): Promise<string[]> {
    const stmt = this.db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    );
    const tables: string[] = [];
    while (stmt.step()) {
      tables.push(stmt.get()[0] as string);
    }
    stmt.free();
    return tables;
  }

  async getColumns(table: string): Promise<ColumnInfo[]> {
    const stmt = this.db.prepare(`PRAGMA table_info("${table}")`);
    const cols: ColumnInfo[] = [];
    while (stmt.step()) {
      const row = stmt.get();
      cols.push({
        name: row[1] as string,
        type: (row[2] as string) || 'TEXT',
        nullable: row[3] === 0,
      });
    }
    stmt.free();
    return cols;
  }

  private handleShow(sql: string): QueryResult {
    const lower = sql.toLowerCase().replace(/;\s*$/, '');

    if (lower.includes('search_path') || lower.includes('all')) {
      return {
        columns: [createColumn('name', '', 0), createColumn('setting', '', 1)],
        rows: [['search_path', 'public']],
        rowCount: 1,
        command: 'SELECT',
      };
    }

    if (lower.includes('server_version')) {
      return {
        columns: [createColumn('server_version', '', 0)],
        rows: [['16.0 (UniWire/SQLite)']],
        rowCount: 1,
        command: 'SELECT',
      };
    }

    if (lower.includes('transaction isolation')) {
      return {
        columns: [createColumn('transaction_isolation', '', 0)],
        rows: [['read committed']],
        rowCount: 1,
        command: 'SELECT',
      };
    }

    return {
      columns: [createColumn('setting', '', 0)],
      rows: [['unknown']],
      rowCount: 1,
      command: 'SELECT',
    };
  }
}

function detectCommand(sql: string): string {
  const first = sql.trim().split(/\s+/)[0].toUpperCase();
  switch (first) {
    case 'CREATE': return 'CREATE TABLE';
    case 'DROP': return 'DROP TABLE';
    case 'ALTER': return 'ALTER TABLE';
    case 'INSERT': return 'INSERT';
    case 'UPDATE': return 'UPDATE';
    case 'DELETE': return 'DELETE';
    default: return first;
  }
}
