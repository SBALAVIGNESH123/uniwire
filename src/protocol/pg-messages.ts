/**
 * UniWire — PostgreSQL Wire Protocol Messages
 * 
 * Implements parsing of frontend (client → server) messages and
 * building of backend (server → client) messages per the PG v3 protocol.
 * 
 * Reference: https://www.postgresql.org/docs/current/protocol-message-formats.html
 */

import { PgColumn, TransactionStatus } from './pg-types';

// ─────────────────────────────────────────────────────────
// Frontend Message Parsing (Client → Server)
// ─────────────────────────────────────────────────────────

export interface StartupMessage {
  protocolVersion: number;
  majorVersion: number;
  minorVersion: number;
  parameters: Record<string, string>;
}

export interface QueryMessage {
  query: string;
}

/**
 * Parse a StartupMessage from the client.
 * Format: Int32(length) Int32(protocol_version) String(key) String(value) ... Byte1(0)
 * Note: No message type byte — startup is the exception.
 */
export function parseStartupMessage(buf: Buffer): StartupMessage {
  let offset = 0;

  // Skip length (already read)
  // Protocol version: major (2 bytes) + minor (2 bytes)
  const protocolVersion = buf.readInt32BE(offset);
  offset += 4;

  const majorVersion = protocolVersion >> 16;
  const minorVersion = protocolVersion & 0xffff;

  // Parse key=value parameters
  const parameters: Record<string, string> = {};
  while (offset < buf.length) {
    const keyEnd = buf.indexOf(0, offset);
    if (keyEnd === -1 || keyEnd === offset) break;
    const key = buf.toString('utf-8', offset, keyEnd);
    offset = keyEnd + 1;

    const valEnd = buf.indexOf(0, offset);
    if (valEnd === -1) break;
    const value = buf.toString('utf-8', offset, valEnd);
    offset = valEnd + 1;

    parameters[key] = value;
  }

  return { protocolVersion, majorVersion, minorVersion, parameters };
}

/**
 * Parse a Query message (tag 'Q').
 * Format: Byte1('Q') Int32(length) String(query)
 */
export function parseQueryMessage(buf: Buffer): QueryMessage {
  // buf starts after the type byte and length
  const nullEnd = buf.indexOf(0);
  const query = buf.toString('utf-8', 0, nullEnd === -1 ? buf.length : nullEnd);
  return { query };
}

// ─────────────────────────────────────────────────────────
// Extended Query Protocol — Frontend Message Parsing
// Parse (F) / Bind (F) / Describe (F) / Execute (F) / Close (F) / Sync (F)
// ─────────────────────────────────────────────────────────

export interface ParseMessage {
  statementName: string;
  query: string;
  parameterTypes: number[];
}

export interface BindMessage {
  portalName: string;
  statementName: string;
  parameterFormatCodes: number[];
  parameterValues: (Buffer | null)[];
  resultFormatCodes: number[];
}

export interface DescribeMessage {
  type: 'S' | 'P'; // Statement or Portal
  name: string;
}

export interface ExecuteMessage {
  portalName: string;
  maxRows: number; // 0 = no limit
}

export interface CloseMessage {
  type: 'S' | 'P'; // Statement or Portal
  name: string;
}

/**
 * Parse a Parse message (tag 'P').
 * Format: String(stmtName) String(query) Int16(numParams) Int32[](paramTypes)
 */
export function parseParseMessage(buf: Buffer): ParseMessage {
  let offset = 0;

  // Statement name (empty = unnamed)
  const nameEnd = buf.indexOf(0, offset);
  const statementName = buf.toString('utf-8', offset, nameEnd);
  offset = nameEnd + 1;

  // Query string
  const queryEnd = buf.indexOf(0, offset);
  const query = buf.toString('utf-8', offset, queryEnd);
  offset = queryEnd + 1;

  // Number of parameter types
  const numParams = buf.readInt16BE(offset);
  offset += 2;

  // Parameter type OIDs
  const parameterTypes: number[] = [];
  for (let i = 0; i < numParams; i++) {
    parameterTypes.push(buf.readInt32BE(offset));
    offset += 4;
  }

  return { statementName, query, parameterTypes };
}

/**
 * Parse a Bind message (tag 'B').
 * Format: String(portal) String(stmt) Int16(numFormatCodes) Int16[](formatCodes)
 *         Int16(numParams) { Int32(len) Byte[n](value) }... Int16(numResultCodes) Int16[](resultCodes)
 */
export function parseBindMessage(buf: Buffer): BindMessage {
  let offset = 0;

  // Portal name
  const portalEnd = buf.indexOf(0, offset);
  const portalName = buf.toString('utf-8', offset, portalEnd);
  offset = portalEnd + 1;

  // Statement name
  const stmtEnd = buf.indexOf(0, offset);
  const statementName = buf.toString('utf-8', offset, stmtEnd);
  offset = stmtEnd + 1;

  // Parameter format codes
  const numFormatCodes = buf.readInt16BE(offset);
  offset += 2;
  const parameterFormatCodes: number[] = [];
  for (let i = 0; i < numFormatCodes; i++) {
    parameterFormatCodes.push(buf.readInt16BE(offset));
    offset += 2;
  }

  // Parameter values
  const numParams = buf.readInt16BE(offset);
  offset += 2;
  const parameterValues: (Buffer | null)[] = [];
  for (let i = 0; i < numParams; i++) {
    const len = buf.readInt32BE(offset);
    offset += 4;
    if (len === -1) {
      parameterValues.push(null); // SQL NULL
    } else {
      parameterValues.push(buf.subarray(offset, offset + len));
      offset += len;
    }
  }

  // Result column format codes
  const numResultCodes = buf.readInt16BE(offset);
  offset += 2;
  const resultFormatCodes: number[] = [];
  for (let i = 0; i < numResultCodes; i++) {
    resultFormatCodes.push(buf.readInt16BE(offset));
    offset += 2;
  }

  return { portalName, statementName, parameterFormatCodes, parameterValues, resultFormatCodes };
}

/**
 * Parse a Describe message (tag 'D').
 * Format: Byte1(type) String(name)
 */
export function parseDescribeMessage(buf: Buffer): DescribeMessage {
  const type = String.fromCharCode(buf[0]) as 'S' | 'P';
  const nameEnd = buf.indexOf(0, 1);
  const name = buf.toString('utf-8', 1, nameEnd === -1 ? buf.length : nameEnd);
  return { type, name };
}

/**
 * Parse an Execute message (tag 'E').
 * Format: String(portal) Int32(maxRows)
 */
export function parseExecuteMessage(buf: Buffer): ExecuteMessage {
  const portalEnd = buf.indexOf(0, 0);
  const portalName = buf.toString('utf-8', 0, portalEnd);
  const maxRows = buf.readInt32BE(portalEnd + 1);
  return { portalName, maxRows };
}

/**
 * Parse a Close message (tag 'C').
 * Format: Byte1(type) String(name)
 */
export function parseCloseMessage(buf: Buffer): CloseMessage {
  const type = String.fromCharCode(buf[0]) as 'S' | 'P';
  const nameEnd = buf.indexOf(0, 1);
  const name = buf.toString('utf-8', 1, nameEnd === -1 ? buf.length : nameEnd);
  return { type, name };
}

// ─────────────────────────────────────────────────────────
// Extended Query Protocol — Backend Message Building
// ─────────────────────────────────────────────────────────

/**
 * Build ParseComplete message.
 * Format: Byte1('1') Int32(4)
 */
export function buildParseComplete(): Buffer {
  const buf = Buffer.alloc(5);
  buf.writeUInt8(0x31, 0); // '1'
  buf.writeInt32BE(4, 1);
  return buf;
}

/**
 * Build BindComplete message.
 * Format: Byte1('2') Int32(4)
 */
export function buildBindComplete(): Buffer {
  const buf = Buffer.alloc(5);
  buf.writeUInt8(0x32, 0); // '2'
  buf.writeInt32BE(4, 1);
  return buf;
}

/**
 * Build CloseComplete message.
 * Format: Byte1('3') Int32(4)
 */
export function buildCloseComplete(): Buffer {
  const buf = Buffer.alloc(5);
  buf.writeUInt8(0x33, 0); // '3'
  buf.writeInt32BE(4, 1);
  return buf;
}

/**
 * Build NoData message (response to Describe when query returns no rows).
 * Format: Byte1('n') Int32(4)
 */
export function buildNoData(): Buffer {
  const buf = Buffer.alloc(5);
  buf.writeUInt8(0x6e, 0); // 'n'
  buf.writeInt32BE(4, 1);
  return buf;
}

/**
 * Build ParameterDescription message.
 * Format: Byte1('t') Int32(length) Int16(numParams) Int32[](paramOids)
 */
export function buildParameterDescription(paramOids: number[]): Buffer {
  const dataSize = 2 + paramOids.length * 4;
  const buf = Buffer.alloc(1 + 4 + dataSize);
  let offset = 0;

  buf.writeUInt8(0x74, offset++); // 't'
  buf.writeInt32BE(4 + dataSize, offset); offset += 4;
  buf.writeInt16BE(paramOids.length, offset); offset += 2;

  for (const oid of paramOids) {
    buf.writeInt32BE(oid, offset);
    offset += 4;
  }

  return buf;
}

/**
 * Build PortalSuspended message (when Execute has maxRows limit).
 * Format: Byte1('s') Int32(4)
 */
export function buildPortalSuspended(): Buffer {
  const buf = Buffer.alloc(5);
  buf.writeUInt8(0x73, 0); // 's'
  buf.writeInt32BE(4, 1);
  return buf;
}

// ─────────────────────────────────────────────────────────
// Backend Message Building (Server → Client) — Simple Query
// ─────────────────────────────────────────────────────────

/**
 * Build AuthenticationOk message.
 * Format: Byte1('R') Int32(8) Int32(0)
 */
export function buildAuthenticationOk(): Buffer {
  const buf = Buffer.alloc(9);
  buf.writeUInt8(0x52, 0); // 'R'
  buf.writeInt32BE(8, 1);  // length
  buf.writeInt32BE(0, 5);  // auth type 0 = OK
  return buf;
}

/**
 * Build ParameterStatus message.
 * Format: Byte1('S') Int32(length) String(name) String(value)
 */
export function buildParameterStatus(name: string, value: string): Buffer {
  const nameBytes = Buffer.from(name, 'utf-8');
  const valueBytes = Buffer.from(value, 'utf-8');
  const length = 4 + nameBytes.length + 1 + valueBytes.length + 1;
  
  const buf = Buffer.alloc(1 + length);
  let offset = 0;
  
  buf.writeUInt8(0x53, offset++); // 'S'
  buf.writeInt32BE(length, offset); offset += 4;
  nameBytes.copy(buf, offset); offset += nameBytes.length;
  buf.writeUInt8(0, offset++); // null terminator
  valueBytes.copy(buf, offset); offset += valueBytes.length;
  buf.writeUInt8(0, offset++); // null terminator
  
  return buf;
}

/**
 * Build BackendKeyData message.
 * Format: Byte1('K') Int32(12) Int32(pid) Int32(secret)
 */
export function buildBackendKeyData(pid: number, secret: number): Buffer {
  const buf = Buffer.alloc(13);
  buf.writeUInt8(0x4b, 0); // 'K'
  buf.writeInt32BE(12, 1);
  buf.writeInt32BE(pid, 5);
  buf.writeInt32BE(secret, 9);
  return buf;
}

/**
 * Build ReadyForQuery message.
 * Format: Byte1('Z') Int32(5) Byte1(status)
 */
export function buildReadyForQuery(status: TransactionStatus = TransactionStatus.IDLE): Buffer {
  const buf = Buffer.alloc(6);
  buf.writeUInt8(0x5a, 0); // 'Z'
  buf.writeInt32BE(5, 1);
  buf.writeUInt8(status.charCodeAt(0), 5);
  return buf;
}

/**
 * Build RowDescription message.
 * Format: Byte1('T') Int32(length) Int16(numFields) [field descriptions...]
 * Each field: String(name) Int32(tableOid) Int16(colIndex) Int32(typeOid) Int16(typeSize) Int32(typeMod) Int16(format)
 */
export function buildRowDescription(columns: PgColumn[]): Buffer {
  // Calculate total size
  let dataSize = 2; // Int16 field count
  for (const col of columns) {
    dataSize += Buffer.byteLength(col.name, 'utf-8') + 1; // name + null
    dataSize += 4 + 2 + 4 + 2 + 4 + 2; // fixed fields: 18 bytes
  }
  
  const totalSize = 1 + 4 + dataSize;
  const buf = Buffer.alloc(totalSize);
  let offset = 0;
  
  buf.writeUInt8(0x54, offset++); // 'T'
  buf.writeInt32BE(4 + dataSize, offset); offset += 4;
  buf.writeInt16BE(columns.length, offset); offset += 2;
  
  for (const col of columns) {
    // Column name
    const nameBytes = Buffer.from(col.name, 'utf-8');
    nameBytes.copy(buf, offset); offset += nameBytes.length;
    buf.writeUInt8(0, offset++);
    
    // Table OID
    buf.writeInt32BE(col.tableOid, offset); offset += 4;
    // Column index
    buf.writeInt16BE(col.columnIndex, offset); offset += 2;
    // Type OID
    buf.writeInt32BE(col.typeOid, offset); offset += 4;
    // Type size
    buf.writeInt16BE(col.typeSize, offset); offset += 2;
    // Type modifier
    buf.writeInt32BE(col.typeModifier, offset); offset += 4;
    // Format code (0 = text)
    buf.writeInt16BE(col.formatCode, offset); offset += 2;
  }
  
  return buf;
}

/**
 * Build DataRow message.
 * Format: Byte1('D') Int32(length) Int16(numCols) [col values...]
 * Each col: Int32(length) Byte[n](value)  — or Int32(-1) for NULL
 */
export function buildDataRow(values: (string | null)[]): Buffer {
  let dataSize = 2; // Int16 column count
  const encodedValues: (Buffer | null)[] = [];
  
  for (const val of values) {
    if (val === null) {
      dataSize += 4; // -1 for NULL
      encodedValues.push(null);
    } else {
      const encoded = Buffer.from(val, 'utf-8');
      dataSize += 4 + encoded.length;
      encodedValues.push(encoded);
    }
  }
  
  const buf = Buffer.alloc(1 + 4 + dataSize);
  let offset = 0;
  
  buf.writeUInt8(0x44, offset++); // 'D'
  buf.writeInt32BE(4 + dataSize, offset); offset += 4;
  buf.writeInt16BE(values.length, offset); offset += 2;
  
  for (const encoded of encodedValues) {
    if (encoded === null) {
      buf.writeInt32BE(-1, offset); offset += 4;
    } else {
      buf.writeInt32BE(encoded.length, offset); offset += 4;
      encoded.copy(buf, offset); offset += encoded.length;
    }
  }
  
  return buf;
}

/**
 * Build CommandComplete message.
 * Format: Byte1('C') Int32(length) String(tag)
 * Tag examples: "SELECT 5", "INSERT 0 1", "UPDATE 3", "DELETE 1", "CREATE TABLE"
 */
export function buildCommandComplete(tag: string): Buffer {
  const tagBytes = Buffer.from(tag, 'utf-8');
  const length = 4 + tagBytes.length + 1;
  const buf = Buffer.alloc(1 + length);
  let offset = 0;
  
  buf.writeUInt8(0x43, offset++); // 'C'
  buf.writeInt32BE(length, offset); offset += 4;
  tagBytes.copy(buf, offset); offset += tagBytes.length;
  buf.writeUInt8(0, offset++);
  
  return buf;
}

/**
 * Build ErrorResponse message.
 * Format: Byte1('E') Int32(length) { Byte1(fieldType) String(value) }... Byte1(0)
 * Field types: 'S'=severity, 'V'=severity(non-localized), 'C'=code, 'M'=message, 'D'=detail, 'H'=hint
 */
export function buildErrorResponse(
  message: string,
  severity: string = 'ERROR',
  code: string = '42000',
  detail?: string,
  hint?: string
): Buffer {
  const fields: [string, string][] = [
    ['S', severity],
    ['V', severity],
    ['C', code],
    ['M', message],
  ];
  if (detail) fields.push(['D', detail]);
  if (hint) fields.push(['H', hint]);
  
  let dataSize = 0;
  for (const [type, value] of fields) {
    dataSize += 1 + Buffer.byteLength(value, 'utf-8') + 1;
  }
  dataSize += 1; // terminal null
  
  const buf = Buffer.alloc(1 + 4 + dataSize);
  let offset = 0;
  
  buf.writeUInt8(0x45, offset++); // 'E'
  buf.writeInt32BE(4 + dataSize, offset); offset += 4;
  
  for (const [type, value] of fields) {
    buf.writeUInt8(type.charCodeAt(0), offset++);
    const valBytes = Buffer.from(value, 'utf-8');
    valBytes.copy(buf, offset); offset += valBytes.length;
    buf.writeUInt8(0, offset++);
  }
  
  buf.writeUInt8(0, offset++); // terminal null
  
  return buf;
}

/**
 * Build EmptyQueryResponse message.
 * Format: Byte1('I') Int32(4)
 */
export function buildEmptyQueryResponse(): Buffer {
  const buf = Buffer.alloc(5);
  buf.writeUInt8(0x49, 0); // 'I'
  buf.writeInt32BE(4, 1);
  return buf;
}

/**
 * Build NoticeResponse message (non-fatal warning).
 * Same format as ErrorResponse but with 'N' tag.
 */
export function buildNoticeResponse(message: string, severity: string = 'NOTICE'): Buffer {
  const fields: [string, string][] = [
    ['S', severity],
    ['V', severity],
    ['C', '00000'],
    ['M', message],
  ];
  
  let dataSize = 0;
  for (const [type, value] of fields) {
    dataSize += 1 + Buffer.byteLength(value, 'utf-8') + 1;
  }
  dataSize += 1;
  
  const buf = Buffer.alloc(1 + 4 + dataSize);
  let offset = 0;
  
  buf.writeUInt8(0x4e, offset++); // 'N'
  buf.writeInt32BE(4 + dataSize, offset); offset += 4;
  
  for (const [type, value] of fields) {
    buf.writeUInt8(type.charCodeAt(0), offset++);
    const valBytes = Buffer.from(value, 'utf-8');
    valBytes.copy(buf, offset); offset += valBytes.length;
    buf.writeUInt8(0, offset++);
  }
  
  buf.writeUInt8(0, offset++);
  
  return buf;
}

/**
 * Get the set of standard ParameterStatus messages to send after auth.
 */
export function buildStartupParameters(): Buffer[] {
  return [
    buildParameterStatus('server_version', '16.0 (UniWire)'),
    buildParameterStatus('server_encoding', 'UTF8'),
    buildParameterStatus('client_encoding', 'UTF8'),
    buildParameterStatus('DateStyle', 'ISO, MDY'),
    buildParameterStatus('TimeZone', 'UTC'),
    buildParameterStatus('integer_datetimes', 'on'),
    buildParameterStatus('standard_conforming_strings', 'on'),
    buildParameterStatus('application_name', ''),
    buildParameterStatus('is_superuser', 'on'),
    buildParameterStatus('session_authorization', 'uniwire'),
  ];
}
