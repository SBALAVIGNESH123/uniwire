/**
 * UniWire — SQL Parser
 * 
 * Wraps node-sql-parser to produce normalized ASTs for query routing
 * and translation to backend-native queries.
 */

import { Parser, AST } from 'node-sql-parser';

export interface ParsedQuery {
  type: 'select' | 'insert' | 'update' | 'delete' | 'create' | 'drop' | 'alter' | 'show' | 'use' | 'set' | 'unknown';
  ast: AST | null;
  tables: string[];
  raw: string;
  isMetaCommand: boolean;
  metaCommand?: string;
}

const parser = new Parser();

/**
 * Parse a SQL query into a normalized AST.
 * Handles psql meta-commands and special UniWire commands.
 */
export function parseSQL(sql: string): ParsedQuery {
  const trimmed = sql.trim();

  // Handle psql backslash commands
  if (trimmed.startsWith('\\')) {
    return handleMetaCommand(trimmed);
  }

  // Handle SET statements (common from psql/JDBC)
  if (/^SET\s+/i.test(trimmed)) {
    return {
      type: 'set',
      ast: null,
      tables: [],
      raw: trimmed,
      isMetaCommand: false,
    };
  }

  // Handle SHOW statements
  if (/^SHOW\s+/i.test(trimmed)) {
    return {
      type: 'show',
      ast: null,
      tables: [],
      raw: trimmed,
      isMetaCommand: true,
      metaCommand: 'show',
    };
  }

  // Handle DISCARD ALL (psql sends this)
  if (/^DISCARD\s+ALL/i.test(trimmed)) {
    return {
      type: 'set',
      ast: null,
      tables: [],
      raw: trimmed,
      isMetaCommand: false,
    };
  }

  // Strip trailing semicolons for the parser
  const cleaned = trimmed.replace(/;\s*$/, '');

  try {
    const ast = parser.astify(cleaned, { database: 'PostgreSQL' });
    const singleAst = Array.isArray(ast) ? ast[0] : ast;
    const type = detectQueryType(singleAst);
    const tables = extractTables(singleAst);

    return {
      type,
      ast: singleAst,
      tables,
      raw: trimmed,
      isMetaCommand: false,
    };
  } catch (err) {
    // If parser fails, try MySQL dialect as fallback
    try {
      const ast = parser.astify(cleaned, { database: 'MySQL' });
      const singleAst = Array.isArray(ast) ? ast[0] : ast;
      const type = detectQueryType(singleAst);
      const tables = extractTables(singleAst);

      return {
        type,
        ast: singleAst,
        tables,
        raw: trimmed,
        isMetaCommand: false,
      };
    } catch {
      // Return raw query for backends that can handle it
      return {
        type: 'unknown',
        ast: null,
        tables: [],
        raw: trimmed,
        isMetaCommand: false,
      };
    }
  }
}

function handleMetaCommand(cmd: string): ParsedQuery {
  const lower = cmd.toLowerCase();

  if (lower === '\\dt' || lower === '\\dt+' || lower.startsWith('\\dt ')) {
    return {
      type: 'show',
      ast: null,
      tables: [],
      raw: cmd,
      isMetaCommand: true,
      metaCommand: 'list_tables',
    };
  }

  if (lower === '\\d' || lower === '\\d+') {
    return {
      type: 'show',
      ast: null,
      tables: [],
      raw: cmd,
      isMetaCommand: true,
      metaCommand: 'list_tables',
    };
  }

  if (lower.startsWith('\\d ') || lower.startsWith('\\d+ ')) {
    const tableName = cmd.replace(/^\\d\+?\s+/, '').trim();
    return {
      type: 'show',
      ast: null,
      tables: [tableName],
      raw: cmd,
      isMetaCommand: true,
      metaCommand: 'describe_table',
    };
  }

  if (lower === '\\l' || lower === '\\l+') {
    return {
      type: 'show',
      ast: null,
      tables: [],
      raw: cmd,
      isMetaCommand: true,
      metaCommand: 'list_databases',
    };
  }

  if (lower.startsWith('\\c ') || lower.startsWith('\\connect ')) {
    return {
      type: 'use',
      ast: null,
      tables: [],
      raw: cmd,
      isMetaCommand: true,
      metaCommand: 'connect',
    };
  }

  if (lower === '\\conninfo') {
    return {
      type: 'show',
      ast: null,
      tables: [],
      raw: cmd,
      isMetaCommand: true,
      metaCommand: 'connection_info',
    };
  }

  return {
    type: 'unknown',
    ast: null,
    tables: [],
    raw: cmd,
    isMetaCommand: true,
    metaCommand: 'unknown',
  };
}

function detectQueryType(ast: AST): ParsedQuery['type'] {
  if (!ast || !ast.type) return 'unknown';
  const type = ast.type.toLowerCase();
  if (type === 'select') return 'select';
  if (type === 'insert' || type === 'replace') return 'insert';
  if (type === 'update') return 'update';
  if (type === 'delete') return 'delete';
  if (type === 'create') return 'create';
  if (type === 'drop') return 'drop';
  if (type === 'alter') return 'alter';
  return 'unknown';
}

function extractTables(ast: AST): string[] {
  const tables: string[] = [];
  try {
    const tableList = parser.tableList(parser.sqlify(ast));
    for (const entry of tableList) {
      // Format: "select::null::tablename" or "select::db::tablename"
      const parts = entry.split('::');
      const tableName = parts[parts.length - 1];
      if (tableName && tableName !== 'null' && !tables.includes(tableName)) {
        tables.push(tableName);
      }
    }
  } catch {
    // Fallback: try to extract from AST directly
    if ((ast as any).from) {
      for (const from of (ast as any).from) {
        if (from.table) tables.push(from.table);
      }
    }
    if ((ast as any).table) {
      const tbl = (ast as any).table;
      if (Array.isArray(tbl)) {
        for (const t of tbl) {
          if (t.table) tables.push(t.table);
        }
      } else if (typeof tbl === 'string') {
        tables.push(tbl);
      }
    }
  }
  return tables;
}

/**
 * Convert an AST back to SQL (useful for pass-through backends)
 */
export function astToSQL(ast: AST): string {
  try {
    return parser.sqlify(ast);
  } catch {
    return '';
  }
}
