/**
 * UniWire — MongoDB Backend Adapter ⭐
 * 
 * THE STAR OF THE SHOW.
 * Translates SQL queries to MongoDB operations.
 * "I just queried MongoDB using psql."
 */

import { MongoClient, Db, Document, Filter, Sort } from 'mongodb';
import { BaseAdapter, ColumnInfo } from './base-adapter';
import { BackendConfig } from '../config';
import { ParsedQuery } from '../parser/sql-parser';
import { QueryResult, createColumn, serializePgValue } from '../protocol/pg-types';

export class MongodbAdapter extends BaseAdapter {
  readonly name: string;
  readonly type = 'mongodb';
  private client: MongoClient | null = null;
  private db: Db | null = null;

  constructor(name: string, config: BackendConfig) {
    super(config);
    this.name = name;
  }

  async connect(): Promise<void> {
    const uri = this.config.uri || 'mongodb://localhost:27017';
    this.client = new MongoClient(uri);
    await this.client.connect();
    this.db = this.client.db(this.config.database || 'test');
    this.connected = true;
  }

  async disconnect(): Promise<void> {
    if (this.client) {
      await this.client.close();
      this.client = null;
      this.db = null;
    }
    this.connected = false;
  }

  async execute(parsed: ParsedQuery): Promise<QueryResult> {
    if (!this.db) throw new Error('Not connected to MongoDB');

    if (parsed.isMetaCommand) {
      return this.handleMetaCommand(parsed);
    }

    if (parsed.type === 'set') {
      return { columns: [], rows: [], rowCount: 0, command: 'SET' };
    }

    if (parsed.type === 'show') {
      return this.handleShow(parsed.raw);
    }

    const ast = parsed.ast as any;
    if (!ast) {
      throw new Error(`Cannot parse SQL for MongoDB: ${parsed.raw}`);
    }

    switch (parsed.type) {
      case 'select': return this.handleSelect(ast);
      case 'insert': return this.handleInsert(ast);
      case 'update': return this.handleUpdate(ast);
      case 'delete': return this.handleDelete(ast);
      case 'create': return this.handleCreate(ast);
      case 'drop': return this.handleDrop(ast);
      default:
        throw new Error(`Unsupported query type for MongoDB: ${parsed.type}`);
    }
  }

  async getTables(): Promise<string[]> {
    if (!this.db) return [];
    const collections = await this.db.listCollections().toArray();
    return collections.map((c) => c.name).sort();
  }

  async getColumns(table: string): Promise<ColumnInfo[]> {
    if (!this.db) return [];
    // Sample a document to infer schema
    const doc = await this.db.collection(table).findOne();
    if (!doc) return [{ name: '_id', type: 'ObjectId', nullable: false }];

    return Object.entries(doc).map(([key, value]) => ({
      name: key,
      type: inferMongoType(value),
      nullable: true,
    }));
  }

  // ─── SELECT ────────────────────────────────────────────

  private async handleSelect(ast: any): Promise<QueryResult> {
    const collectionName = this.extractTable(ast);
    const collection = this.db!.collection(collectionName);

    // Check for aggregate functions
    const hasAggregates = this.hasAggregateFunctions(ast);

    if (hasAggregates) {
      return this.handleAggregateSelect(ast, collection);
    }

    // Build filter from WHERE clause
    const filter = this.buildFilter(ast.where);

    // Build projection from SELECT columns
    const projection = this.buildProjection(ast.columns);

    // Build sort from ORDER BY
    const sort = this.buildSort(ast.orderby);

    // LIMIT
    const limit = ast.limit?.value?.[0]?.value
      ? parseInt(ast.limit.value[0].value, 10)
      : 0;

    // OFFSET
    const offset = ast.limit?.value?.[1]?.value
      ? parseInt(ast.limit.value[1].value, 10)
      : 0;

    let cursor = collection.find(filter);
    if (Object.keys(projection).length > 0) {
      cursor = cursor.project(projection);
    }
    if (Object.keys(sort).length > 0) {
      cursor = cursor.sort(sort);
    }
    if (offset > 0) cursor = cursor.skip(offset);
    if (limit > 0) cursor = cursor.limit(limit);

    const docs = await cursor.toArray();
    return this.docsToResult(docs, 'SELECT');
  }

  private async handleAggregateSelect(ast: any, collection: any): Promise<QueryResult> {
    const pipeline: Document[] = [];

    // $match stage from WHERE
    const filter = this.buildFilter(ast.where);
    if (Object.keys(filter).length > 0) {
      pipeline.push({ $match: filter });
    }

    // Detect GROUP BY
    const groupBy = ast.groupby;
    const groupId: any = {};
    const groupFields: any = {};

    if (groupBy) {
      for (const g of groupBy) {
        const fieldName = this.extractColumnName(g);
        groupId[fieldName] = `$${fieldName}`;
      }
    }

    // Process SELECT columns for aggregates
    const columns = ast.columns === '*' ? [] : ast.columns;
    const resultFields: string[] = [];

    if (Array.isArray(columns)) {
      for (const col of columns) {
        if (col.expr?.type === 'aggr_func') {
          const func = col.expr.name.toUpperCase();
          const argField = col.expr.args?.expr?.type === 'column_ref'
            ? col.expr.args.expr.column : '*';
          const alias = col.as || `${func.toLowerCase()}_${argField}`;
          resultFields.push(alias);

          switch (func) {
            case 'COUNT':
              groupFields[alias] = { $sum: 1 };
              break;
            case 'SUM':
              groupFields[alias] = { $sum: `$${argField}` };
              break;
            case 'AVG':
              groupFields[alias] = { $avg: `$${argField}` };
              break;
            case 'MIN':
              groupFields[alias] = { $min: `$${argField}` };
              break;
            case 'MAX':
              groupFields[alias] = { $max: `$${argField}` };
              break;
          }
        } else if (col.expr?.type === 'column_ref') {
          const name = col.expr.column;
          resultFields.push(col.as || name);
        }
      }
    }

    // $group stage
    pipeline.push({
      $group: {
        _id: Object.keys(groupId).length > 0 ? groupId : null,
        ...groupFields,
      },
    });

    // $sort from ORDER BY
    const sort = this.buildSort(ast.orderby);
    if (Object.keys(sort).length > 0) {
      pipeline.push({ $sort: sort });
    }

    // $limit
    if (ast.limit?.value?.[0]?.value) {
      pipeline.push({ $limit: parseInt(ast.limit.value[0].value, 10) });
    }

    const docs = await collection.aggregate(pipeline).toArray();

    // Flatten _id fields back
    const flatDocs = docs.map((doc: any) => {
      const flat: any = {};
      if (doc._id && typeof doc._id === 'object') {
        Object.assign(flat, doc._id);
      } else if (doc._id !== null) {
        flat._id = doc._id;
      }
      for (const [key, value] of Object.entries(doc)) {
        if (key !== '_id') flat[key] = value;
      }
      return flat;
    });

    return this.docsToResult(flatDocs, 'SELECT');
  }

  // ─── INSERT ────────────────────────────────────────────

  private async handleInsert(ast: any): Promise<QueryResult> {
    const collectionName = this.extractTable(ast);
    const collection = this.db!.collection(collectionName);

    const columns = ast.columns || [];
    const valuesList = ast.values || [];

    const docs: Document[] = [];
    for (const values of valuesList) {
      const doc: any = {};
      for (let i = 0; i < columns.length; i++) {
        const col = columns[i];
        const val = values.value[i];
        doc[col] = this.extractValue(val);
      }
      docs.push(doc);
    }

    if (docs.length === 1) {
      await collection.insertOne(docs[0]);
    } else {
      await collection.insertMany(docs);
    }

    return {
      columns: [],
      rows: [],
      rowCount: docs.length,
      command: 'INSERT',
    };
  }

  // ─── UPDATE ────────────────────────────────────────────

  private async handleUpdate(ast: any): Promise<QueryResult> {
    const collectionName = this.extractTable(ast);
    const collection = this.db!.collection(collectionName);

    const filter = this.buildFilter(ast.where);
    const update: any = {};

    for (const setItem of ast.set || []) {
      const field = setItem.column;
      const value = this.extractValue(setItem.value);
      update[field] = value;
    }

    const result = await collection.updateMany(filter, { $set: update });

    return {
      columns: [],
      rows: [],
      rowCount: result.modifiedCount,
      command: 'UPDATE',
    };
  }

  // ─── DELETE ────────────────────────────────────────────

  private async handleDelete(ast: any): Promise<QueryResult> {
    const collectionName = this.extractTable(ast);
    const collection = this.db!.collection(collectionName);

    const filter = this.buildFilter(ast.where);
    const result = await collection.deleteMany(filter);

    return {
      columns: [],
      rows: [],
      rowCount: result.deletedCount,
      command: 'DELETE',
    };
  }

  // ─── CREATE / DROP ────────────────────────────────────

  private async handleCreate(ast: any): Promise<QueryResult> {
    const tableName = ast.table?.[0]?.table || 'unknown';
    await this.db!.createCollection(tableName);
    return { columns: [], rows: [], rowCount: 0, command: 'CREATE TABLE' };
  }

  private async handleDrop(ast: any): Promise<QueryResult> {
    const tableName = ast.table?.[0]?.table || ast.name?.table || 'unknown';
    await this.db!.collection(tableName).drop();
    return { columns: [], rows: [], rowCount: 0, command: 'DROP TABLE' };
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
    throw new Error('Cannot determine collection name from query');
  }

  private buildFilter(where: any): Filter<Document> {
    if (!where) return {};
    return this.convertWhereClause(where);
  }

  private convertWhereClause(node: any): any {
    if (!node) return {};

    if (node.type === 'binary_expr') {
      const op = node.operator;

      if (op === 'AND') {
        return {
          $and: [this.convertWhereClause(node.left), this.convertWhereClause(node.right)],
        };
      }
      if (op === 'OR') {
        return {
          $or: [this.convertWhereClause(node.left), this.convertWhereClause(node.right)],
        };
      }

      const field = this.extractColumnName(node.left);
      const value = this.extractValue(node.right);

      switch (op) {
        case '=': return { [field]: value };
        case '!=': case '<>': return { [field]: { $ne: value } };
        case '>': return { [field]: { $gt: value } };
        case '>=': return { [field]: { $gte: value } };
        case '<': return { [field]: { $lt: value } };
        case '<=': return { [field]: { $lte: value } };
        case 'LIKE': return { [field]: { $regex: likeToRegex(String(value)) } };
        case 'NOT LIKE': return { [field]: { $not: { $regex: likeToRegex(String(value)) } } };
        case 'IN': return { [field]: { $in: Array.isArray(value) ? value : [value] } };
        case 'NOT IN': return { [field]: { $nin: Array.isArray(value) ? value : [value] } };
        case 'IS': return { [field]: value === null ? null : value };
        case 'IS NOT': return { [field]: { $ne: null } };
        default: return {};
      }
    }

    if (node.type === 'unary_expr' && node.operator === 'NOT') {
      return { $not: this.convertWhereClause(node.expr) };
    }

    return {};
  }

  private extractColumnName(node: any): string {
    if (!node) return '_id';
    if (typeof node === 'string') return node;
    if (node.type === 'column_ref') return node.column;
    return String(node);
  }

  private extractValue(node: any): any {
    if (!node) return null;
    if (node.type === 'number') return node.value;
    if (node.type === 'single_quote_string' || node.type === 'string') return node.value;
    if (node.type === 'bool') return node.value;
    if (node.type === 'null') return null;
    if (node.type === 'expr_list') {
      return node.value.map((v: any) => this.extractValue(v));
    }
    if (node.value !== undefined) return node.value;
    return null;
  }

  private buildProjection(columns: any): Record<string, number> {
    if (columns === '*' || !columns) return {};
    const projection: Record<string, number> = {};
    let hasExplicit = false;
    for (const col of columns) {
      if (col.expr?.type === 'column_ref') {
        projection[col.expr.column] = 1;
        hasExplicit = true;
      }
    }
    return hasExplicit ? projection : {};
  }

  private buildSort(orderby: any): Sort {
    if (!orderby) return {};
    const sort: Record<string, 1 | -1> = {};
    for (const item of orderby) {
      const field = this.extractColumnName(item.expr);
      sort[field] = item.type === 'DESC' ? -1 : 1;
    }
    return sort;
  }

  private hasAggregateFunctions(ast: any): boolean {
    if (ast.columns === '*') return false;
    if (!Array.isArray(ast.columns)) return false;
    return ast.columns.some((c: any) => c.expr?.type === 'aggr_func');
  }

  private docsToResult(docs: Document[], command: string): QueryResult {
    if (docs.length === 0) {
      return { columns: [], rows: [], rowCount: 0, command };
    }

    // Collect all unique keys across all documents
    const keySet = new Set<string>();
    for (const doc of docs) {
      for (const key of Object.keys(doc)) {
        keySet.add(key);
      }
    }
    const keys = Array.from(keySet);

    const columns = keys.map((key, i) => createColumn(key, docs[0][key], i));
    const rows = docs.map((doc) =>
      keys.map((key) => {
        const val = doc[key];
        return serializePgValue(val);
      })
    );

    return { columns, rows, rowCount: docs.length, command };
  }

  private handleShow(sql: string): QueryResult {
    return {
      columns: [createColumn('setting', '', 0)],
      rows: [['UniWire/MongoDB']],
      rowCount: 1,
      command: 'SELECT',
    };
  }
}

function likeToRegex(like: string): string {
  return like
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/%/g, '.*')
    .replace(/_/g, '.');
}

function inferMongoType(value: any): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string') return 'string';
  if (typeof value === 'number') return Number.isInteger(value) ? 'int' : 'double';
  if (typeof value === 'boolean') return 'bool';
  if (value instanceof Date) return 'date';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'object') {
    if (value._bsontype === 'ObjectId' || value.constructor?.name === 'ObjectId') return 'ObjectId';
    return 'object';
  }
  return 'unknown';
}
