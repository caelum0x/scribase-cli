/**
 * Zero-config Vercel sync for `npx scribase init`: when the folder is linked
 * to a Vercel project, write the backend's URL and keys into that project's
 * environment variables for development, preview and production.
 *
 * Port of `scribase vercel env push` (crates/scribase-cli/src/vercel.rs):
 *
 * 1. **Which project.** `VERCEL_PROJECT_ID` (+ `VERCEL_ORG_ID`), else
 *    `.vercel/project.json` written by `vercel link` / `vercel deploy`.
 * 2. **How to authenticate.** `VERCEL_TOKEN` calls the REST API with fetch
 *    (the token is only ever sent in the Authorization header, never logged).
 *    Without it, a signed-in `vercel` CLI sends the same request with
 *    `vercel api … --input -`, spawned without a shell with the body on
 *    stdin, so its own session is used and no token is read by Scribase.
 *
 * One request: `POST /v10/projects/{id}/env?upsert=true[&teamId=]`, so a rerun
 * (after a key rotation) updates in place. Variable names match the console's
 * integration (`apps/console/lib/vercel-integration.ts`); the service-role key
 * is server-only (no `NEXT_PUBLIC_`) and `sensitive`, on preview and production
 * only (Vercel refuses sensitive values on development).
 *
 * {@link syncVercel} never throws: the result says what happened.
 */

export const VERCEL_API = 'https://api.vercel.com';
const REQUEST_TIMEOUT_MS = 60_000;
const RESPONSE_LIMIT_CHARS = 1024 * 1024;

export type VercelTarget = 'development' | 'preview' | 'production';
export const ALL_TARGETS: readonly VercelTarget[] = ['development', 'preview', 'production'];
const DEPLOYED_TARGETS: readonly VercelTarget[] = ['preview', 'production'];

export type VercelStatus = 'updated' | 'not_linked' | 'no_credentials' | 'failed';

export interface VercelSyncResult {
  status: VercelStatus;
  /** Targets written (empty unless `updated`). */
  targets: VercelTarget[];
  project_id?: string;
  via?: 'VERCEL_TOKEN' | 'vercel CLI';
  /** Variable names written (never values). */
  keys?: string[];
  error?: string;
}

export interface SpawnOutcome {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface VercelIo {
  cwd: string;
  env: Record<string, string | undefined>;
  fetch: typeof fetch;
  readFile: (path: string) => string | null;
  /** Runs a program without a shell, writing `input` to its stdin. */
  spawn?: (command: string, args: string[], options: { cwd: string; input?: string }) => Promise<SpawnOutcome>;
}

export interface VercelLink {
  projectId: string;
  orgId?: string;
}

export interface VercelEnvVar {
  key: string;
  value: string;
  type: 'plain' | 'sensitive';
  target: readonly VercelTarget[];
  comment: string;
}

export interface SyncInput {
  organization: string;
  project: string;
  environment: string;
  apiUrl: string;
  anonKey: string;
  serviceRoleKey?: string | null;
}

const VALID_ID = /^[A-Za-z0-9_.-]{1,128}$/;

/** The Vercel project for `cwd`, `null` when not linked. Throws on a malformed link. */
export function resolveLink(io: Pick<VercelIo, 'cwd' | 'env' | 'readFile'>): VercelLink | null {
  const projectId = io.env.VERCEL_PROJECT_ID?.trim();
  if (projectId) {
    if (!VALID_ID.test(projectId)) throw new Error('VERCEL_PROJECT_ID is not a Vercel project id or name');
    const orgId = io.env.VERCEL_ORG_ID?.trim();
    return orgId && VALID_ID.test(orgId) ? { projectId, orgId } : { projectId };
  }
  const text = io.readFile(`${io.cwd.replace(/\/+$/, '')}/.vercel/project.json`);
  if (text === null) return null;
  let parsed: { projectId?: unknown; orgId?: unknown };
  try {
    parsed = JSON.parse(text) as typeof parsed;
  } catch {
    throw new Error('.vercel/project.json is not valid JSON; run `vercel link` again');
  }
  if (typeof parsed.projectId !== 'string' || !VALID_ID.test(parsed.projectId)) {
    throw new Error('.vercel/project.json has no valid projectId; run `vercel link` again');
  }
  const orgId = typeof parsed.orgId === 'string' && VALID_ID.test(parsed.orgId) ? parsed.orgId : undefined;
  return orgId ? { projectId: parsed.projectId, orgId } : { projectId: parsed.projectId };
}

/** The variables for an environment; mirrors `vercelEnvVars` in the console. */
export function vercelEnvVars(input: SyncInput): VercelEnvVar[] {
  const url = input.apiUrl.replace(/\/+$/, '');
  const note = `Scribase ${input.organization}/${input.project}/${input.environment}`;
  const plain = (key: string, value: string, what?: string): VercelEnvVar => ({
    key,
    value,
    type: 'plain',
    target: ALL_TARGETS,
    comment: what ? `${note}: ${what}` : note,
  });
  const vars = [
    plain('NEXT_PUBLIC_SUPABASE_URL', url, 'project URL'),
    plain('NEXT_PUBLIC_SUPABASE_ANON_KEY', input.anonKey, 'public anon key (RLS applies)'),
    plain('NEXT_PUBLIC_SCRIBASE_URL', url, 'project URL'),
    plain('NEXT_PUBLIC_SCRIBASE_ANON_KEY', input.anonKey, 'public anon key (RLS applies)'),
    plain('SCRIBASE_ORG', input.organization),
    plain('SCRIBASE_PROJECT', input.project),
    plain('SCRIBASE_ENV', input.environment),
  ];
  if (input.serviceRoleKey) {
    const comment = `${note}: server-only, bypasses RLS. Never expose to the browser.`;
    for (const key of ['SUPABASE_SERVICE_ROLE_KEY', 'SCRIBASE_SERVICE_ROLE_KEY']) {
      vars.push({ key, value: input.serviceRoleKey, type: 'sensitive', target: DEPLOYED_TARGETS, comment });
    }
  }
  return vars;
}

/** `/v10/projects/{id}/env?upsert=true`, with `teamId` for team projects only. */
export function requestPath(link: VercelLink): string {
  const team = link.orgId?.startsWith('team_') ? `&teamId=${encodeURIComponent(link.orgId)}` : '';
  return `/v10/projects/${encodeURIComponent(link.projectId)}/env?upsert=true${team}`;
}

function vercelMessage(body: string): string | null {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown }; message?: unknown; failed?: { error?: { message?: unknown } }[] };
    const candidates = [parsed.error?.message, parsed.message, parsed.failed?.[0]?.error?.message];
    const found = candidates.find((value) => typeof value === 'string' && value.length > 0);
    return typeof found === 'string' ? found : null;
  } catch {
    return null;
  }
}

/** A 2xx whose `failed` array is empty; otherwise an error with Vercel's message. */
export function checkResponse(status: number, body: string): string | null {
  if (status < 200 || status >= 300) {
    const message = vercelMessage(body) ?? body.trim().slice(0, 300);
    const hint =
      status === 401 || status === 403
        ? " (the Vercel token or CLI session cannot write this project's environment variables)"
        : status === 404
          ? ' (the linked Vercel project was not found; run `vercel link` again)'
          : '';
    return `Vercel returned HTTP ${status}: ${message}${hint}`;
  }
  try {
    const parsed = JSON.parse(body) as { failed?: unknown };
    if (Array.isArray(parsed.failed) && parsed.failed.length > 0) {
      return `Vercel refused some variables: ${vercelMessage(body) ?? 'see the Vercel dashboard'}`;
    }
  } catch {
    // A 2xx without JSON (the CLI with --raw may print nothing): accepted.
  }
  return null;
}

function vercelBinary(io: VercelIo): string {
  return io.env.SCRIBASE_VERCEL_BINARY ?? (process.platform === 'win32' ? 'vercel.cmd' : 'vercel');
}

async function sendWithToken(io: VercelIo, token: string, path: string, body: string): Promise<string | null> {
  if (/[\s\x00-\x1f\x7f]/.test(token)) return 'VERCEL_TOKEN contains whitespace or control characters';
  const api = (io.env.SCRIBASE_VERCEL_API_URL ?? VERCEL_API).replace(/\/+$/, '');
  let response: Response;
  try {
    response = await io.fetch(`${api}${path}`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'user-agent': 'scribase-init',
        authorization: `Bearer ${token}`,
      },
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    return `the request to Vercel failed: ${(error as Error).message}`;
  }
  const text = (await response.text().catch(() => '')).slice(0, RESPONSE_LIMIT_CHARS);
  return checkResponse(response.status, text);
}

async function signedInCli(io: VercelIo): Promise<boolean> {
  if (!io.spawn) return false;
  try {
    const outcome = await io.spawn(vercelBinary(io), ['whoami', '--non-interactive'], { cwd: io.cwd });
    return outcome.code === 0;
  } catch {
    return false;
  }
}

async function sendWithCli(io: VercelIo, path: string, body: string): Promise<string | null> {
  const spawn = io.spawn;
  if (!spawn) return 'no way to run the vercel CLI here';
  let outcome: SpawnOutcome;
  try {
    outcome = await spawn(
      vercelBinary(io),
      ['api', path, '-X', 'POST', '--input', '-', '--raw', '--non-interactive', '--cwd', io.cwd],
      { cwd: io.cwd, input: body },
    );
  } catch {
    return 'could not start the vercel CLI';
  }
  if (outcome.code === 0) return checkResponse(201, outcome.stdout.slice(0, RESPONSE_LIMIT_CHARS));
  const detail = (outcome.stderr.trim() || outcome.stdout.trim()).slice(0, 300);
  return `\`vercel api\` failed (${detail}); update the CLI with \`npm i -g vercel@latest\` or export VERCEL_TOKEN`;
}

/**
 * Pushes the environment's variables into the linked Vercel project.
 * Never throws; the outcome says what happened.
 */
export async function syncVercel(io: VercelIo, input: SyncInput): Promise<VercelSyncResult> {
  let link: VercelLink | null;
  try {
    link = resolveLink(io);
  } catch (error) {
    return { status: 'failed', targets: [], error: (error as Error).message };
  }
  if (!link) return { status: 'not_linked', targets: [] };
  const vars = vercelEnvVars(input);
  const path = requestPath(link);
  const body = JSON.stringify(vars.map((v) => ({ key: v.key, value: v.value, type: v.type, target: v.target, comment: v.comment })));
  const token = io.env.VERCEL_TOKEN?.trim();
  let via: VercelSyncResult['via'];
  let error: string | null;
  try {
    if (token) {
      via = 'VERCEL_TOKEN';
      error = await sendWithToken(io, token, path, body);
    } else if (await signedInCli(io)) {
      via = 'vercel CLI';
      error = await sendWithCli(io, path, body);
    } else {
      return { status: 'no_credentials', targets: [], project_id: link.projectId };
    }
  } catch (unexpected) {
    return { status: 'failed', targets: [], project_id: link.projectId, error: (unexpected as Error).message };
  }
  if (error !== null) return { status: 'failed', targets: [], project_id: link.projectId, via, error };
  return { status: 'updated', targets: [...ALL_TARGETS], project_id: link.projectId, via, keys: vars.map((v) => v.key) };
}

/** The one line init prints. */
export function vercelLine(result: { status: VercelStatus | 'disabled'; targets: readonly VercelTarget[]; error?: string }): string {
  switch (result.status) {
    case 'disabled':
      return 'Vercel sync off (--no-vercel)';
    case 'updated':
      return `Vercel env updated for ${result.targets.join(', ')}`;
    case 'not_linked':
      return 'Not linked to Vercel — skipped';
    case 'no_credentials':
      return 'No Vercel credentials — skipped';
    case 'failed':
      return `Vercel env not updated: ${result.error ?? 'unknown error'} (retry with \`scribase vercel env push\`)`;
  }
}
