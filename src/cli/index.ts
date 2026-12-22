#!/usr/bin/env node
/**
 * The `scribase` npm binary: `init`, `add`, `sql`, `migrate`, `env`, `branch`,
 * `login` and `doctor`. Everything else lives in the full Rust CLI (`scribase` from the
 * releases page), which this binary points to. Both share the stored
 * credentials (keychain or 0600 file).
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { addMain, nodeAddIo } from './add.js';
import { BRANCH_HELP, formatBranch, parseBranchArgs, runBranch } from './branch.js';
import { ENV_HELP, formatEnv, parseEnvArgs, runEnv } from './environments.js';
import { nodeOtaIo, otaMain } from './capabilities/ota.js';
import { connectMain, nodeConnectIo } from './connect.js';
import { expandAlias } from './aliases.js';
import { installId, pendingStore, readCredentials, storeCredentials } from './credentials.js';
import { formatDoctor, runDoctor } from './doctor.js';
import { InitError, parseInitArgs, runInit } from './init.js';
import { formatMigrate, MIGRATIONS_DIR, parseMigrateArgs, runMigrate } from './migrate.js';
import { formatSql, parseSqlArgs, runSql } from './sql.js';
import { formatUndo, parseUndoArgs, runUndo } from './undo.js';
import type { InitIo } from './init.js';
import type { SpawnOutcome } from './vercel.js';
import { vercelLine } from './vercel.js';
import { easLine } from './eas.js';
import { DEFAULT_SCOPE, LoginError, parseLoginArgs, publicResult, runLogin } from './login.js';
import type { LoginIo, LoginOptions } from './login.js';

const HELP = `Usage: npx scribase init [options]
       npx scribase add <capability> [--own] [--json] (see npx scribase add --help)
       npx scribase deploy [--json]     (the same as npx scribase add deploy)
       npx scribase sql "<SQL>" [--file <path>] [--confirm] [--json]
       npx scribase migrate new <name> [--dir <path>]  (scaffold a migration file)
       npx scribase migrate [--dry-run] [--dir <path>] [--json]  (plan, lint and apply pending ones)
       npx scribase migrate rollback [n] [--dry-run] [--dir <path>] [--json]  (revert the last n applied, default 1)
       npx scribase undo [--no-activate] [--json]  (restore the snapshot from right before the last apply)
       npx scribase env [list|get [<environment>]] [--json]   (this project's environments)
       npx scribase branch [list|create|url|reset|delete] ... (see npx scribase branch --help)
       npx scribase ota <deploy|rollback|status> [-p ios|android] (see npx scribase ota --help)
       npx scribase connect [tool...] [--dry-run] [--json] (see npx scribase connect --help)
       npx scribase doctor [--json]
       npx scribase login [--json] [--no-wait] [--scope <s>]... [--name <client>] [--api-url <url>] [--no-browser]
       npx scribase --version           (print the installed version and exit)

sql: runs SQL on the project this folder is connected to (after init), in one
transaction; new tables are visible to the REST API at once. Statements that
remove data (DROP, TRUNCATE, DELETE without WHERE) only run with --confirm.

Which token: sql, migrate, add, ota, env and branch act on this folder's
project, so the token in this folder's env file (the one init wrote) wins
over an exported SCRIBASE_ACCESS_TOKEN, and that over \`scribase login\`. When
the folder's token and the exported one differ, one line on stderr says which
was used; SCRIBASE_TOKEN_SOURCE=shell|file|login forces one. Add --verbose to
any command to always print the token's source (never the token).

migrate: tracked, repeatable SQL migrations in ${MIGRATIONS_DIR}/*.sql by
default — \`--dir <path>\` or the \`SCRIBASE_MIGRATIONS_DIR\` env var points
every subcommand below at a different folder instead, for a repo that keeps
its schema somewhere else already.
\`migrate new <name>\` scaffolds a timestamped file; \`migrate\` sends every
local file, oldest first, to this folder's project, which plans, lints (a
public table with no RLS policy blocks the whole run) and applies whatever
is not already in that environment's migration ledger. Re-running is always
safe: already-applied files are skipped. \`--dry-run\` plans and lints only.
\`migrate rollback [n]\` (default 1) reverts the n most recently applied
migrations by running their stored \`-- down\` SQL, through the exact same
route and production-approval gate as any other migration; refused when one
has no down SQL.

undo: restores the real pg_dump snapshot Scribase takes automatically right
before every \`migrate\` apply. If the environment already held data (the
normal case), the restore lands in a new sibling database and this command
tries to activate it itself; add \`--no-activate\` to only restore and get the
one manual step instead.

connect: writes the Scribase MCP server into every AI coding tool this
machine has (Claude Code, Cursor, VS Code, Codex, Windsurf, Zed) — one
command, idempotent, no token ever written (OAuth runs in the client).
Name one or more tools to configure exactly those; otherwise only tools
actually detected on this machine are touched. See \`npx scribase connect --help\`.

doctor: checks this folder's env file, keys and the connection to the backend,
and prints one fix per problem. Never prints key values. Exits 1 on a problem.

login: sign in without pasting a key. Prints a link and a code (and opens the
browser); a person approves in the console; a scoped, expiring agent token is
stored in the OS keychain (else ~/.config/scribase/credentials, mode 0600) and
never printed. --json prints {"event":"device_authorization",...} at once and
a final JSON line; --no-wait prints the link and exits (run again to finish).

init:

Connect this app to a Scribase backend in one step: detects Next.js, Expo,
SvelteKit, Vite or Node, creates (or reuses) a project, writes the env file, installs
@supabase/supabase-js and writes a client module. Then it makes the first
request itself: reads the sample todos table with the public key and prints
the rows (first_request in --json). Not signed in? You get a
temporary project for 72 hours, no account needed, and a claim link to keep it
(sign up, free for 14 days, no card; one project stays free after that; the
URL and keys stay the same).

Options:
  --temp            always a temporary project, even when signed in
  --account         not signed in: approve this app in the browser and use your
                    account instead of a temporary project
  --watch           after init, wait for your app's first request and say when
                    it arrives (up to 10 minutes; --watch-seconds <n> to change)
  --yes, -y         never prompt; use defaults
  --json            print one JSON object (for coding agents and scripts)
  --name <name>     project name (default: this directory's name)
  --org <org>       organization (default: your first one)
  --region <id>     region (default: eu-frankfurt)
  --api-url <url>   control plane (default: SCRIBASE_API_URL or https://api.scribase.com)
  --token <token>   access token (default: SCRIBASE_ACCESS_TOKEN or \`scribase login\`)
  --no-wait         with --account: print the approval link and exit; run again after
  --no-install      do not install @supabase/supabase-js
  --no-vercel       do not touch the linked Vercel project (by default, when this
                    folder is linked with \`vercel link\`, the URL and keys are set for
                    development, preview and production with VERCEL_TOKEN or the
                    signed-in vercel CLI)
  --no-eas          do not touch the linked EAS project (by default, for an Expo app
                    with an EAS project id in app.json, the public URL and anon key
                    are set for development, preview and production with the
                    signed-in eas CLI or EXPO_TOKEN)
  --wait <seconds>  how long to wait for the database (default: 300)
`;

/**
 * The installed `scribase` package's own version, read from its `package.json`
 * next to `dist/` (or next to `src/` when run from source with tsx) — never
 * from `process.cwd()`, which is the caller's project, not this package.
 * Real friction HomePlan hit dogfooding this CLI: `npx scribase --version`
 * had no handler at all before this, so it fell through to the generic
 * "the npm package has `init`, `add`, ..." unknown-command error instead of
 * answering the one question every other CLI answers.
 */
function cliVersion(): string {
  try {
    const moduleDir = dirname(fileURLToPath(import.meta.url)); // .../dist/cli or .../src/cli
    const packageJsonPath = `${dirname(dirname(moduleDir))}/package.json`; // package root either way
    const parsed = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as { version?: unknown };
    return typeof parsed.version === 'string' ? parsed.version : 'unknown';
  } catch {
    return 'unknown';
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

function loginIo(json: boolean): LoginIo {
  return {
    env: process.env,
    fetch: globalThis.fetch.bind(globalThis),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
    log: (line) => (json ? process.stderr.write(`${line}\n`) : process.stdout.write(`${line}\n`)),
    emit: (value) => process.stdout.write(`${JSON.stringify(value)}\n`),
    openBrowser,
    interactive: Boolean(process.stdout.isTTY) && !json,
    store: (apiUrl, token) => storeCredentials(process.env, apiUrl, token),
    pending: pendingStore(process.env),
    storedApiUrl: () => readCredentials(process.env).apiUrl,
  };
}

const SPAWN_TIMEOUT_MS = 60_000;
const SPAWN_OUTPUT_LIMIT = 1024 * 1024;

/** Runs a program without a shell; `input` goes to stdin, never argv. */
function spawnWithInput(command: string, args: string[], options: { cwd: string; input?: string }): Promise<SpawnOutcome> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, { cwd: options.cwd, shell: false, stdio: ['pipe', 'pipe', 'pipe'], timeout: SPAWN_TIMEOUT_MS });
    } catch (error) {
      resolve({ code: null, stdout: '', stderr: (error as Error).message });
      return;
    }
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < SPAWN_OUTPUT_LIMIT) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < SPAWN_OUTPUT_LIMIT) stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => resolve({ code: null, stdout, stderr: error.message }));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin?.on('error', () => {});
    child.stdin?.end(options.input ?? '');
  });
}

function nodeIo(json: boolean): InitIo {
  return {
    cwd: process.cwd(),
    env: process.env,
    fetch: globalThis.fetch.bind(globalThis),
    readFile: (path) => (existsSync(path) ? readFileSync(path, 'utf8') : null),
    writeFile: (path, contents) => {
      mkdirSync(dirname(path), { recursive: true });
      // Env files hold keys: owner-only. Source files keep the default mode.
      writeFileSync(path, contents, /\.env(\.local)?$/.test(path) ? { mode: 0o600 } : {});
    },
    exists: (path) => existsSync(path),
    run: (command, args, cwd) => {
      const result = spawnSync(command, args, { cwd, encoding: 'utf8', shell: process.platform === 'win32' });
      return { ok: result.status === 0, output: `${result.stdout ?? ''}${result.stderr ?? ''}` };
    },
    spawn: spawnWithInput,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    // In --json mode stdout carries exactly one JSON document; notes go to stderr.
    log: (line) => (json ? process.stderr.write(`${line}\n`) : process.stdout.write(`${line}\n`)),
    credentials: () => readCredentials(process.env),
    now: () => Date.now(),
    installId: () => installId(process.env),
    login: async (apiUrl, request) => {
      // Inside init, --json keeps stdout for init's own result: the approval
      // prompt goes to stderr as a JSON line.
      const io = loginIo(request.json);
      const options: LoginOptions = {
        apiUrl,
        json: request.json,
        noWait: request.noWait,
        browser: true,
        scopes: [`project:${request.project}:write`, ...DEFAULT_SCOPE.split(' ').filter((scope) => !scope.startsWith('project:'))],
      };
      const result = await runLogin(options, {
        ...io,
        emit: (value) => process.stderr.write(`${JSON.stringify(value)}\n`),
      });
      return {
        status: result.status,
        ...(result.token ? { token: result.token } : {}),
        ...(result.organization_id ? { organizationId: result.organization_id } : {}),
        ...(result.user_code ? { userCode: result.user_code } : {}),
        ...(result.verification_uri_complete ? { verificationUriComplete: result.verification_uri_complete } : {}),
      };
    },
  };
}

async function login(argv: string[]): Promise<number> {
  const json = argv.includes('--json');
  try {
    const result = await runLogin(parseLoginArgs(argv), loginIo(json));
    if (json) {
      process.stdout.write(`${JSON.stringify(publicResult(result))}\n`);
    } else if (result.status === 'approved') {
      const project = result.project_id === '*' ? 'every project' : `project ${result.project_id}`;
      process.stdout.write(
        [
          `Logged in to ${result.organization_id} (${project}) with scopes: ${(result.scopes ?? []).join(', ')}.`,
          `Token stored in ${result.stored_in} (never printed).`,
          '',
        ].join('\n'),
      );
    } else {
      process.stdout.write(`Not waiting (--no-wait): ${result.next}.\n`);
    }
    return 0;
  } catch (error) {
    const failure =
      error instanceof LoginError
        ? { code: error.code, message: error.message, ...error.details }
        : { code: 'unexpected_error', message: (error as Error).message };
    if (json) process.stdout.write(`${JSON.stringify({ ok: false, error: failure })}\n`);
    else process.stderr.write(`scribase login: ${failure.message}\n`);
    return 1;
  }
}

async function doctor(argv: string[]): Promise<number> {
  const json = argv.includes('--json');
  const unknown = argv.filter((arg) => arg !== '--json');
  if (unknown.length > 0) {
    process.stderr.write(`scribase doctor: unknown option ${unknown[0]}\n`);
    return 2;
  }
  const result = await runDoctor({
    cwd: process.cwd(),
    fetch: globalThis.fetch.bind(globalThis),
    readFile: (path) => (existsSync(path) ? readFileSync(path, 'utf8') : null),
    exists: (path) => existsSync(path),
    now: () => Date.now(),
  });
  process.stdout.write(json ? `${JSON.stringify(result)}\n` : formatDoctor(result));
  return result.ok ? 0 : 1;
}

async function sql(argv: string[]): Promise<number> {
  const json = argv.includes('--json');
  const readFile = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : null);
  try {
    const result = await runSql(parseSqlArgs(argv, readFile), {
      cwd: process.cwd(),
      env: process.env,
      fetch: globalThis.fetch.bind(globalThis),
      readFile,
      credentials: () => readCredentials(process.env),
    });
    process.stdout.write(json ? `${JSON.stringify(result)}\n` : formatSql(result));
    return result.status === 'committed' ? 0 : 3;
  } catch (error) {
    const failure =
      error instanceof InitError
        ? { code: error.code, message: error.message, next: error.next ?? null }
        : { code: 'unexpected_error', message: (error as Error).message, next: null };
    if (json) process.stdout.write(`${JSON.stringify({ ok: false, error: failure })}\n`);
    else process.stderr.write(`scribase sql: ${failure.message}\n${failure.next ? `  next: ${failure.next}\n` : ''}`);
    return 1;
  }
}

function reportFailure(command: string, error: unknown, json: boolean): number {
  const failure =
    error instanceof InitError
      ? { code: error.code, message: error.message, next: error.next ?? null }
      : { code: 'unexpected_error', message: (error as Error).message, next: null };
  if (json) process.stdout.write(`${JSON.stringify({ ok: false, error: failure })}\n`);
  else process.stderr.write(`scribase ${command}: ${failure.message}\n${failure.next ? `  next: ${failure.next}\n` : ''}`);
  return failure.code === 'invalid_argument' ? 2 : 1;
}

function projectIo() {
  return {
    cwd: process.cwd(),
    env: process.env,
    fetch: globalThis.fetch.bind(globalThis),
    readFile: (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : null),
    credentials: () => readCredentials(process.env),
  };
}

async function env(argv: string[]): Promise<number> {
  const json = argv.includes('--json');
  try {
    const result = await runEnv(parseEnvArgs(argv), projectIo());
    process.stdout.write(json ? `${JSON.stringify(result)}\n` : formatEnv(result));
    return 0;
  } catch (error) {
    return reportFailure('env', error, json);
  }
}

async function confirmOnTerminal(prompt: string): Promise<boolean | null> {
  if (!process.stdin.isTTY) return null;
  const reader = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await reader.question(`${prompt} Type yes to continue: `);
    return answer.trim().toLowerCase() === 'yes';
  } finally {
    reader.close();
  }
}

async function branch(argv: string[]): Promise<number> {
  const json = argv.includes('--json');
  try {
    const result = await runBranch(parseBranchArgs(argv), {
      ...projectIo(),
      exists: (path) => existsSync(path),
      // Public values only, but owner-only like the other env files.
      writeFile: (path, contents) => {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, contents, { mode: 0o600 });
      },
      removeFile: (path) => {
        if (!existsSync(path)) return false;
        rmSync(path);
        return true;
      },
      confirm: confirmOnTerminal,
      log: (line) => process.stderr.write(`${line}\n`),
    });
    process.stdout.write(json ? `${JSON.stringify(result)}\n` : formatBranch(result));
    return 0;
  } catch (error) {
    return reportFailure('branch', error, json);
  }
}

async function migrate(argv: string[]): Promise<number> {
  const json = argv.includes('--json');
  const readFile = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : null);
  try {
    const result = await runMigrate(parseMigrateArgs(argv), {
      cwd: process.cwd(),
      env: process.env,
      fetch: globalThis.fetch.bind(globalThis),
      readFile,
      writeFile: (path, contents) => {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, contents);
      },
      listMigrationFiles: (dir) => {
        const full = `${process.cwd()}/${dir}`;
        if (!existsSync(full)) return [];
        return readdirSync(full, { withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => entry.name);
      },
      credentials: () => readCredentials(process.env),
      now: () => new Date(),
    });
    process.stdout.write(json ? `${JSON.stringify(result)}\n` : formatMigrate(result));
    return (result.action === 'run' || result.action === 'rollback') && result.blocked ? 3 : 0;
  } catch (error) {
    const failure =
      error instanceof InitError
        ? { code: error.code, message: error.message, next: error.next ?? null }
        : { code: 'unexpected_error', message: (error as Error).message, next: null };
    if (json) process.stdout.write(`${JSON.stringify({ ok: false, error: failure })}\n`);
    else process.stderr.write(`scribase migrate: ${failure.message}\n${failure.next ? `  next: ${failure.next}\n` : ''}`);
    return 1;
  }
}

async function undo(argv: string[]): Promise<number> {
  const json = argv.includes('--json');
  const readFile = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : null);
  try {
    const result = await runUndo(parseUndoArgs(argv), {
      cwd: process.cwd(),
      env: process.env,
      fetch: globalThis.fetch.bind(globalThis),
      readFile,
      credentials: () => readCredentials(process.env),
    });
    process.stdout.write(json ? `${JSON.stringify(result)}\n` : formatUndo(result));
    return 0;
  } catch (error) {
    const failure =
      error instanceof InitError
        ? { code: error.code, message: error.message, next: error.next ?? null }
        : { code: 'unexpected_error', message: (error as Error).message, next: null };
    if (json) process.stdout.write(`${JSON.stringify({ ok: false, error: failure })}\n`);
    else process.stderr.write(`scribase undo: ${failure.message}\n${failure.next ? `  next: ${failure.next}\n` : ''}`);
    return 1;
  }
}

async function main(rawArgv: string[]): Promise<number> {
  // --verbose works on every command: it turns on the notes about which
  // token was used (see token.ts). It is not passed on to the command.
  const argv = rawArgv.filter((arg) => arg !== '--verbose');
  if (argv.length !== rawArgv.length) process.env.SCRIBASE_VERBOSE = '1';
  const [command, ...rest] = expandAlias(argv);
  if (!command || command === 'help' || command === '--help' || command === '-h') {
    process.stdout.write(HELP);
    return 0;
  }
  if (command === '--version' || command === '-v' || command === 'version') {
    process.stdout.write(`${cliVersion()}\n`);
    return 0;
  }
  if (command === 'login') {
    if (rest.includes('--help') || rest.includes('-h')) {
      process.stdout.write(HELP);
      return 0;
    }
    return login(rest);
  }
  if (command === 'doctor') {
    if (rest.includes('--help') || rest.includes('-h')) {
      process.stdout.write(HELP);
      return 0;
    }
    return doctor(rest);
  }
  if (command === 'add') {
    return addMain(rest, nodeAddIo(rest.includes('--json')), (text) => process.stdout.write(text));
  }
  if (command === 'ota') {
    return otaMain(rest, nodeOtaIo(rest.includes('--json')), (text) => process.stdout.write(text));
  }
  if (command === 'connect') {
    const json = rest.includes('--json');
    return connectMain(rest, nodeConnectIo(json), (text) => process.stdout.write(text));
  }
  if (command === 'env' || command === 'branch') {
    if (rest.includes('--help') || rest.includes('-h')) {
      process.stdout.write(command === 'env' ? ENV_HELP : BRANCH_HELP);
      return 0;
    }
    return command === 'env' ? env(rest) : branch(rest);
  }
  if (command === 'sql') {
    if (rest.includes('--help') || rest.includes('-h')) {
      process.stdout.write(HELP);
      return 0;
    }
    return sql(rest);
  }
  if (command === 'migrate') {
    if (rest.includes('--help') || rest.includes('-h')) {
      process.stdout.write(HELP);
      return 0;
    }
    return migrate(rest);
  }
  if (command === 'undo') {
    if (rest.includes('--help') || rest.includes('-h')) {
      process.stdout.write(HELP);
      return 0;
    }
    return undo(rest);
  }
  if (command !== 'init') {
    process.stderr.write(
      `scribase: the npm package has \`init\`, \`add\`, \`deploy\`, \`ota\`, \`connect\`, \`sql\`, \`migrate\`, \`undo\`, \`env\`, \`branch\`, \`doctor\` and \`login\`, not \`${command}\`. Projects, keys and settings are managed at https://console.scribase.com, or from code: https://docs.scribase.com/docs/hosted\n`,
    );
    return 2;
  }
  if (rest.includes('--help') || rest.includes('-h')) {
    process.stdout.write(HELP);
    return 0;
  }
  const json = rest.includes('--json');
  try {
    const options = parseInitArgs(rest);
    const result = await runInit(options, nodeIo(json));
    if (json) {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } else {
      process.stdout.write(
        [
          `Live in ${result.live_in_seconds} s: ${result.api_url}`,
          `  framework   ${result.framework}`,
          `  project     ${result.organization_id}/${result.project_id} (${result.environment_id})${result.reused ? ', reused' : ''}`,
          `  env file    ${result.env_file} (${result.env_vars.join(', ')})`,
          result.client_file ? `  client      ${result.client_file}` : '  client      (kept your existing file)',
          ...(result.vercel.status === 'disabled' ? [] : [`  vercel      ${vercelLine(result.vercel)}`]),
          ...(result.eas.status === 'disabled' ? [] : [`  eas         ${easLine(result.eas)}`]),
          ...(result.claim_url
            ? [
                `  temporary   deleted ${result.deleted_at_utc ?? new Date((result.expires_at ?? 0) * 1000).toISOString()} unless you keep it`,
                `  keep it     ${result.claim_url}  (sign up, free for 14 days, no card; same URL and keys)`,
              ]
            : []),
          result.first_request.ok
            ? `  first call  GET /rest/v1/todos returned ${result.first_request.row_count} row(s), read with the public key`
            : `  first call  did not work yet (${result.first_request.error ?? 'unknown'})`,
          ...(result.first_request_at === undefined
            ? []
            : result.first_request_at === null
              ? ['  watch       no request arrived yet']
              : [`  watch       your app just talked to your backend (${new Date(result.first_request_at * 1000).toISOString()})`]),
          '',
          'Next:',
          ...result.next_steps.map((step) => `  - ${step}`),
          '',
        ].join('\n'),
      );
    }
    return 0;
  } catch (error) {
    const failure =
      error instanceof InitError
        ? { code: error.code, message: error.message, next: error.next ?? null, ...(error.details ?? {}) }
        : { code: 'unexpected_error', message: (error as Error).message, next: null };
    if (json) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: failure })}\n`);
    } else {
      process.stderr.write(`scribase init: ${failure.message}\n${failure.next ? `  next: ${failure.next}\n` : ''}`);
    }
    return 1;
  }
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
});
