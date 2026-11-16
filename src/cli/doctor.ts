/**
 * `npx scribase doctor` — checks that this app can reach its Scribase backend
 * and prints one fix per problem:
 *
 * - the project link (`.scribase/project.json`) and the env file exist;
 * - the URL and publishable (anon) key variables are set and well formed;
 * - the secret (service-role) key is not in a variable the framework ships to
 *   the browser or app bundle;
 * - the env file is ignored by git;
 * - the backend answers: Auth health and the REST API, with the app's key;
 * - a temporary project is not expired or about to expire.
 *
 * Values are never printed, only variable names. All I/O goes through
 * {@link DoctorIo} so the checks run offline in tests.
 */

import { conventionsFor, detectFramework } from './framework.js';
import type { Framework, ProjectFacts } from './framework.js';
import { ensureIgnored, readEnvValue } from './envfile.js';

export type CheckStatus = 'ok' | 'problem' | 'warning';

export interface DoctorCheck {
  id: string;
  status: CheckStatus;
  detail: string;
  /** One concrete fix, set for problems and warnings. */
  fix?: string;
}

export interface DoctorResult {
  ok: boolean;
  framework: Framework;
  env_file: string;
  checks: DoctorCheck[];
}

export interface DoctorIo {
  cwd: string;
  fetch: typeof fetch;
  readFile: (path: string) => string | null;
  exists: (path: string) => boolean;
  /** Wall clock in milliseconds. */
  now: () => number;
}

/** Prefixes a framework exposes to client bundles. */
const PUBLIC_PREFIXES = ['NEXT_PUBLIC_', 'EXPO_PUBLIC_', 'VITE_', 'PUBLIC_', 'REACT_APP_'];
const EXPIRY_WARNING_SECONDS = 24 * 3600;
const PROBE_TIMEOUT_MS = 8000;

interface State {
  temporary?: boolean;
  claim_url?: string;
  expires_at?: number;
  organization_id?: string;
  project_id?: string;
}

function join(root: string, relative: string): string {
  return `${root.replace(/\/+$/, '')}/${relative}`;
}

/** The JWT payload's `role`, or null when `value` is not a readable JWT. */
export function jwtRole(value: string): string | null {
  const parts = value.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const json = Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    const payload = JSON.parse(json) as { role?: unknown };
    return typeof payload.role === 'string' ? payload.role : null;
  } catch {
    return null;
  }
}

/** Whether `value` is shaped like a publishable key (a JWT, or an `sb_publishable_` key). */
export function looksLikePublicKey(value: string): boolean {
  return value.startsWith('sb_publishable_') || value.split('.').length === 3;
}

/** Every `NAME=value` pair in an env file (last one wins). */
export function envEntries(contents: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of contents.split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    const name = match?.[1];
    if (!name) continue;
    const value = readEnvValue(line, name);
    if (value !== undefined) out.set(name, value);
  }
  return out;
}

/** Public variables that hold a secret (service-role) key. */
export function leakedSecretVars(entries: Map<string, string>, serviceKey: string | undefined): string[] {
  const leaked: string[] = [];
  for (const [name, value] of entries) {
    if (!PUBLIC_PREFIXES.some((prefix) => name.startsWith(prefix)) || value.length === 0) continue;
    if ((serviceKey && value === serviceKey) || jwtRole(value) === 'service_role' || value.startsWith('sb_secret_')) {
      leaked.push(name);
    }
  }
  return leaked.sort();
}

async function probe(io: DoctorIo, url: string, key: string): Promise<{ status: number } | { error: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const response = await io.fetch(url, {
      method: 'GET',
      headers: { apikey: key, authorization: `Bearer ${key}`, accept: 'application/json', 'user-agent': 'scribase-doctor' },
      signal: controller.signal,
    });
    await response.text().catch(() => '');
    return { status: response.status };
  } catch (error) {
    return { error: (error as Error).name === 'AbortError' ? `no answer within ${PROBE_TIMEOUT_MS / 1000} s` : (error as Error).message };
  } finally {
    clearTimeout(timer);
  }
}

function readState(io: DoctorIo): State | null {
  const text = io.readFile(join(io.cwd, '.scribase/project.json'));
  if (!text) return null;
  try {
    return JSON.parse(text) as State;
  } catch {
    return null;
  }
}

function temporaryCheck(state: State, now: number): DoctorCheck | null {
  if (!state.temporary || !state.expires_at) return null;
  const left = state.expires_at - Math.floor(now / 1000);
  const keep = state.claim_url ? `open the claim link in .scribase/project.json (claim_url) and sign up: free for 14 days, no card, and one project stays free after that` : 'open the claim link init printed';
  if (left <= 0) {
    return {
      id: 'temporary_expiry',
      status: 'problem',
      detail: 'this temporary project expired and was deleted',
      fix: 'run `npx scribase init` again for a new one (or `npx scribase init --account` to use an account)',
    };
  }
  const hours = Math.floor(left / 3600);
  const minutes = Math.floor((left % 3600) / 60);
  const remaining = hours > 0 ? `${hours} h ${minutes} min` : `${minutes} min`;
  if (left < EXPIRY_WARNING_SECONDS) {
    return { id: 'temporary_expiry', status: 'warning', detail: `this temporary project is deleted in ${remaining}`, fix: `to keep it, ${keep}` };
  }
  return { id: 'temporary_expiry', status: 'ok', detail: `temporary project, deleted in ${remaining} unless claimed` };
}

/** Runs every check. Never throws for a failed check; each becomes a result line. */
export async function runDoctor(io: DoctorIo): Promise<DoctorResult> {
  const exists = (relative: string) => io.exists(join(io.cwd, relative));
  let packageJson: ProjectFacts['packageJson'] = null;
  const checks: DoctorCheck[] = [];
  const packageText = io.readFile(join(io.cwd, 'package.json'));
  if (packageText) {
    try {
      packageJson = JSON.parse(packageText) as ProjectFacts['packageJson'];
    } catch {
      checks.push({ id: 'package_json', status: 'problem', detail: 'package.json is not valid JSON', fix: 'fix the JSON syntax in package.json' });
    }
  }
  const facts = { packageJson, exists };
  const framework = detectFramework(facts);
  const conventions = conventionsFor(framework, facts);
  const done = (): DoctorResult => ({
    ok: checks.every((check) => check.status !== 'problem'),
    framework,
    env_file: conventions.envFile,
    checks,
  });

  const state = readState(io);
  checks.push(
    state
      ? { id: 'project_link', status: 'ok', detail: `linked to ${state.organization_id ?? '?'}/${state.project_id ?? '?'}` }
      : { id: 'project_link', status: 'warning', detail: 'no .scribase/project.json in this folder', fix: 'run `npx scribase init` here to link a backend' },
  );

  const envText = io.readFile(join(io.cwd, conventions.envFile));
  if (envText === null) {
    checks.push({ id: 'env_file', status: 'problem', detail: `${conventions.envFile} is missing`, fix: 'run `npx scribase init` to write it' });
    return done();
  }
  checks.push({ id: 'env_file', status: 'ok', detail: `${conventions.envFile} found` });
  const entries = envEntries(envText);

  const url = entries.get(conventions.urlVar) ?? '';
  let parsedUrl: URL | null = null;
  try {
    parsedUrl = url ? new URL(url) : null;
  } catch {
    parsedUrl = null;
  }
  if (!url) {
    checks.push({ id: 'url', status: 'problem', detail: `${conventions.urlVar} is not set`, fix: 'run `npx scribase init` to write it' });
  } else if (!parsedUrl || !/^https?:$/.test(parsedUrl.protocol)) {
    checks.push({ id: 'url', status: 'problem', detail: `${conventions.urlVar} is not a URL`, fix: 'run `npx scribase init` to rewrite it' });
  } else {
    checks.push({ id: 'url', status: 'ok', detail: `${conventions.urlVar} is set (${parsedUrl.host})` });
  }

  const anon = entries.get(conventions.anonKeyVar) ?? '';
  const anonRole = anon ? jwtRole(anon) : null;
  if (!anon) {
    checks.push({ id: 'anon_key', status: 'problem', detail: `${conventions.anonKeyVar} is not set`, fix: 'run `npx scribase init` to write it' });
  } else if (anonRole === 'service_role' || anon.startsWith('sb_secret_')) {
    checks.push({
      id: 'anon_key',
      status: 'problem',
      detail: `${conventions.anonKeyVar} holds the secret key, not the publishable one`,
      fix: 'rotate the secret key in the console (API keys), then run `npx scribase init` to write the publishable key',
    });
  } else if (!looksLikePublicKey(anon)) {
    checks.push({ id: 'anon_key', status: 'problem', detail: `${conventions.anonKeyVar} does not look like a key`, fix: 'run `npx scribase init` to rewrite it' });
  } else {
    checks.push({ id: 'anon_key', status: 'ok', detail: `${conventions.anonKeyVar} is set` });
  }

  const leaked = leakedSecretVars(entries, conventions.serviceRoleVar ? entries.get(conventions.serviceRoleVar) : undefined).filter(
    (name) => name !== conventions.anonKeyVar,
  );
  checks.push(
    leaked.length > 0
      ? {
          id: 'secret_exposure',
          status: 'problem',
          detail: `the secret key is in ${leaked.join(', ')}, which ships to the browser or app bundle`,
          fix: `remove ${leaked.join(', ')} and rotate the secret key in the console (API keys)`,
        }
      : { id: 'secret_exposure', status: 'ok', detail: 'no secret key in a public variable' },
  );

  const gitignore = io.readFile(join(io.cwd, '.gitignore')) ?? '';
  checks.push(
    ensureIgnored(gitignore, conventions.envFile) === null
      ? { id: 'gitignore', status: 'ok', detail: `${conventions.envFile} is ignored by git` }
      : { id: 'gitignore', status: 'problem', detail: `${conventions.envFile} is not in .gitignore`, fix: `add ${conventions.envFile} to .gitignore before you commit` },
  );

  if (state) {
    const expiry = temporaryCheck(state, io.now());
    if (expiry) checks.push(expiry);
    if (state.temporary && !entries.get('SCRIBASE_ACCESS_TOKEN')) {
      checks.push({
        id: 'agent_token',
        status: 'warning',
        detail: `SCRIBASE_ACCESS_TOKEN is not in ${conventions.envFile}, so migrations and SQL from this folder cannot reach the temporary project`,
        fix: 'run `npx scribase init` again to restore it',
      });
    }
  }

  if (parsedUrl && anon && looksLikePublicKey(anon)) {
    const base = url.replace(/\/+$/, '');
    const auth = await probe(io, `${base}/auth/v1/health`, anon);
    if ('error' in auth) {
      checks.push({ id: 'reach_auth', status: 'problem', detail: `could not reach ${parsedUrl.host}: ${auth.error}`, fix: 'check your network, then the URL; a paused project wakes on this request, so try again in a minute' });
    } else if (auth.status >= 200 && auth.status < 300) {
      checks.push({ id: 'reach_auth', status: 'ok', detail: 'Auth answers' });
    } else {
      checks.push({
        id: 'reach_auth',
        status: 'problem',
        detail: `Auth answered HTTP ${auth.status}`,
        fix: auth.status === 404 ? 'the project no longer exists: run `npx scribase init`' : 'wait a minute (the project may be starting) and run doctor again',
      });
    }
    const rest = await probe(io, `${base}/rest/v1/`, anon);
    if ('error' in rest) {
      checks.push({ id: 'reach_rest', status: 'problem', detail: `the REST API did not answer: ${rest.error}`, fix: 'try again in a minute; if it persists, open the project in the console' });
    } else if (rest.status === 401 || rest.status === 403) {
      checks.push({ id: 'reach_rest', status: 'problem', detail: `the REST API refused ${conventions.anonKeyVar} (HTTP ${rest.status})`, fix: 'the key belongs to another project or was rotated: run `npx scribase init` to rewrite it' });
    } else if (rest.status >= 500) {
      checks.push({ id: 'reach_rest', status: 'problem', detail: `the REST API answered HTTP ${rest.status}`, fix: 'wait a minute (the project may be starting) and run doctor again' });
    } else {
      checks.push({ id: 'reach_rest', status: 'ok', detail: 'the REST API accepts the key' });
    }
  }
  return done();
}

/** Plain-text report: one line per check, a fix under each problem. */
export function formatDoctor(result: DoctorResult): string {
  const mark: Record<CheckStatus, string> = { ok: 'ok     ', problem: 'PROBLEM', warning: 'warning' };
  const lines = result.checks.flatMap((check) => [
    `  ${mark[check.status]}  ${check.detail}`,
    ...(check.fix && check.status !== 'ok' ? [`           fix: ${check.fix}`] : []),
  ]);
  const problems = result.checks.filter((check) => check.status === 'problem').length;
  return [
    `scribase doctor (${result.framework}, ${result.env_file})`,
    ...lines,
    '',
    problems === 0 ? 'No problems found.' : `${problems} problem${problems === 1 ? '' : 's'} found.`,
    '',
  ].join('\n');
}
