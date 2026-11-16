/**
 * `npx scribase env [list|get [<environment>]] [--json]`: the environments
 * (production and its branches) of the project this folder is connected to.
 *
 *   npx scribase env                 list them; `*` marks this folder's one
 *   npx scribase env get             this folder's environment in detail
 *   npx scribase env get <id>        another one
 *
 * Read-only. The token is this folder's (see token.ts); it is never printed.
 */

import { InitError } from './init.js';
import { apiUrlFor, isId, requireProjectState, requireToken } from './project.js';
import type { ProjectIo } from './project.js';
import { refusedHint } from './token.js';

export const ENV_HELP = `Usage: npx scribase env [list] [--json] [--verbose]
       npx scribase env get [<environment>] [--json]

Lists the environments (production and its branches) of the project this
folder is connected to; \`*\` marks the one this folder uses. \`get\` prints one
in detail. Run \`npx scribase init\` here first. To create or remove a branch
environment use \`npx scribase branch\`.
`;

export interface Environment {
  organization_id: string;
  project_id: string;
  environment_id: string;
  kind?: string;
  phase?: string;
  region?: string;
  postgres_major?: number;
  data_mode?: string;
  parent_environment_id?: string;
  [key: string]: unknown;
}

export type EnvResult =
  | { ok: true; action: 'list'; organization_id: string; project_id: string; current: string; environments: Environment[] }
  | { ok: true; action: 'get'; current: boolean; environment: Environment };

export interface EnvOptions {
  action: 'list' | 'get';
  environment?: string;
  json: boolean;
}

export function parseEnvArgs(argv: string[]): EnvOptions {
  let json = false;
  const positional: string[] = [];
  for (const arg of argv) {
    if (arg === '--json') json = true;
    else if (arg.startsWith('--')) throw new InitError('invalid_argument', `unknown option ${arg}`, 'run `npx scribase env --help`');
    else positional.push(arg);
  }
  const [action = 'list', environment, ...extra] = positional;
  if (extra.length > 0 || (action !== 'list' && action !== 'get') || (action === 'list' && environment !== undefined)) {
    throw new InitError('invalid_argument', 'usage: env [list] | env get [<environment>]', 'run `npx scribase env --help`');
  }
  if (environment !== undefined && !isId(environment)) {
    throw new InitError('invalid_argument', `\`${environment}\` is not an environment id (lowercase letters, digits and dashes)`);
  }
  return { action, json, ...(environment === undefined ? {} : { environment }) };
}

async function getJson(io: ProjectIo, url: string, token: string, hint: string): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await io.fetch(url, {
      headers: { accept: 'application/json', 'user-agent': 'scribase-env', authorization: `Bearer ${token}` },
    });
  } catch (error) {
    throw new InitError('network_error', `could not reach ${new URL(url).origin}: ${(error as Error).message}`, 'check your connection or SCRIBASE_API_URL');
  }
  const text = await response.text();
  let body: Record<string, unknown> = {};
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    body = { detail: text.slice(0, 200) };
  }
  if (response.status !== 200) {
    const code = typeof body.code === 'string' ? body.code : 'request_failed';
    const detail = typeof body.detail === 'string' ? body.detail : 'the request failed';
    const refused = response.status === 401 || response.status === 403;
    throw new InitError(
      code,
      `${detail} (HTTP ${response.status})`,
      refused ? `run \`npx scribase login\`, or \`npx scribase init\` again if the temporary project expired.${hint}` : undefined,
    );
  }
  return body;
}

export async function runEnv(options: EnvOptions, io: ProjectIo): Promise<EnvResult> {
  const project = requireProjectState(io);
  const resolved = requireToken(io);
  const hint = refusedHint(resolved, io.env);
  const apiUrl = apiUrlFor(io, project);
  const organization = encodeURIComponent(project.organization_id);
  const projectId = encodeURIComponent(project.project_id);
  if (options.action === 'get') {
    const id = options.environment ?? project.environment_id;
    const body = await getJson(io, `${apiUrl}/v1/organizations/${organization}/projects/${projectId}/environments/${encodeURIComponent(id)}`, resolved.token, hint);
    return { ok: true, action: 'get', current: id === project.environment_id, environment: body as Environment };
  }
  const body = await getJson(io, `${apiUrl}/v1/environments?organization_id=${organization}&project_id=${projectId}&limit=200`, resolved.token, hint);
  const environments = Array.isArray(body.environments) ? (body.environments as Environment[]) : [];
  return {
    ok: true,
    action: 'list',
    organization_id: project.organization_id,
    project_id: project.project_id,
    current: project.environment_id,
    environments,
  };
}

function summary(environment: Environment): string {
  return [
    environment.kind ?? 'environment',
    environment.phase ?? 'unknown',
    environment.region,
    typeof environment.postgres_major === 'number' ? `Postgres ${environment.postgres_major}` : undefined,
  ]
    .filter(Boolean)
    .join(', ');
}

export function formatEnv(result: EnvResult): string {
  if (result.action === 'get') {
    const environment = result.environment;
    const lines = [`${environment.organization_id}/${environment.project_id}/${environment.environment_id}${result.current ? ' (this folder)' : ''}`];
    for (const key of ['kind', 'phase', 'region', 'postgres_major', 'data_mode', 'parent_environment_id', 'ttl_hours'] as const) {
      const value = environment[key];
      if (value !== undefined && value !== null) lines.push(`  ${key.padEnd(22)}${String(value)}`);
    }
    const expires = environment.expires_at_epoch_seconds;
    if (typeof expires === 'number') lines.push(`  ${'expires'.padEnd(22)}${new Date(expires * 1000).toISOString()}`);
    lines.push('');
    return lines.join('\n');
  }
  const lines = [`${result.organization_id}/${result.project_id}: ${result.environments.length} environment(s)`];
  const width = Math.max(0, ...result.environments.map((environment) => environment.environment_id.length));
  for (const environment of result.environments) {
    const mark = environment.environment_id === result.current ? '*' : ' ';
    lines.push(`${mark} ${environment.environment_id.padEnd(width)}  ${summary(environment)}`);
  }
  if (!result.environments.some((environment) => environment.environment_id === result.current)) {
    lines.push(`  (this folder points at \`${result.current}\`, which is not in the list)`);
  }
  lines.push('', '`npx scribase branch create <name>` adds a branch environment.', '');
  return lines.join('\n');
}
