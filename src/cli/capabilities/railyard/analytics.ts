/**
 * `npx scribase add analytics` (Wave P PY1.3): the control plane creates this
 * project environment's analytics site and answers with its public values,
 * which go to the env file (the site key ships in the page, like an anon
 * key). Then, results first: this machine sends one proof event to the
 * collector, and the command waits (up to 60 s) until the Analytics tab
 * shows it. The proof is that first event.
 *
 * Wave Q QY1.2: the answer also carries the product analytics host and the
 * project's public key (`*_ANALYTICS_HOST`, `*_ANALYTICS_KEY`). The command
 * then sends the check event to product analytics too, in its capture
 * protocol, so an app that only uses the SDK sees its first product event in
 * the Analytics tab; whichever arrives first is the proof.
 */
import type { AddIo, AddOptions, AddResult } from '../../add.js';
import { InitError } from '../../init.js';
import type { SlotAnswer, SlotContext } from './index.js';

export const PROOF_EVENT = 'scribase_proof';
export const WAIT_MS = 60_000;
const POLL_MS = 3_000;

type ReadSlot = (io: AddIo, ctx: SlotContext) => Promise<SlotAnswer>;

function toSeconds(at: string | number): number {
  return typeof at === 'number' ? at : Math.floor(Date.parse(at) / 1000);
}

/** The page tag to put in the app's HTML head. */
export function pageTag(scriptUrl: string, siteKey: string): string {
  return `<script defer src="${scriptUrl}" data-site="${siteKey}"></script>`;
}

/** The check event in the product analytics capture protocol (QY1.2). */
export function productCheckEvent(key: string, at: number): Record<string, unknown> {
  return {
    api_key: key,
    event: PROOF_EVENT,
    distinct_id: 'scribase-cli',
    timestamp: new Date(at).toISOString(),
    properties: { $lib: 'scribase-cli', $current_url: 'https://scribase.local/scribase/add-analytics', $pathname: '/scribase/add-analytics', $process_person_profile: false },
  };
}

async function post(io: AddIo, url: string, init: RequestInit, what: string): Promise<void> {
  let sent: Response;
  try {
    sent = await io.fetch(url, init);
  } catch (error) {
    throw new InitError('network_error', `could not reach ${what}: ${(error as Error).message}`);
  }
  if (sent.status >= 400) throw new InitError('proof_refused', `${what} refused the check event (HTTP ${sent.status})`);
}

/** Sends one proof event the way the page tag does (and the way the SDK does), then waits for it to show. */
export async function analyticsProof(result: AddResult, io: AddIo, options: AddOptions, ctx: SlotContext, readSlot: ReadSlot): Promise<AddResult> {
  if (result.status !== 'live') return result;
  if (ctx.answer.state === 'live' && ctx.answer.proof) return result;
  const env = ctx.answer.env ?? {};
  const site = env.NEXT_PUBLIC_ANALYTICS_SITE ?? env.VITE_ANALYTICS_SITE ?? env.EXPO_PUBLIC_ANALYTICS_SITE;
  const collector = env.ANALYTICS_COLLECTOR_URL;
  const host = env.NEXT_PUBLIC_ANALYTICS_HOST ?? env.VITE_ANALYTICS_HOST ?? env.EXPO_PUBLIC_ANALYTICS_HOST;
  const key = env.NEXT_PUBLIC_ANALYTICS_KEY ?? env.VITE_ANALYTICS_KEY ?? env.EXPO_PUBLIC_ANALYTICS_KEY ?? site;
  if (!site || (!collector && !host)) {
    throw new InitError('invalid_response', 'the control plane did not return the analytics site');
  }
  if (env.ANALYTICS_SCRIPT_URL) io.log(`Page tag for your app's <head>: ${pageTag(env.ANALYTICS_SCRIPT_URL, site)}`);
  if (host) io.log(`Product analytics: send events to ${host} with the key in ${env.NEXT_PUBLIC_ANALYTICS_KEY ? 'NEXT_PUBLIC_ANALYTICS_KEY' : env.VITE_ANALYTICS_KEY ? 'VITE_ANALYTICS_KEY' : 'EXPO_PUBLIC_ANALYTICS_KEY'}.`);
  const started = Math.floor(io.now() / 1000);
  if (collector) {
    const payload = { type: 'event', payload: { website: site, url: '/scribase/add-analytics', hostname: 'scribase.local', name: PROOF_EVENT, title: 'Analytics check', language: 'en', screen: '0x0' } };
    await post(
      io,
      `${collector.replace(/\/+$/, '')}/api/send`,
      { method: 'POST', headers: { 'content-type': 'text/plain', 'user-agent': 'Scribase CLI (analytics check)' }, body: JSON.stringify(payload) },
      'the collector',
    );
  }
  if (host && key) {
    await post(
      io,
      `${host.replace(/\/+$/, '')}/capture/`,
      { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': 'Scribase CLI (analytics check)' }, body: JSON.stringify(productCheckEvent(key, io.now())) },
      'product analytics',
    );
  }
  io.log('Sent one check event; waiting for it to arrive...');
  const deadline = io.now() + (options.wait ? WAIT_MS : 0);
  for (;;) {
    const state = await readSlot(io, ctx);
    if (state.state === 'live' && state.proof && toSeconds(state.proof.at) >= started - 5) {
      return { ...result, live: true, proof: { kind: state.proof.kind, id: state.proof.id, at: toSeconds(state.proof.at) }, sent: true, next: null };
    }
    if (io.now() >= deadline) {
      return { ...result, next: 'The check event is on its way; it shows in the Analytics tab shortly.' };
    }
    await io.sleep(POLL_MS);
  }
}
