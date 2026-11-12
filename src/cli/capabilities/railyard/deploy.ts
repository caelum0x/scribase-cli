/**
 * `npx scribase add deploy` (Wave P PY1.2): links this machine to the
 * organization's deploy account with a one-time claim (never printed), then
 * deploys the folder to the person's own Cloudflare account and answers with
 * the live URL as the proof. The project's URL and anon key come from the env
 * file `scribase init` wrote; nothing is pasted.
 *
 * The deploy runs the pinned deploy CLI (see `DEPLOY_CLI`); its lines are
 * passed through, and the URL line becomes the proof.
 */
import { spawn } from 'node:child_process';

import type { AddIo, AddOptions, AddResult } from '../../add.js';
import { InitError } from '../../init.js';

export const DEPLOY_CLI = ['npx', '--yes', 'railyard@0.1.0', 'deploy'] as const;

/** Runs the deploy in `cwd`; resolves with its exit code and every line it printed. */
export type RunDeploy = (io: AddIo) => Promise<{ code: number; lines: string[] }>;

const defaultRun: RunDeploy = (io) =>
  new Promise((resolve) => {
    const [command, ...args] = io.env.SCRIBASE_RAILYARD_CLI ? [io.env.SCRIBASE_RAILYARD_CLI, 'deploy'] : DEPLOY_CLI;
    const child = spawn(command as string, args, { cwd: io.cwd, env: io.env as NodeJS.ProcessEnv, stdio: ['inherit', 'pipe', 'pipe'] });
    const lines: string[] = [];
    const take = (chunk: Buffer): void => {
      for (const line of String(chunk).split(/\r?\n/)) if (line.trim()) lines.push(line);
    };
    child.stdout.on('data', take);
    child.stderr.on('data', take);
    child.on('error', () => resolve({ code: 127, lines }));
    child.on('close', (code) => resolve({ code: code ?? 1, lines }));
  });

let run: RunDeploy = defaultRun;

/** Test seam: replaces the deploy runner; returns the previous one. */
export function setRunDeploy(next: RunDeploy): RunDeploy {
  const previous = run;
  run = next;
  return previous;
}

/** The live URL a deploy printed (`Live: https://<name>.<account>.workers.dev`). */
export function liveUrl(lines: readonly string[]): string | null {
  for (const line of lines) {
    const match = /^Live: (https:\/\/[a-z0-9.-]+\.workers\.dev)\b/i.exec(line.trim());
    if (match?.[1]) return match[1];
  }
  return null;
}

/** Lines worth showing: the deploy's own progress, minus anything naming the vendor tool. */
export function shownLines(lines: readonly string[]): string[] {
  return lines.filter((line) => !/railyard/i.test(line));
}

/** Link (done by the slot answer's claim), then deploy and prove with the live URL. */
export async function deployAfterLink(linked: AddResult, io: AddIo, options: AddOptions): Promise<AddResult> {
  void options;
  if (linked.status !== 'live') return linked;
  const { code, lines } = await run(io);
  for (const line of shownLines(lines)) io.log(line);
  const url = liveUrl(lines);
  if (code !== 0 || !url) {
    throw new InitError('deploy_failed', 'the deploy did not finish; the lines above say why', 'fix it, then run the same command again');
  }
  return {
    ...linked,
    live: true,
    proof: { kind: 'deploy', id: url, at: Math.floor(io.now() / 1000) },
    sent: true,
    next: null,
  };
}
