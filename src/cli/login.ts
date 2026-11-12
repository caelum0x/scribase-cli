/**
 * `npx scribase login` — sign in without pasting a key, through the OAuth 2.0
 * Device Authorization Grant (RFC 8628):
 *
 *   1. POST /v1/oauth/device/code → a user code (SCRB-7F3K-Q2MX) and a URL.
 *   2. The person opens the URL, signs in, checks the code, picks the
 *      organization, project, access and lifetime, and approves.
 *   3. This command polls POST /v1/oauth/token and receives a scoped,
 *      expiring agent token (`scb_agt_…`), stores it (OS keychain, else a
 *      0600 file) and never prints it.
 *
 * For coding agents: `--json` prints `{"event":"device_authorization",...}`
 * immediately, then one final JSON line. `--no-wait` prints the prompt and
 * exits; running `login` again resumes the same request. The pending request
 * is stored in the same format as the Rust CLI's, so either can finish it.
 *
 * All I/O goes through {@link LoginIo} so the flow is testable offline.
 */

export const GRANT_TYPE = 'urn:ietf:params:oauth:grant-type:device_code';
export const DEFAULT_SCOPE = 'project:write sql:write migrations:write functions:deploy branches:write';

export interface LoginOptions {
  apiUrl?: string;
  json: boolean;
  noWait: boolean;
  browser: boolean;
  scopes: string[];
  name?: string;
}

export interface LoginIo {
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
  sleep: (ms: number) => Promise<void>;
  /** Unix milliseconds. */
  now: () => number;
  /** A human-readable line (stderr in --json mode). */
  log: (line: string) => void;
  /** One machine-readable JSON line on stdout. */
  emit: (value: unknown) => void;
  openBrowser: (url: string) => void;
  /** Whether a person is at the terminal (a TTY). */
  interactive: boolean;
  /** Stores the token; returns where it went. Never prints the token. */
  store: (apiUrl: string, token: string) => string;
  pending: { read: () => string | null; write: (text: string) => void; clear: () => void };
  /** The API URL stored by an earlier login, if any. */
  storedApiUrl?: () => string | undefined;
}

export interface Pending {
  api_url: string;
  device_code: string;
  user_code: string;
  verification_uri: string;
  verification_uri_complete: string;
  /** Unix seconds. */
  expires_at: number;
  interval: number;
}

export interface Grant {
  access_token: string;
  expires_in?: number;
  scope: string;
  organization_id: string;
  project_id: string;
}

export interface LoginResult {
  ok: true;
  status: 'approved' | 'pending';
  user_code?: string;
  verification_uri_complete?: string;
  organization_id?: string;
  project_id?: string;
  scopes?: string[];
  expires_at?: number | null;
  stored_in?: string;
  next?: string;
  /** Only returned to in-process callers (init), never printed. */
  token?: string;
}

export class LoginError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'LoginError';
  }
}

export const DEFAULT_API_URL = 'https://api.scribase.com';

/** Parses `login` arguments. */
export function parseLoginArgs(argv: string[]): LoginOptions {
  const options: LoginOptions = { json: false, noWait: false, browser: true, scopes: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    const [flag, inline] = arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
    const value = (): string => {
      const next = inline ?? argv[++index];
      if (next === undefined || next.startsWith('--')) throw new LoginError('invalid_argument', `${flag} needs a value`);
      return next;
    };
    if (flag === '--json') options.json = true;
    else if (flag === '--no-wait') options.noWait = true;
    else if (flag === '--no-browser') options.browser = false;
    else if (flag === '--api-url') options.apiUrl = value();
    else if (flag === '--name') options.name = value();
    else if (flag === '--scope') options.scopes.push(...value().split(/[\s,]+/).filter(Boolean));
    else if (flag === '--token' || flag === '--with-token') {
      throw new LoginError('invalid_argument', 'the npm CLI signs in through the browser only; never paste a key', {
        next: 'run `npx scribase login` and approve the code in the browser',
      });
    } else throw new LoginError('invalid_argument', `unknown option ${arg}`);
  }
  return options;
}

export function renderPending(pending: Pending): string {
  return [
    `api_url=${pending.api_url}`,
    `device_code=${pending.device_code}`,
    `user_code=${pending.user_code}`,
    `verification_uri=${pending.verification_uri}`,
    `verification_uri_complete=${pending.verification_uri_complete}`,
    `expires_at=${pending.expires_at}`,
    `interval=${pending.interval}`,
    '',
  ].join('\n');
}

export function parsePending(text: string): Pending | null {
  const values = new Map<string, string>();
  for (const line of text.split('\n')) {
    const at = line.indexOf('=');
    if (at > 0) values.set(line.slice(0, at).trim(), line.slice(at + 1).trim());
  }
  const get = (key: string) => values.get(key) || undefined;
  const expires = Number(get('expires_at'));
  const interval = Number(get('interval'));
  const [api_url, device_code, user_code, verification_uri, verification_uri_complete] = [
    get('api_url'),
    get('device_code'),
    get('user_code'),
    get('verification_uri'),
    get('verification_uri_complete'),
  ];
  if (!api_url || !device_code || !user_code || !verification_uri || !verification_uri_complete) return null;
  if (!Number.isFinite(expires) || !Number.isFinite(interval)) return null;
  return { api_url, device_code, user_code, verification_uri, verification_uri_complete, expires_at: expires, interval };
}

function form(fields: Record<string, string>): string {
  return new URLSearchParams(fields).toString();
}

async function post(io: LoginIo, url: string, fields: Record<string, string>): Promise<{ status: number; body: Record<string, unknown> }> {
  let response: Response;
  try {
    response = await io.fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json', 'user-agent': 'scribase-login' },
      body: form(fields),
    });
  } catch (error) {
    throw new LoginError('network_error', `could not reach ${url}: ${(error as Error).message}`);
  }
  const text = await response.text();
  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = text ? JSON.parse(text) : {};
    if (parsed && typeof parsed === 'object') body = parsed as Record<string, unknown>;
  } catch {
    body = { error_description: text.slice(0, 200) };
  }
  return { status: response.status, body };
}

const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
const integer = (value: unknown): number | undefined => (typeof value === 'number' && Number.isInteger(value) ? value : undefined);

function defaultClientName(env: Record<string, string | undefined>): string {
  if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT) return 'Claude Code (npx scribase)';
  if (env.CURSOR_TRACE_ID) return 'Cursor (npx scribase)';
  if (env.CODEX_SANDBOX || env.CODEX_HOME) return 'Codex (npx scribase)';
  return 'Scribase CLI (npx scribase)';
}

/** Starts a device login, or resumes the stored one for this API URL. */
export async function startDeviceLogin(apiUrl: string, options: LoginOptions, io: LoginIo): Promise<Pending> {
  const nowSeconds = Math.floor(io.now() / 1000);
  const stored = io.pending.read();
  const resumed = stored ? parsePending(stored) : null;
  if (resumed && resumed.api_url === apiUrl && resumed.expires_at > nowSeconds + 5) return resumed;
  const scope = options.scopes.length > 0 ? options.scopes.join(' ') : DEFAULT_SCOPE;
  const name = (options.name ?? defaultClientName(io.env)).replace(/[\u0000-\u001f]/g, '').slice(0, 80);
  const answer = await post(io, `${apiUrl}/v1/oauth/device/code`, { client_id: 'scribase-cli', client_name: name, scope });
  const b = answer.body;
  const [device_code, user_code, verification_uri, verification_uri_complete] = [
    text(b.device_code),
    text(b.user_code),
    text(b.verification_uri),
    text(b.verification_uri_complete),
  ];
  if (answer.status !== 200 || !device_code || !user_code || !verification_uri || !verification_uri_complete) {
    throw new LoginError(
      text(b.error) ?? text(b.code) ?? 'device_code_failed',
      `could not start the login: ${text(b.error_description) ?? text(b.detail) ?? `HTTP ${answer.status}`}`,
    );
  }
  const pending: Pending = {
    api_url: apiUrl,
    device_code,
    user_code,
    verification_uri,
    verification_uri_complete,
    expires_at: nowSeconds + (integer(b.expires_in) ?? 600),
    interval: integer(b.interval) ?? 5,
  };
  io.pending.write(renderPending(pending));
  return pending;
}

const FINAL_MESSAGES: Record<string, string> = {
  access_denied: 'the login was denied in the console',
  expired_token: 'the code expired before it was approved; run `npx scribase login` again',
  invalid_grant: 'this login was already used or is unknown; run `npx scribase login` again',
};

type PollAnswer = { grant: Grant } | { wait: number | null };

/** One token request: the grant, or how long to wait (`slow_down` may name a new interval). */
async function pollOnce(pending: Pending, io: LoginIo): Promise<PollAnswer> {
  const answer = await post(io, `${pending.api_url}/v1/oauth/token`, { grant_type: GRANT_TYPE, device_code: pending.device_code });
  const b = answer.body;
  const token = text(b.access_token);
  if (answer.status === 200 && token) {
    const grant: Grant = {
      access_token: token,
      scope: text(b.scope) ?? '',
      organization_id: text(b.organization_id) ?? '',
      project_id: text(b.project_id) ?? '',
    };
    const expiresIn = integer(b.expires_in);
    if (expiresIn !== undefined) grant.expires_in = expiresIn;
    return { grant };
  }
  const code = text(b.error) ?? text(b.code) ?? `http_${answer.status}`;
  if (code === 'authorization_pending') return { wait: null };
  if (code === 'slow_down') return { wait: integer(b.interval) ?? -1 };
  throw new LoginError(code, FINAL_MESSAGES[code] ?? text(b.error_description) ?? text(b.detail) ?? `the token endpoint answered HTTP ${answer.status}`);
}

/** Polls until the person decides. Honors `slow_down` (the new interval, else +5 s). */
export async function pollDeviceLogin(pending: Pending, io: LoginIo): Promise<Grant> {
  let interval = Math.min(Math.max(pending.interval, 1), 60);
  for (;;) {
    if (io.now() / 1000 >= pending.expires_at) {
      throw new LoginError('expired_token', FINAL_MESSAGES.expired_token ?? 'expired');
    }
    await io.sleep(interval * 1000);
    const answer = await pollOnce(pending, io);
    if ('grant' in answer) return answer.grant;
    if (answer.wait !== null) interval = Math.min(Math.max(answer.wait < 0 ? interval + 5 : answer.wait, 1), 60);
  }
}

function promptEvent(pending: Pending, nowMs: number): Record<string, unknown> {
  return {
    event: 'device_authorization',
    verification_uri: pending.verification_uri,
    verification_uri_complete: pending.verification_uri_complete,
    user_code: pending.user_code,
    expires_in: Math.max(0, pending.expires_at - Math.floor(nowMs / 1000)),
    message: `Ask the person to open ${pending.verification_uri_complete} and approve code ${pending.user_code}. Never ask them for a key.`,
  };
}

/**
 * Runs `login`. Resolves with the outcome (the token itself only in
 * `result.token`, for in-process callers); throws {@link LoginError}.
 */
export async function runLogin(options: LoginOptions, io: LoginIo): Promise<LoginResult> {
  const apiUrl = (options.apiUrl ?? io.env.SCRIBASE_API_URL ?? io.storedApiUrl?.() ?? DEFAULT_API_URL).replace(/\/+$/, '');
  if (!/^https:\/\/[^\s"\\?#]+$|^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/[^\s"\\?#]*)?$/.test(apiUrl)) {
    throw new LoginError('invalid_argument', `${apiUrl} is not an https URL (http only for localhost)`);
  }
  const stored = io.pending.read();
  const pending = await startDeviceLogin(apiUrl, options, io);
  const resumed = stored !== null && parsePending(stored)?.device_code === pending.device_code;
  if (options.noWait && resumed) {
    // "Run the same command again": ask once whether the person approved in
    // the meantime, so a --no-wait rerun finishes instead of re-printing the link.
    let answer: PollAnswer;
    try {
      answer = await pollOnce(pending, io);
    } catch (error) {
      if (!(error instanceof LoginError && error.code === 'network_error')) io.pending.clear();
      throw error;
    }
    if ('grant' in answer) return finish(apiUrl, answer.grant, io);
  }
  if (options.json) {
    io.emit(promptEvent(pending, io.now()));
  } else {
    io.log('To sign in, open this page and approve the code:');
    io.log('');
    io.log(`  ${pending.verification_uri_complete}`);
    io.log(`  code: ${pending.user_code}`);
    io.log('');
    if (options.browser && io.interactive) io.openBrowser(pending.verification_uri_complete);
  }
  if (options.noWait) {
    return {
      ok: true,
      status: 'pending',
      user_code: pending.user_code,
      verification_uri_complete: pending.verification_uri_complete,
      next: 'after the person approves, run the same command again to finish',
    };
  }
  if (!options.json) io.log('Waiting for approval...');
  let grant: Grant;
  try {
    grant = await pollDeviceLogin(pending, io);
  } catch (error) {
    if (!(error instanceof LoginError && error.code === 'network_error')) io.pending.clear();
    throw error;
  }
  return finish(apiUrl, grant, io);
}

/** Stores an approved grant and forgets the pending request. */
function finish(apiUrl: string, grant: Grant, io: LoginIo): LoginResult {
  io.pending.clear();
  const storedIn = io.store(apiUrl, grant.access_token);
  return {
    ok: true,
    status: 'approved',
    organization_id: grant.organization_id,
    project_id: grant.project_id,
    scopes: grant.scope.split(' ').filter(Boolean),
    expires_at: grant.expires_in === undefined ? null : Math.floor(io.now() / 1000) + grant.expires_in,
    stored_in: storedIn,
    token: grant.access_token,
  };
}

/** The result as printed: never the token. */
export function publicResult(result: LoginResult): Omit<LoginResult, 'token'> {
  const { token: _token, ...rest } = result;
  return rest;
}
