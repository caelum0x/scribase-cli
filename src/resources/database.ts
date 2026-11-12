import type { HttpTransport } from '../client.js';
import { environmentPath } from './environments.js';
import type { EnvironmentRef } from './environments.js';

/** One column of an introspected table. Optional fields are omitted, never null. */
export interface DatabaseColumn {
  name: string;
  /** SQL type, e.g. `uuid`, `text`, `timestamptz`. */
  type: string;
  nullable: boolean;
  unique: boolean;
  /** `table(column)` this column references, when it is a foreign key. */
  references?: string;
  /** SQL default expression. */
  default?: string;
}

/** The access rule derived from the table's RLS policies. */
export type TableAccess =
  | { rule: 'owner'; column: string }
  | { rule: 'public_read'; owner_column: string }
  | {
      rule: 'tenant';
      column: string;
      membership_model: string;
      membership_tenant_column: string;
      membership_user_column: string;
    }
  | { rule: 'internal' };

export interface DatabaseTable {
  name: string;
  access: TableAccess;
  /** True when an anonymous (anon-key) client can read rows. */
  anonymous_readable: boolean;
  columns: DatabaseColumn[];
}

/** A fidelity or security note produced while introspecting. */
export interface DatabaseNote {
  model: string;
  kind: string;
  detail: string;
  /** The introspected model cannot represent this faithfully. */
  loses_information: boolean;
  /** The note is a security finding about the database (e.g. RLS disabled). */
  security_finding: boolean;
  column?: string;
}

/** Response of {@link DatabaseResource.tables}. */
export interface DatabaseTables {
  tables: DatabaseTable[];
  notes: DatabaseNote[];
  /** True when no note loses information. */
  faithful: boolean;
}

export interface QueryOptions {
  /** Row cap; the server clamps it to its own maximum. */
  limit?: number;
}

/** Rows from a `SELECT`/`WITH` statement, capped at `applied_limit`. */
export interface QueryRows<Row = Record<string, unknown>> {
  kind: 'rows';
  /** Total rows the statement produced. */
  row_count: number;
  /** Rows actually returned (≤ `applied_limit`). */
  returned: number;
  applied_limit: number;
  truncated: boolean;
  rows: Row[];
}

/** The text plan of an `EXPLAIN` (never `ANALYZE`). */
export interface QueryExplain {
  kind: 'explain';
  plan: string[];
}

export type QueryResult<Row = Record<string, unknown>> = QueryRows<Row> | QueryExplain;

export interface GenerateTypesOptions {
  /** Schemas to include, in order. Defaults to `['public']`. */
  schemas?: readonly string[];
}

/** Response of {@link DatabaseResource.generateTypes}. */
export interface EnvironmentTypes {
  /** A TypeScript module exporting `Database`, `Json`, `Tables<>`, `Enums<>` and `Constants`. */
  types: string;
  schemas: string[];
}

/**
 * Database — introspection and a bounded, read-only SQL console for one
 * environment. `query` accepts a single `SELECT`, `WITH`, or `EXPLAIN`; writes
 * and DDL are rejected before execution and again by the database's read-only
 * transaction. Schema changes go through `client.migrations`, never here.
 */
export class DatabaseResource {
  readonly #http: HttpTransport;

  constructor(http: HttpTransport) {
    this.#http = http;
  }

  /** `GET …/environments/{env}/database/tables` — public tables and access rules. */
  async tables(ref: EnvironmentRef): Promise<DatabaseTables> {
    const result = await this.#http.send<DatabaseTables>({
      method: 'GET',
      path: `${environmentPath(ref)}/database/tables`,
    });
    return result.data;
  }

  /**
   * `GET …/environments/{env}/types` — supabase-js `Database` types for the
   * environment, identical to `scribase gen types`. Write `result.types` to a
   * `.ts` file and pass `Database` to `createClient<Database>()`.
   */
  async generateTypes(ref: EnvironmentRef, options?: GenerateTypesOptions): Promise<EnvironmentTypes> {
    const schemas = options?.schemas ?? ['public'];
    if (schemas.length === 0 || schemas.some((schema) => schema.trim().length === 0 || schema.includes(','))) {
      throw new RangeError('schemas must be non-empty names without commas');
    }
    const result = await this.#http.send<EnvironmentTypes>({
      method: 'GET',
      path: `${environmentPath(ref)}/types`,
      query: { schema: schemas.join(',') },
    });
    return result.data;
  }

  /** `POST …/environments/{env}/database/query` — run one read-only statement. */
  async query<Row = Record<string, unknown>>(
    ref: EnvironmentRef,
    sql: string,
    options?: QueryOptions,
  ): Promise<QueryResult<Row>> {
    if (sql.trim().length === 0) {
      throw new RangeError('query must not be empty');
    }
    const result = await this.#http.send<QueryResult<Row>>({
      method: 'POST',
      path: `${environmentPath(ref)}/database/query`,
      body: {
        query: sql,
        ...(options?.limit !== undefined ? { limit: options.limit } : {}),
      },
    });
    return result.data;
  }
}
