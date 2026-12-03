/**
 * `npx scribase migrate`: real SQL migration files for the project this
 * folder is connected to (after `init`), tracked on disk in `supabase/
 * migrations/*.sql` and run through the control plane's own plan/lint/apply
 * route — the same route the generated SDK's `client.migrations` resource
 * wraps (`POST .../migrations`), finally wired to this binary.
 *
 *   npx scribase migrate new <name>     scaffold a timestamped migration file
 *   npx scribase migrate                plan, lint and apply every migration
 *                                        not yet in this environment's ledger
 *   npx scribase migrate rollback [n]   revert the last n applied migrations
 *                                        (default 1) by running their stored
 *                                        down SQL
 *   npx scribase migrate --dry-run      plan and lint only; nothing runs
 *   npx scribase migrate --dir <path>   use <path> instead of supabase/migrations/
 *                                        (every subcommand above takes this;
 *                                        SCRIBASE_MIGRATIONS_DIR sets it for a
 *                                        whole shell/CI job without a flag)
 *
 * This replaces the old next-step dead end ("SQL migrations ... with
 * `scribase db push` from the full CLI") with something that works from this
 * same npm package: every local `.sql` file under `supabase/migrations/` (or
 * `--dir`/`SCRIBASE_MIGRATIONS_DIR`, for a repo that keeps its migrations
 * somewhere else — real friction HomePlan hit dogfooding this: its schema
 * lives in `data-platform/migrations/`, not `supabase/migrations/`) is
 * sent, oldest first, every time; the server skips versions already applied
 * (and refuses if an applied file's SQL changed underneath it — checksum
 * drift), so this is always safe to re-run. A table in the `public` schema
 * with no RLS policy is blocked before anything executes (`missing_rls`),
 * same as it would be for a hand-written `scribase sql` script.
 *
 * `rollback` reverts the most recently applied migrations by running their
 * stored `-- down` SQL — but there is no separate server endpoint for this:
 * the control plane only ever appends to `orion.schema_migrations`, never
 * deletes a row over the network, so this writes the down SQL to a new,
 * normal migration file (`<new version>_rollback_<name>.sql`) and sends it
 * through the exact same `POST .../migrations` route and the exact same
 * destructive-push production-approval gate any other migration already
 * goes through — a rollback is just another tracked, forward migration, not
 * a special, less-audited path. That also means it is recorded on disk like
 * every other file here, so every other environment that later runs
 * `migrate` replays the same rollback.
 */

import { refusedHint, resolveToken } from './token.js';
import type { ResolvedToken } from './token.js';
import { readEnvValue } from './envfile.js';
import { InitError, STATE_FILE } from './init.js';
import type { MigrationInput, MigrationLintFinding, RunMigrationsResult } from '../types.gen.js';
import { authenticatedApiUrl } from './apiOrigin.js';
import { lintMissingRlsOffline, offlinePlan } from './offlineLint.js';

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
  action: 'new' | 'run' | 'rollback';
  /** `new` only: the name given on the command line. */
  name?: string;
  /** `rollback` only: how many of the most recently applied migrations to revert. Defaults to 1. */
  count?: number;
  dryRun: boolean;
  json: boolean;
  /** `--dir <path>`: overrides {@link MIGRATIONS_DIR} and `SCRIBASE_MIGRATIONS_DIR` for this call. */
  dir?: string;
}

export interface MigrateIo {
  cwd: string;
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
  readFile: (path: string) => string | null;
  writeFile: (path: string, contents: string) => void;
  /** Filenames directly inside `dir` (relative to `cwd`); empty if it does not exist. */
  listMigrationFiles: (dir: string) => string[];
  credentials: () => { apiUrl?: string; token?: string };
  now: () => Date;
}

export type MigrateResult =
  | { ok: true; action: 'new'; version: string; name: string; path: string; dir: string }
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
      /** The migrations directory this run actually used (default, `--dir`, or `SCRIBASE_MIGRATIONS_DIR`). */
      dir: string;
      /** True only for a `--dry-run` in a folder with no connected project yet: `lintFindings`
       * came from a local-only scan (see `offlineLint.ts`), not the real server-side engine.
       * Omitted (never `false`) once a project is connected. */
      offline?: true;
    }
  | {
      ok: true;
      action: 'rollback';
      dryRun: boolean;
      /** The applied migrations this command reverts, most recently applied first. */
      targets: { version: number; name: string }[];
      plan: RunMigrationsResult['plan'];
      lintFindings: MigrationLintFinding[];
      applied: number[];
      /** True when a `BLOCK` finding stopped the rollback from applying. */
      blocked: boolean;
    };

interface ProjectState {
  organization_id: string;
  project_id: string;
  environment_id: string;
  api_url?: string;
}

/** Parses `migrate` arguments: `new <name>`, or the default run, plus `--dry-run`/`--json`/`--dir <path>`. */
export function parseMigrateArgs(argv: string[]): MigrateOptions {
  // `--dir` takes a value, unlike every other flag here, so it is pulled out
  // first; everything left is split into flags/positionals the same as before.
  let dir: string | undefined;
  const rest: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg === '--dir') {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new InitError('invalid_argument', '--dir needs a path', 'run `npx scribase migrate --dir <path>`, e.g. `npx scribase migrate --dir db/migrations`');
      }
      dir = value;
      index += 1;
      continue;
    }
    rest.push(arg);
  }
  const flags = new Set(rest.filter((arg) => arg.startsWith('--')));
  const positional = rest.filter((arg) => !arg.startsWith('--'));
  const unknown = [...flags].find((flag) => flag !== '--dry-run' && flag !== '--json');
  if (unknown) throw new InitError('invalid_argument', `unknown option ${unknown}`, 'run `npx scribase migrate --help`');
  const json = flags.has('--json');
  const dryRun = flags.has('--dry-run');
  if (positional[0] === 'new') {
    const name = positional[1];
    if (!name) throw new InitError('invalid_argument', 'no migration name given', 'run `npx scribase migrate new <name>`, e.g. `npx scribase migrate new add_notes`');
    return { action: 'new', name, dryRun: false, json, ...(dir !== undefined ? { dir } : {}) };
  }
  if (positional[0] === 'rollback') {
    const countArg = positional[1];
    let count = 1;
    if (countArg !== undefined) {
      if (!/^[1-9][0-9]*$/.test(countArg)) {
        throw new InitError(
          'invalid_argument',
          `invalid rollback count "${countArg}"`,
          'run `npx scribase migrate rollback <n>` with a positive whole number, e.g. `npx scribase migrate rollback 2`',
        );
      }
      count = Number(countArg);
    }
    if (positional.length > 2) {
      throw new InitError('invalid_argument', `unknown argument ${positional[2]}`, 'run `npx scribase migrate --help`');
    }
    return { action: 'rollback', count, dryRun, json, ...(dir !== undefined ? { dir } : {}) };
  }
  if (positional.length > 0 && positional[0] !== 'up') {
    throw new InitError('invalid_argument', `unknown argument ${positional[0]}`, 'run `npx scribase migrate --help`');
  }
  return { action: 'run', dryRun, json, ...(dir !== undefined ? { dir } : {}) };
}

/** `options.dir` wins, then `SCRIBASE_MIGRATIONS_DIR`, then {@link MIGRATIONS_DIR}. */
function resolveDir(options: MigrateOptions, io: MigrateIo): string {
  return options.dir ?? io.env.SCRIBASE_MIGRATIONS_DIR ?? MIGRATIONS_DIR;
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
function runNew(name: string, io: MigrateIo, dir: string): MigrateResult {
  const slug = slugify(name);
  const version = versionFor(io.now());
  const filename = `${version}_${slug}.sql`;
  const path = join(join(io.cwd, dir), filename);
  io.writeFile(path, scaffold(name, slug));
  return { ok: true, action: 'new', version, name: slug, path, dir };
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

/** Non-throwing check for whether {@link readProject} would succeed, so `migrate --dry-run` can
 * fall back to an offline scan (`offlineLint.ts`) instead of the `not_initialized` error
 * `readProject` throws for every other action. */
function hasProjectState(io: MigrateIo): boolean {
  const text = io.readFile(join(io.cwd, STATE_FILE));
  if (!text) return false;
  try {
    const state = JSON.parse(text) as Partial<ProjectState>;
    return Boolean(state.organization_id && state.project_id && state.environment_id);
  } catch {
    return false;
  }
}

function failure(status: number, body: unknown, hint = ''): InitError {
  const value = (body ?? {}) as { code?: unknown; detail?: unknown };
  const code = typeof value.code === 'string' ? value.code : 'request_failed';
  const detail = typeof value.detail === 'string' ? value.detail : 'the request failed';
  const next =
    status === 401 || status === 403
      ? 'run `npx scribase login`, or `npx scribase init` again if the temporary project expired'
      : undefined;
  return new InitError(code, `${detail} (HTTP ${status})`, next && hint ? `${next}.${hint}` : next);
}

/** Reads every `<version>_<name>.sql` file, oldest version first, splitting each on the `-- down` marker. */
function readLocalMigrations(io: MigrateIo, dir: string): MigrationInput[] {
  const files = io.listMigrationFiles(dir).filter((name) => FILE_PATTERN.test(name));
  const parsed = files
    .map((filename) => {
      const match = FILE_PATTERN.exec(filename);
      const version = match?.[1];
      const name = match?.[2];
      if (version === undefined || name === undefined) return null;
      const contents = io.readFile(join(join(io.cwd, dir), filename)) ?? '';
      const splitAt = contents.search(DOWN_MARKER);
      const up = (splitAt === -1 ? contents : contents.slice(0, splitAt)).trim();
      const downText = splitAt === -1 ? '' : contents.slice(splitAt).replace(DOWN_MARKER, '').trim();
      // exactOptionalPropertyTypes: omit `down` entirely rather than setting it to undefined.
      return { version, name, up, ...(downText.length > 0 ? { down: downText } : {}) } satisfies MigrationInput;
    })
    .filter((migration): migration is MigrationInput => migration !== null);
  return parsed.sort((left, right) => (BigInt(left.version) < BigInt(right.version) ? -1 : BigInt(left.version) > BigInt(right.version) ? 1 : 0));
}

interface SendMigrationsResult {
  plan: RunMigrationsResult['plan'];
  lintFindings: MigrationLintFinding[];
  applied: number[];
}

function migrationsPath(project: ProjectState): string {
  return (
    `/v1/organizations/${encodeURIComponent(project.organization_id)}` +
    `/projects/${encodeURIComponent(project.project_id)}` +
    `/environments/${encodeURIComponent(project.environment_id)}/migrations`
  );
}

/** Resolves this folder's token, or throws the same `not_signed_in` error every migrate call gives. */
function requireToken(io: MigrateIo): { resolved: ResolvedToken; token: string } {
  const resolved: ResolvedToken | undefined = resolveToken(io);
  const token = resolved?.token;
  if (!resolved || !token) {
    throw new InitError('not_signed_in', 'no Scribase token for this folder', 'run `npx scribase login`, or `npx scribase init` here');
  }
  return { resolved, token };
}

/**
 * `POST .../migrations`: plan, lint and (when `apply`) run the given migrations against this
 * folder's project. Shared by `run` and `rollback` — a rollback is sent through this exact same
 * route, so it passes through the exact same destructive-push production-approval gate the
 * server already applies to any other migration that would change data or drop something.
 */
async function sendMigrations(migrations: MigrationInput[], apply: boolean, project: ProjectState, io: MigrateIo): Promise<SendMigrationsResult> {
  const { resolved, token } = requireToken(io);
  const apiUrl = authenticatedApiUrl(io, project.api_url);
  const path = migrationsPath(project);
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
      body: JSON.stringify({ migrations, apply }),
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
  if (response.status !== 200) throw failure(response.status, body, refusedHint(resolved, io.env));
  const value = (body ?? {}) as Partial<RunMigrationsResult>;
  const plan = value.plan && Array.isArray(value.plan.steps) ? value.plan : { steps: [] };
  const lintFindings = Array.isArray(value.lintFindings) ? value.lintFindings : [];
  const applied = Array.isArray(value.applied) ? value.applied : [];
  return { plan, lintFindings, applied };
}

/** `run`: sends every local migration file to this folder's project; the server plans, lints and (unless `--dry-run`) applies.
 * `--dry-run` with no connected project runs a local-only scan instead of throwing `not_initialized`
 * (see `offlineLint.ts`); every other case is unchanged. */
async function runRun(options: MigrateOptions, io: MigrateIo): Promise<MigrateResult> {
  const dir = resolveDir(options, io);
  const migrations = readLocalMigrations(io, dir);
  if (migrations.length === 0) {
    return { ok: true, action: 'run', dryRun: options.dryRun, files: 0, plan: { steps: [] }, lintFindings: [], applied: [], blocked: false, dir };
  }
  if (options.dryRun && !hasProjectState(io)) {
    return {
      ok: true,
      action: 'run',
      dryRun: true,
      files: migrations.length,
      plan: offlinePlan(migrations),
      lintFindings: lintMissingRlsOffline(migrations),
      applied: [],
      blocked: false,
      dir,
      offline: true,
    };
  }
  const project = readProject(io);
  const { plan, lintFindings, applied } = await sendMigrations(migrations, !options.dryRun, project, io);
  const blocking = lintFindings.some((finding) => finding.severity === 'BLOCK');
  const blocked = !options.dryRun && plan.steps.length > 0 && applied.length === 0 && blocking;
  return { ok: true, action: 'run', dryRun: options.dryRun, files: migrations.length, plan, lintFindings, applied, blocked, dir };
}

interface LedgerEntry {
  version: number;
  name: string;
}

/** `GET .../migrations`: this environment's applied ledger, as the local `version`/`name` pair `rollback` needs to pick its targets. */
async function fetchAppliedLedger(project: ProjectState, io: MigrateIo): Promise<LedgerEntry[]> {
  const { resolved, token } = requireToken(io);
  const apiUrl = authenticatedApiUrl(io, project.api_url);
  const path = migrationsPath(project);
  let response: Response;
  try {
    response = await io.fetch(`${apiUrl}${path}`, {
      method: 'GET',
      headers: { accept: 'application/json', 'user-agent': 'scribase-migrate', authorization: `Bearer ${token}` },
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
  if (response.status !== 200) throw failure(response.status, body, refusedHint(resolved, io.env));
  const value = (body ?? {}) as { migrations?: unknown };
  const entries = Array.isArray(value.migrations) ? value.migrations : [];
  return entries
    .map((entry) => entry as { version?: unknown; name?: unknown })
    .filter((entry): entry is { version: number; name: string } => typeof entry.version === 'number' && typeof entry.name === 'string')
    .map((entry) => ({ version: entry.version, name: entry.name }));
}

/**
 * `rollback`: reverts the `count` most recently applied migrations. There is no server route
 * that deletes a ledger row over the network (`orion.schema_migrations` is append-only from
 * here), so each target's stored `-- down` SQL is written to disk as a brand new, ordinary
 * migration file and sent through the exact same `sendMigrations` call `run` uses — the
 * rollback is itself a tracked migration, applied through the same plan/lint/apply route and
 * the same production-approval gate, not a special path that bypasses either.
 */
async function runRollback(options: MigrateOptions, io: MigrateIo): Promise<MigrateResult> {
  const dir = resolveDir(options, io);
  const count = options.count ?? 1;
  const project = readProject(io);
  const ledger = await fetchAppliedLedger(project, io);
  if (ledger.length === 0) {
    throw new InitError('nothing_applied', 'no migrations have been applied to this environment yet', 'run `npx scribase migrate` first');
  }
  if (count > ledger.length) {
    throw new InitError(
      'invalid_argument',
      `only ${ledger.length} migration(s) are applied; cannot roll back ${count}`,
      `run \`npx scribase migrate rollback ${ledger.length}\` to roll back everything that is applied`,
    );
  }
  const targets = [...ledger].sort((left, right) => right.version - left.version).slice(0, count);

  const localMigrations = readLocalMigrations(io, dir);
  const localByVersion = new Map(localMigrations.map((migration) => [migration.version, migration] as const));
  // Fail fast, before writing or sending anything: every target needs both its original file
  // (to read the down SQL from) and a non-empty down section in it.
  for (const target of targets) {
    const match = localByVersion.get(String(target.version));
    if (!match) {
      throw new InitError(
        'rollback_missing_file',
        `no local migration file for version ${target.version} (${target.name}); its down SQL is unknown on this machine`,
        `restore ${dir}/${target.version}_${target.name}.sql here, or roll back from a checkout that has it`,
      );
    }
    if (!match.down) {
      throw new InitError(
        'irreversible_migration',
        `migration ${target.version}_${target.name} has no down SQL; nothing to roll back`,
        `add a \`-- down\` section with the SQL that undoes it to ${dir}/${target.version}_${target.name}.sql, or revert it by hand`,
      );
    }
  }

  // The new rollback files' versions must sort after every version this environment or this
  // folder already knows about, local or applied, so they are the next, not a past, step.
  const known = [...localMigrations.map((migration) => BigInt(migration.version)), ...ledger.map((entry) => BigInt(entry.version))];
  const highest = known.reduce((max, value) => (value > max ? value : max), 0n);
  let nextVersion = BigInt(versionFor(io.now()));
  if (nextVersion <= highest) nextVersion = highest + 1n;

  const synthetic = targets.map((target, index) => {
    const match = localByVersion.get(String(target.version));
    const version = (nextVersion + BigInt(index)).toString();
    const name = `rollback_${target.name}`;
    const up = [
      `-- rollback of ${target.version}_${target.name}`,
      '--',
      "-- Written by `npx scribase migrate rollback`: the down SQL stored in that",
      '-- migration\'s file, sent as a brand new forward migration so the reversal is',
      `-- tracked in ${dir}/ and replays the same way in every other`,
      '-- environment, exactly like any other file here.',
      '',
      (match?.down ?? '').trim(),
      '',
    ].join('\n');
    return { version, name, up, path: join(join(io.cwd, dir), `${version}_${name}.sql`) };
  });

  if (!options.dryRun) {
    for (const file of synthetic) io.writeFile(file.path, file.up);
  }

  const migrations: MigrationInput[] = [...localMigrations, ...synthetic.map(({ version, name, up }) => ({ version, name, up }))].sort((left, right) =>
    BigInt(left.version) < BigInt(right.version) ? -1 : BigInt(left.version) > BigInt(right.version) ? 1 : 0,
  );

  const { plan, lintFindings, applied } = await sendMigrations(migrations, !options.dryRun, project, io);
  const blocking = lintFindings.some((finding) => finding.severity === 'BLOCK');
  const blocked = !options.dryRun && plan.steps.length > 0 && applied.length === 0 && blocking;
  return {
    ok: true,
    action: 'rollback',
    dryRun: options.dryRun,
    targets: targets.map((target) => ({ version: target.version, name: target.name })),
    plan,
    lintFindings,
    applied,
    blocked,
  };
}

/** Runs `new` (pure filesystem), `run`, or `rollback` (both plan/lint/apply against the control plane). */
export async function runMigrate(options: MigrateOptions, io: MigrateIo): Promise<MigrateResult> {
  if (options.action === 'new') return runNew(options.name as string, io, resolveDir(options, io));
  if (options.action === 'rollback') return runRollback(options, io);
  return runRun(options, io);
}

/** The human-readable output of {@link runMigrate}. */
export function formatMigrate(result: MigrateResult): string {
  if (result.action === 'new') {
    return [`Created ${result.dir}/${result.version}_${result.name}.sql`, 'Edit it, then run `npx scribase migrate` (or `--dry-run` to preview first).', ''].join('\n');
  }
  if (result.action === 'rollback') {
    const label = result.targets.map((target) => `${target.version}_${target.name}`).join(', ');
    const lines: string[] = [];
    if (result.blocked) {
      lines.push(`Rollback blocked, nothing reverted: ${label}.`);
    } else if (result.dryRun) {
      lines.push(`Would roll back ${result.targets.length} migration(s): ${label}.`);
    } else {
      lines.push(`Rolled back ${result.targets.length} migration(s): ${label}.`);
    }
    for (const finding of result.lintFindings) {
      lines.push(`  [${finding.severity}] ${finding.rule}: ${finding.message} (${finding.subject}:${finding.line})`);
    }
    if (result.blocked) {
      lines.push('Nothing reverted: a BLOCK finding above stops the rollback until it is fixed.');
    } else if (result.dryRun) {
      lines.push('Dry run: nothing written or applied. Run the same command without --dry-run to roll it back for real.');
    } else {
      lines.push('The REST API reloads its schema right after; if a query still sees the old shape, retry in a few seconds.');
    }
    lines.push('');
    return lines.join('\n');
  }
  if (result.files === 0) {
    return [`No migration files in ${result.dir}/. Run \`npx scribase migrate new <name>\` to create one.`, ''].join('\n');
  }
  const lines: string[] = [];
  if (result.offline) {
    lines.push('No connected project in this folder (run `npx scribase init` first) — running an offline, local-only check instead.');
  }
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
  if (result.offline) {
    lines.push(
      'This offline check only scans for `missing_rls` locally (no real SQL parser, so it can miss some cases) — ' +
        'run `npx scribase init` then `migrate --dry-run` again once connected for the real, authoritative check before applying.',
    );
  }
  lines.push('');
  return lines.join('\n');
}
