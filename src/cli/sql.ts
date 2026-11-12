/**
 * `npx scribase sql "<script>"`: runs SQL against the project this folder is
 * connected to (the one `npx scribase init` wrote to `.scribase/project.json`).
 *
 * It exists so the first thing a new user tries after init works on an empty
 * database: create a table here, then query it from the app. The script runs
 * in one transaction on the control plane (`POST .../database/execute`), which
 * also makes the REST API see new tables at once. Destructive statements
 * (DROP, TRUNCATE, DELETE without WHERE, ...) only run with `--confirm`.
 *
 * The token comes from SCRIBASE_ACCESS_TOKEN, else the env file init wrote (a
 * temporary project's own agent token), else `scribase login`. It is never
 * printed.
 */

import { readEnvValue } from './envfile.js';
import { InitError, STATE_FILE } from './init.js';

const DEFAULT_API_URL = 'https://api.scribase.com';
/** Env files init may have written, most specific first. */
const ENV_FILES = ['.env.local', '.env'] as const;
/** Rows shown per statement in the human output. */
const ROWS_SHOWN = 20;
/** Command tags that change the schema the REST API serves. */
const SCHEMA_COMMAND = /^(CREATE|ALTER|DROP|COMMENT|GRANT|REVOKE)\b/;

export interface SqlOptions {
  query: string;
  json: boolean;
  confirm: boolean;
}

export interface SqlIo {
  cwd: string;
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
  readFile: (path: string) => string | null;
  credentials: () => { apiUrl?: string; token?: string };
}

export interface SqlStatementResult {
  index: number;
  command: string;
  statement: string;
  kind: string;
  affected_rows?: number | null;
  row_count?: number;
  rows?: Record<string, unknown>[];
}

export type SqlResult =
  | { ok: true; status: 'committed'; statements: SqlStatementResult[]; duration_ms: number }
  | { ok: true; status: 'confirmation_required'; destructive: { command: string; statement: string; reason: string }[] };

interface ProjectState {
  organization_id: string;
  project_id: string;
  environment_id: string;
  api_url?: string;
}

/** Parses `sql` arguments: one SQL script (or `--file <path>`), `--json`, `--confirm`. */
export function parseSqlArgs(argv: string[], readFile: (path: string) => string | null): SqlOptions {
  let json = false;
  let confirm = false;
  const parts: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    if (arg === '--json') json = true;
    else if (arg === '--confirm') confirm = true;
    else if (arg === '--file' || arg.startsWith('--file=')) {
      const path = arg.startsWith('--file=') ? arg.slice('--file='.length) : argv[++index];
      if (!path) throw new InitError('invalid_argument', '--file needs a path');
      const text = readFile(path);
      if (text === null) throw new InitError('file_not_found', `cannot read ${path}`);
      parts.push(text);
    } else if (arg.startsWith('--')) {
      throw new InitError('invalid_argument', `unknown option ${arg}`, 'run `npx scribase sql --help`');
    } else parts.push(arg);
  }
  const query = parts.join(' ').trim();
  if (!query) {
    throw new InitError('invalid_argument', 'no SQL given', 'run `npx scribase sql "select now()"`, or `--file <path>`');
  }
  return { query, json, confirm };
}

function join(root: string, relative: string): string {
  return `${root.replace(/\/+$/, '')}/${relative}`;
}

function readProject(io: SqlIo): ProjectState {
  const text = io.readFile(join(io.cwd, STATE_FILE));
  let state: Partial<ProjectState> | null = null;
  try {
    state = text ? (JSON.parse(text) as Partial<ProjectState>) : null;
  } catch {
    state = null;
  }
  if (!state?.organization_id || !state.project_id || !state.environment_id) {
    throw new InitError('not_initialized', 'this folder is not connected to a Scribase project', 'run `npx scribase init` here first');
  }
  return state as ProjectState;
}

function findToken(io: SqlIo): string | undefined {
  const fromEnv = io.env.SCRIBASE_ACCESS_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  for (const file of ENV_FILES) {
    const contents = io.readFile(join(io.cwd, file));
    const value = contents ? readEnvValue(contents, 'SCRIBASE_ACCESS_TOKEN')?.trim() : undefined;
    if (value) return value;
  }
  return io.credentials().token;
}

function failure(status: number, body: unknown): InitError {
  const value = (body ?? {}) as { code?: unknown; detail?: unknown };
  const code = typeof value.code === 'string' ? value.code : 'request_failed';
  const detail = typeof value.detail === 'string' ? value.detail : 'the request failed';
  const next =
    status === 401 || status === 403
      ? 'run `npx scribase login`, or `npx scribase init` again if the temporary project expired'
      : undefined;
  return new InitError(code, `${detail} (HTTP ${status})`, next);
}

/** Runs the script against this folder's project and returns what happened. */
export async function runSql(options: SqlOptions, io: SqlIo): Promise<SqlResult> {
  const project = readProject(io);
  const token = findToken(io);
  if (!token) {
    throw new InitError('not_signed_in', 'no Scribase token for this folder', 'run `npx scribase login`, or `npx scribase init` here');
  }
  const apiUrl = (io.env.SCRIBASE_API_URL ?? project.api_url ?? io.credentials().apiUrl ?? DEFAULT_API_URL).replace(/\/+$/, '');
  const path =
    `/v1/organizations/${encodeURIComponent(project.organization_id)}` +
    `/projects/${encodeURIComponent(project.project_id)}` +
    `/environments/${encodeURIComponent(project.environment_id)}/database/execute`;
  let response: Response;
  try {
    response = await io.fetch(`${apiUrl}${path}`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'user-agent': 'scribase-sql',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ query: options.query, ...(options.confirm ? { confirm: true } : {}) }),
    });
  } catch (error) {
    throw new InitError('network_error', `could not reach ${apiUrl}: ${(error as Error).message}`, 'check your connection or SCRIBASE_API_URL');
  }
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { detail: text.slice(0, 200) };
  }
  if (response.status !== 200) throw failure(response.status, body);
  const value = (body ?? {}) as Record<string, unknown>;
  if (value.status === 'confirmation_required') {
    return {
      ok: true,
      status: 'confirmation_required',
      destructive: Array.isArray(value.destructive) ? (value.destructive as { command: string; statement: string; reason: string }[]) : [],
    };
  }
  return {
    ok: true,
    status: 'committed',
    statements: Array.isArray(value.statements) ? (value.statements as SqlStatementResult[]) : [],
    duration_ms: typeof value.duration_ms === 'number' ? value.duration_ms : 0,
  };
}

/** The human-readable output of {@link runSql}. */
export function formatSql(result: SqlResult): string {
  if (result.status === 'confirmation_required') {
    return [
      'Nothing ran: these statements remove data.',
      ...result.destructive.map((entry) => `  - ${entry.command}: ${entry.reason} (${entry.statement})`),
      'Run the same command with --confirm to apply the whole script.',
      '',
    ].join('\n');
  }
  const lines = [`Done in ${result.duration_ms} ms (one transaction).`];
  for (const statement of result.statements) {
    if (statement.kind === 'rows' && Array.isArray(statement.rows)) {
      lines.push(`  ${statement.command}: ${statement.row_count ?? statement.rows.length} row(s)`);
      for (const row of statement.rows.slice(0, ROWS_SHOWN)) lines.push(`    ${JSON.stringify(row)}`);
    } else {
      const count = typeof statement.affected_rows === 'number' ? ` (${statement.affected_rows})` : '';
      lines.push(`  ${statement.command}${count}`);
    }
  }
  if (result.statements.some((statement) => SCHEMA_COMMAND.test(statement.command))) {
    lines.push('The REST API reloads its schema right after; if a query still says the table is not found, retry in a few seconds.');
  }
  lines.push('');
  return lines.join('\n');
}
