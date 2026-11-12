/**
 * `npx scribase migrate`: real SQL migration files for the project this
 * folder is connected to (after `init`), tracked on disk in `supabase/
 * migrations/*.sql` and run through the control plane's own plan/lint/apply
 * route — the same route the generated SDK's `client.migrations` resource
 * wraps (`POST .../migrations`), finally wired to this binary.
 *
 *   npx scribase migrate new <name>   scaffold a timestamped migration file
 *   npx scribase migrate              plan, lint and apply every migration
 *                                     not yet in this environment's ledger
 *   npx scribase migrate --dry-run    plan and lint only; nothing runs
 *
 * This replaces the old next-step dead end ("SQL migrations ... with
 * `scribase db push` from the full CLI") with something that works from this
 * same npm package: every local `.sql` file under `supabase/migrations/` is
 * sent, oldest first, every time; the server skips versions already applied
 * (and refuses if an applied file's SQL changed underneath it — checksum
 * drift), so this is always safe to re-run. A table in the `public` schema
 * with no RLS policy is blocked before anything executes (`missing_rls`),
 * same as it would be for a hand-written `scribase sql` script.
 */

import { readEnvValue } from './envfile.js';
import { InitError, STATE_FILE } from './init.js';
import type { MigrationInput, MigrationLintFinding, RunMigrationsResult } from '../types.gen.js';

const DEFAULT_API_URL = 'https://api.scribase.com';
/** Env files init may have written, most specific first. */
const ENV_FILES = ['.env.local', '.env'] as const;
/** Where migration files live, relative to the project root. */
export const MIGRATIONS_DIR = 'supabase/migrations';
/** `<version>_<name>.sql`: version sorts and parses as the server's i64. */
const FILE_PATTERN = /^(\d+)_(.+)\.sql$/;
/** Splits a file into its up and (optional) down SQL. */
const DOWN_MARKER = /^[ \t]*--[ \t]*down[ \t]*$/im;

export interface MigrateOptions {
  action: 'new' | 'run';
  /** `new` only: the name given on the command line. */
  name?: string;
  dryRun: boolean;
  json: boolean;
}

export interface MigrateIo {
  cwd: string;
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
  readFile: (path: string) => string | null;
  writeFile: (path: string, contents: string) => void;
  /** Filenames directly inside {@link MIGRATIONS_DIR}; empty if it does not exist. */
  listMigrationFiles: () => string[];
  credentials: () => { apiUrl?: string; token?: string };
  now: () => Date;
}

export type MigrateResult =
  | { ok: true; action: 'new'; version: string; name: string; path: string }
  | {
      ok: true;
      action: 'run';
      dryRun: boolean;
      /** How many local `.sql` files were sent (0 when the folder has none yet). */
      files: number;
      plan: RunMigrationsResult['plan'];
      lintFindings: MigrationLintFinding[];
      applied: number[];
      /** True when a `BLOCK` finding stopped every pending migration from applying. */
      blocked: boolean;
    };

interface ProjectState {
  organization_id: string;
  project_id: string;
  environment_id: string;
  api_url?: string;
}

/** Parses `migrate` arguments: `new <name>`, or the default run, plus `--dry-run`/`--json`. */
export function parseMigrateArgs(argv: string[]): MigrateOptions {
  const flags = new Set(argv.filter((arg) => arg.startsWith('--')));
  const positional = argv.filter((arg) => !arg.startsWith('--'));
  const unknown = [...flags].find((flag) => flag !== '--dry-run' && flag !== '--json');
  if (unknown) throw new InitError('invalid_argument', `unknown option ${unknown}`, 'run `npx scribase migrate --help`');
  const json = flags.has('--json');
  const dryRun = flags.has('--dry-run');
  if (positional[0] === 'new') {
    const name = positional[1];
    if (!name) throw new InitError('invalid_argument', 'no migration name given', 'run `npx scribase migrate new <name>`, e.g. `npx scribase migrate new add_notes`');
    return { action: 'new', name, dryRun: false, json };
  }
  if (positional.length > 0 && positional[0] !== 'up') {
    throw new InitError('invalid_argument', `unknown argument ${positional[0]}`, 'run `npx scribase migrate --help`');
  }
  return { action: 'run', dryRun, json };
}

/** A filename-safe, lowercase slug; never empty. */
function slugify(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return slug || 'migration';
}

/** `YYYYMMDDHHMMSS` in UTC: sorts lexically, parses as the server's i64 version. */
function versionFor(now: Date): string {
  const pad = (value: number, length = 2): string => String(value).padStart(length, '0');
  return (
    `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}` +
    `${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`
  );
}

function join(root: string, relative: string): string {
  return `${root.replace(/\/+$/, '')}/${relative}`;
}

/** The scaffold `npx scribase migrate new <name>` writes. Both the up and down
 * examples are commented out, so an unedited file applies as a real, valid,
 * no-op migration (it reserves the version; it changes nothing) rather than
 * creating a table the caller never asked for. */
function scaffold(name: string, slug: string): string {
  return [
    `-- ${name}`,
    '--',
    '-- Edit the SQL below, then run `npx scribase migrate` (or `--dry-run` to',
    '-- preview first). Every local file in this folder is sent in version',
    '-- order every time; already-applied ones are skipped, so re-running is',
    '-- always safe.',
    '--',
    '-- Scribase blocks a migration before anything runs if it leaves a',
    '-- `public`-schema table with no RLS policy (rule `missing_rls`) -- an',
    '-- exposed table with RLS off is readable and writable by anyone through',
    '-- the REST API. Uncomment and adapt this example, or write your own:',
    '--',
    `-- create table public.${slug} (`,
    '--   id uuid primary key default gen_random_uuid(),',
    '--   created_at timestamptz not null default now()',
    '-- );',
    '--',
    `-- alter table public.${slug} enable row level security;`,
    '--',
    `-- create policy "${slug}_select_own" on public.${slug}`,
    '--   for select',
    '--   using (auth.uid() is not null);',
    '',
    '-- down',
    '-- SQL here undoes the migration above. Optional: only a future rollback',
    '-- command reads it; `npx scribase migrate` never runs it. Example for the',
    '-- table above:',
    '--',
    `-- drop table if exists public.${slug};`,
    '',
  ].join('\n');
}

/** `new`: writes the scaffold and returns where it went. Pure filesystem, no network. */
function runNew(name: string, io: MigrateIo): MigrateResult {
  const slug = slugify(name);
  const version = versionFor(io.now());
  const filename = `${version}_${slug}.sql`;
  const path = join(join(io.cwd, MIGRATIONS_DIR), filename);
  io.writeFile(path, scaffold(name, slug));
  return { ok: true, action: 'new', version, name: slug, path };
}

function readProject(io: MigrateIo): ProjectState {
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

function findToken(io: MigrateIo): string | undefined {
  const fromEnv = io.env.SCRIBASE_ACCESS_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  for (const file of ENV_FILES) {
    const contents = io.readFile(join(io.cwd, file));
    const value = contents ? readEnvValue(contents, 'SCRIBASE_ACCESS_TOKEN')?.trim() : undefined;
    if (value) return value;
  }
  return io.credentials().token;
}

function failure(status: number, body: unknown): InitError {
  const value = (body ?? {}) as { code?: unknown; detail?: unknown };
  const code = typeof value.code === 'string' ? value.code : 'request_failed';
  const detail = typeof value.detail === 'string' ? value.detail : 'the request failed';
  const next =
    status === 401 || status === 403
      ? 'run `npx scribase login`, or `npx scribase init` again if the temporary project expired'
      : undefined;
  return new InitError(code, `${detail} (HTTP ${status})`, next);
}

/** Reads every `<version>_<name>.sql` file, oldest version first, splitting each on the `-- down` marker. */
function readLocalMigrations(io: MigrateIo): MigrationInput[] {
  const files = io.listMigrationFiles().filter((name) => FILE_PATTERN.test(name));
  const parsed = files
    .map((filename) => {
      const match = FILE_PATTERN.exec(filename);
      const version = match?.[1];
      const name = match?.[2];
      if (version === undefined || name === undefined) return null;
      const contents = io.readFile(join(join(io.cwd, MIGRATIONS_DIR), filename)) ?? '';
      const splitAt = contents.search(DOWN_MARKER);
      const up = (splitAt === -1 ? contents : contents.slice(0, splitAt)).trim();
      const downText = splitAt === -1 ? '' : contents.slice(splitAt).replace(DOWN_MARKER, '').trim();
      // exactOptionalPropertyTypes: omit `down` entirely rather than setting it to undefined.
      return { version, name, up, ...(downText.length > 0 ? { down: downText } : {}) } satisfies MigrationInput;
    })
    .filter((migration): migration is MigrationInput => migration !== null);
  return parsed.sort((left, right) => (BigInt(left.version) < BigInt(right.version) ? -1 : BigInt(left.version) > BigInt(right.version) ? 1 : 0));
}

/** `run`: sends every local migration file to this folder's project; the server plans, lints and (unless `--dry-run`) applies. */
async function runRun(options: MigrateOptions, io: MigrateIo): Promise<MigrateResult> {
  const migrations = readLocalMigrations(io);
  if (migrations.length === 0) {
    return { ok: true, action: 'run', dryRun: options.dryRun, files: 0, plan: { steps: [] }, lintFindings: [], applied: [], blocked: false };
  }
  const project = readProject(io);
  const token = findToken(io);
  if (!token) {
    throw new InitError('not_signed_in', 'no Scribase token for this folder', 'run `npx scribase login`, or `npx scribase init` here');
  }
  const apiUrl = (io.env.SCRIBASE_API_URL ?? project.api_url ?? io.credentials().apiUrl ?? DEFAULT_API_URL).replace(/\/+$/, '');
  const path =
    `/v1/organizations/${encodeURIComponent(project.organization_id)}` +
    `/projects/${encodeURIComponent(project.project_id)}` +
    `/environments/${encodeURIComponent(project.environment_id)}/migrations`;
  let response: Response;
  try {
    response = await io.fetch(`${apiUrl}${path}`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'user-agent': 'scribase-migrate',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ migrations, apply: !options.dryRun }),
    });
  } catch (error) {
    throw new InitError('network_error', `could not reach ${apiUrl}: ${(error as Error).message}`, 'check your connection or SCRIBASE_API_URL');
  }
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { detail: text.slice(0, 200) };
  }
  if (response.status !== 200) throw failure(response.status, body);
  const value = (body ?? {}) as Partial<RunMigrationsResult>;
  const plan = value.plan && Array.isArray(value.plan.steps) ? value.plan : { steps: [] };
  const lintFindings = Array.isArray(value.lintFindings) ? value.lintFindings : [];
  const applied = Array.isArray(value.applied) ? value.applied : [];
  const blocking = lintFindings.some((finding) => finding.severity === 'BLOCK');
  const blocked = !options.dryRun && plan.steps.length > 0 && applied.length === 0 && blocking;
  return { ok: true, action: 'run', dryRun: options.dryRun, files: migrations.length, plan, lintFindings, applied, blocked };
}

/** Runs `new` (pure filesystem) or `run` (plan/lint/apply against the control plane). */
export async function runMigrate(options: MigrateOptions, io: MigrateIo): Promise<MigrateResult> {
  if (options.action === 'new') return runNew(options.name as string, io);
  return runRun(options, io);
}

/** The human-readable output of {@link runMigrate}. */
export function formatMigrate(result: MigrateResult): string {
  if (result.action === 'new') {
    return [`Created ${MIGRATIONS_DIR}/${result.version}_${result.name}.sql`, 'Edit it, then run `npx scribase migrate` (or `--dry-run` to preview first).', ''].join('\n');
  }
  if (result.files === 0) {
    return [`No migration files in ${MIGRATIONS_DIR}/. Run \`npx scribase migrate new <name>\` to create one.`, ''].join('\n');
  }
  const lines: string[] = [];
  const direction = result.dryRun ? 'would run' : 'ran';
  const pending = result.plan.steps.filter((step) => step.direction === 'up');
  if (pending.length === 0) {
    lines.push(`Up to date: all ${result.files} local migration(s) are already applied.`);
  } else {
    lines.push(`${pending.length} migration(s) ${result.dryRun ? 'pending' : result.blocked ? 'blocked' : direction}:`);
    for (const step of pending) {
      const state = result.dryRun ? 'planned' : result.applied.includes(step.version) ? 'applied' : 'not applied';
      lines.push(`  ${step.version}_${step.name} (${state})`);
    }
  }
  for (const finding of result.lintFindings) {
    lines.push(`  [${finding.severity}] ${finding.rule}: ${finding.message} (${finding.subject}:${finding.line})`);
  }
  if (result.blocked) {
    lines.push('Nothing applied: a BLOCK finding above stops every pending migration until it is fixed.');
  } else if (result.dryRun && pending.length > 0) {
    lines.push('Dry run: nothing applied. Run the same command without --dry-run to apply it.');
  } else if (pending.length > 0 && !result.blocked) {
    lines.push('The REST API reloads its schema right after; if a query still says the table is not found, retry in a few seconds.');
  }
  lines.push('');
  return lines.join('\n');
}
