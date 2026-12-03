/**
 * Zero-config EAS (Expo Application Services) sync for `npx scribase init`:
 * when the folder is a linked Expo project, write the backend's URL and
 * public key into that project's EAS environment variables for
 * development, preview and production — the Scribase equivalent of
 * Supabase's `eas integrations:supabase:connect` (confirmed live via
 * `npx eas-cli env:set --help`, 2026-12-04: "set (create or update) an
 * environment variable", `--environment <value>...` is repeatable).
 *
 * Unlike Vercel (a documented token-auth REST API, see `vercel.ts`), EAS has
 * no public REST endpoint for this; the officially supported non-interactive
 * path is the `eas` CLI itself, which already authenticates from the
 * `EXPO_TOKEN` environment variable (Expo's own CI docs) or an existing
 * `eas login` session — so this only ever spawns `eas`, never calls `fetch`.
 *
 * Only the two client-safe values ever get written (`EXPO_PUBLIC_*`): there
 * is no service-role-equivalent secret for Expo (a pure client bundle, same
 * reasoning as `framework.ts`'s `serviceRoleVar: null` for 'expo'). One
 * `eas env:set` call per variable, each covering all three environments at
 * once via repeated `--environment` flags.
 *
 * Known limitation, not hidden: `eas env:set` has no stdin-body mode like
 * `vercel api --input -`, so the value has to be a `--value` argv flag —
 * visible to other processes on this machine via `ps`, for the few seconds
 * the spawn runs. That is a property of the officially supported `eas` CLI
 * itself, not something this file can avoid without reimplementing EAS's
 * unsupported internal GraphQL API; the public key/URL this writes are not
 * secrets anyway (they ship in the client bundle), so the exposure is nil.
 */

import type { SpawnOutcome } from './vercel.js';

export type EasTarget = 'development' | 'preview' | 'production';
export const EAS_TARGETS: readonly EasTarget[] = ['development', 'preview', 'production'];

export type EasStatus = 'updated' | 'not_linked' | 'no_credentials' | 'failed';

export interface EasSyncInput {
  apiUrl: string;
  anonKey: string;
}

export interface EasSyncResult {
  status: EasStatus;
  targets: EasTarget[];
  project_id?: string;
  keys?: string[];
  error?: string;
}

export interface EasIo {
  cwd: string;
  env: Record<string, string | undefined>;
  readFile: (path: string) => string | null;
  spawn?: (command: string, args: string[], options: { cwd: string; input?: string }) => Promise<SpawnOutcome>;
}

const VALID_ID = /^[A-Za-z0-9_.-]{1,128}$/;

/**
 * The EAS project id for `cwd`: `EAS_PROJECT_ID` first (an explicit override,
 * mirrors `VERCEL_PROJECT_ID`), else `app.json`'s `expo.extra.eas.projectId`
 * (what `eas init`/`eas build:configure` writes). `null` when neither
 * exists — a dynamic `app.config.js`/`.ts` cannot be read without executing
 * it, so this only ever looks at the static file, same documented
 * limitation `resolveLink` already has for `.vercel/project.json`.
 */
export function resolveEasProjectId(io: Pick<EasIo, 'cwd' | 'env' | 'readFile'>): string | null {
  const fromEnv = io.env.EAS_PROJECT_ID?.trim();
  if (fromEnv) {
    if (!VALID_ID.test(fromEnv)) throw new Error('EAS_PROJECT_ID is not an EAS project id');
    return fromEnv;
  }
  const text = io.readFile(`${io.cwd.replace(/\/+$/, '')}/app.json`);
  if (text === null) return null;
  let parsed: { expo?: { extra?: { eas?: { projectId?: unknown } } } };
  try {
    parsed = JSON.parse(text) as typeof parsed;
  } catch {
    throw new Error('app.json is not valid JSON');
  }
  const id = parsed.expo?.extra?.eas?.projectId;
  return typeof id === 'string' && VALID_ID.test(id) ? id : null;
}

/**
 * The variables this writes: client-safe only, the same names
 * `framework.ts` already picks for Expo's local `.env`, plus the
 * Scribase-named aliases `vercel.ts` also writes for its own targets.
 */
export function easEnvVars(input: EasSyncInput): { key: string; value: string }[] {
  const url = input.apiUrl.replace(/\/+$/, '');
  return [
    { key: 'EXPO_PUBLIC_SUPABASE_URL', value: url },
    { key: 'EXPO_PUBLIC_SUPABASE_ANON_KEY', value: input.anonKey },
    { key: 'EXPO_PUBLIC_SCRIBASE_URL', value: url },
    { key: 'EXPO_PUBLIC_SCRIBASE_ANON_KEY', value: input.anonKey },
  ];
}

function easBinary(io: Pick<EasIo, 'env'>): string {
  return io.env.SCRIBASE_EAS_BINARY ?? (process.platform === 'win32' ? 'eas.cmd' : 'eas');
}

/** True for both an `eas login` session and an `EXPO_TOKEN`-authenticated CI identity — `eas whoami` reports either. */
async function signedInCli(io: EasIo): Promise<boolean> {
  if (!io.spawn) return false;
  try {
    const outcome = await io.spawn(easBinary(io), ['whoami', '--non-interactive'], { cwd: io.cwd });
    return outcome.code === 0;
  } catch {
    return false;
  }
}

async function setOne(io: EasIo, key: string, value: string): Promise<string | null> {
  const spawn = io.spawn;
  if (!spawn) return 'no way to run the eas CLI here';
  const args = [
    'env:set',
    '--name',
    key,
    '--value',
    value,
    '--type',
    'string',
    '--visibility',
    'plaintext',
    '--non-interactive',
    ...EAS_TARGETS.flatMap((target) => ['--environment', target]),
  ];
  let outcome: SpawnOutcome;
  try {
    outcome = await spawn(easBinary(io), args, { cwd: io.cwd });
  } catch {
    return 'could not start the eas CLI';
  }
  if (outcome.code === 0) return null;
  const detail = (outcome.stderr.trim() || outcome.stdout.trim()).slice(0, 300);
  return `\`eas env:set ${key}\` failed (${detail}); update the CLI with \`npm i -g eas-cli@latest\` or run \`eas login\``;
}

/**
 * Pushes the environment's client-safe variables into the linked EAS
 * project, one `eas env:set` per variable (4), each covering all three
 * environments in one call. Never throws; the outcome says what happened.
 */
export async function syncEas(io: EasIo, input: EasSyncInput): Promise<EasSyncResult> {
  let projectId: string | null;
  try {
    projectId = resolveEasProjectId(io);
  } catch (error) {
    return { status: 'failed', targets: [], error: (error as Error).message };
  }
  if (!projectId) return { status: 'not_linked', targets: [] };
  if (!(await signedInCli(io))) return { status: 'no_credentials', targets: [], project_id: projectId };
  const vars = easEnvVars(input);
  for (const v of vars) {
    const error = await setOne(io, v.key, v.value);
    if (error) return { status: 'failed', targets: [], project_id: projectId, error };
  }
  return { status: 'updated', targets: [...EAS_TARGETS], project_id: projectId, keys: vars.map((v) => v.key) };
}

/** The one line init prints. */
export function easLine(result: { status: EasStatus | 'disabled'; targets: readonly EasTarget[]; error?: string }): string {
  switch (result.status) {
    case 'disabled':
      return 'EAS sync off (--no-eas, or not an Expo project)';
    case 'updated':
      return `EAS env updated for ${result.targets.join(', ')}`;
    case 'not_linked':
      return 'Not linked to EAS — skipped';
    case 'no_credentials':
      return 'No EAS credentials — skipped (npm i -g eas-cli && eas login, or set EXPO_TOKEN)';
    case 'failed':
      return `EAS env not updated: ${result.error ?? 'unknown error'} (retry with \`eas env:set\`)`;
  }
}
