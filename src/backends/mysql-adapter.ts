/**
 * UniWire — MySQL Backend Adapter
 * 
 * Near pass-through SQL proxy with minimal PG→MySQL syntax translation.
 */

import mysql from 'mysql2/promise';
import { BaseAdapter, ColumnInfo } from './base-adapter';
import { BackendConfig } from '../config';
import { ParsedQuery } from '../parser/sql-parser';
import { QueryResult, createColumn, serializePgValue } from '../protocol/pg-types';

export class MysqlAdapter extends BaseAdapter {
  readonly name: string;
  readonly type = 'mysql';
  private pool: mysql.Pool | null = null;

  constructor(name: string, config: BackendConfig) {
    super(config);
    this.name = name;
  }

  async connect(): Promise<void> {
    this.pool = mysql.createPool({
      host: this.config.host || 'localhost',
      port: this.config.port || 3306,
      user: this.config.user || 'root',
      password: this.config.password || '',
      database: this.config.database,
      waitForConnections: true,
      connectionLimit: 10,
    });
    // Test connection
    const conn = await this.pool.getConnection();
    conn.release();
    this.connected = true;
  }

  async disconnect(): Promise<void> {
    if (this.pool) {
      await this.pool.end();
      this.pool = null;
    }
    this.connected = false;
  }

  async execute(parsed: ParsedQuery): Promise<QueryResult> {
    if (!this.pool) throw new Error('Not connected to MySQL');

    if (parsed.isMetaCommand) {
      return this.handleMetaCommand(parsed);
    }

    if (parsed.type === 'set') {
      return { columns: [], rows: [], rowCount: 0, command: 'SET' };
    }

    if (parsed.type === 'show') {
      return this.handleShow(parsed.raw);
    }

    // Translate PG-specific syntax to MySQL
    let sql = this.translateSQL(parsed.raw);

    try {
      const [result, fields] = await this.pool.query(sql) as any;

      if (Array.isArray(result)) {
        // SELECT-like query
        const rows = result as any[];
        if (rows.length === 0) {
          const cols = (fields || []).map((f: any, i: number) =>
            createColumn(f.name, undefined, i)
          );
          return { columns: cols, rows: [], rowCount: 0, command: 'SELECT' };
        }

        const columnNames = Object.keys(rows[0]);
        const columns = columnNames.map((name, i) =>
          createColumn(name, rows[0][name], i)
        );
        const dataRows = rows.map((row: any) =>
          columnNames.map((col) => serializePgValue(row[col]))
        );

        return {
          columns,
          rows: dataRows,
          rowCount: rows.length,
          command: 'SELECT',
        };
      }

      // Non-SELECT
      return {
        columns: [],
        rows: [],
        rowCount: (result as any).affectedRows || 0,
        command: detectCommand(parsed.raw),
      };
    } catch (err: any) {
      throw new Error(`MySQL error: ${err.message}`);
    }
  }

  async getTables(): Promise<string[]> {
    if (!this.pool) return [];
    const [rows] = await this.pool.query('SHOW TABLES') as any;
    return rows.map((r: any) => Object.values(r)[0] as string);
  }

  async getColumns(table: string): Promise<ColumnInfo[]> {
    if (!this.pool) return [];
    const [rows] = await this.pool.query(`DESCRIBE \`${table}\``) as any;
    return rows.map((r: any) => ({
      name: r.Field,
      type: r.Type,
      nullable: r.Null === 'YES',
    }));
  }

  /**
   * Translate PG-specific SQL syntax to MySQL equivalent
   */
  private translateSQL(sql: string): string {
    let translated = sql;

    // Replace PG-style type casts (::type)
    translated = translated.replace(/::(\w+)/g, '');

    // Replace ILIKE with LIKE (MySQL is case-insensitive by default)
    translated = translated.replace(/\bILIKE\b/gi, 'LIKE');

    // Replace RETURNING clause (not supported in MySQL)
    translated = translated.replace(/\bRETURNING\b.*$/gi, '');

    // Replace boolean literals
    translated = translated.replace(/\bTRUE\b/g, '1').replace(/\bFALSE\b/g, '0');

    // Replace NOW() equivalents
    translated = translated.replace(/\bCURRENT_TIMESTAMP\b/g, 'NOW()');

    return translated;
  }

  private handleShow(sql: string): QueryResult {
    return {
      columns: [createColumn('setting', '', 0)],
      rows: [['UniWire/MySQL']],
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
    case 'INSERT': return 'INSERT';
    case 'UPDATE': return 'UPDATE';
    case 'DELETE': return 'DELETE';
    default: return first;
  }
}
