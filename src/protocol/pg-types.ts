/**
 * UniWire — PostgreSQL Wire Protocol Types
 * 
 * PostgreSQL OID type system mapping for translating JavaScript values
 * to PG wire format and back.
 */

/** PostgreSQL type OIDs */
export enum PgOid {
  BOOL = 16,
  INT2 = 21,
  INT4 = 23,
  INT8 = 20,
  FLOAT4 = 700,
  FLOAT8 = 701,
  NUMERIC = 1700,
  TEXT = 25,
  VARCHAR = 1043,
  CHAR = 18,
  BPCHAR = 1042,
  BYTEA = 17,
  DATE = 1082,
  TIME = 1083,
  TIMESTAMP = 1114,
  TIMESTAMPTZ = 1184,
  JSON = 114,
  JSONB = 3802,
  UUID = 2950,
  NULL = 0,
}

/** Column description for RowDescription messages */
export interface PgColumn {
  name: string;
  tableOid: number;
  columnIndex: number;
  typeOid: number;
  typeSize: number;
  typeModifier: number;
  formatCode: number; // 0 = text, 1 = binary
}

/** Unified query result from any backend */
export interface QueryResult {
  columns: PgColumn[];
  rows: (string | null)[][];
  rowCount: number;
  command: string; // SELECT, INSERT, UPDATE, DELETE, CREATE, etc.
}

/** Connection state machine */
export enum ConnectionState {
  STARTUP = 'STARTUP',
  AUTHENTICATION = 'AUTHENTICATION',
  READY = 'READY',
  QUERY = 'QUERY',
  ERROR = 'ERROR',
  CLOSED = 'CLOSED',
}

/** Transaction status for ReadyForQuery */
export enum TransactionStatus {
  IDLE = 'I',
  IN_TRANSACTION = 'T',
  FAILED = 'E',
}

/**
 * Infer PG OID from a JavaScript value
 */
export function inferPgType(value: unknown): PgOid {
  if (value === null || value === undefined) return PgOid.TEXT;
  if (typeof value === 'boolean') return PgOid.BOOL;
  if (typeof value === 'number') {
    if (Number.isInteger(value)) {
      if (value >= -2147483648 && value <= 2147483647) return PgOid.INT4;
      return PgOid.INT8;
    }
    return PgOid.FLOAT8;
  }
  if (typeof value === 'bigint') return PgOid.INT8;
  if (value instanceof Date) return PgOid.TIMESTAMPTZ;
  if (typeof value === 'object') return PgOid.JSONB;
  return PgOid.TEXT;
}

/**
 * Serialize a JavaScript value for PG text format
 */
export function serializePgValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean') return value ? 't' : 'f';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'bigint') return String(value);
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/**
 * Create a PgColumn descriptor from a name and value
 */
export function createColumn(name: string, value?: unknown, index: number = 0): PgColumn {
  const typeOid = value !== undefined ? inferPgType(value) : PgOid.TEXT;
  return {
    name,
    tableOid: 0,
    columnIndex: index,
    typeOid,
    typeSize: -1,
    typeModifier: -1,
    formatCode: 0, // text format
  };
}
