/**
 * `npx scribase branch`: hosted database branches of the project this folder
 * is connected to. A branch is a copy-on-write database with its own URL and
 * keys, for one task, agent or pull request.
 *
 *   npx scribase branch [list]
 *   npx scribase branch create [<name>] [--from <branch>] [--from-time <RFC 3339>]
 *                              [--data snapshot|schema_only|sanitized] [--ttl 24h|7d]
 *   npx scribase branch url    <branch>
 *   npx scribase branch reset  <branch> [--yes]
 *   npx scribase branch delete <branch> [--yes]
 *
 * The project comes from `.scribase/project.json`; `<org> <project>` before
 * the branch name (the full CLI's form) targets another one. Each verb is one
 * call to the tool a coding agent uses (`branches.list|create|reset|delete`,
 * `keys.get`) on the hosted MCP server, so the terminal and the agent follow
 * the same rules. Reset and delete ask first (or take `--yes`).
 *
 * After create, reset or url the branch's public URL and publishable key are
 * written to `.scribase/branches/<branch>.env` (never a secret key), which a
 * deploy of the same git branch reads. Delete removes the file.
 */

import { InitError } from './init.js';
import { callTool, mcpEndpoint } from './mcp.js';
import { apiUrlFor, isId, joinPath, readProjectState, requireToken } from './project.js';
import type { ProjectIo } from './project.js';
import { refusedHint } from './token.js';

export const BRANCH_HELP = `Usage: npx scribase branch [list] [--json] [--verbose]
       npx scribase branch create [<name>] [--from <branch>] [--from-time <time>]
                                  [--data snapshot|schema_only|sanitized] [--ttl 24h|7d] [--json]
       npx scribase branch url    <branch> [--json]
       npx scribase branch reset  <branch> [--yes] [--json]
       npx scribase branch delete <branch> [--yes] [--json]

Database branches of the project this folder is connected to (run
\`npx scribase init\` here first). A branch is a copy-on-write database with
its own URL and keys. \`create\` prints the branch's env lines once it is live
and writes them to .scribase/branches/<branch>.env (public values only).
\`reset\` throws away the branch's changes; \`delete\` removes it; both ask
first, or take --yes. Production is protected. To target another project,
put \`<org> <project>\` before the branch name. A temporary project branches
its schema only; claim it to branch with data.
`;

const WAIT_SECONDS = 90;
const VALUED_FLAGS = ['--from', '--from-time', '--data', '--ttl'] as const;
const VERBS = ['list', 'create', 'url', 'reset', 'delete'] as const;
type Verb = (typeof VERBS)[number];

export interface BranchOptions {
  verb: Verb;
  organization?: string;
  project?: string;
  branch?: string;
  from?: string;
  fromTime?: string;
  data?: 'snapshot' | 'schema_only' | 'sanitized';
  ttlHours?: number;
  yes: boolean;
  json: boolean;
}

export interface BranchIo extends ProjectIo {
  writeFile: (path: string, contents: string) => void;
  removeFile: (path: string) => boolean;
  exists: (path: string) => boolean;
  /** Asks a yes/no question on a terminal; `null` when there is no terminal. */
  confirm: (prompt: string) => Promise<boolean | null>;
  log: (line: string) => void;
}

export interface BranchResult {
  ok: true;
  action: Verb;
  organization_id: string;
  project_id: string;
  payload: Record<string, unknown>;
  /** The settings file written or removed, relative to the folder. */
  settings_file?: string;
}

function invalid(message: string): InitError {
  return new InitError('invalid_argument', message, 'run `npx scribase branch --help`');
}

/** `24h`, `7d` or a bare number of hours, 1 to 720. */
export function ttlHours(value: string): number {
  const match = /^(\d{1,4})([hd]?)$/.exec(value);
  const hours = match ? Number(match[1]) * (match[2] === 'd' ? 24 : 1) : Number.NaN;
  if (!Number.isInteger(hours) || hours < 1 || hours > 720) {
    throw invalid(`--ttl must be hours (\`24h\` or \`24\`) or days (\`7d\`), 1h to 30d; got \`${value}\``);
  }
  return hours;
}

function checkBranch(value: string): string {
  if (!isId(value)) throw invalid(`\`${value}\` is not a branch id (lowercase letters, digits and dashes)`);
  return value;
}

export function parseBranchArgs(argv: string[]): BranchOptions {
  let json = false;
  let yes = false;
  const flags = new Map<string, string>();
  const positional: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? '';
    if (arg === '--json') json = true;
    else if (arg === '--yes' || arg === '-y') yes = true;
    else if ((VALUED_FLAGS as readonly string[]).includes(arg)) {
      const value = argv[++index];
      if (value === undefined || value.startsWith('--')) throw invalid(`${arg} needs a value`);
      flags.set(arg, value);
    } else if (arg.startsWith('--')) throw invalid(`unknown option ${arg}`);
    else positional.push(arg);
  }
  const [first = 'list', ...rest] = positional;
  if (!(VERBS as readonly string[]).includes(first)) throw invalid(`unknown branch command \`${first}\``);
  const verb = first as Verb;
  const options: BranchOptions = { verb, yes, json };
  if (verb !== 'create' && flags.size > 0) throw invalid(`${[...flags.keys()][0]} applies to \`branch create\` only`);
  // `<org> <project>` first is the full CLI's form; a single name is this folder's project.
  const targeted = verb === 'list' || verb === 'create' ? rest.length >= 2 : rest.length >= 3;
  const names = targeted ? rest.slice(2) : rest;
  if (targeted) {
    const [organization = '', project = ''] = rest;
    if (!isId(organization) || !isId(project)) throw invalid('the organization and project ids are lowercase letters, digits and dashes');
    options.organization = organization;
    options.project = project;
  }
  if (names.length > (verb === 'list' ? 0 : 1)) throw invalid('too many arguments');
  const [name] = names;
  if (name !== undefined) options.branch = checkBranch(name);
  if (['url', 'reset', 'delete'].includes(verb) && !options.branch) throw invalid(`\`branch ${verb}\` needs the branch name`);
  const from = flags.get('--from');
  if (from !== undefined) options.from = checkBranch(from);
  const fromTime = flags.get('--from-time');
  if (fromTime !== undefined) {
    if (!/^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/.test(fromTime)) {
      throw invalid(`--from-time must be an RFC 3339 time with a zone, e.g. 2026-09-28T10:15:00Z; got \`${fromTime}\``);
    }
    options.fromTime = fromTime;
  }
  const data = flags.get('--data');
  if (data !== undefined) {
    if (data !== 'snapshot' && data !== 'schema_only' && data !== 'sanitized') throw invalid('--data must be snapshot, schema_only or sanitized');
    if (data === 'schema_only' && fromTime !== undefined) throw invalid('--from-time copies data, so --data must be snapshot or sanitized');
    options.data = data;
  }
  const ttl = flags.get('--ttl');
  if (ttl !== undefined) options.ttlHours = ttlHours(ttl);
  return options;
}

// ---------------------------------------------------------------------------
// The branch settings file (public values only)

const BASES = [
  ['SUPABASE_URL', 'SUPABASE_ANON_KEY'],
  ['SCRIBASE_URL', 'SCRIBASE_ANON_KEY'],
] as const;
const PREFIXES = ['', 'NEXT_PUBLIC_', 'VITE_', 'EXPO_PUBLIC_', 'PUBLIC_'] as const;
const APP_ENV_FILES = ['.env', '.env.local'] as const;

/** The file name part for a branch: lowercase, other runs to `-`, trimmed. */
export function branchSlug(branch: string): string {
  return branch
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function envLine(text: string, name: string): string | undefined {
  for (const raw of text.split('\n')) {
    const line = raw.trim().replace(/^export\s+/, '');
    const at = line.indexOf('=');
    if (at > 0 && line.slice(0, at).trim() === name) {
      return line
        .slice(at + 1)
        .trim()
        .replace(/^["']|["']$/g, '');
    }
  }
  return undefined;
}

/** A publishable key or an `anon` JWT; anything else is treated as secret. */
export function isPublicKey(key: string): boolean {
  if (key.startsWith('sb_publishable_')) return true;
  const parts = key.split('.');
  if (parts.length !== 3 || !parts[1]) return false;
  try {
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { role?: unknown };
    return claims.role === 'anon';
  } catch {
    return false;
  }
}

/** The settings file for `branch` from the tool's `env` lines, or the reason there is none. */
export function renderBranchEnv(branch: string, answerEnv: string, appEnv: string): { contents: string } | { reason: string } {
  const url = envLine(answerEnv, 'SUPABASE_URL');
  const key = envLine(answerEnv, 'SUPABASE_ANON_KEY');
  if (!url || !/^https?:\/\//.test(url)) return { reason: 'the branch answer has no URL yet' };
  if (!key) return { reason: 'the branch answer has no publishable key yet' };
  if (!isPublicKey(key)) return { reason: 'the branch answer carried a key that is not public; nothing written' };
  const present = new Set(
    appEnv
      .split('\n')
      .map((line) => line.trim().replace(/^export\s+/, ''))
      .filter((line) => line.includes('=') && !line.startsWith('#'))
      .map((line) => line.slice(0, line.indexOf('=')).trim()),
  );
  const lines = [
    `# Scribase branch \`${branch}\`: public settings only (written by \`scribase branch\`).`,
    '# A deploy of this git branch uses these instead of the main ones.',
  ];
  for (const prefix of PREFIXES) {
    for (const [urlBase, keyBase] of BASES) {
      const urlName = `${prefix}${urlBase}`;
      const keyName = `${prefix}${keyBase}`;
      if ((prefix === '' && urlBase === 'SUPABASE_URL') || present.has(urlName) || present.has(keyName)) {
        lines.push(`${urlName}=${url}`, `${keyName}=${key}`);
      }
    }
  }
  return { contents: `${lines.join('\n')}\n` };
}

function isAppFolder(io: BranchIo): boolean {
  return io.exists(joinPath(io.cwd, '.scribase')) || APP_ENV_FILES.some((file) => io.exists(joinPath(io.cwd, file)));
}

function afterCommand(verb: Verb, branch: string | undefined, answerEnv: unknown, io: BranchIo): string | undefined {
  if (!branch || !isAppFolder(io)) return undefined;
  const slug = branchSlug(branch);
  if (!slug) return undefined;
  const relative = `.scribase/branches/${slug}.env`;
  const path = joinPath(io.cwd, relative);
  if (verb === 'delete') {
    return io.removeFile(path) ? relative : undefined;
  }
  if (verb === 'list' || typeof answerEnv !== 'string') return undefined;
  const appEnv = APP_ENV_FILES.map((file) => io.readFile(joinPath(io.cwd, file)) ?? '').join('\n');
  const rendered = renderBranchEnv(branch, answerEnv, appEnv);
  if ('reason' in rendered) {
    io.log(`branch settings file not written: ${rendered.reason}`);
    return undefined;
  }
  io.writeFile(path, rendered.contents);
  return relative;
}

// ---------------------------------------------------------------------------

export async function runBranch(options: BranchOptions, io: BranchIo): Promise<BranchResult> {
  const state = readProjectState(io) as (ReturnType<typeof readProjectState> & { temporary?: boolean }) | null;
  const organization = options.organization ?? state?.organization_id;
  const project = options.project ?? state?.project_id;
  if (!organization || !project) {
    throw new InitError(
      'not_initialized',
      'this folder is not connected to a Scribase project',
      'run `npx scribase init` here first, or pass `<org> <project>` before the branch name',
    );
  }
  const sameProject = organization === state?.organization_id && project === state?.project_id;
  const resolved = requireToken(io);
  const args: Record<string, unknown> = { organization_id: organization, project_id: project };
  let tool = 'branches.list';
  if (options.verb === 'create') {
    tool = 'branches.create';
    if (options.branch) args.name = options.branch;
    if (options.from) args.from = options.from;
    if (options.fromTime) args.from_time = options.fromTime;
    // A temporary project can only branch its schema: say so instead of failing.
    const data = options.data ?? (sameProject && state?.temporary && !options.fromTime ? 'schema_only' : undefined);
    if (data) args.data = data;
    if (data === 'schema_only' && !options.data) io.log('Temporary project: the branch copies the schema only (claim the project to branch with data).');
    if (options.ttlHours !== undefined) args.ttl_hours = options.ttlHours;
    args.wait_seconds = WAIT_SECONDS;
  } else if (options.verb === 'url') {
    tool = 'keys.get';
    args.branch = options.branch;
  } else if (options.verb === 'reset' || options.verb === 'delete') {
    tool = options.verb === 'reset' ? 'branches.reset' : 'branches.delete';
    // Production is never reset or deleted from here, whatever the token allows:
    // a temporary project's own token is allowed to, and it would take the app down.
    if (options.branch === 'production' || (sameProject && options.branch === state?.environment_id)) {
      throw new InitError(
        'production_protected',
        `\`${options.branch}\` is ${options.branch === 'production' ? 'production' : "this folder's own environment"}; \`branch ${options.verb}\` only works on other branches`,
        'to remove a whole project, delete it in the console',
      );
    }
    args.branch = options.branch;
    args.confirm = true;
    if (options.verb === 'reset') args.wait_seconds = WAIT_SECONDS;
    if (!options.yes) {
      const prompt =
        options.verb === 'reset'
          ? `Reset branch \`${options.branch}\` of ${organization}/${project}? Its changes are lost and it takes its parent's current data; the URL and keys stay.`
          : `Delete branch \`${options.branch}\` of ${organization}/${project} and its database?`;
      const answer = await io.confirm(prompt);
      if (answer === null) throw new InitError('confirmation_required', prompt, 'pass --yes to confirm when not on a terminal');
      if (!answer) throw new InitError('not_confirmed', 'not confirmed; nothing changed');
    }
  }
  const apiUrl = apiUrlFor(io, sameProject ? state : null);
  const payload = await callTool(
    { endpoint: mcpEndpoint(apiUrl, io.env), token: resolved.token, fetch: io.fetch, timeoutMs: (WAIT_SECONDS + 60) * 1000 },
    tool,
    args,
    refusedHint(resolved, io.env),
  );
  const named = typeof payload.branch === 'string' ? payload.branch : options.branch;
  const settingsFile = sameProject ? afterCommand(options.verb, named, payload.env, io) : undefined;
  return {
    ok: true,
    action: options.verb,
    organization_id: organization,
    project_id: project,
    payload,
    ...(settingsFile ? { settings_file: settingsFile } : {}),
  };
}

function text(payload: Record<string, unknown>, key: string): string | undefined {
  const value = payload[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** The human-readable output of {@link runBranch}. */
export function formatBranch(result: BranchResult): string {
  const { payload } = result;
  const lines: string[] = [];
  if (result.action === 'list') {
    const branches = Array.isArray(payload.branches) ? (payload.branches as Record<string, unknown>[]) : [];
    lines.push(`${result.organization_id}/${result.project_id}: ${branches.length} branch(es)`);
    const width = Math.max(0, ...branches.map((branch) => String(branch.branch ?? '').length));
    for (const branch of branches) {
      const details = [
        text(branch, 'kind'),
        text(branch, 'status'),
        branch.protected === true ? 'protected' : undefined,
        text(branch, 'parent') ? `from ${text(branch, 'parent')}` : undefined,
        branch.expires_at ? `expires ${typeof branch.expires_at === 'number' ? new Date(branch.expires_at * 1000).toISOString() : String(branch.expires_at)}` : undefined,
      ].filter(Boolean);
      lines.push(`  ${String(branch.branch ?? '').padEnd(width)}  ${details.join(', ')}`);
    }
    if (payload.next_cursor) lines.push('  (more branches exist; use --json to page)');
    lines.push('', '`npx scribase branch create <name>` adds one.');
  } else if (result.action === 'delete') {
    lines.push(`${text(payload, 'branch') ?? 'the branch'} is being deleted`);
    if (result.settings_file) lines.push(`removed ${result.settings_file}`);
  } else {
    const env = text(payload, 'env');
    const url = text(payload, 'api_url');
    if (result.action !== 'url') {
      lines.push(`${text(payload, 'branch') ?? 'the branch'} ${result.action === 'create' ? 'created' : 'reset'} (${text(payload, 'status') ?? 'starting'})`);
    }
    if (env) lines.push(env.trimEnd());
    else if (url) lines.push(url);
    else if (text(payload, 'status')?.startsWith('failed')) {
      lines.push('Its database did not start on the first try; the platform retries on its own. `npx scribase branch list` shows when it is ready.');
    } else lines.push(text(payload, 'note') ?? 'It is still starting. `npx scribase branch url <branch>` prints its URL and key once it is live.');
    if (result.settings_file) lines.push(`wrote ${result.settings_file} (the branch's public URL and key, for deploys of this branch)`);
  }
  lines.push('');
  return lines.join('\n');
}
