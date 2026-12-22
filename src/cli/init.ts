/**
 * `npx scribase init` — one command from an empty app to a live backend,
 * built for coding agents (Claude Code, Codex, Cursor, Windsurf) as much as
 * for people:
 *
 *   npx scribase init                         signed in (SCRIBASE_ACCESS_TOKEN or
 *                                             `scribase login`): create or reuse a project in
 *                                             your account. Not signed in: a temporary
 *                                             project for 72 hours, with a claim link to keep it
 *   npx scribase init --account               not signed in, but use an account: approve this
 *                                             app in the browser (no key is ever pasted)
 *   npx scribase init --watch                 also wait for the app's first request
 *
 * It detects the framework (Next.js, Expo, SvelteKit, Vite, plain Node), provisions or
 * reuses a project, writes the framework's env file with the right variable
 * names, installs `@supabase/supabase-js` (Scribase speaks its API), writes a
 * small client module, makes the project's first request itself (the sample
 * `todos` table read with the public key, returned as `first_request`), and
 * prints what to do next — as JSON with `--json`.
 *
 * All I/O goes through {@link InitIo} so the flow is testable offline.
 */

import { clientSource, conventionsFor, detectFramework, detectNative, installCommand, nativeNextSteps, packageManager } from './framework.js';
import type { Framework, FrameworkConventions, ProjectFacts } from './framework.js';
import { ensureDirIgnored, ensureIgnored, mergeEnv, readEnvValue } from './envfile.js';
import { solveChallenge } from './pow.js';
import { syncVercel } from './vercel.js';
import type { SpawnOutcome, VercelStatus, VercelTarget } from './vercel.js';
import { syncEas } from './eas.js';
import type { EasStatus, EasTarget } from './eas.js';

export const DEFAULT_API_URL = 'https://api.scribase.com';
const STATE_DIR = '.scribase';
export const STATE_FILE = `${STATE_DIR}/project.json`;
/** Where hosted Scribase runs (the control plane's temporary-project default too). */
export const DEFAULT_REGION = 'eu-frankfurt';
const ENVIRONMENT_ID = 'production';
/**
 * The first table of your own the next steps suggest (a new project only
 * holds the sample `todos` table). Row
 * level security is on and the read policy names a column (`is_public`), so
 * the public key reads only the rows marked public: a `using (true)` policy is
 * refused by the platform's SQL lint (`permissive_policy`). The grant is
 * explicit so the anon key can read it whatever the default privileges are.
 * No `!`, `$` or backticks: the line is pasted inside double quotes in any
 * shell. The control plane quotes the same script in its lint refusal
 * (`FIRST_TABLE_SQL` in `crates/control-api/src/adapters/sql_execute.rs`).
 */
export const FIRST_TABLE_SQL =
  "create table notes (id bigint generated always as identity primary key, body text not null, is_public boolean not null default false); " +
  "insert into notes (body, is_public) values ('hello from scribase', true); " +
  'alter table notes enable row level security; ' +
  'create policy notes_read on notes for select using (is_public); ' +
  'grant select on notes to anon, authenticated';
/** The sample table every freshly provisioned project is seeded with. */
export const SAMPLE_TABLE = 'todos';
/**
 * The curl that reads the sample table through the project's REST API
 * with the public (anon) key. The anon key is the one that ships in client
 * code, so printing it is safe; the service role key is never printed.
 */
export function firstRequestStep(apiUrl: string, anonKey: string): string {
  return `make your first request from any terminal (a new project comes with a sample todos table, so this returns two rows right away): curl "${apiUrl.replace(/\/+$/, '')}/rest/v1/${SAMPLE_TABLE}?select=*" -H "apikey: ${anonKey}"`;
}
/** What init's own first request returned (the sample table read with the public key). */
export interface FirstRequest {
  /** True when the REST API answered 200 with a JSON array. */
  ok: boolean;
  method: 'GET';
  url: string;
  /** HTTP status of the last attempt; 0 when the request never reached the API. */
  status: number;
  row_count: number;
  rows: unknown[];
  /** Why it did not work, when `ok` is false. */
  error?: string;
}
/** Rows kept in the result; the sample table holds two. */
const FIRST_REQUEST_MAX_ROWS = 20;
/** Attempts while a just-provisioned gateway route settles. */
const FIRST_REQUEST_ATTEMPTS = 5;
const FIRST_REQUEST_RETRY_MS = 1500;
const FIRST_REQUEST_TIMEOUT_MS = 10_000;

/**
 * Makes the project's first real request: reads the sample table through the
 * project's REST API with the public (anon) key, exactly what the app's client
 * will do. Never throws: init has already succeeded, and a failed read is
 * reported in the result with the curl to repeat it.
 */
export async function makeFirstRequest(io: InitIo, projectUrl: string, anonKey: string): Promise<FirstRequest> {
  const url = `${projectUrl.replace(/\/+$/, '')}/rest/v1/${SAMPLE_TABLE}?select=*`;
  let failed: FirstRequest = { ok: false, method: 'GET', url, status: 0, row_count: 0, rows: [], error: 'not attempted' };
  for (let attempt = 1; attempt <= FIRST_REQUEST_ATTEMPTS; attempt += 1) {
    try {
      const response = await io.fetch(url, {
        method: 'GET',
        headers: { accept: 'application/json', apikey: anonKey, 'user-agent': 'scribase-init' },
        signal: AbortSignal.timeout(FIRST_REQUEST_TIMEOUT_MS),
      });
      const text = await response.text();
      let parsed: unknown = null;
      try {
        parsed = text.length > 0 ? JSON.parse(text) : null;
      } catch {
        parsed = null;
      }
      if (response.status === 200 && Array.isArray(parsed)) {
        return { ok: true, method: 'GET', url, status: 200, row_count: parsed.length, rows: parsed.slice(0, FIRST_REQUEST_MAX_ROWS) };
      }
      failed = { ...failed, status: response.status, error: `HTTP ${response.status}: ${text.slice(0, 200)}` };
      // A refused key or a missing table will not change by asking again.
      if ([400, 401, 403].includes(response.status)) return failed;
    } catch (error) {
      failed = { ...failed, status: 0, error: error instanceof Error ? error.message : 'the request failed' };
    }
    if (attempt < FIRST_REQUEST_ATTEMPTS) await io.sleep(FIRST_REQUEST_RETRY_MS);
  }
  return failed;
}
export interface DatabaseConnection {
  /** `"supavisor"` (pooled, public) | `"neon"` (pooled via Neon) | `"off"` (no pooler on this deployment). */
  pooler: string;
  /** The environment's own Postgres URL — works with psql wherever this deployment's database network reaches. */
  direct: string;
  /** Pooled, transaction-mode URL for short-lived clients; `null` when no pooler is on. */
  transaction: string | null;
  /** Pooled, session-mode URL for tools needing session state (prepared statements, migrations); `null` when no pooler is on. */
  session: string | null;
  /** Set when pooling is off or the environment runs on Neon: explains which URL actually reaches this database from outside. */
  note: string | null;
}

/**
 * The environment's connection strings — the exact same route and shape a
 * claimed project's console reads (`GET .../pooler`, SN1.3): a temporary
 * project gets no special-cased, lesser answer. Never throws: this is a
 * courtesy on top of an already-provisioned project, so a lookup failure (the
 * pooler down, the route not yet reachable) is reported as `null`, not a
 * failed `init`.
 */
export async function fetchDatabaseConnection(
  api: Pick<Api, 'call'>,
  organizationId: string,
  projectId: string,
  environmentId: string,
): Promise<DatabaseConnection | null> {
  try {
    const response = await api.call<DatabaseConnection>(
      'GET',
      `/v1/organizations/${encodeURIComponent(organizationId)}/projects/${encodeURIComponent(projectId)}/environments/${encodeURIComponent(environmentId)}/pooler`,
    );
    return response.status === 200 ? response.body : null;
  } catch {
    return null;
  }
}

/**
 * Whether `host` could possibly be reached from outside this deployment's own
 * network. A real public DNS name always has at least one dot (`ep-x.neon.tech`,
 * `db.example.com`); a bare literal IPv4/IPv6 address is reachable too. A
 * single-label name with no dot (`pg-cow`, `db`, `worker`) is never a valid
 * public DNS name — on the single-box deployment it is the internal Docker
 * Compose service name for the Postgres forwarder, resolvable only from inside
 * that box's own network, confirmed live (GTM-41, 2026-12-22: `nc` times out
 * reaching the box's public IP on the same port `direct` names). Treating that
 * case as unreachable, rather than trusting the server's own `note`, is what
 * stops this quickstart telling a brand-new developer to do something that
 * cannot work.
 */
function isPubliclyReachableHost(host: string): boolean {
  if (host.includes(':')) return true; // IPv6 literal
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return true; // IPv4 literal
  return host.includes('.');
}

function directUrlHost(url: string): string | null {
  const match = /^postgres(?:ql)?:\/\/[^@]*@([^/:?]+)/.exec(url);
  return match ? match[1] : null;
}

/** The next-steps line for {@link DatabaseConnection}, or nothing when the lookup failed. */
export function connectionNextStep(connection: DatabaseConnection | null): string | null {
  if (!connection) return null;
  const psqlUrl = connection.session ?? connection.direct;
  const host = directUrlHost(psqlUrl);
  if (connection.pooler === 'off' && host !== null && !isPubliclyReachableHost(host)) {
    // The only URL this deployment has for this environment is an internal
    // address no outside psql/ORM/driver can ever reach — do not print it as
    // something to connect to. Point at the paths that do work instead: the
    // REST API (already proven by `first_request`) and the CLI's own SQL
    // passthrough, which runs inside the network that can reach it.
    return (
      'direct Postgres wire-protocol access is not available on this deployment yet ' +
      '(no pooler, and the environment\'s own database is on an internal network) — ' +
      'use the REST API (supabase-js/postgrest-js, already proven above) or `npx scribase sql "<SQL>"` instead'
    );
  }
  const reach = connection.note ? ` (${connection.note})` : ' (pooled, public)';
  return `connect psql or an ORM directly: ${psqlUrl}${reach}`;
}

/** How long `--watch` waits for the first request by default (seconds). */
const DEFAULT_WATCH_SECONDS = 600;

export interface InitOptions {
  yes: boolean;
  json: boolean;
  temp: boolean;
  name?: string;
  org?: string;
  region?: string;
  apiUrl?: string;
  token?: string;
  install: boolean;
  /** Seconds to wait for the database to become ready. */
  waitSeconds: number;
  /** With a device login: print the approval link and exit instead of waiting. */
  noWait: boolean;
  /** Push the keys into the linked Vercel project (default: on; `--no-vercel`). */
  vercel: boolean;
  /** Push the client-safe keys into the linked EAS project's env vars, Expo only (default: on; `--no-eas`). */
  eas: boolean;
  /** Not signed in: approve an account in the browser instead of a temporary project. */
  account: boolean;
  /** Wait for the app's first request after init (`--watch`). */
  watch: boolean;
  /** Seconds `--watch` waits. */
  watchSeconds: number;
  /**
   * The monthly amount (cents) the person approved for a project that adds to
   * the bill (`--confirm-billable`, from a `402 confirm_billable`; SB4).
   * Never implied by `--yes`.
   */
  confirmBillableCents?: number;
}

/** What {@link InitIo.login} returns: a token approved in the browser. */
export interface DeviceLoginOutcome {
  status: 'approved' | 'pending';
  token?: string;
  organizationId?: string;
  userCode?: string;
  verificationUriComplete?: string;
}

export interface InitIo {
  cwd: string;
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
  readFile: (path: string) => string | null;
  writeFile: (path: string, contents: string) => void;
  exists: (path: string) => boolean;
  run: (command: string, args: string[], cwd: string) => { ok: boolean; output: string };
  /** Runs a program without a shell, `input` on stdin (the signed-in `vercel` CLI). */
  spawn?: (command: string, args: string[], options: { cwd: string; input?: string }) => Promise<SpawnOutcome>;
  sleep: (ms: number) => Promise<void>;
  log: (line: string) => void;
  /** Stored CLI credentials (`scribase login`), if any. */
  credentials: () => { apiUrl?: string; token?: string };
  /**
   * Signs in through the browser (RFC 8628 device login) asking for write
   * access to `project`; absent in environments that cannot (then init asks
   * for `scribase login` or `--temp`).
   */
  login?: (apiUrl: string, request: { project: string; json: boolean; noWait: boolean }) => Promise<DeviceLoginOutcome>;
  /** Wall clock in milliseconds (for "Live in N s"); defaults to `Date.now`. */
  now?: () => number;
  /**
   * This machine's anonymous CLI install id (a random id stored next to the
   * credentials), sent as `?ref=` on claim links; absent or null to send none.
   */
  installId?: () => string | null;
}

export interface InitResult {
  ok: true;
  framework: Framework;
  temporary: boolean;
  reused: boolean;
  organization_id: string;
  project_id: string;
  environment_id: string;
  api_url: string;
  env_file: string;
  env_vars: string[];
  client_file: string | null;
  installed: boolean;
  claim_url?: string;
  expires_at?: number;
  /** `expires_at` as "2026-11-15 10:00 UTC": when a temporary project is deleted. */
  deleted_at_utc?: string;
  /** The one line to show a person: "Temporary project, deleted <date>. Keep it: <claim_url>". */
  keep?: string;
  /** Measured seconds from the start of init until the backend answered ready. */
  live_in_seconds: number;
  /**
   * The first request, made by init itself: the sample `todos` table read with
   * the public key. `ok: false` (with `error`) when the read did not work; the
   * project is still live.
   */
  first_request: FirstRequest;
  /** With `--watch`: when the app's first request was served (epoch seconds), or null if none came in time. */
  first_request_at?: number | null;
  /** What happened with the linked Vercel project (never fails init). */
  vercel: { status: VercelStatus | 'disabled'; targets: VercelTarget[]; project_id?: string; error?: string };
  /** What happened with the linked EAS project (never fails init; `disabled` for any non-Expo framework too). */
  eas: { status: EasStatus | 'disabled'; targets: EasTarget[]; project_id?: string; error?: string };
  /** The environment's Postgres connection strings, or `null` when the lookup failed (never fails init). */
  database_connection: DatabaseConnection | null;
  next_steps: string[];
}

export class InitError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly next?: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'InitError';
  }
}

interface Keys {
  api_url: string | null;
  anon_key: string;
  service_role_key?: string | null;
}

interface Provisioned {
  organization_id: string;
  project_id: string;
  environment_id: string;
  keys: Keys;
  reused: boolean;
  agentToken?: string;
  claimUrl?: string;
  expiresAt?: number;
  temporaryId?: string;
}

/** Parses `init` arguments. Unknown flags are an error, so typos never pass silently. */
export function parseInitArgs(argv: string[]): InitOptions {
  const options: InitOptions = {
    yes: false,
    json: false,
    temp: false,
    install: true,
    waitSeconds: 300,
    noWait: false,
    vercel: true,
    eas: true,
    account: false,
    watch: false,
    watchSeconds: DEFAULT_WATCH_SECONDS,
  };
  const valueFlags: Record<string, (value: string) => void> = {
    '--name': (value) => (options.name = value),
    '--org': (value) => (options.org = value),
    '--region': (value) => (options.region = value),
    '--api-url': (value) => (options.apiUrl = value),
    '--token': (value) => (options.token = value),
    '--confirm-billable': (value) => {
      const cents = Number(value);
      if (!Number.isInteger(cents) || cents < 0 || cents > 10_000_000) {
        throw new InitError(
          'invalid_argument',
          '--confirm-billable takes the monthly_delta_cents the API named (a whole number of cents)',
        );
      }
      options.confirmBillableCents = cents;
    },
    '--wait': (value) => {
      const seconds = Number(value);
      if (!Number.isInteger(seconds) || seconds < 0 || seconds > 3600) {
        throw new InitError('invalid_argument', '--wait takes a number of seconds (0 to 3600)');
      }
      options.waitSeconds = seconds;
    },
    '--watch-seconds': (value) => {
      const seconds = Number(value);
      if (!Number.isInteger(seconds) || seconds < 1 || seconds > 3600) {
        throw new InitError('invalid_argument', '--watch-seconds takes a number of seconds (1 to 3600)');
      }
      options.watch = true;
      options.watchSeconds = seconds;
    },
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    const [flag, inline] = arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
    if (flag === '--yes' || flag === '-y') options.yes = true;
    else if (flag === '--json') options.json = true;
    else if (flag === '--temp' || flag === '--temporary') options.temp = true;
    else if (flag === '--no-install') options.install = false;
    else if (flag === '--no-wait') options.noWait = true;
    else if (flag === '--no-vercel') options.vercel = false;
    else if (flag === '--no-eas') options.eas = false;
    else if (flag === '--account' || flag === '--login') options.account = true;
    else if (flag === '--watch') options.watch = true;
    else if (flag !== undefined && flag in valueFlags) {
      const value = inline ?? argv[++index];
      if (value === undefined || value.startsWith('--')) {
        throw new InitError('invalid_argument', `${flag} needs a value`);
      }
      valueFlags[flag]?.(value);
    } else {
      throw new InitError('invalid_argument', `unknown option ${arg}`, 'run `npx scribase init --help`');
    }
  }
  if (options.temp && options.account) {
    throw new InitError('invalid_argument', '--temp and --account exclude each other', 'pick one');
  }
  return options;
}

/** Lowercase letters, digits and hyphens, 3 to 40 characters, or `my-app`. */
export function projectSlug(value: string | undefined): string {
  const slug = (value ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return slug.length >= 3 ? slug : 'my-app';
}

function join(root: string, relative: string): string {
  return `${root.replace(/\/+$/, '')}/${relative}`;
}

class Api {
  constructor(
    private readonly io: InitIo,
    readonly baseUrl: string,
    private readonly token: string | undefined,
  ) {}

  async call<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: T }> {
    const init: RequestInit = {
      method,
      headers: {
        accept: 'application/json',
        'user-agent': 'scribase-init',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(this.token ? { authorization: `Bearer ${this.token}` } : {}),
        ...headers,
      },
    };
    if (body !== undefined) init.body = JSON.stringify(body);
    let response: Response;
    try {
      response = await this.io.fetch(`${this.baseUrl}${path}`, init);
    } catch (error) {
      throw new InitError('network_error', `could not reach ${this.baseUrl}: ${(error as Error).message}`, 'check --api-url or SCRIBASE_API_URL');
    }
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = text.length > 0 ? JSON.parse(text) : null;
    } catch {
      parsed = { detail: text.slice(0, 200) };
    }
    return { status: response.status, body: parsed as T };
  }
}

function problem(body: unknown): { code: string; detail: string } {
  const value = (body ?? {}) as { code?: unknown; detail?: unknown };
  return {
    code: typeof value.code === 'string' ? value.code : 'request_failed',
    detail: typeof value.detail === 'string' ? value.detail : 'the request failed',
  };
}

/**
 * The next step for a `402` on project create: a card (the free trial ended,
 * or was already used), or (SB4 and WP 3.6/3.8) the person's approval of what
 * the project adds, a spend cap, a plan's project cap or the agent project
 * limit.
 */
export function billingNextStep(problem: { code: string; detail: string }, consoleUrl: string): string {
  switch (problem.code) {
    case 'confirm_billable': {
      const cents = /monthly_delta_cents (\d+)/.exec(problem.detail)?.[1];
      return cents
        ? `this project adds $${(Number(cents) / 100).toFixed(Number(cents) % 100 === 0 ? 0 : 2)} a month; if the person approves, run this again with --confirm-billable ${cents}`
        : 'ask the person to approve the charge, then run this again with --confirm-billable <monthly_delta_cents>';
    }
    case 'spend_cap_reached':
      return `raise the monthly spend cap in Billing at ${consoleUrl}, or delete a project`;
    case 'plan_project_cap':
      return `switch plans in Billing at ${consoleUrl}, or delete a project`;
    case 'agent_project_limit':
      return `a person can raise the agent project limit in Billing at ${consoleUrl}`;
    case 'email_verification_required':
      return 'confirm your email address (the link we sent) to start the free trial, then run this again';
    default:
      return problem.detail.toLowerCase().includes('trial')
        ? `${problem.detail}: ${consoleUrl}/start, then run this again`
        : `add a card at ${consoleUrl}/start, then run this again`;
  }
}

/**
 * The console that belongs to an API origin: SCRIBASE_CONSOLE_URL when set,
 * else `api.<domain>` -> `console.<domain>`, else hosted Scribase's console.
 */
export function consoleUrlFor(apiUrl: string, env: Record<string, string | undefined>): string {
  const explicit = env.SCRIBASE_CONSOLE_URL?.trim();
  if (explicit) return explicit.replace(/\/+$/, '');
  try {
    const url = new URL(apiUrl);
    if (url.hostname.startsWith('api.')) {
      return `${url.protocol}//console.${url.hostname.slice('api.'.length)}`;
    }
  } catch {
    // fall through to the hosted console
  }
  return 'https://console.scribase.com';
}

function fail(status: number, body: unknown, next?: string): never {
  const { code, detail } = problem(body);
  throw new InitError(code, `${detail} (HTTP ${status})`, next);
}

function randomKey(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

async function waitUntil<T>(io: InitIo, seconds: number, probe: () => Promise<T | null>, what: string): Promise<T> {
  const deadline = Date.now() + seconds * 1000;
  let delay = 1000;
  for (;;) {
    const value = await probe();
    if (value !== null) return value;
    if (Date.now() >= deadline) {
      throw new InitError('timeout', `${what} is not ready yet`, 'run `npx scribase init` again in a minute; it picks up where it left off');
    }
    await io.sleep(delay);
    delay = Math.min(delay * 2, 5000);
  }
}

async function provisionTemporary(io: InitIo, api: Api, options: InitOptions): Promise<Provisioned> {
  const challenge = await api.call<{ challenge: string; bits: number }>('POST', '/v1/temporary-projects/challenge', {});
  if (challenge.status !== 200) {
    fail(challenge.status, challenge.body, 'sign up and run `npx scribase init` without --temp');
  }
  const bits = challenge.body.bits;
  const payload: Record<string, string> = { name: projectSlug(options.name ?? io.cwd.split('/').pop()) };
  if (bits > 0) {
    payload.challenge = challenge.body.challenge;
    payload.nonce = solveChallenge(challenge.body.challenge, bits);
  }
  const created = await api.call<{
    id: string;
    organization_id: string;
    project_id: string;
    environment_id: string;
    agent_token: string;
    claim_url: string;
    expires_at: number;
  }>('POST', '/v1/temporary-projects', payload);
  if (created.status !== 201) fail(created.status, created.body);
  const project = created.body;
  const agentApi = new Api(io, api.baseUrl, project.agent_token);
  const keys = await waitUntil(
    io,
    options.waitSeconds,
    async () => {
      const status = await agentApi.call<{ status: string; keys: Keys | null }>('GET', `/v1/temporary-projects/${project.id}`);
      if (status.status !== 200) fail(status.status, status.body);
      if (status.body.status === 'failed') {
        throw new InitError('provisioning_failed', 'the temporary database could not be created', 'try again, or sign up');
      }
      return status.body.status === 'ready' && status.body.keys ? status.body.keys : null;
    },
    'the temporary database',
  );
  return {
    organization_id: project.organization_id,
    project_id: project.project_id,
    environment_id: project.environment_id,
    keys,
    reused: false,
    agentToken: project.agent_token,
    claimUrl: project.claim_url,
    expiresAt: project.expires_at,
    temporaryId: project.id,
  };
}

/**
 * The claim link with `?ref=<install id>` before the `#<claim token>`
 * fragment, so the claim page can credit where the project came from. An
 * existing `ref` is kept; an invalid id is not added.
 */
/** `2026-11-15 10:00 UTC` from epoch seconds; the time a temporary project is deleted. */
export function deletedAtUtc(expiresAt: number): string {
  const iso = new Date(expiresAt * 1000).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

/**
 * The one line every surface prints for a temporary project, so the claim
 * link is never only inside `.scribase/project.json`:
 * "Temporary project, deleted 2026-11-15 10:00 UTC. Keep it: <claim_url>".
 * Found 2026-11-12: 69 temporary projects created, 0 claimed.
 */
export function temporaryNote(expiresAt: number | undefined, claimUrl: string): string {
  const when = expiresAt ? deletedAtUtc(expiresAt) : 'when it expires';
  return `Temporary project, deleted ${when}. Keep it: ${claimUrl}`;
}

export function claimUrlWithRef(claimUrl: string, ref: string | null | undefined): string {
  if (!ref || !/^[A-Za-z0-9_-]{8,64}$/.test(ref)) return claimUrl;
  const hash = claimUrl.indexOf('#');
  const base = hash < 0 ? claimUrl : claimUrl.slice(0, hash);
  const fragment = hash < 0 ? '' : claimUrl.slice(hash);
  if (/[?&]ref=/.test(base)) return claimUrl;
  return `${base}${base.includes('?') ? '&' : '?'}ref=${ref}${fragment}`;
}

/**
 * `--watch`: polls the environment's first served request (the gateway log
 * shipper records it) until it arrives or `seconds` pass. Never throws: a
 * watch that cannot read the answer reports `null`.
 */
async function watchFirstRequest(io: InitIo, api: Api, provisioned: Provisioned, seconds: number): Promise<number | null> {
  const path =
    `/v1/organizations/${encodeURIComponent(provisioned.organization_id)}` +
    `/projects/${encodeURIComponent(provisioned.project_id)}` +
    `/environments/${encodeURIComponent(provisioned.environment_id)}/first-request`;
  const now = io.now ?? Date.now;
  const deadline = now() + seconds * 1000;
  io.log(`Watching for your app's first request (up to ${seconds} s). Run your app now.`);
  for (;;) {
    let answer: { status: number; body: { first_request_at?: number | null } };
    try {
      answer = await api.call<{ first_request_at?: number | null }>('GET', path);
    } catch {
      return null;
    }
    if (answer.status !== 200) return null;
    const at = answer.body?.first_request_at;
    if (typeof at === 'number') return at;
    if (now() >= deadline) return null;
    await io.sleep(3000);
  }
}

async function environmentKeys(api: Api, organization: string, project: string, environment: string): Promise<Keys | null> {
  const path = `/v1/organizations/${encodeURIComponent(organization)}/projects/${encodeURIComponent(project)}/environments/${encodeURIComponent(environment)}`;
  const env = await api.call<{ phase?: string }>('GET', path);
  if (env.status === 404) return null;
  if (env.status !== 200) fail(env.status, env.body);
  if (env.body.phase === 'failed_recoverable') {
    throw new InitError('provisioning_failed', 'the database failed to provision', 'open the console to see why');
  }
  if (env.body.phase !== 'ready') return null;
  const keys = await api.call<Keys>('GET', `${path}/api-keys`);
  if (keys.status !== 200) fail(keys.status, keys.body);
  return keys.body;
}

async function provisionWithAccount(io: InitIo, api: Api, options: InitOptions): Promise<Provisioned> {
  let organization = options.org;
  if (!organization) {
    const orgs = await api.call<{ items?: { organization_id: string }[] }>('GET', '/v1/organizations');
    if (orgs.status === 401) {
      throw new InitError('unauthorized', 'the access token was refused', 'run `scribase login`, set SCRIBASE_ACCESS_TOKEN, or use --temp');
    }
    if (orgs.status !== 200) fail(orgs.status, orgs.body);
    organization = orgs.body.items?.[0]?.organization_id;
    if (!organization) {
      throw new InitError('no_organization', 'this account has no organization yet', 'finish sign-up in the console (it creates one), or use --temp');
    }
  }
  const project = projectSlug(options.name ?? io.cwd.split('/').pop());
  const region = options.region ?? DEFAULT_REGION;
  const put = await api.call('PUT', `/v1/organizations/${encodeURIComponent(organization)}/projects/${encodeURIComponent(project)}`, {
    region,
    postgres_major: 17,
    ...(options.confirmBillableCents === undefined ? {} : { confirm_billable_cents: options.confirmBillableCents }),
  });
  if (put.status === 402) {
    fail(put.status, put.body, billingNextStep(problem(put.body), consoleUrlFor(api.baseUrl, io.env)));
  }
  if (put.status !== 200 && put.status !== 201) fail(put.status, put.body);
  const created = await api.call(
    'POST',
    '/v1/environments',
    {
      organization_id: organization,
      project_id: project,
      environment_id: ENVIRONMENT_ID,
      kind: 'production',
      data_mode: 'schema_only',
      region,
      postgres_major: 17,
    },
    { 'idempotency-key': randomKey('init-env') },
  );
  const reused = created.status === 409;
  if (!reused && created.status !== 200 && created.status !== 201 && created.status !== 202) {
    fail(created.status, created.body);
  }
  const keys = await waitUntil(io, options.waitSeconds, () => environmentKeys(api, organization, project, ENVIRONMENT_ID), 'the database');
  return { organization_id: organization, project_id: project, environment_id: ENVIRONMENT_ID, keys, reused };
}

interface SavedState {
  organization_id: string;
  project_id: string;
  environment_id: string;
  api_url: string;
  temporary: boolean;
  claim_url?: string;
  expires_at?: number;
  /** The temporary project's id (`tmp_...`), for its status and claim routes. */
  temporary_id?: string;
}

function readState(io: InitIo): SavedState | null {
  const text = io.readFile(join(io.cwd, STATE_FILE));
  if (!text) return null;
  try {
    const value = JSON.parse(text) as SavedState;
    return value.organization_id && value.project_id && value.environment_id ? value : null;
  } catch {
    return null;
  }
}

function envValues(conventions: FrameworkConventions, provisioned: Provisioned, apiUrl: string): Record<string, string> {
  const projectUrl = provisioned.keys.api_url ?? '';
  const values: Record<string, string> = {
    [conventions.urlVar]: projectUrl,
    [conventions.anonKeyVar]: provisioned.keys.anon_key,
  };
  if (conventions.serviceRoleVar && provisioned.keys.service_role_key) {
    values[conventions.serviceRoleVar] = provisioned.keys.service_role_key;
  }
  values.SCRIBASE_API_URL = apiUrl;
  values.SCRIBASE_ORG = provisioned.organization_id;
  values.SCRIBASE_PROJECT = provisioned.project_id;
  values.SCRIBASE_ENV = provisioned.environment_id;
  if (provisioned.agentToken) {
    // The temporary project's own agent token (scoped to it, expires with it),
    // so the agent can keep running migrations and SQL.
    values.SCRIBASE_ACCESS_TOKEN = provisioned.agentToken;
  }
  return values;
}

/** Writes the keys into the linked Vercel project; never throws. */
async function pushToVercel(io: InitIo, provisioned: Provisioned, projectUrl: string): Promise<InitResult['vercel']> {
  const result = await syncVercel(io, {
    organization: provisioned.organization_id,
    project: provisioned.project_id,
    environment: provisioned.environment_id,
    apiUrl: projectUrl,
    anonKey: provisioned.keys.anon_key,
    serviceRoleKey: provisioned.keys.service_role_key ?? null,
  });
  return {
    status: result.status,
    targets: result.targets,
    ...(result.project_id ? { project_id: result.project_id } : {}),
    ...(result.error ? { error: result.error } : {}),
  };
}

/** Pushes the client-safe keys into the linked EAS project; never throws. Expo-only — callers must check the framework first. */
async function pushToEas(io: InitIo, provisioned: Provisioned, projectUrl: string): Promise<InitResult['eas']> {
  const result = await syncEas(io, { apiUrl: projectUrl, anonKey: provisioned.keys.anon_key });
  return {
    status: result.status,
    targets: result.targets,
    ...(result.project_id ? { project_id: result.project_id } : {}),
    ...(result.error ? { error: result.error } : {}),
  };
}

/** Runs `scribase init`. Throws {@link InitError} with a code and a next step. */
export async function runInit(initial: InitOptions, io: InitIo): Promise<InitResult> {
  let options = initial;
  const clock = io.now ?? Date.now;
  const startedAt = clock();
  const exists = (relative: string) => io.exists(join(io.cwd, relative));
  const packageText = io.readFile(join(io.cwd, 'package.json'));
  let packageJson: ProjectFacts['packageJson'] = null;
  if (packageText) {
    try {
      packageJson = JSON.parse(packageText) as ProjectFacts['packageJson'];
    } catch {
      throw new InitError('invalid_package_json', 'package.json is not valid JSON');
    }
  }
  const facts = { packageJson, exists };
  const framework = detectFramework(facts);
  // A Flutter, Swift, Android or Python project (PS2.4): the env file and
  // the project, but no JavaScript client and no npm install.
  const native = detectNative(facts);
  const conventions = conventionsFor(framework, facts);
  const stored = io.credentials();
  const apiUrl = (options.apiUrl ?? io.env.SCRIBASE_API_URL ?? stored.apiUrl ?? DEFAULT_API_URL).replace(/\/+$/, '');
  let token = options.token ?? io.env.SCRIBASE_ACCESS_TOKEN ?? stored.token;
  const state = readState(io);

  const envPath = join(io.cwd, conventions.envFile);
  const envContents = io.readFile(envPath) ?? '';

  let provisioned: Provisioned | null = null;
  if (state) {
    // Re-running init reuses this directory's project. A temporary project is
    // reached with its own agent token from the env file.
    const reuseToken = state.temporary ? (readEnvValue(envContents, 'SCRIBASE_ACCESS_TOKEN') ?? token) : token;
    if (reuseToken) {
      try {
        const api = new Api(io, apiUrl, reuseToken);
        const keys = await waitUntil(
          io,
          options.waitSeconds,
          () => environmentKeys(api, state.organization_id, state.project_id, state.environment_id),
          'the database',
        );
        provisioned = { ...state, keys, reused: true };
      } catch (error) {
        const gone = error instanceof InitError && ['unauthorized', 'forbidden', 'insufficient_scope', 'not_found'].includes(error.code);
        if (!(state.temporary && gone)) throw error;
        io.log('The temporary project of this directory expired: creating a new one.');
      }
    }
  }
  if (!provisioned && options.account && !token) {
    if (!io.login) {
      throw new InitError('not_signed_in', 'not signed in to Scribase', 'run `npx scribase login`, or drop --account for a 72-hour temporary project');
    }
    // Not signed in: ask the person to approve this app in the browser
    // instead of asking them for a key.
    const project = projectSlug(options.name ?? io.cwd.split('/').pop());
    const outcome = await io.login(apiUrl, { project, json: options.json, noWait: options.noWait });
    if (outcome.status === 'pending' || !outcome.token) {
      throw new InitError(
        'authorization_pending',
        `waiting for approval of code ${outcome.userCode ?? ''} at ${outcome.verificationUriComplete ?? 'the console'}`,
        `ask the person to open ${outcome.verificationUriComplete ?? 'the link'} and approve code ${outcome.userCode ?? ''}, then run this command again`,
        { user_code: outcome.userCode, verification_uri_complete: outcome.verificationUriComplete },
      );
    }
    token = outcome.token;
    if (!options.org && outcome.organizationId) options = { ...options, org: outcome.organizationId };
  }
  if (!provisioned) {
    if (options.temp || !token) {
      // Temporary-first: no account needed to see it work. Claiming it later
      // (sign up, free for 14 days, no card) keeps the same URL and keys.
      if (!options.temp) io.log('Not signed in: creating a temporary project (72 hours; claim it to keep it, or use --account).');
      // Signed in and asking for --temp: the token makes the platform count
      // this account's temporary projects, not the (office) address's.
      try {
        provisioned = await provisionTemporary(io, new Api(io, apiUrl, token ?? undefined), options);
      } catch (error) {
        // An expired or foreign stored token must not block a temporary
        // project, which needs no account at all: try once without it.
        const refused = error instanceof InitError && ['unauthorized', 'forbidden', 'insufficient_scope'].includes(error.code);
        if (!token || !refused) throw error;
        io.log('The saved token was refused: creating the temporary project without it.');
        provisioned = await provisionTemporary(io, new Api(io, apiUrl, undefined), options);
      }
    } else {
      provisioned = await provisionWithAccount(io, new Api(io, apiUrl, token), options);
    }
  }
  if (!provisioned.keys.api_url) {
    throw new InitError('no_project_url', 'the deployment did not report a project URL', 'ask the operator to set SCRIBASE_GATEWAY_BASE_URL_TEMPLATE');
  }
  const liveInSeconds = Math.max(0, Math.round((clock() - startedAt) / 100) / 10);
  let installId: string | null = null;
  try {
    installId = io.installId?.() ?? null;
  } catch {
    installId = null;
  }
  const claimUrl = provisioned.claimUrl ? claimUrlWithRef(provisioned.claimUrl, installId) : undefined;

  const values = envValues(conventions, provisioned, apiUrl);
  const temporary = Boolean(provisioned.agentToken) || Boolean(state?.temporary && provisioned.reused);
  const noteClaimUrl = claimUrl ?? state?.claim_url;
  const noteExpiresAt = provisioned.expiresAt ?? state?.expires_at;
  // The env file is gitignored below and already holds the agent token, so
  // the claim link (which is just as sensitive) belongs in the same place —
  // next to the keys the person will actually open.
  const notes = temporary && noteClaimUrl ? [temporaryNote(noteExpiresAt, noteClaimUrl)] : [];
  io.writeFile(envPath, mergeEnv(envContents, values, notes));
  // Ignore the env file (keys, the agent token) and .scribase/ (a temporary
  // project's claim link: whoever holds it can take the project over).
  const gitignorePath = join(io.cwd, '.gitignore');
  const currentIgnore = io.readFile(gitignorePath) ?? '';
  const withEnv = ensureIgnored(currentIgnore, conventions.envFile) ?? currentIgnore;
  const withState = ensureDirIgnored(withEnv, STATE_DIR) ?? withEnv;
  if (withState !== currentIgnore) io.writeFile(gitignorePath, withState);

  const saved: SavedState = {
    organization_id: provisioned.organization_id,
    project_id: provisioned.project_id,
    environment_id: provisioned.environment_id,
    api_url: apiUrl,
    temporary,
    ...(claimUrl ? { claim_url: claimUrl } : state?.claim_url ? { claim_url: state.claim_url } : {}),
    ...(provisioned.expiresAt ? { expires_at: provisioned.expiresAt } : state?.expires_at ? { expires_at: state.expires_at } : {}),
    ...(provisioned.temporaryId ? { temporary_id: provisioned.temporaryId } : state?.temporary_id ? { temporary_id: state.temporary_id } : {}),
  };
  io.writeFile(join(io.cwd, STATE_FILE), `${JSON.stringify(saved, null, 2)}\n`);

  // The backend is live and the env file is written: say so, with the claim
  // link, before anything slow (the Vercel push, the dependency install).
  // First-time visitors see a working URL within seconds (SG-D8).
  io.log(`Backend ready in ${liveInSeconds} s: ${provisioned.keys.api_url} (keys written to ${conventions.envFile})`);
  if (saved.claim_url && saved.temporary) {
    io.log(temporaryNote(saved.expires_at, saved.claim_url));
  }

  // The first request is made here, by init, not left as a line to copy: an
  // agent that stops after init has still read real rows from its backend.
  const firstRequest = await makeFirstRequest(io, provisioned.keys.api_url, provisioned.keys.anon_key);
  if (firstRequest.ok) {
    io.log(`First request: GET /rest/v1/${SAMPLE_TABLE}?select=* returned ${firstRequest.row_count} row${firstRequest.row_count === 1 ? '' : 's'}`);
    for (const row of firstRequest.rows) io.log(`  ${JSON.stringify(row)}`);
  } else {
    io.log(`First request did not work yet (${firstRequest.error ?? 'unknown'}); the curl in the next steps repeats it.`);
  }

  const vercel = options.vercel ? await pushToVercel(io, provisioned, provisioned.keys.api_url) : { status: 'disabled' as const, targets: [] };
  const eas =
    options.eas && framework === 'expo' ? await pushToEas(io, provisioned, provisioned.keys.api_url) : { status: 'disabled' as const, targets: [] };

  // The same connection-string route a claimed project's console reads
  // (SN1.3): a temporary project is never special-cased out of it. The token
  // this resolves to is the one already proven to work against this project
  // (the agent token for a temporary one, else the signed-in token).
  const connectionToken = provisioned.agentToken ?? (saved.temporary ? (readEnvValue(envContents, 'SCRIBASE_ACCESS_TOKEN') ?? token) : token);
  const databaseConnection = await fetchDatabaseConnection(
    new Api(io, apiUrl, connectionToken),
    provisioned.organization_id,
    provisioned.project_id,
    provisioned.environment_id,
  );

  let clientFile: string | null = null;
  if (!native && !exists(conventions.clientFile)) {
    io.writeFile(join(io.cwd, conventions.clientFile), clientSource(conventions));
    clientFile = conventions.clientFile;
  }

  let installed = false;
  const alreadyInstalled = Boolean(
    packageJson?.dependencies?.['@supabase/supabase-js'] ?? packageJson?.devDependencies?.['@supabase/supabase-js'],
  );
  if (options.install && packageJson && !alreadyInstalled) {
    const [command, args] = installCommand(packageManager(exists));
    io.log(`Installing @supabase/supabase-js with ${command} (your backend is already live)...`);
    let outcome = io.run(command, args, io.cwd);
    // npm refuses on peer-dependency conflicts (ERESOLVE) that don't affect
    // supabase-js; retry once with npm's own escape hatch before giving up.
    if (!outcome.ok && command === 'npm' && /ERESOLVE|legacy-peer-deps/.test(outcome.output)) {
      outcome = io.run(command, [...args, '--legacy-peer-deps'], io.cwd);
    }
    if (!outcome.ok) {
      throw new InitError('install_failed', `${command} ${args.join(' ')} failed: ${outcome.output.slice(-400)}`, `run \`${command} ${args.join(' ')}\` yourself`);
    }
    installed = true;
  } else if (alreadyInstalled) {
    installed = true;
  }

  const importPath = `./${conventions.clientFile.replace(/\.(ts|js|mjs)$/, '')}`;
  // The first line reaches the backend from any terminal, before a single
  // line of app code exists. It is the project's first real request.
  const repeatCurl = `curl "${firstRequest.url}" -H "apikey: ${provisioned.keys.anon_key}"`;
  const nextSteps = [
    firstRequest.ok
      ? `the first request is done: init read ${firstRequest.row_count} row${firstRequest.row_count === 1 ? '' : 's'} from the sample ${SAMPLE_TABLE} table with the public key (see first_request). Repeat it from any terminal: ${repeatCurl}`
      : firstRequestStep(provisioned.keys.api_url, provisioned.keys.anon_key),
    `import { supabase } from '${importPath}' and query it: await supabase.from('${SAMPLE_TABLE}').select()`,
    `create a table of your own: npx scribase sql "${FIRST_TABLE_SQL}"`,
    'more tables: `npx scribase sql "<SQL>"`, or tracked migrations with `npx scribase migrate new <name>` then `npx scribase migrate`, or the MCP server',
  ];
  const connectionStep = connectionNextStep(databaseConnection);
  if (connectionStep) nextSteps.push(connectionStep);
  if (native) {
    nextSteps.splice(1, 1, ...nativeNextSteps(native, provisioned));
  }
  if (!native && !packageJson) {
    nextSteps.unshift('run `npm init -y && npm install @supabase/supabase-js` (no package.json here)');
  }
  if (saved.claim_url) {
    nextSteps.push(
      `keep this project (deleted ${saved.expires_at ? deletedAtUtc(saved.expires_at) : 'when it expires'}): open ${saved.claim_url} — sign up, free for 14 days, no card; one project stays free after that; same URL and keys`,
    );
  }
  let firstRequestAt: number | null | undefined;
  if (options.watch) {
    const watchToken = provisioned.agentToken ?? (saved.temporary ? (readEnvValue(envContents, 'SCRIBASE_ACCESS_TOKEN') ?? token) : token);
    firstRequestAt = await watchFirstRequest(io, new Api(io, apiUrl, watchToken), provisioned, options.watchSeconds);
    if (firstRequestAt === null) {
      nextSteps.push('no request reached the backend yet: run your app, then `npx scribase doctor` if it still cannot connect');
    }
  }
  return {
    ok: true,
    framework,
    temporary: saved.temporary,
    reused: provisioned.reused,
    organization_id: provisioned.organization_id,
    project_id: provisioned.project_id,
    environment_id: provisioned.environment_id,
    api_url: provisioned.keys.api_url,
    env_file: conventions.envFile,
    env_vars: Object.keys(values),
    client_file: clientFile,
    installed,
    ...(saved.claim_url ? { claim_url: saved.claim_url } : {}),
    ...(saved.expires_at ? { expires_at: saved.expires_at, deleted_at_utc: deletedAtUtc(saved.expires_at) } : {}),
    ...(saved.claim_url && saved.temporary ? { keep: temporaryNote(saved.expires_at, saved.claim_url) } : {}),
    live_in_seconds: liveInSeconds,
    first_request: firstRequest,
    ...(firstRequestAt !== undefined ? { first_request_at: firstRequestAt } : {}),
    vercel,
    eas,
    database_connection: databaseConnection,
    next_steps: nextSteps,
  };
}
