/**
 * `npx scribase add consent` (Wave P PY2.5, SP-F3): the control plane creates
 * the insert-only consent_records table in this environment's database; this
 * machine copies the consent files into the app (the core, a plain banner,
 * and the Next.js banner when the app uses Next.js). Existing files are never
 * overwritten. The analytics tag then loads only after a yes. The proof is
 * the first consent record from a visitor.
 */
import type { AddIo, AddOptions, AddResult } from '../../add.js';
import { CONSENT_FILES } from './consent-files.js';
import type { SlotContext } from './index.js';

function isNext(io: AddIo): boolean {
  const pkg = io.readFile(`${io.cwd.replace(/\/+$/, '')}/package.json`);
  if (!pkg) return false;
  try {
    const parsed = JSON.parse(pkg) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    return Boolean(parsed.dependencies?.next ?? parsed.devDependencies?.next);
  } catch {
    return false;
  }
}

export async function consentFiles(result: AddResult, io: AddIo, options: AddOptions, ctx: SlotContext): Promise<AddResult> {
  void options;
  void ctx;
  if (result.status !== 'live') return result;
  const next = isNext(io);
  const root = io.cwd.replace(/\/+$/, '');
  const written: string[] = [];
  for (const file of CONSENT_FILES) {
    if (file.next && !next) continue;
    const target = `${root}/${file.path}`;
    if (io.readFile(target) !== null) {
      io.log(`Kept your ${file.path} (already there).`);
      continue;
    }
    io.writeFile(target, file.contents);
    written.push(file.path);
  }
  if (written.length) io.log(`Added ${written.join(', ')}.`);
  io.log(next ? 'Render <ConsentBanner /> in your root layout; analytics loads only after a yes.' : "Call showBanner() from consent/banner.js on your pages; analytics loads only after a yes.");
  return { ...result, next: result.next ?? 'The first consent record from a visitor shows in the Consent tab.' };
}
