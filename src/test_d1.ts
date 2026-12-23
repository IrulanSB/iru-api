// Test-only in-memory D1 adapter backed by Node's built-in SQLite (Node >= 22.5).
import { createRequire } from 'node:module';
import type {
  D1DatabaseLike,
  D1PreparedStatementLike,
  D1ResultLike,
} from './core';

const require = createRequire(import.meta.url);
// Loaded through createRequire so Vite's module resolver does not try to resolve node:sqlite.
const { DatabaseSync } = require('node:sqlite') as {
  DatabaseSync: new (path: string) => any;
};

class SqlitePreparedStatement implements D1PreparedStatementLike {
  constructor(
    private readonly db: any,
    private readonly sql: string,
    private readonly params: unknown[] = [],
  ) {}

  bind(...values: unknown[]): D1PreparedStatementLike {
    return new SqlitePreparedStatement(this.db, this.sql, values);
  }

  async first<T = Record<string, unknown>>(columnName?: string): Promise<T | null> {
    const row = this.db.prepare(this.sql).get(...this.params) as Record<string, unknown> | undefined;
    if (row === undefined || row === null) return null;
    if (columnName) return (row[columnName] ?? null) as T | null;
    return row as T;
  }

  async all<T = Record<string, unknown>>(): Promise<D1ResultLike<T>> {
    const rows = this.db.prepare(this.sql).all(...this.params) as T[];
    return { success: true, results: rows };
  }

  async run(): Promise<D1ResultLike> {
    const info = this.db.prepare(this.sql).run(...this.params);
    return {
      success: true,
      meta: {
        changes: Number(info?.changes ?? 0),
        last_row_id: Number(info?.lastInsertRowid ?? 0),
      },
    };
  }

  /** Internal helper used by batch so statements execute synchronously by type. */
  runSync(): D1ResultLike {
    const info = this.db.prepare(this.sql).run(...this.params);
    return {
      success: true,
      meta: {
        changes: Number(info?.changes ?? 0),
        last_row_id: Number(info?.lastInsertRowid ?? 0),
      },
    };
  }
}

export class SqliteD1 implements D1DatabaseLike {
  readonly raw: any;

  constructor(seedSql?: string) {
    this.raw = new DatabaseSync(':memory:');
    if (seedSql) this.raw.exec(seedSql);
  }

  prepare(query: string): D1PreparedStatementLike {
    return new SqlitePreparedStatement(this.raw, query);
  }

  async batch<T = Record<string, unknown>>(
    statements: D1PreparedStatementLike[],
  ): Promise<Array<D1ResultLike<T>>> {
    const results: Array<D1ResultLike<T>> = [];
    for (const statement of statements) {
      results.push((statement as SqlitePreparedStatement).runSync() as D1ResultLike<T>);
    }
    return results;
  }

  async exec(query: string): Promise<unknown> {
    this.raw.exec(query);
    return undefined;
  }
}
