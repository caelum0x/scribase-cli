/**
 * `npx scribase add ai` (Wave P PY1.4): the project's gateway key goes
 * straight to the environment's secrets (`AI_GATEWAY_KEY`, read by functions
 * at run time); only the public `AI_GATEWAY_URL` reaches the env file. The
 * customer connects their own AI provider on a one-time page opened in the
 * browser (nothing typed here), and this command waits for it. Their provider
 * bills them directly.
 */
import type { AddIo, AddOptions, AddResult } from '../../add.js';
import { InitError } from '../../init.js';
import type { SlotAnswer, SlotContext } from './index.js';

const POLL_MS = 3_000;

type ReadSlot = (io: AddIo, ctx: SlotContext) => Promise<SlotAnswer>;

function toSeconds(at: string | number): number {
  return typeof at === 'number' ? at : Math.floor(Date.parse(at) / 1000);
}

export async function aiConnect(result: AddResult, io: AddIo, options: AddOptions, ctx: SlotContext, readSlot: ReadSlot): Promise<AddResult> {
  if (result.status === 'list') return result;
  if (ctx.answer.state === 'live' && ctx.answer.proof) return result;
  const link = ctx.answer.connect_url;
  if (!link || !/^https?:\/\//.test(link)) throw new InitError('invalid_response', 'the control plane did not return a connect link');
  io.log(`Connect your AI provider in the browser (nothing to type here): ${link}`);
  if (options.browser) io.openBrowser(link);
  if (!options.wait) {
    return { ...result, status: 'needs_connect', live: false, connect_url: link, next: 'connect a provider on the page, then run `npx scribase add ai` again' };
  }
  io.log('Waiting for the connection...');
  const deadline = io.now() + options.waitSeconds * 1_000;
  for (;;) {
    await io.sleep(POLL_MS);
    const state = await readSlot(io, ctx);
    if (state.state === 'live' && state.proof) {
      return { ...result, live: true, proof: { kind: state.proof.kind, id: state.proof.id, at: toSeconds(state.proof.at) }, sent: true, next: null };
    }
    if (io.now() >= deadline) {
      throw new InitError('connect_timeout', `no provider was connected within ${options.waitSeconds} s`, 'open the link again from `npx scribase add ai`');
    }
  }
}
