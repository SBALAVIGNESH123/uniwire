/**
 * UniWire — Redis Backend Adapter
 * 
 * Maps SQL queries to Redis commands via virtual tables.
 * Virtual tables: keys, cache (strings), hash (hashes), list (lists), set (sets)
 */

import Redis from 'ioredis';
import { BaseAdapter, ColumnInfo } from './base-adapter';
import { BackendConfig } from '../config';
import { ParsedQuery } from '../parser/sql-parser';
import { QueryResult, createColumn, serializePgValue } from '../protocol/pg-types';

export class RedisAdapter extends BaseAdapter {
  readonly name: string;
  readonly type = 'redis';
  private client: Redis | null = null;

  constructor(name: string, config: BackendConfig) {
    super(config);
    this.name = name;
  }

  async connect(): Promise<void> {
    this.client = new Redis({
      host: this.config.host || 'localhost',
      port: this.config.port || 6379,
      password: this.config.password,
      lazyConnect: true,
    });
    await this.client.connect();
    this.connected = true;
  }

  async disconnect(): Promise<void> {
    if (this.client) {
      await this.client.quit();
      this.client = null;
    }
    this.connected = false;
  }

  async execute(parsed: ParsedQuery): Promise<QueryResult> {
    if (!this.client) throw new Error('Not connected to Redis');

    if (parsed.isMetaCommand) {
      return this.handleMetaCommand(parsed);
    }

    if (parsed.type === 'set') {
      return { columns: [], rows: [], rowCount: 0, command: 'SET' };
    }

    if (parsed.type === 'show') {
      return this.handleShow();
    }

    const ast = parsed.ast as any;
    if (!ast) throw new Error(`Cannot parse SQL for Redis: ${parsed.raw}`);

    switch (parsed.type) {
      case 'select': return this.handleSelect(ast);
      case 'insert': return this.handleInsert(ast);
      case 'delete': return this.handleDelete(ast);
      case 'update': return this.handleUpdate(ast);
      default:
        throw new Error(`Unsupported query type for Redis: ${parsed.type}`);
    }
  }

  async getTables(): Promise<string[]> {
    return ['keys', 'cache', 'hash', 'list', 'set', 'zset'];
  }

  async getColumns(table: string): Promise<ColumnInfo[]> {
    switch (table) {
      case 'keys':
        return [
          { name: 'key', type: 'text', nullable: false },
          { name: 'type', type: 'text', nullable: false },
          { name: 'ttl', type: 'integer', nullable: true },
        ];
      case 'cache':
        return [
          { name: 'key', type: 'text', nullable: false },
          { name: 'value', type: 'text', nullable: true },
        ];
      case 'hash':
        return [
          { name: 'key', type: 'text', nullable: false },
          { name: 'field', type: 'text', nullable: false },
          { name: 'value', type: 'text', nullable: true },
        ];
      default:
        return [
          { name: 'key', type: 'text', nullable: false },
          { name: 'value', type: 'text', nullable: true },
        ];
    }
  }

  // ─── SELECT ────────────────────────────────────────────

  private async handleSelect(ast: any): Promise<QueryResult> {
    const table = this.extractTable(ast);
    const where = ast.where;

    switch (table) {
      case 'keys':
        return this.selectKeys(where);
      case 'cache':
        return this.selectCache(where);
      case 'hash':
        return this.selectHash(where);
      default:
        // Treat table name as a key pattern
        return this.selectByPattern(table, where);
    }
  }

  private async selectKeys(where: any): Promise<QueryResult> {
    const pattern = this.extractKeyPattern(where) || '*';
    const keys = await this.client!.keys(pattern);

    const rows: (string | null)[][] = [];
    for (const key of keys) {
      const type = await this.client!.type(key);
      const ttl = await this.client!.ttl(key);
      rows.push([key, type, String(ttl)]);
    }

    return {
      columns: [
        createColumn('key', '', 0),
        createColumn('type', '', 1),
        createColumn('ttl', 0, 2),
      ],
      rows,
      rowCount: rows.length,
      command: 'SELECT',
    };
  }

  private async selectCache(where: any): Promise<QueryResult> {
    const keyPattern = this.extractKeyPattern(where);

    if (keyPattern && !keyPattern.includes('*')) {
      // Single key lookup
      const value = await this.client!.get(keyPattern);
      return {
        columns: [
          createColumn('key', '', 0),
          createColumn('value', '', 1),
        ],
        rows: value !== null ? [[keyPattern, value]] : [],
        rowCount: value !== null ? 1 : 0,
        command: 'SELECT',
      };
    }

    // Multi-key scan
    const keys = await this.client!.keys(keyPattern || '*');
    const rows: (string | null)[][] = [];
    for (const key of keys) {
      const type = await this.client!.type(key);
      if (type === 'string') {
        const value = await this.client!.get(key);
        rows.push([key, value]);
      }
    }

    return {
      columns: [
        createColumn('key', '', 0),
        createColumn('value', '', 1),
      ],
      rows,
      rowCount: rows.length,
      command: 'SELECT',
    };
  }

  private async selectHash(where: any): Promise<QueryResult> {
    const keyPattern = this.extractKeyPattern(where);

    if (!keyPattern) {
      throw new Error('Hash queries require a WHERE key = condition');
    }

    const data = await this.client!.hgetall(keyPattern);
    const rows: (string | null)[][] = [];
    for (const [field, value] of Object.entries(data)) {
      rows.push([keyPattern, field, value]);
    }

    return {
      columns: [
        createColumn('key', '', 0),
        createColumn('field', '', 1),
        createColumn('value', '', 2),
      ],
      rows,
      rowCount: rows.length,
      command: 'SELECT',
    };
  }

  private async selectByPattern(pattern: string, where: any): Promise<QueryResult> {
    // Use the table name as a key prefix
    const keys = await this.client!.keys(`${pattern}:*`);
    const rows: (string | null)[][] = [];

    for (const key of keys) {
      const type = await this.client!.type(key);
      if (type === 'string') {
        const value = await this.client!.get(key);
        rows.push([key, value]);
      } else if (type === 'hash') {
        const data = await this.client!.hgetall(key);
        rows.push([key, JSON.stringify(data)]);
      } else {
        rows.push([key, `[${type}]`]);
      }
    }

    return {
      columns: [
        createColumn('key', '', 0),
        createColumn('value', '', 1),
      ],
      rows,
      rowCount: rows.length,
      command: 'SELECT',
    };
  }

  // ─── INSERT ────────────────────────────────────────────

  private async handleInsert(ast: any): Promise<QueryResult> {
    const table = this.extractTable(ast);
    const columns = ast.columns || [];
    const values = ast.values?.[0]?.value || [];

    if (table === 'cache') {
      const keyIdx = columns.indexOf('key');
      const valIdx = columns.indexOf('value');
      if (keyIdx === -1) throw new Error('INSERT into cache requires "key" column');

      const key = this.extractNodeValue(values[keyIdx]);
      const value = valIdx !== -1 ? this.extractNodeValue(values[valIdx]) : '';

      await this.client!.set(String(key), String(value));
      return { columns: [], rows: [], rowCount: 1, command: 'INSERT' };
    }

    if (table === 'hash') {
      const keyIdx = columns.indexOf('key');
      const fieldIdx = columns.indexOf('field');
      const valIdx = columns.indexOf('value');

      if (keyIdx === -1 || fieldIdx === -1) {
        throw new Error('INSERT into hash requires "key" and "field" columns');
      }

      const key = String(this.extractNodeValue(values[keyIdx]));
      const field = String(this.extractNodeValue(values[fieldIdx]));
      const value = valIdx !== -1 ? String(this.extractNodeValue(values[valIdx])) : '';

      await this.client!.hset(key, field, value);
      return { columns: [], rows: [], rowCount: 1, command: 'INSERT' };
    }

    throw new Error(`Cannot INSERT into virtual table '${table}'. Use 'cache' or 'hash'.`);
  }

  // ─── DELETE ────────────────────────────────────────────

  private async handleDelete(ast: any): Promise<QueryResult> {
    const where = ast.where;
    const keyPattern = this.extractKeyPattern(where);

    if (!keyPattern) throw new Error('DELETE requires WHERE key = condition');

    if (keyPattern.includes('*')) {
      const keys = await this.client!.keys(keyPattern);
      if (keys.length > 0) {
        await this.client!.del(...keys);
      }
      return { columns: [], rows: [], rowCount: keys.length, command: 'DELETE' };
    }

    const result = await this.client!.del(keyPattern);
    return { columns: [], rows: [], rowCount: result, command: 'DELETE' };
  }

  // ─── UPDATE ────────────────────────────────────────────

  private async handleUpdate(ast: any): Promise<QueryResult> {
    const table = this.extractTable(ast);
    const where = ast.where;
    const keyPattern = this.extractKeyPattern(where);

    if (!keyPattern) throw new Error('UPDATE requires WHERE key = condition');

    if (table === 'cache') {
      const setValue = ast.set?.[0]?.value;
      if (!setValue) throw new Error('UPDATE cache requires SET value = ...');
      const value = this.extractNodeValue(setValue);
      await this.client!.set(keyPattern, String(value));
      return { columns: [], rows: [], rowCount: 1, command: 'UPDATE' };
    }

    throw new Error(`UPDATE not supported for virtual table '${table}'`);
  }

  // ─── Helpers ───────────────────────────────────────────

  private extractTable(ast: any): string {
    if (ast.from) {
      const from = Array.isArray(ast.from) ? ast.from[0] : ast.from;
      return from.table || from;
    }
    if (ast.table) {
      const table = Array.isArray(ast.table) ? ast.table[0] : ast.table;
      return table.table || table;
    }
    return 'cache';
  }

  private extractKeyPattern(where: any): string | null {
    if (!where) return null;
    if (where.type === 'binary_expr') {
      if (where.left?.type === 'column_ref' && where.left.column === 'key') {
        if (where.operator === '=' || where.operator === 'LIKE') {
          return this.extractNodeValue(where.right)?.toString() || null;
        }
      }
    }
    return null;
  }

  private extractNodeValue(node: any): any {
    if (!node) return null;
    if (node.value !== undefined) return node.value;
    return null;
  }

  private handleShow(): QueryResult {
    return {
      columns: [createColumn('setting', '', 0)],
      rows: [['UniWire/Redis']],
      rowCount: 1,
      command: 'SELECT',
    };
  }
}
