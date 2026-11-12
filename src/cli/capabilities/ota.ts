/**
 * `npx scribase ota <deploy|rollback|status>`: over-the-air updates for the
 * app in this folder (PS3.1), on the project `npx scribase init` connected.
 *
 *   npx scribase ota deploy -p ios [-c production] [-m "message"] [-r 25]
 *   npx scribase ota rollback -p android [-c production]
 *   npx scribase ota status
 *
 * `deploy` sets OTA up on the environment when it is not yet (the schema, the
 * private bucket and the update-check function), writes `hot-updater.config.ts`
 * when the folder has none, then runs the unmodified `hot-updater deploy` CLI
 * (MIT) with the environment's URL and secret key in the child process only:
 * the key is never printed, logged or written to a file. The update URL the
 * app reads (`EXPO_PUBLIC_HOT_UPDATER_URL`) is written to the env file, a
 * public value. After the upload it reads the release back as proof.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { readCredentials } from '../credentials.js';

import { mergeEnv, publicEnvOnly, readEnvValue } from '../envfile.js';
import { InitError, STATE_FILE } from '../init.js';

const DEFAULT_API_URL = 'https://api.scribase.com';
const ENV_FILES = ['.env.local', '.env'] as const;
export const CONFIG_FILE = 'hot-updater.config.ts';
export const BUCKET = 'ota-bundles';
/** The hot-updater CLI, pinned to the protocol the update-check function speaks. */
export const HOT_UPDATER_CLI = ['npx', '--yes', 'hot-updater@0.36.16'] as const;

export type Platform = 'ios' | 'android';

export interface OtaOptions {
  action: 'deploy' | 'rollback' | 'status';
  platform: Platform | null;
  channel: string;
  /** Extra `hot-updater deploy` flags, passed through as written. */
  passthrough: string[];
  json: boolean;
}

export interface OtaIo {
  cwd: string;
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
  readFile: (path: string) => string | null;
  writeFile: (path: string, contents: string) => void;
  credentials: () => { apiUrl?: string; token?: string };
  log: (line: string) => void;
  /** Runs a command; resolves with its exit code. `env` holds extra variables. */
  run: (command: string, args: string[], env: Record<string, string>) => Promise<number>;
}

export interface Release {
  id: string;
  platform: Platform;
  channel: string;
  target_app_version: string | null;
  fingerprint_hash: string | null;
  enabled: boolean;
  force_update: boolean;
  rollout_percent: number;
  message: string | null;
  created_at_epoch_seconds: number;
}

export interface OtaStatus {
  enabled: boolean;
  conflict: boolean;
  update_url: string | null;
  bucket: string;
  releases: number;
  latest: Release[];
}

export type OtaResult =
  | { ok: true; action: 'status'; status: OtaStatus }
  | { ok: true; action: 'rollback'; turned_off: string; now_serving: string | null; platform: Platform; channel: string }
  | { ok: true; action: 'deploy'; release: Release | null; set_up: boolean; config_written: boolean; env_written: string[] };

const CHANNEL = /^[A-Za-z0-9._-]{1,64}$/;

/** Parses `ota` arguments. */
export function parseOtaArgs(argv: string[]): OtaOptions {
  const [action, ...rest] = argv;
  if (action !== 'deploy' && action !== 'rollback' && action !== 'status') {
    throw new InitError('invalid_argument', 'say what to do: deploy, rollback or status', 'run `npx scribase ota deploy -p ios`');
  }
  let platform: Platform | null = null;
  let channel = 'production';
  let json = false;
  const passthrough: string[] = [];
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index] ?? '';
    const value = () => {
      const next = rest[index + 1];
      if (next === undefined || next.startsWith('-')) throw new InitError('invalid_argument', `${arg} needs a value`);
      index += 1;
      return next;
    };
    if (arg === '-p' || arg === '--platform') {
      const chosen = value();
      if (chosen !== 'ios' && chosen !== 'android') throw new InitError('invalid_argument', 'platform must be ios or android');
      platform = chosen;
    } else if (arg === '-c' || arg === '--channel') {
      channel = value();
      if (!CHANNEL.test(channel)) throw new InitError('invalid_argument', 'channel must be letters, digits, ".", "_" or "-"');
    } else if (arg === '--json') {
      json = true;
    } else if (action === 'deploy' && ['-m', '--message', '-r', '--rollout', '-t', '--target-app-version'].includes(arg)) {
      passthrough.push(arg, value());
    } else if (action === 'deploy' && ['-f', '--force-update', '-d', '--disabled'].includes(arg)) {
      passthrough.push(arg);
    } else {
      throw new InitError('invalid_argument', `unknown option ${arg}`, 'run `npx scribase ota --help`');
    }
  }
  if (action !== 'status' && !platform) {
    throw new InitError('invalid_argument', `ota ${action} needs a platform`, `run \`npx scribase ota ${action} -p ios\` (or android)`);
  }
  return { action, platform, channel, passthrough, json };
}

/** The config the hot-updater CLI reads, for an Expo app on Scribase. */
export const CONFIG_TEMPLATE = `import { expo } from '@hot-updater/expo';
import { supabaseDatabase, supabaseStorage } from '@hot-updater/supabase';
import { defineConfig } from 'hot-updater';

// Over-the-air updates stored in your Scribase project. \`npx scribase ota deploy\`
// sets HOT_UPDATER_SUPABASE_URL and the secret key for the upload only; never
// put the secret key in this file or in your app.
const supabaseUrl = process.env.HOT_UPDATER_SUPABASE_URL!;
const supabaseServiceRoleKey = process.env.HOT_UPDATER_SUPABASE_SERVICE_ROLE_KEY!;

export default defineConfig({
  build: expo(),
  storage: supabaseStorage({ supabaseUrl, supabaseServiceRoleKey, bucketName: '${BUCKET}' }),
  database: supabaseDatabase({ supabaseUrl, supabaseServiceRoleKey }),
  updateStrategy: 'appVersion',
});
`;

interface ProjectState {
  organization_id: string;
  project_id: string;
  environment_id: string;
  api_url?: string;
}

const joinPath = (root: string, relative: string) => `${root.replace(/\/+$/, '')}/${relative}`;

function readProject(io: OtaIo): ProjectState {
  const text = io.readFile(joinPath(io.cwd, STATE_FILE));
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

function findToken(io: OtaIo): string | undefined {
  const fromEnv = io.env.SCRIBASE_ACCESS_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  for (const file of ENV_FILES) {
    const contents = io.readFile(joinPath(io.cwd, file));
    const value = contents ? readEnvValue(contents, 'SCRIBASE_ACCESS_TOKEN')?.trim() : undefined;
    if (value) return value;
  }
  return io.credentials().token;
}

type Call = (method: 'GET' | 'POST', suffix: string, body?: unknown) => Promise<unknown>;

function client(io: OtaIo, project: ProjectState): { call: Call; environmentPath: string } {
  const token = findToken(io);
  if (!token) throw new InitError('not_signed_in', 'no Scribase token for this folder', 'run `npx scribase login`');
  const apiUrl = (io.env.SCRIBASE_API_URL ?? project.api_url ?? io.credentials().apiUrl ?? DEFAULT_API_URL).replace(/\/+$/, '');
  const environmentPath =
    `/v1/organizations/${encodeURIComponent(project.organization_id)}` +
    `/projects/${encodeURIComponent(project.project_id)}` +
    `/environments/${encodeURIComponent(project.environment_id)}`;
  const call: Call = async (method, suffix, body) => {
    let response: Response;
    try {
      response = await io.fetch(`${apiUrl}${environmentPath}${suffix}`, {
        method,
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${token}`,
          'user-agent': 'scribase-ota',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      throw new InitError('network_error', `could not reach ${apiUrl}: ${(error as Error).message}`);
    }
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      const value = (parsed ?? {}) as { code?: unknown; detail?: unknown };
      throw new InitError(
        typeof value.code === 'string' ? value.code : 'request_failed',
        `${typeof value.detail === 'string' ? value.detail : 'the request failed'} (HTTP ${response.status})`,
        response.status === 401 || response.status === 403 ? 'run `npx scribase login`' : undefined,
      );
    }
    return parsed;
  };
  return { call, environmentPath };
}

function envFile(io: OtaIo): string {
  for (const file of ENV_FILES) {
    if (io.readFile(joinPath(io.cwd, file)) !== null) return joinPath(io.cwd, file);
  }
  return joinPath(io.cwd, '.env');
}

async function deploy(options: OtaOptions, io: OtaIo, call: Call): Promise<OtaResult> {
  let status = (await call('GET', '/ota')) as OtaStatus;
  let setUp = false;
  if (status.conflict) {
    throw new InitError('ota_table_conflict', 'this database has its own public.bundles table; OTA updates need that name', 'rename your table, then run this again');
  }
  if (!status.enabled) {
    io.log('Setting up over-the-air updates in this environment...');
    status = (await call('POST', '/ota')) as OtaStatus;
    setUp = true;
  }
  const keys = (await call('GET', '/api-keys')) as { api_url?: string; secret_key?: string | null; service_role_key?: string | null };
  const secret = keys.secret_key ?? keys.service_role_key;
  if (!keys.api_url || !secret) {
    throw new InitError('forbidden', 'your role cannot read this environment\'s secret key, which the upload needs', 'ask an owner, admin or developer to run the deploy');
  }
  const configPath = joinPath(io.cwd, CONFIG_FILE);
  const configWritten = io.readFile(configPath) === null;
  if (configWritten) io.writeFile(configPath, CONFIG_TEMPLATE);
  const envWritten: string[] = [];
  if (status.update_url) {
    const { safe } = publicEnvOnly({ EXPO_PUBLIC_HOT_UPDATER_URL: status.update_url });
    const file = envFile(io);
    const current = io.readFile(file) ?? '';
    if (readEnvValue(current, 'EXPO_PUBLIC_HOT_UPDATER_URL') !== status.update_url) {
      io.writeFile(file, mergeEnv(current, safe));
      envWritten.push(...Object.keys(safe));
    }
  }
  const [command, ...prefix] = HOT_UPDATER_CLI;
  const args = [...prefix, 'deploy', '-p', options.platform as Platform, '-c', options.channel, ...options.passthrough];
  const code = await io.run(command, args, {
    HOT_UPDATER_SUPABASE_URL: keys.api_url.replace(/\/+$/, ''),
    HOT_UPDATER_SUPABASE_SERVICE_ROLE_KEY: secret,
    HOT_UPDATER_SUPABASE_BUCKET_NAME: BUCKET,
  });
  if (code !== 0) {
    throw new InitError('deploy_failed', `hot-updater deploy exited with code ${code}`, 'read its output above; nothing was published if it failed before the upload');
  }
  const after = (await call('GET', '/ota')) as OtaStatus;
  const release = after.latest.find((entry) => entry.platform === options.platform && entry.channel === options.channel) ?? null;
  return { ok: true, action: 'deploy', release, set_up: setUp, config_written: configWritten, env_written: envWritten };
}

/** Runs one `ota` action against this folder's project. */
export async function runOta(options: OtaOptions, io: OtaIo): Promise<OtaResult> {
  const { call } = client(io, readProject(io));
  if (options.action === 'status') return { ok: true, action: 'status', status: (await call('GET', '/ota')) as OtaStatus };
  if (options.action === 'rollback') {
    const answer = (await call('POST', '/ota/rollback', { platform: options.platform, channel: options.channel })) as {
      turned_off: string;
      now_serving: string | null;
    };
    return { ok: true, action: 'rollback', turned_off: answer.turned_off, now_serving: answer.now_serving, platform: options.platform as Platform, channel: options.channel };
  }
  return deploy(options, io, call);
}

const describe = (release: Release) =>
  `${release.platform} ${release.channel}: ${release.id} (${release.enabled ? `on for ${release.rollout_percent}% of devices` : 'off'}${
    release.target_app_version ? `, app ${release.target_app_version}` : ''
  })`;

/** Human output. */
export function formatOta(result: OtaResult): string {
  if (result.action === 'status') {
    const status = result.status;
    if (!status.enabled) {
      return status.conflict
        ? 'OTA updates are not set up: this database has its own public.bundles table.\n'
        : 'OTA updates are not set up yet. Run `npx scribase ota deploy -p ios` to set them up and publish.\n';
    }
    const lines = [`OTA updates are on. Update URL: ${status.update_url ?? 'unknown'}`, `${status.releases} release(s).`];
    for (const release of status.latest) lines.push(`  ${describe(release)}`);
    return `${lines.join('\n')}\n`;
  }
  if (result.action === 'rollback') {
    const target = result.now_serving ? `release ${result.now_serving}` : "the bundle built into the app";
    return `Turned off ${result.turned_off}. ${result.platform} devices on ${result.channel} go back to ${target} on their next launch.\n`;
  }
  const lines: string[] = [];
  if (result.set_up) lines.push('Set up over-the-air updates in this environment.');
  if (result.config_written) lines.push(`Wrote ${CONFIG_FILE}.`);
  if (result.env_written.length) lines.push(`Wrote ${result.env_written.join(', ')} to your env file.`);
  lines.push(result.release ? `Published. ${describe(result.release)}` : 'Published; the release will show in `npx scribase ota status`.');
  lines.push('Installed builds take it on their next launch.');
  return `${lines.join('\n')}\n`;
}

export const OTA_HELP = `Usage: npx scribase ota <deploy|rollback|status> [options]

  deploy -p <ios|android>   set OTA up if needed, then publish this app's JavaScript
         -c <channel>       channel (default production)
         -m <message>       release message
         -r <percent>       share of devices that get it (default 100)
         -t <range>         app versions it targets, e.g. 1.x.x
         -f                 force the update
  rollback -p <ios|android> turn off the newest release; devices go back to the one before
  status                    what is published
`;

/** The default IO: real fetch, files and child processes. */
export function nodeOtaIo(json: boolean): OtaIo {
  const cwd = process.cwd();
  return {
    cwd,
    env: process.env,
    fetch: globalThis.fetch.bind(globalThis),
    readFile: (path) => (existsSync(path) ? readFileSync(path, 'utf8') : null),
    writeFile: (path, contents) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, contents, { mode: 0o600 });
    },
    credentials: () => readCredentials(process.env),
    log: (line) => (json ? process.stderr.write(`${line}\n`) : process.stdout.write(`${line}\n`)),
    run: (command, args, env) =>
      new Promise((resolve) => {
        const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ['inherit', json ? 'ignore' : 'inherit', 'inherit'] });
        child.on('error', () => resolve(127));
        child.on('close', (code) => resolve(code ?? 1));
      }),
  };
}

/** `ota` entry: parses, runs, prints. Returns the exit code. */
export async function otaMain(argv: string[], io: OtaIo, write: (text: string) => void): Promise<number> {
  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    write(OTA_HELP);
    return argv.length === 0 ? 1 : 0;
  }
  let options: OtaOptions;
  try {
    options = parseOtaArgs(argv);
    const result = await runOta(options, io);
    write(options.json ? `${JSON.stringify(result)}\n` : formatOta(result));
    return 0;
  } catch (error) {
    const failure = error instanceof InitError ? error : new InitError('unexpected', (error as Error).message);
    write(`scribase ota: ${failure.message}${failure.next ? `\n  next: ${failure.next}` : ''}\n`);
    return 1;
  }
}
