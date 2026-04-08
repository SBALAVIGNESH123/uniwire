/**
 * UniWire — Base Backend Adapter
 * 
 * Abstract interface that all backend adapters must implement.
 */

import { QueryResult } from '../protocol/pg-types';
import { ParsedQuery } from '../parser/sql-parser';
import { BackendConfig } from '../config';

export interface ColumnInfo {
  name: string;
  type: string;
  nullable: boolean;
}

export abstract class BaseAdapter {
  abstract readonly name: string;
  abstract readonly type: string;
  protected connected = false;

  constructor(protected config: BackendConfig) {}

  abstract connect(): Promise<void>;
  abstract disconnect(): Promise<void>;
  abstract execute(parsed: ParsedQuery): Promise<QueryResult>;
  abstract getTables(): Promise<string[]>;
  abstract getColumns(table: string): Promise<ColumnInfo[]>;

  isConnected(): boolean {
    return this.connected;
  }

  /** Handle meta-commands like \dt, \d table, \l */
  async handleMetaCommand(parsed: ParsedQuery): Promise<QueryResult> {
    const { createColumn, PgOid, serializePgValue } = await import('../protocol/pg-types');

    switch (parsed.metaCommand) {
      case 'list_tables': {
        const tables = await this.getTables();
        return {
          columns: [
            createColumn('schema', 'public', 0),
            createColumn('name', '', 1),
            createColumn('type', 'table', 2),
            createColumn('owner', 'uniwire', 3),
          ],
          rows: tables.map((t) => ['public', t, 'table', 'uniwire']),
          rowCount: tables.length,
          command: 'SELECT',
        };
      }

      case 'describe_table': {
        const tableName = parsed.tables[0];
        if (!tableName) {
          throw new Error('No table name specified');
        }
        const cols = await this.getColumns(tableName);
        return {
          columns: [
            createColumn('column', '', 0),
            createColumn('type', '', 1),
            createColumn('nullable', '', 2),
          ],
          rows: cols.map((c) => [c.name, c.type, c.nullable ? 'YES' : 'NO']),
          rowCount: cols.length,
          command: 'SELECT',
        };
      }

      case 'connection_info': {
        return {
          columns: [createColumn('info', '', 0)],
          rows: [[`Connected to "${this.name}" (${this.type}) via UniWire`]],
          rowCount: 1,
          command: 'SELECT',
        };
      }

      default:
        throw new Error(`Unsupported meta-command: ${parsed.metaCommand}`);
    }
  }
}
