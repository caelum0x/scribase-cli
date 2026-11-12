/**
 * Stored CLI credentials, shared with the Rust `scribase` CLI:
 * `$XDG_CONFIG_HOME/scribase/credentials` (default `~/.config/scribase`),
 * mode 0600, holding `api_url` and either `access_token` or
 * `token_store=keychain`, in which case the token lives in the OS credential
 * store (macOS keychain via `security`, Linux Secret Service via
 * `secret-tool`) under service `scribase`, account = the API URL. The token
 * is handed to those tools on standard input, never as an argument.
 * `SCRIBASE_NO_KEYCHAIN=1` forces the file.
 */

import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const SERVICE = 'scribase';

export interface StoredCredentials {
  apiUrl?: string;
  token?: string;
}

export function configDir(env: NodeJS.ProcessEnv): string {
  return join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'scribase');
}

export function credentialsPath(env: NodeJS.ProcessEnv): string {
  return join(configDir(env), 'credentials');
}

/** Parses the credentials file (`key=value` lines). */
export function parseCredentialsFile(text: string): { apiUrl?: string; token?: string; tokenStore?: string } {
  const out: { apiUrl?: string; token?: string; tokenStore?: string } = {};
  for (const line of text.split('\n')) {
    const at = line.indexOf('=');
    if (at < 0) continue;
    const key = line.slice(0, at).trim();
    const value = line.slice(at + 1).trim();
    if (!value) continue;
    if (key === 'api_url') out.apiUrl = value;
    if (key === 'access_token') out.token = value;
    if (key === 'token_store') out.tokenStore = value;
  }
  return out;
}

type Store = 'mac' | 'secret-service';

function keychain(env: NodeJS.ProcessEnv): Store | null {
  if (env.SCRIBASE_NO_KEYCHAIN && env.SCRIBASE_NO_KEYCHAIN !== '0') return null;
  const store: Store | null = process.platform === 'darwin' ? 'mac' : process.platform === 'linux' ? 'secret-service' : null;
  if (!store) return null;
  const probe = spawnSync(store === 'mac' ? 'security' : 'secret-tool', ['--help'], { stdio: 'ignore' });
  return probe.error ? null : store;
}

function safeAccount(account: string): boolean {
  return account.length > 0 && account.length <= 512 && !/["\\\u0000-\u001f]/.test(account);
}

const TOKEN_SHAPE = /^[A-Za-z0-9._~+/=-]{1,16384}$/;

/** The `security -i` command that saves a token; the token rides on stdin. */
export function macStoreCommand(account: string, token: string): string {
  return `add-generic-password -U -s ${SERVICE} -l "Scribase CLI" -a "${account}" -w "${token}"\n`;
}

function keychainLoad(store: Store, account: string): string | undefined {
  if (!safeAccount(account)) return undefined;
  const result =
    store === 'mac'
      ? spawnSync('security', ['find-generic-password', '-s', SERVICE, '-a', account, '-w'], { encoding: 'utf8' })
      : spawnSync('secret-tool', ['lookup', 'service', SERVICE, 'account', account], { encoding: 'utf8' });
  const token = (result.stdout ?? '').trim();
  return result.status === 0 && TOKEN_SHAPE.test(token) ? token : undefined;
}

function keychainSave(store: Store, account: string, token: string): boolean {
  if (!safeAccount(account) || !TOKEN_SHAPE.test(token)) return false;
  const result =
    store === 'mac'
      ? spawnSync('security', ['-i'], { input: macStoreCommand(account, token), stdio: ['pipe', 'ignore', 'ignore'] })
      : spawnSync('secret-tool', ['store', '--label=Scribase CLI', 'service', SERVICE, 'account', account], {
          input: token,
          stdio: ['pipe', 'ignore', 'ignore'],
        });
  // `security -i` exits 0 even when its command fails: read it back.
  return result.status === 0 && keychainLoad(store, account) === token;
}

function writePrivate(path: string, contents: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, contents, { mode: 0o600 });
  // Tighten a file that existed with a wider mode.
  chmodSync(path, 0o600);
}

/** Reads the stored API URL and token (from the keychain when recorded there). */
export function readCredentials(env: NodeJS.ProcessEnv): StoredCredentials {
  const path = credentialsPath(env);
  if (!existsSync(path)) return {};
  const parsed = parseCredentialsFile(readFileSync(path, 'utf8'));
  const out: StoredCredentials = {};
  if (parsed.apiUrl) out.apiUrl = parsed.apiUrl;
  if (parsed.token) out.token = parsed.token;
  if (!out.token && parsed.tokenStore === 'keychain' && parsed.apiUrl) {
    const store = keychain(env);
    const token = store ? keychainLoad(store, parsed.apiUrl) : undefined;
    if (token) out.token = token;
  }
  return out;
}

/** Stores a token for `apiUrl`; returns where it went (for display). Never prints it. */
export function storeCredentials(env: NodeJS.ProcessEnv, apiUrl: string, token: string): string {
  const path = credentialsPath(env);
  const store = keychain(env);
  if (store && keychainSave(store, apiUrl, token)) {
    writePrivate(path, `api_url=${apiUrl}\ntoken_store=keychain\n`);
    return store === 'mac' ? 'the macOS keychain' : 'the Secret Service keyring';
  }
  writePrivate(path, `api_url=${apiUrl}\naccess_token=${token}\n`);
  return path;
}

/** The pending device login, kept between `--no-wait` runs (0600). */
export function pendingStore(env: NodeJS.ProcessEnv): { read: () => string | null; write: (text: string) => void; clear: () => void } {
  const path = join(configDir(env), 'pending-login');
  return {
    read: () => (existsSync(path) ? readFileSync(path, 'utf8') : null),
    write: (text) => writePrivate(path, text),
    clear: () => rmSync(path, { force: true }),
  };
}

/**
 * This machine's anonymous CLI install id: a random id created once in
 * `<config dir>/install-id` (mode 0600). It rides on claim links as `?ref=`
 * so a claim can be credited to where the project came from. It carries no
 * personal data. `SCRIBASE_NO_REF=1` sends none. Returns null when the file
 * cannot be read or written.
 */
export function installId(env: NodeJS.ProcessEnv, random: () => string = () => randomUUID().replace(/-/g, '')): string | null {
  if (env.SCRIBASE_NO_REF === '1') return null;
  const path = join(configDir(env), 'install-id');
  try {
    if (existsSync(path)) {
      const value = readFileSync(path, 'utf8').trim();
      if (/^[A-Za-z0-9_-]{8,64}$/.test(value)) return value;
    }
    const value = random();
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, `${value}\n`, { mode: 0o600 });
    return value;
  } catch {
    return null;
  }
}
