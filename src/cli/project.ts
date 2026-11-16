/**
 * The project this folder is connected to (`.scribase/project.json`, written
 * by `npx scribase init`), the API origin and the token for it. Shared by the
 * folder-scoped commands `env` and `branch`.
 */

import { InitError, STATE_FILE } from './init.js';
import { resolveToken } from './token.js';
import type { ResolvedToken, TokenIo } from './token.js';

export const DEFAULT_API_URL = 'https://api.scribase.com';

export interface ProjectState {
  organization_id: string;
  project_id: string;
  environment_id: string;
  api_url?: string;
}

export interface ProjectIo extends TokenIo {
  fetch: typeof fetch;
}

export function joinPath(root: string, relative: string): string {
  return `${root.replace(/\/+$/, '')}/${relative}`;
}

/** The folder's project, or `null` when `init` has not run here. */
export function readProjectState(io: Pick<ProjectIo, 'cwd' | 'readFile'>): ProjectState | null {
  const text = io.readFile(joinPath(io.cwd, STATE_FILE));
  try {
    const state = text ? (JSON.parse(text) as Partial<ProjectState>) : null;
    return state?.organization_id && state.project_id && state.environment_id ? (state as ProjectState) : null;
  } catch {
    return null;
  }
}

export function requireProjectState(io: Pick<ProjectIo, 'cwd' | 'readFile'>): ProjectState {
  const state = readProjectState(io);
  if (!state) {
    throw new InitError('not_initialized', 'this folder is not connected to a Scribase project', 'run `npx scribase init` here first');
  }
  return state;
}

export function apiUrlFor(io: ProjectIo, project?: ProjectState | null): string {
  return (io.env.SCRIBASE_API_URL ?? project?.api_url ?? io.credentials().apiUrl ?? DEFAULT_API_URL).replace(/\/+$/, '');
}

export function requireToken(io: ProjectIo): ResolvedToken {
  const resolved = resolveToken(io);
  if (!resolved) {
    throw new InitError('not_signed_in', 'no Scribase token for this folder', 'run `npx scribase login`, or `npx scribase init` here');
  }
  return resolved;
}

/** Ids are lowercase letters, digits, dashes and underscores. */
export function isId(value: string): boolean {
  return /^[a-z0-9_][a-z0-9_-]{0,62}$/.test(value);
}
