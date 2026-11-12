/**
 * `npx scribase add flags` (Wave P PY2.1): the control plane creates this
 * project environment's flags on first use and answers with its public
 * values for the env file (the flags key ships in the app, like an anon key).
 * Then, results first: this machine reads the flags once the way the app's
 * SDK does, and the command waits until that first read shows as the slot's
 * proof. Flip flags in Environment > Add-ons > Flags; the app sees a flip on
 * its next read, with no new build.
 */
import type { AddIo, AddOptions, AddResult } from '../../add.js';
import { InitError } from '../../init.js';
import type { SlotAnswer, SlotContext } from './index.js';

export const WAIT_MS = 60_000;
const POLL_MS = 3_000;

type ReadSlot = (io: AddIo, ctx: SlotContext) => Promise<SlotAnswer>;

function toSeconds(at: string | number): number {
  return typeof at === 'number' ? at : Math.floor(Date.parse(at) / 1000);
}

/** How the app reads its flags (plain fetch; the SDK polls the same URL). */
export function readSnippet(envName: string): string {
  return `const { flags } = await (await fetch(\`\${process.env.FLAGS_URL}?key=\${process.env.${envName}}\`)).json();`;
}

export async function flagsFirstRead(result: AddResult, io: AddIo, options: AddOptions, ctx: SlotContext, readSlot: ReadSlot): Promise<AddResult> {
  if (result.status !== 'live') return result;
  if (ctx.answer.state === 'live' && ctx.answer.proof) return result;
  const env = ctx.answer.env ?? {};
  const key = env.NEXT_PUBLIC_FLAGS_KEY ?? env.EXPO_PUBLIC_FLAGS_KEY ?? env.VITE_FLAGS_KEY;
  const url = env.FLAGS_URL;
  if (!key || !/^ry_flags_/.test(key) || !url || !/^https?:\/\//.test(url)) {
    throw new InitError('invalid_response', 'the control plane did not return the flags key');
  }
  io.log(`Read flags in your app: ${readSnippet('NEXT_PUBLIC_FLAGS_KEY')}`);
  let read: Response;
  try {
    read = await io.fetch(`${url.replace(/\/+$/, '')}?key=${encodeURIComponent(key)}`, { method: 'GET', headers: { accept: 'application/json', 'user-agent': 'Scribase CLI (flags check)' } });
  } catch (error) {
    throw new InitError('network_error', `could not read the flags: ${(error as Error).message}`);
  }
  if (read.status !== 200) throw new InitError('proof_refused', `the flags read answered HTTP ${read.status}`);
  io.log('Read the flags once, the way the app does; waiting for it to show...');
  const deadline = io.now() + (options.wait ? WAIT_MS : 0);
  for (;;) {
    const state = await readSlot(io, ctx);
    if (state.state === 'live' && state.proof) {
      return { ...result, live: true, proof: { kind: state.proof.kind, id: state.proof.id, at: toSeconds(state.proof.at) }, sent: true, next: null };
    }
    if (io.now() >= deadline) {
      return { ...result, next: 'The first read is recorded; it shows in the Flags tab shortly.' };
    }
    await io.sleep(POLL_MS);
  }
}
