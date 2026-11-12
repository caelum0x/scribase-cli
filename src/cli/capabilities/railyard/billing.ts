/**
 * `npx scribase add billing` (Wave P PY2.3): opens the one-time connect page
 * in the browser, where the customer connects their own payment account (no
 * key is typed here), and waits for the connection. Buyers then pay the
 * customer's account directly; each purchase becomes a row in
 * billing.entitlements of this environment. The proof is the first test
 * purchase, made from the Billing tab.
 */
import type { AddIo, AddOptions, AddResult } from '../../add.js';
import { InitError } from '../../init.js';
import type { SlotAnswer, SlotContext } from './index.js';

const POLL_MS = 3_000;

type ReadSlot = (io: AddIo, ctx: SlotContext) => Promise<SlotAnswer>;

function toSeconds(at: string | number): number {
  return typeof at === 'number' ? at : Math.floor(Date.parse(at) / 1000);
}

export async function billingConnect(result: AddResult, io: AddIo, options: AddOptions, ctx: SlotContext, readSlot: ReadSlot): Promise<AddResult> {
  if (result.status !== 'live') return result;
  if (ctx.answer.state === 'live' && ctx.answer.proof) return result;
  if (ctx.answer.state === 'no_proof_yet') {
    return { ...result, next: 'Connected. Add a product and make one test purchase in Environment > Add-ons > Billing.' };
  }
  const link = ctx.answer.connect_url;
  if (!link || !/^https?:\/\//.test(link)) throw new InitError('invalid_response', 'the control plane did not return a connect link');
  io.log(`Connect your payment account in the browser (nothing to type here): ${link}`);
  if (options.browser) io.openBrowser(link);
  if (!options.wait) {
    return { ...result, status: 'needs_connect', live: false, connect_url: link, next: 'connect your account on the page, then run `npx scribase add billing` again' };
  }
  io.log('Waiting for the connection...');
  const deadline = io.now() + options.waitSeconds * 1_000;
  for (;;) {
    await io.sleep(POLL_MS);
    const state = await readSlot(io, ctx);
    if (state.state === 'live' && state.proof) {
      return { ...result, live: true, proof: { kind: state.proof.kind, id: state.proof.id, at: toSeconds(state.proof.at) }, sent: true, next: null };
    }
    if (state.state === 'no_proof_yet') {
      return { ...result, next: 'Connected. Add a product and make one test purchase in Environment > Add-ons > Billing.' };
    }
    if (io.now() >= deadline) {
      throw new InitError('connect_timeout', `no account was connected within ${options.waitSeconds} s`, 'open the link again from `npx scribase add billing`');
    }
  }
}
