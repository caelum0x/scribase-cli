/**
 * `npx scribase add <slot>` handlers for the Railyard slots: deploy,
 * analytics, flags, uptime, ai, billing, consent (Wave P carve-out, dispatch
 * section 3.1; PY1.0 slot dispatcher).
 *
 * Owned by the PY lane. PS1.0 created this skeleton and its dispatch line in
 * `src/cli/add.ts`; nobody in the PS lane edits this folder.
 *
 * Each slot calls the control plane's Railyard route
 * (`POST .../environments/{env}/railyard/{slot}`), which answers in the
 * capability-state shape `{slot, state, live, proof:{kind,id,at}, next, env}`.
 * A slot whose package has not landed answers `arriving`, and this command says
 * so and changes nothing. When a slot needs this machine linked to Railyard
 * (deploy), the answer carries a one-time claim: it is piped on stdin to
 * `railyard link-scribase`, which saves the token to Railyard's own credentials
 * file (mode 600). The claim and the token are never printed, logged, or
 * written to the project's env file.
 */
import { spawn } from 'node:child_process';

import type { AddIo, AddOptions, AddResult, Proof } from '../../add.js';
import { publicEnvOnly, mergeEnv, readEnvValue } from '../../envfile.js';
import { InitError, STATE_FILE } from '../../init.js';
import { deployAfterLink } from './deploy.js';
import { analyticsProof } from './analytics.js';
import { aiConnect } from './ai.js';
import { flagsFirstRead } from './flags.js';
import { uptimeBody, uptimeFirstResult } from './uptime.js';
import { billingConnect } from './billing.js';
import { consentFiles } from './consent.js';

export type RailyardAddHandler = (options: AddOptions, io: AddIo) => Promise<AddResult>;

/** The Railyard slots this CLI dispatches (errors stays Scribase's own slot). */
export const RAILYARD_SLOTS = Object.freeze(['deploy', 'analytics', 'ai', 'flags', 'uptime', 'billing', 'consent'] as const);

const DEFAULT_API_URL = 'https://api.scribase.com';
const ENV_FILES = ['.env.local', '.env'] as const;
/** The Railyard CLI that saves the linked token (pinned; the claim goes on stdin). */
export const RAILYARD_CLI = ['npx', '--yes', 'railyard@0.1.0', 'link-scribase'] as const;

interface ProjectState {
  organization_id: string;
  project_id: string;
  environment_id: string;
  api_url?: string;
}

/** The answer of the Railyard route (capability-state shape plus an optional claim). */
export interface SlotAnswer {
  slot: string;
  state: string;
  live: boolean;
  proof: Proof | { kind: string; id: string; at: string } | null;
  next: string | null;
  env?: Record<string, string>;
  /** A one-time link to a page where a credential is entered (never in the terminal). */
  connect_url?: string | null;
  claim?: { claim: string; console: string } | null;
}

/** Pipes a one-time claim to the Railyard CLI. Resolves with its exit code. */
export type LinkRailyard = (input: string, io: AddIo) => Promise<number>;

const defaultLink: LinkRailyard = (input, io) =>
  new Promise((resolve) => {
    const [command, ...args] = RAILYARD_CLI;
    const child = spawn(command, args, { cwd: io.cwd, env: io.env as NodeJS.ProcessEnv, stdio: ['pipe', 'ignore', 'inherit'] });
    child.on('error', () => resolve(127));
    child.on('close', (code) => resolve(code ?? 1));
    child.stdin.end(input);
  });

let link: LinkRailyard = defaultLink;

/** Test seam: replaces the Railyard CLI runner; returns the previous one. */
export function setLinkRailyard(next: LinkRailyard): LinkRailyard {
  const previous = link;
  link = next;
  return previous;
}

function joinPath(root: string, relative: string): string {
  return `${root.replace(/\/+$/, '')}/${relative}`;
}

function readProject(io: AddIo): ProjectState {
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

function findToken(io: AddIo): string | undefined {
  const fromEnv = io.env.SCRIBASE_ACCESS_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  for (const file of ENV_FILES) {
    const contents = io.readFile(joinPath(io.cwd, file));
    const value = contents ? readEnvValue(contents, 'SCRIBASE_ACCESS_TOKEN')?.trim() : undefined;
    if (value) return value;
  }
  return io.credentials().token;
}

/** The control-plane path of one Railyard slot for this folder's environment. */
export function slotPath(project: ProjectState, slot: string): string {
  return (
    `/v1/organizations/${encodeURIComponent(project.organization_id)}` +
    `/projects/${encodeURIComponent(project.project_id)}` +
    `/environments/${encodeURIComponent(project.environment_id)}` +
    `/railyard/${encodeURIComponent(slot)}`
  );
}

function asAnswer(body: unknown): SlotAnswer {
  const value = (body ?? {}) as Partial<SlotAnswer>;
  if (typeof value.slot !== 'string' || typeof value.state !== 'string' || typeof value.live !== 'boolean') {
    throw new InitError('invalid_response', 'the control plane answered with an unexpected shape');
  }
  return value as SlotAnswer;
}

async function post(io: AddIo, url: string, token: string, payload: Record<string, string> = {}): Promise<SlotAnswer> {
  let response: Response;
  try {
    response = await io.fetch(url, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${token}`, 'user-agent': 'scribase-add' },
      body: JSON.stringify(payload),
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
      response.status === 402
        ? 'turn on the Portfolio add-on under Billing, Add-ons in the console'
        : response.status === 401 || response.status === 403
          ? 'run `npx scribase login` (adding a slot needs an owner or admin)'
          : undefined;
    throw new InitError(code, `${detail} (HTTP ${response.status})`, next);
  }
  return asAnswer(body);
}

function envFileFor(io: AddIo): string {
  for (const file of ENV_FILES) {
    if (io.readFile(joinPath(io.cwd, file)) !== null) return file;
  }
  return '.env';
}

function toProof(proof: SlotAnswer['proof']): Proof | null {
  if (!proof) return null;
  const at = typeof proof.at === 'number' ? proof.at : Math.floor(Date.parse(String(proof.at)) / 1000);
  return { kind: proof.kind, id: proof.id, at: Number.isFinite(at) ? at : 0 };
}

/** What a slot's follow-up step on this machine may use (never printed). */
export interface SlotContext {
  /** The slot's control-plane URL. */
  url: string;
  token: string;
  answer: SlotAnswer;
}

/** Follow-up steps: deploy runs the deploy, analytics sends a proof event and waits for it. */
export type AfterStep = (result: AddResult, io: AddIo, options: AddOptions, ctx: SlotContext) => Promise<AddResult>;

/** One Railyard slot, end to end. Never returns or logs a secret. */
export async function addRailyardSlot(slot: string, options: AddOptions, io: AddIo): Promise<AddResult> {
  return (await addWithContext(slot, options, io)).result;
}

async function addWithContext(slot: string, options: AddOptions, io: AddIo): Promise<{ result: AddResult; ctx: SlotContext }> {
  void options;
  const project = readProject(io);
  const token = findToken(io);
  if (!token) {
    throw new InitError('not_signed_in', 'no Scribase token for this folder', 'run `npx scribase login`, or `npx scribase init` here');
  }
  const base = (io.env.SCRIBASE_API_URL ?? project.api_url ?? io.credentials().apiUrl ?? DEFAULT_API_URL).replace(/\/+$/, '');
  const url = `${base}${slotPath(project, slot)}`;
  const answer = await post(io, url, token, BODY[slot]?.(io) ?? {});
  if (answer.state === 'arriving') {
    throw new InitError('capability_arriving', answer.next ?? `${slot} is arriving and cannot be turned on yet. Nothing was changed.`, 'run `npx scribase add --list`');
  }
  if (answer.claim) {
    // The secure channel: stdin of the Railyard CLI only.
    const code = await link(JSON.stringify({ claim: answer.claim.claim, console: answer.claim.console }), io);
    if (code !== 0) {
      throw new InitError('link_failed', 'this machine could not be linked to Railyard; nothing was printed', `run \`npx scribase add ${slot}\` again`);
    }
    io.log('This machine is linked to your organization for deploys (saved for your user only).');
  }
  const { safe, refused } = publicEnvOnly(answer.env ?? {});
  const written = Object.keys(safe);
  if (written.length > 0) {
    const file = joinPath(io.cwd, envFileFor(io));
    io.writeFile(file, mergeEnv(io.readFile(file) ?? '', safe));
  }
  const result: AddResult = {
    ok: true,
    slot,
    status: 'live',
    live: answer.live,
    provider: 'railyard',
    proof: toProof(answer.proof),
    sent: answer.proof !== null,
    env_written: written,
    env_refused: refused,
    next: answer.next,
  };
  return { result, ctx: { url, token, answer } };
}

/** Reads a slot's state again (the follow-up steps poll it). */
export async function readSlot(io: AddIo, ctx: SlotContext): Promise<SlotAnswer> {
  const response = await io.fetch(ctx.url, { method: 'GET', headers: { accept: 'application/json', authorization: `Bearer ${ctx.token}`, 'user-agent': 'scribase-add' } });
  if (response.status !== 200) throw new InitError('request_failed', `the control plane answered HTTP ${response.status}`);
  return asAnswer(JSON.parse(await response.text()));
}

export { toProof };

/** Slots whose add request carries a body (uptime: the app's address when known). */
const BODY: Readonly<Record<string, (io: AddIo) => Record<string, string>>> = Object.freeze({
  uptime: uptimeBody,
});

/** Slots that do more on this machine once the control plane answers (deploy runs the deploy). */
const AFTER: Readonly<Record<string, AfterStep>> = Object.freeze({
  deploy: (result, io, options) => deployAfterLink(result, io, options),
  analytics: (result, io, options, ctx) => analyticsProof(result, io, options, ctx, readSlot),
  ai: (result, io, options, ctx) => aiConnect(result, io, options, ctx, readSlot),
  flags: (result, io, options, ctx) => flagsFirstRead(result, io, options, ctx, readSlot),
  uptime: (result, io, options, ctx) => uptimeFirstResult(result, io, options, ctx, readSlot),
  billing: (result, io, options, ctx) => billingConnect(result, io, options, ctx, readSlot),
  consent: (result, io, options, ctx) => consentFiles(result, io, options, ctx),
});

const HANDLERS: Readonly<Record<string, RailyardAddHandler>> = Object.freeze(
  Object.fromEntries(
    RAILYARD_SLOTS.map((slot) => [
      slot,
      async (options: AddOptions, io: AddIo) => {
        const { result, ctx } = await addWithContext(slot, options, io);
        const after = AFTER[slot];
        return after ? after(result, io, options, ctx) : result;
      },
    ]),
  ),
);

/** The local handler for `slot`, or `null` when the generic path serves it. */
export function railyardAddHandler(slot: string): RailyardAddHandler | null {
  return Object.hasOwn(HANDLERS, slot) ? (HANDLERS[slot] ?? null) : null;
}
