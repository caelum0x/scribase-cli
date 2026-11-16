/**
 * Which access token a project-scoped command (`sql`, `migrate`, `add`,
 * `ota`, `env`, `branch`) uses, and where it came from.
 *
 * Order, most specific first:
 *   1. the env file in this folder (`.env.local`, then `.env`): the token
 *      `init` wrote for exactly this folder's project;
 *   2. `SCRIBASE_ACCESS_TOKEN` exported in the shell;
 *   3. the token `scribase login` stored.
 *
 * The folder's own token wins because an exported token usually belongs to
 * another project or account, and the control plane answers it with 403.
 * When both exist and differ, one line on stderr says which was used.
 * `SCRIBASE_TOKEN_SOURCE=shell|file|login` forces one source. With
 * `--verbose` (or `SCRIBASE_VERBOSE=1`) the source is always printed. The
 * token itself is never printed.
 */

import { readEnvValue } from './envfile.js';

/** Env files init may have written, most specific first. */
export const TOKEN_ENV_FILES = ['.env.local', '.env'] as const;
const TOKEN_NAME = 'SCRIBASE_ACCESS_TOKEN';

export type TokenSource = 'file' | 'shell' | 'login';

export interface ResolvedToken {
  token: string;
  source: TokenSource;
  /** Where it came from, safe to print: `.env`, `the shell (SCRIBASE_ACCESS_TOKEN)`, `scribase login`. */
  label: string;
}

export interface TokenIo {
  cwd: string;
  env: Record<string, string | undefined>;
  readFile: (path: string) => string | null;
  credentials: () => { apiUrl?: string; token?: string };
  /** Where notes go (default: stderr). */
  warn?: (line: string) => void;
}

function join(root: string, relative: string): string {
  return `${root.replace(/\/+$/, '')}/${relative}`;
}

function fromFile(io: TokenIo): ResolvedToken | undefined {
  for (const file of TOKEN_ENV_FILES) {
    const contents = io.readFile(join(io.cwd, file));
    const value = contents ? readEnvValue(contents, TOKEN_NAME)?.trim() : undefined;
    if (value) return { token: value, source: 'file', label: `${file} in this folder` };
  }
  return undefined;
}

function fromShell(io: TokenIo): ResolvedToken | undefined {
  const value = io.env[TOKEN_NAME]?.trim();
  return value ? { token: value, source: 'shell', label: `the shell (${TOKEN_NAME})` } : undefined;
}

function fromLogin(io: TokenIo): ResolvedToken | undefined {
  const value = io.credentials().token?.trim();
  return value ? { token: value, source: 'login', label: '`scribase login`' } : undefined;
}

/** Whether `--verbose` (index.ts sets SCRIBASE_VERBOSE) is on. */
export function isVerbose(env: Record<string, string | undefined>): boolean {
  const value = env.SCRIBASE_VERBOSE?.trim();
  return Boolean(value) && value !== '0' && value !== 'false';
}

function forcedSource(env: Record<string, string | undefined>): TokenSource | undefined {
  const value = env.SCRIBASE_TOKEN_SOURCE?.trim().toLowerCase();
  if (value === 'shell' || value === 'env') return 'shell';
  if (value === 'file' || value === 'project') return 'file';
  if (value === 'login') return 'login';
  return undefined;
}

/** The token for this folder's project and its source; `undefined` when there is none. */
export function resolveToken(io: TokenIo): ResolvedToken | undefined {
  const warn = io.warn ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const file = fromFile(io);
  const shell = fromShell(io);
  const forced = forcedSource(io.env);
  let chosen: ResolvedToken | undefined;
  if (forced) {
    chosen = forced === 'file' ? file : forced === 'shell' ? shell : fromLogin(io);
    if (!chosen) {
      warn(`scribase: SCRIBASE_TOKEN_SOURCE=${forced} is set, but there is no token there.`);
      return undefined;
    }
  } else {
    chosen = file ?? shell ?? fromLogin(io);
  }
  if (!chosen) return undefined;
  if (file && shell && file.token !== shell.token) {
    const ignored = chosen.source === 'file' ? shell : file;
    const other = chosen.source === 'file' ? 'shell' : 'file';
    warn(
      `scribase: using the token from ${chosen.label}; the different token in ${ignored.label} is ignored` +
        (forced ? '.' : ` (SCRIBASE_TOKEN_SOURCE=${other} uses that one instead).`),
    );
  } else if (isVerbose(io.env)) {
    warn(`scribase: using the token from ${chosen.label}.`);
  }
  return chosen;
}

/** The extra hint for a 401/403: which token was refused. */
export function refusedHint(resolved: ResolvedToken | undefined, env: Record<string, string | undefined>): string {
  if (!resolved) return '';
  if (resolved.source === 'shell' && env[TOKEN_NAME]?.trim()) {
    return ` The refused token came from ${resolved.label}; \`unset ${TOKEN_NAME}\` if it belongs to another project.`;
  }
  return ` The refused token came from ${resolved.label}.`;
}
