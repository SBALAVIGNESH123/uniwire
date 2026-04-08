/**
 * UniWire — PostgreSQL Backend Adapter
 * 
 * Pure pass-through to an upstream PostgreSQL server.
 * Useful for PG→PG proxying with logging, monitoring, or access control.
 */

import { Pool, types } from 'pg';
import { BaseAdapter, ColumnInfo } from './base-adapter';
import { BackendConfig } from '../config';
import { ParsedQuery } from '../parser/sql-parser';
import { QueryResult, createColumn, serializePgValue } from '../protocol/pg-types';

// Prevent pg from parsing dates/timestamps — keep as strings
types.setTypeParser(1082, (val: string) => val); // date
types.setTypeParser(1114, (val: string) => val); // timestamp
types.setTypeParser(1184, (val: string) => val); // timestamptz

export class PostgresqlAdapter extends BaseAdapter {
  readonly name: string;
  readonly type = 'postgresql';
  private pool: Pool | null = null;

  constructor(name: string, config: BackendConfig) {
    super(config);
    this.name = name;
  }

  async connect(): Promise<void> {
    this.pool = new Pool({
      host: this.config.host || 'localhost',
      port: this.config.port || 5432,
      user: this.config.user || 'postgres',
      password: this.config.password || '',
      database: this.config.database || 'postgres',
      max: 10,
    });
    // Test connection
    const client = await this.pool.connect();
    client.release();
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
    if (!this.pool) throw new Error('Not connected to PostgreSQL');

    if (parsed.isMetaCommand) {
      return this.handleMetaCommand(parsed);
    }

    if (parsed.type === 'set') {
      // Execute SET commands directly
      try {
        await this.pool.query(parsed.raw);
      } catch {
        // Ignore SET errors
      }
      return { columns: [], rows: [], rowCount: 0, command: 'SET' };
    }

    // Pure pass-through: send the raw SQL directly
    try {
      const result = await this.pool.query(parsed.raw);

      if (result.fields && result.fields.length > 0) {
        const columns = result.fields.map((f, i) =>
          createColumn(f.name, undefined, i)
        );
        // Override type OIDs from actual PG response
        result.fields.forEach((f, i) => {
          columns[i].typeOid = f.dataTypeID;
        });

        const rows = result.rows.map((row: any) =>
          result.fields.map((f) => serializePgValue(row[f.name]))
        );

        return {
          columns,
          rows,
          rowCount: result.rowCount || rows.length,
          command: result.command || 'SELECT',
        };
      }

      return {
        columns: [],
        rows: [],
        rowCount: result.rowCount || 0,
        command: result.command || detectCommand(parsed.raw),
      };
    } catch (err: any) {
      throw new Error(`PostgreSQL error: ${err.message}`);
    }
  }

  async getTables(): Promise<string[]> {
    if (!this.pool) return [];
    const result = await this.pool.query(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename"
    );
    return result.rows.map((r: any) => r.tablename);
  }

  async getColumns(table: string): Promise<ColumnInfo[]> {
    if (!this.pool) return [];
    const result = await this.pool.query(
      `SELECT column_name, data_type, is_nullable
       FROM information_schema.columns
       WHERE table_name = $1 AND table_schema = 'public'
       ORDER BY ordinal_position`,
      [table]
    );
    return result.rows.map((r: any) => ({
      name: r.column_name,
      type: r.data_type,
      nullable: r.is_nullable === 'YES',
    }));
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
