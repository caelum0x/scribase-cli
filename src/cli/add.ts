/**
 * `npx scribase add <slot>`: turns a capability on for the project this folder
 * is connected to and prints its proof (SP-D1).
 *
 *   npx scribase add email            send a proof email to your own address
 *   npx scribase add email --own      use your own mail server (entered in the
 *                                     browser, never here)
 *   npx scribase add email --to <addr>  a temporary project (no account yet,
 *                                     see `init --temp`) has no "own address"
 *                                     to send the proof to; pass one (an
 *                                     agent's disposable inbox is fine)
 *   npx scribase add --list           what can be added, Live or Arriving
 *
 * The control plane does the work (`POST .../capabilities/{slot}`) and answers
 * with `{slot, live, proof:{kind,id,at}}`. When a slot needs a credential, the
 * answer is a console link instead: the person enters it there, and this
 * command waits for the proof. No secret is read from or written to the
 * terminal, the chat, or the env file: only public values are written, and a
 * value that looks like a secret is refused by name. `--to` is only ever used
 * as a fallback when the caller has no account email (a temporary project);
 * a signed-in account's proof still always goes to its own address.
 */

import { resolveToken } from './token.js';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { readCredentials } from './credentials.js';
import { mergeEnv, publicEnvOnly, readEnvValue } from './envfile.js';
import { InitError, STATE_FILE } from './init.js';
import { railyardAddHandler } from './capabilities/railyard/index.js';

const DEFAULT_API_URL = 'https://api.scribase.com';
const ENV_FILES = ['.env.local', '.env'] as const;
const DEFAULT_WAIT_SECONDS = 600;
const POLL_MS = 3_000;

export interface AddOptions {
  slot: string | null;
  list: boolean;
  own: boolean;
  resend: boolean;
  json: boolean;
  wait: boolean;
  browser: boolean;
  waitSeconds: number;
  /**
   * Where to send the `email` proof when the caller has no account address
   * (a temporary, unclaimed project — see `init --temp`). Ignored by the
   * control plane for a signed-in account, which always proofs to its own
   * address.
   */
  to?: string;
}

export interface AddIo {
  cwd: string;
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
  readFile: (path: string) => string | null;
  writeFile: (path: string, contents: string) => void;
  credentials: () => { apiUrl?: string; token?: string };
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  log: (line: string) => void;
  openBrowser: (url: string) => void;
}

export interface Proof {
  kind: string;
  id: string;
  at: number;
  detail?: string | null;
}

export interface CapabilityState {
  slot: string;
  title: string;
  status: 'live' | 'arriving';
  state: string;
  live: boolean;
  provider: string | null;
  proof: Proof | null;
  proof_label?: string;
  connect_url: string | null;
  next: string | null;
  env?: Record<string, string>;
  sent?: boolean;
}

export interface RegistryEntry {
  slot: string;
  title: string;
  summary: string;
  status: 'live' | 'arriving';
}

export type AddResult =
  | {
      ok: true;
      slot: string;
      status: 'live' | 'needs_connect';
      live: boolean;
      provider: string | null;
      proof: Proof | null;
      sent: boolean;
      connect_url?: string;
      env_written: string[];
      env_refused: string[];
      next: string | null;
    }
  | { ok: true; status: 'list'; capabilities: RegistryEntry[] };

interface ProjectState {
  organization_id: string;
  project_id: string;
  environment_id: string;
  api_url?: string;
}

const SLOT = /^[a-z][a-z0-9-]{1,31}$/;
/** A loose client-side sanity check; the control plane is the real validator. */
const LOOKS_LIKE_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Parses `add` arguments. */
export function parseAddArgs(argv: string[]): AddOptions {
  const options: AddOptions = {
    slot: null,
    list: false,
    own: false,
    resend: false,
    json: false,
    wait: true,
    browser: true,
    waitSeconds: DEFAULT_WAIT_SECONDS,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    if (arg === '--list') options.list = true;
    else if (arg === '--own') options.own = true;
    else if (arg === '--resend') options.resend = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--no-wait') options.wait = false;
    else if (arg === '--no-browser') options.browser = false;
    else if (arg === '--wait' || arg.startsWith('--wait=')) {
      const raw = arg.startsWith('--wait=') ? arg.slice('--wait='.length) : argv[++index];
      const seconds = Number(raw);
      if (!Number.isInteger(seconds) || seconds < 1 || seconds > 3_600) {
        throw new InitError('invalid_argument', '--wait takes whole seconds from 1 to 3600');
      }
      options.waitSeconds = seconds;
    } else if (arg === '--to' || arg.startsWith('--to=')) {
      const raw = arg.startsWith('--to=') ? arg.slice('--to='.length) : argv[++index];
      if (!raw || !LOOKS_LIKE_EMAIL.test(raw)) {
        throw new InitError('invalid_argument', '--to takes one email address, e.g. --to you@example.com');
      }
      options.to = raw;
    } else if (arg.startsWith('--')) {
      throw new InitError('invalid_argument', `unknown option ${arg}`, 'run `npx scribase add --help`');
    } else if (options.slot === null) {
      if (!SLOT.test(arg)) {
        throw new InitError('invalid_argument', `"${arg}" is not a capability name`, 'run `npx scribase add --list`');
      }
      options.slot = arg;
    } else {
      throw new InitError('invalid_argument', `unexpected argument ${arg}`);
    }
  }
  if (!options.list && options.slot === null) {
    throw new InitError('invalid_argument', 'no capability given', 'run `npx scribase add email`, or `--list` to see them all');
  }
  return options;
}

function join(root: string, relative: string): string {
  return `${root.replace(/\/+$/, '')}/${relative}`;
}

function readProject(io: AddIo): ProjectState {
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

function findToken(io: AddIo): string | undefined {
  return resolveToken(io)?.token;
}

function apiUrlFor(io: AddIo, project?: ProjectState): string {
  return (io.env.SCRIBASE_API_URL ?? project?.api_url ?? io.credentials().apiUrl ?? DEFAULT_API_URL).replace(/\/+$/, '');
}

async function call(io: AddIo, url: string, init: { method: 'GET' | 'POST'; token?: string; body?: unknown }): Promise<unknown> {
  const headers: Record<string, string> = { accept: 'application/json', 'user-agent': 'scribase-add' };
  if (init.token) headers.authorization = `Bearer ${init.token}`;
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  let response: Response;
  try {
    response = await io.fetch(url, {
      method: init.method,
      headers,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
  } catch (error) {
    throw new InitError('network_error', `could not reach the control plane: ${(error as Error).message}`, 'check your connection or SCRIBASE_API_URL');
  }
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { detail: text.slice(0, 200) };
  }
  if (response.status !== 200) {
    const value = (body ?? {}) as { code?: unknown; detail?: unknown };
    const code = typeof value.code === 'string' ? value.code : 'request_failed';
    const detail = typeof value.detail === 'string' ? value.detail : 'the request failed';
    const next =
      code === 'email_recipient_refused' || code === 'no_caller_email'
        ? 'a temporary project sends email only after it is claimed: open the claim_url in .scribase/project.json (sign up, free, no card; same URL and keys), then run `npx scribase add email` again'
        : response.status === 401 || response.status === 403
          ? 'run `npx scribase login` (adding a capability needs an owner or admin)'
          : code === 'unknown_capability' || code === 'capability_arriving'
            ? 'run `npx scribase add --list`'
            : undefined;
    throw new InitError(code, `${detail} (HTTP ${response.status})`, next);
  }
  return body;
}

function asState(body: unknown): CapabilityState {
  const value = (body ?? {}) as Partial<CapabilityState>;
  if (typeof value.slot !== 'string' || typeof value.state !== 'string') {
    throw new InitError('invalid_response', 'the control plane answered with an unexpected shape');
  }
  return value as CapabilityState;
}

function capabilityPath(project: ProjectState, slot: string): string {
  return (
    `/v1/organizations/${encodeURIComponent(project.organization_id)}` +
    `/projects/${encodeURIComponent(project.project_id)}` +
    `/environments/${encodeURIComponent(project.environment_id)}` +
    `/capabilities/${encodeURIComponent(slot)}`
  );
}

/** Which env file public values go to: the first one init wrote, else `.env`. */
function envFileFor(io: AddIo): string {
  for (const file of ENV_FILES) {
    if (io.readFile(join(io.cwd, file)) !== null) return file;
  }
  return '.env';
}

function writePublicEnv(io: AddIo, values: Record<string, string> | undefined): { written: string[]; refused: string[] } {
  const { safe, refused } = publicEnvOnly(values ?? {});
  const written = Object.keys(safe);
  if (written.length > 0) {
    const file = join(io.cwd, envFileFor(io));
    io.writeFile(file, mergeEnv(io.readFile(file) ?? '', safe));
  }
  return { written, refused };
}

/** Runs `add` and returns its result. Never returns or logs a secret. */
export async function runAdd(options: AddOptions, io: AddIo): Promise<AddResult> {
  if (options.list) {
    let connected: ProjectState | undefined;
    try {
      connected = readProject(io);
    } catch {
      connected = undefined;
    }
    const body = (await call(io, `${apiUrlFor(io, connected)}/v1/capabilities`, { method: 'GET' })) as { capabilities?: RegistryEntry[] };
    const capabilities = (body.capabilities ?? []).map(({ slot, title, summary, status }) => ({ slot, title, summary, status }));
    return { ok: true, status: 'list', capabilities };
  }
  const slot = options.slot ?? '';
  // Wave P carve-out (PY lane): a Railyard slot with its own local handler.
  const local = railyardAddHandler(slot);
  if (local) return local(options, io);
  const project = readProject(io);
  const token = findToken(io);
  if (!token) {
    throw new InitError('not_signed_in', 'no Scribase token for this folder', 'run `npx scribase login`, or `npx scribase init` here');
  }
  const url = `${apiUrlFor(io, project)}${capabilityPath(project, slot)}`;
  const startedAt = Math.floor(io.now() / 1000);
  const body: Record<string, unknown> = {};
  if (options.own) body.provider = 'own';
  if (options.resend) body.resend = true;
  if (options.to) body.to = options.to;
  let state = asState(await call(io, url, { method: 'POST', token, body }));
  let sent = state.sent === true;

  if (state.state === 'needs_connect' && state.connect_url) {
    io.log(`Open this link to finish in the browser (nothing to type here): ${state.connect_url}`);
    if (options.browser) io.openBrowser(state.connect_url);
    if (!options.wait) {
      return {
        ok: true,
        slot,
        status: 'needs_connect',
        live: false,
        provider: null,
        proof: state.proof,
        sent: false,
        connect_url: state.connect_url,
        env_written: [],
        env_refused: [],
        next: `finish on the connect page, then run \`npx scribase add ${slot}\` again`,
      };
    }
    const deadline = io.now() + options.waitSeconds * 1_000;
    io.log('Waiting for the proof...');
    for (;;) {
      await io.sleep(POLL_MS);
      state = asState(await call(io, url, { method: 'GET', token }));
      if (state.state === 'live' && state.proof && state.proof.at >= startedAt) {
        sent = true;
        break;
      }
      if (io.now() >= deadline) {
        throw new InitError(
          'connect_timeout',
          `no proof arrived within ${options.waitSeconds} s`,
          `finish on ${state.connect_url ?? 'the connect page'}, then run \`npx scribase add ${slot}\` again`,
        );
      }
    }
  }
  const env = writePublicEnv(io, state.env);
  return {
    ok: true,
    slot,
    status: state.state === 'live' ? 'live' : 'needs_connect',
    live: state.live,
    provider: state.provider,
    proof: state.proof,
    sent,
    ...(state.connect_url ? { connect_url: state.connect_url } : {}),
    env_written: env.written,
    env_refused: env.refused,
    next: state.next,
  };
}

/** The human-readable output of {@link runAdd}. */
export function formatAdd(result: AddResult): string {
  if (result.status === 'list') {
    const lines = ['Capabilities:'];
    for (const entry of result.capabilities) {
      lines.push(`  ${entry.slot.padEnd(12)} ${entry.status === 'live' ? 'Live    ' : 'Arriving'}  ${entry.summary}`);
    }
    lines.push('', 'Add one with `npx scribase add <name>`.', '');
    return lines.join('\n');
  }
  const lines: string[] = [];
  if (result.status === 'live') {
    lines.push(`${result.slot} is live${result.provider ? ` (${result.provider === 'own' ? 'your mail server' : 'Scribase'})` : ''}.`);
  } else {
    lines.push(`${result.slot} is not on yet.`);
  }
  if (result.proof) {
    const when = new Date(result.proof.at * 1000).toISOString();
    const detail = result.proof.detail ? ` to ${result.proof.detail}` : '';
    lines.push(`  proof   ${result.proof.kind} #${result.proof.id}${detail} at ${when}${result.sent ? ' (just now)' : ''}`);
  }
  if (result.env_written.length > 0) lines.push(`  env     wrote ${result.env_written.join(', ')}`);
  if (result.env_refused.length > 0) lines.push(`  env     refused (secret): ${result.env_refused.join(', ')}`);
  if (result.connect_url && result.status !== 'live') lines.push(`  connect ${result.connect_url}`);
  if (result.next) lines.push(`  next    ${result.next}`);
  lines.push('');
  return lines.join('\n');
}

export const ADD_HELP = `Usage: npx scribase add <capability> [--own] [--resend] [--to <email>] [--json] [--no-wait] [--no-browser] [--wait <seconds>]
       npx scribase add --list [--json]

Turns a capability on for the project this folder is connected to, and prints
its proof (for email: a real email sent to your own address, with its log id).
A capability that needs a provider credential (--own for your own mail
server) prints a console link: enter the credential there, never here. This
command waits for the proof (up to 10 minutes; --wait to change). Only public
values are written to the env file; secrets are never printed or written.

A temporary project (\`init --temp\`) has no account, so "your own address" is
nobody's; pass one with \`--to <email>\` (a disposable inbox is fine — that is
how an agent proofs email with no human and no signup). Signed in with a real
account, \`--to\` is ignored and the proof still goes to that account's address.
`;

/** Entry point for the `add` command; returns the exit code. */
export async function addMain(argv: string[], io: AddIo, write: (text: string) => void): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    write(ADD_HELP);
    return 0;
  }
  const json = argv.includes('--json');
  try {
    const result = await runAdd(parseAddArgs(argv), io);
    write(json ? `${JSON.stringify(result)}\n` : formatAdd(result));
    return result.status === 'needs_connect' ? 3 : 0;
  } catch (error) {
    const failure =
      error instanceof InitError
        ? { code: error.code, message: error.message, next: error.next ?? null }
        : { code: 'unexpected_error', message: (error as Error).message, next: null };
    write(json ? `${JSON.stringify({ ok: false, error: failure })}\n` : `scribase add: ${failure.message}\n${failure.next ? `  next: ${failure.next}\n` : ''}`);
    return 1;
  }
}

function openBrowser(url: string): void {
  const [command, args] =
    process.platform === 'darwin' ? ['open', [url]] : process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : ['xdg-open', [url]];
  try {
    spawn(command as string, args as string[], { stdio: 'ignore', detached: true }).unref();
  } catch {
    // The link is printed anyway.
  }
}

/** The real-process IO for `add`. In --json mode stdout carries one JSON document; notes go to stderr. */
export function nodeAddIo(json: boolean): AddIo {
  return {
    cwd: process.cwd(),
    env: process.env,
    fetch: globalThis.fetch.bind(globalThis),
    readFile: (path) => (existsSync(path) ? readFileSync(path, 'utf8') : null),
    writeFile: (path, contents) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, contents, { mode: 0o600 });
    },
    credentials: () => readCredentials(process.env),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
    log: (line) => (json ? process.stderr.write(`${line}\n`) : process.stdout.write(`${line}\n`)),
    openBrowser,
  };
}

/** `npx scribase add ...` as the CLI runs it (the one line \`index.ts\` needs). */
export function addCommand(argv: string[]): Promise<number> {
  return addMain(argv, nodeAddIo(argv.includes('--json')), (text) => process.stdout.write(text));
}
