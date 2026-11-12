/**
 * `npx scribase add uptime` (Wave P PY2.2): adds a check for the app's
 * address (SCRIBASE_UPTIME_URL, else the site URL in the env file, else the
 * project's latest live deploy), then waits for the first result, which is
 * the slot's proof, and prints the public status page. Two failures in a row
 * email the person who added it.
 */
import type { AddIo, AddOptions, AddResult } from '../../add.js';
import { readEnvValue } from '../../envfile.js';
import type { SlotAnswer, SlotContext } from './index.js';

export const WAIT_MS = 180_000;
const POLL_MS = 10_000;
/** Where the app's address is looked up, in order. */
export const URL_NAMES = ['SCRIBASE_UPTIME_URL', 'NEXT_PUBLIC_SITE_URL', 'SITE_URL', 'APP_URL', 'PUBLIC_URL'] as const;
const ENV_FILES = ['.env.local', '.env'] as const;

type ReadSlot = (io: AddIo, ctx: SlotContext) => Promise<SlotAnswer>;

function toSeconds(at: string | number): number {
  return typeof at === 'number' ? at : Math.floor(Date.parse(at) / 1000);
}

/** The body of the add request: the app's https address when one is known. */
export function uptimeBody(io: AddIo): Record<string, string> {
  for (const name of URL_NAMES) {
    const fromEnv = io.env[name]?.trim();
    if (fromEnv?.startsWith('https://')) return { url: fromEnv };
    for (const file of ENV_FILES) {
      const contents = io.readFile(`${io.cwd.replace(/\/+$/, '')}/${file}`);
      const value = contents ? readEnvValue(contents, name)?.trim() : undefined;
      if (value?.startsWith('https://')) return { url: value };
    }
  }
  return {};
}

export async function uptimeFirstResult(result: AddResult, io: AddIo, options: AddOptions, ctx: SlotContext, readSlot: ReadSlot): Promise<AddResult> {
  if (result.status !== 'live') return result;
  if (ctx.answer.next) io.log(ctx.answer.next);
  if (ctx.answer.state === 'live' && ctx.answer.proof) return result;
  if (!options.wait) return result;
  io.log('Waiting for the first result...');
  const deadline = io.now() + WAIT_MS;
  for (;;) {
    await io.sleep(POLL_MS);
    const state = await readSlot(io, ctx);
    if (state.state === 'live' && state.proof) {
      return { ...result, live: true, proof: { kind: state.proof.kind, id: state.proof.id, at: toSeconds(state.proof.at) }, sent: true, next: state.next };
    }
    if (io.now() >= deadline) {
      return { ...result, next: 'The check is added; its first result shows in the Uptime tab shortly.' };
    }
  }
}
