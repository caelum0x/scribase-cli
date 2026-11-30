/**
 * `npx scribase undo`: restores the automatic snapshot Scribase takes right
 * before every migration this folder's project applies — the real pg_dump
 * backup/restore executor the backups screen's manual restore already uses
 * (`POST .../environments/{env}/undo`), not a new one invented here.
 *
 * Every `npx scribase migrate` apply (run or a single append) now snapshots
 * the environment first; `undo` finds the latest one not yet restored and
 * restores it. When the live environment already holds data — true for
 * every project this command is ever run against in practice — the restore
 * lands in a new sibling database on the same server rather than overwriting
 * the live one in place, same as any manual restore from the console's
 * backups screen. This command tries the one remaining step itself
 * (`POST .../restores/{id}/activate`, which makes that database the one the
 * environment serves) with this folder's own token, best effort: it
 * succeeds when that token has `project:*:admin` and the account has no MFA
 * factor (the common case for an agent-created or just-claimed project), and
 * otherwise prints the one manual step instead of failing the undo itself —
 * the data is already safely restored either way, nothing is lost.
 */

import { refusedHint, resolveToken } from './token.js';
import type { ResolvedToken } from './token.js';
import { readEnvValue } from './envfile.js';
import { InitError, STATE_FILE } from './init.js';
import { authenticatedApiUrl } from './apiOrigin.js';

const DEFAULT_API_URL = 'https://api.scribase.com';
/** Env files init may have written, most specific first. */
const ENV_FILES = ['.env.local', '.env'] as const;

export interface UndoOptions {
  json: boolean;
  /** Skip the best-effort `/restores/{id}/activate` call; just restore and report. */
  noActivate: boolean;
}

export interface UndoIo {
  cwd: string;
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
  readFile: (path: string) => string | null;
  credentials: () => { apiUrl?: string; token?: string };
}

export type UndoResult =
  | {
      ok: true;
      backup_id: string;
      restore_id: string;
      mode: 'in_place' | 'new_database';
      database: string;
      next_step: string;
      /** Set only when `mode === 'new_database'` and the best-effort activate call ran. */
      activated: boolean | null;
      activate_error: string | null;
    };

interface ProjectState {
  organization_id: string;
  project_id: string;
  environment_id: string;
  api_url?: string;
}

/** Parses `undo` arguments: only `--json` and `--no-activate`. */
export function parseUndoArgs(argv: string[]): UndoOptions {
  const unknown = argv.find((arg) => arg !== '--json' && arg !== '--no-activate');
  if (unknown) throw new InitError('invalid_argument', `unknown option ${unknown}`, 'run `npx scribase undo --help`');
  return { json: argv.includes('--json'), noActivate: argv.includes('--no-activate') };
}

function join(root: string, relative: string): string {
  return `${root.replace(/\/+$/, '')}/${relative}`;
}

function readProject(io: UndoIo): ProjectState {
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

function failure(status: number, body: unknown, hint = ''): InitError {
  const value = (body ?? {}) as { code?: unknown; detail?: unknown };
  const code = typeof value.code === 'string' ? value.code : 'request_failed';
  const detail = typeof value.detail === 'string' ? value.detail : 'the request failed';
  const next =
    status === 401 || status === 403
      ? 'run `npx scribase login`, or `npx scribase init` again if the temporary project expired'
      : status === 404 && code === 'nothing_to_undo'
        ? 'run `npx scribase migrate` first; a snapshot is taken before every apply'
        : undefined;
  return new InitError(code, `${detail} (HTTP ${status})`, next && hint ? `${next}.${hint}` : next);
}

function environmentPath(project: ProjectState, rest: string): string {
  return (
    `/v1/organizations/${encodeURIComponent(project.organization_id)}` +
    `/projects/${encodeURIComponent(project.project_id)}` +
    `/environments/${encodeURIComponent(project.environment_id)}/${rest}`
  );
}

/** Restores the latest un-restored pre-apply snapshot, then (unless `--no-activate` or
 * it landed in place already) tries the one remaining activate step itself, best effort. */
export async function runUndo(options: UndoOptions, io: UndoIo): Promise<UndoResult> {
  const project = readProject(io);
  const resolved: ResolvedToken | undefined = resolveToken(io);
  const token = resolved?.token;
  if (!token) {
    throw new InitError('not_signed_in', 'no Scribase token for this folder', 'run `npx scribase login`, or `npx scribase init` here');
  }
  const apiUrl = authenticatedApiUrl(io, project.api_url);
  const headers = {
    accept: 'application/json',
    'content-type': 'application/json',
    'user-agent': 'scribase-undo',
    authorization: `Bearer ${token}`,
  };

  let response: Response;
  try {
    response = await io.fetch(`${apiUrl}${environmentPath(project, 'undo')}`, { method: 'POST', headers, body: '{}' });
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
  if (response.status !== 200) throw failure(response.status, body, refusedHint(resolved, io.env));
  const value = (body ?? {}) as Partial<{
    backup_id: string;
    restore_id: string;
    mode: 'in_place' | 'new_database';
    database: string;
    next_step: string;
  }>;
  if (!value.backup_id || !value.restore_id || !value.mode || value.database === undefined || !value.next_step) {
    throw failure(response.status, body, refusedHint(resolved, io.env));
  }

  let activated: boolean | null = null;
  let activateError: string | null = null;
  if (value.mode === 'new_database' && !options.noActivate) {
    try {
      const activateResponse = await io.fetch(`${apiUrl}${environmentPath(project, `restores/${encodeURIComponent(value.restore_id)}/activate`)}`, {
        method: 'POST',
        headers,
      });
      const activateText = await activateResponse.text();
      if (activateResponse.status === 200) {
        activated = true;
      } else {
        activated = false;
        let activateBody: unknown = null;
        try {
          activateBody = activateText ? JSON.parse(activateText) : null;
        } catch {
          activateBody = { detail: activateText.slice(0, 200) };
        }
        activateError = failure(activateResponse.status, activateBody).message;
      }
    } catch (error) {
      activated = false;
      activateError = `could not reach ${apiUrl}: ${(error as Error).message}`;
    }
  }

  return {
    ok: true,
    backup_id: value.backup_id,
    restore_id: value.restore_id,
    mode: value.mode,
    database: value.database,
    next_step: value.next_step,
    activated,
    activate_error: activateError,
  };
}

/** The human-readable output of {@link runUndo}. */
export function formatUndo(result: UndoResult): string {
  const lines: string[] = [`Restored pre-migration snapshot ${result.backup_id}.`];
  if (result.mode === 'in_place') {
    lines.push('The environment already serves the restored data.');
  } else if (result.activated === true) {
    lines.push(`Activated: the environment now serves ${result.database}, the restored database.`);
  } else if (result.activated === false) {
    lines.push(`Restored into ${result.database}, but could not activate it automatically: ${result.activate_error}`);
    lines.push(result.next_step);
  } else {
    lines.push(result.next_step);
  }
  lines.push('');
  return lines.join('\n');
}
