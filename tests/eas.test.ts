/**
 * Tests for the zero-config EAS push in `npx scribase init`: project-id
 * detection, the `eas env:set` spawn (one call per variable, each covering
 * all three environments), outcomes that never fail init, Expo-only
 * gating, and no secret in output (there is none to leak — only the
 * client-safe URL/anon key are ever written).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { parseInitArgs, runInit } from '../src/cli/init.js';
import type { InitIo } from '../src/cli/init.js';
import { easEnvVars, easLine, resolveEasProjectId, syncEas } from '../src/cli/eas.js';
import type { EasIo } from '../src/cli/eas.js';
import type { SpawnOutcome } from '../src/cli/vercel.js';

const ROOT = '/work/app';
const APP_JSON = JSON.stringify({ expo: { name: 'shop', extra: { eas: { projectId: 'eas-proj-abc123' } } } });
const INPUT = { apiUrl: 'https://shop-production.scribase.app/', anonKey: 'eyJanon' };

interface SpawnCall {
  command: string;
  args: string[];
}

function easIo(options: { files?: Record<string, string>; env?: Record<string, string>; spawn?: (call: SpawnCall) => SpawnOutcome }) {
  const spawns: SpawnCall[] = [];
  const files = options.files ?? {};
  const io: EasIo = {
    cwd: ROOT,
    env: options.env ?? {},
    readFile: (path) => files[path] ?? null,
    spawn: async (command, args) => {
      const call: SpawnCall = { command, args };
      spawns.push(call);
      return options.spawn?.(call) ?? { code: 1, stdout: '', stderr: 'not signed in' };
    },
  };
  return { io, spawns };
}

describe('EAS project detection', () => {
  it('reads app.json, prefers EAS_PROJECT_ID, and is null when unlinked', () => {
    const readFile = (path: string) => (path === `${ROOT}/app.json` ? APP_JSON : null);
    assert.equal(resolveEasProjectId({ cwd: ROOT, env: {}, readFile }), 'eas-proj-abc123');
    assert.equal(resolveEasProjectId({ cwd: ROOT, env: { EAS_PROJECT_ID: 'eas-proj-env' }, readFile }), 'eas-proj-env');
    assert.equal(resolveEasProjectId({ cwd: ROOT, env: {}, readFile: () => null }), null);
    assert.throws(() => resolveEasProjectId({ cwd: ROOT, env: {}, readFile: () => '{not json' }), /app\.json/);
    assert.throws(() => resolveEasProjectId({ cwd: ROOT, env: { EAS_PROJECT_ID: '../x' }, readFile }), /EAS_PROJECT_ID/);
    assert.equal(resolveEasProjectId({ cwd: ROOT, env: {}, readFile: () => JSON.stringify({ expo: { name: 'shop' } }) }), null);
  });
});

describe('EAS variables', () => {
  it('writes only client-safe Expo-public names, Supabase- and Scribase-named', () => {
    const vars = easEnvVars(INPUT);
    assert.deepEqual(
      vars.map((v) => v.key),
      ['EXPO_PUBLIC_SUPABASE_URL', 'EXPO_PUBLIC_SUPABASE_ANON_KEY', 'EXPO_PUBLIC_SCRIBASE_URL', 'EXPO_PUBLIC_SCRIBASE_ANON_KEY'],
    );
    assert.equal(vars[0]?.value, 'https://shop-production.scribase.app');
    assert.ok(vars.every((v) => !v.key.includes('SERVICE_ROLE')), 'never a secret-shaped name');
  });
});

describe('syncEas', () => {
  it('sets each of the 4 variables across all 3 environments in one spawn per variable', async () => {
    const { io, spawns } = easIo({
      files: { [`${ROOT}/app.json`]: APP_JSON },
      spawn: (call) => ({ code: 0, stdout: call.args[0] === 'whoami' ? 'robot' : '{"ok":true}', stderr: '' }),
    });
    const result = await syncEas(io, INPUT);
    assert.equal(result.status, 'updated');
    assert.deepEqual(result.targets, ['development', 'preview', 'production']);
    assert.equal(result.project_id, 'eas-proj-abc123');
    assert.deepEqual(result.keys, ['EXPO_PUBLIC_SUPABASE_URL', 'EXPO_PUBLIC_SUPABASE_ANON_KEY', 'EXPO_PUBLIC_SCRIBASE_URL', 'EXPO_PUBLIC_SCRIBASE_ANON_KEY']);
    assert.equal(spawns.length, 5, 'whoami + 4 env:set calls');
    assert.deepEqual(spawns[0]?.args, ['whoami', '--non-interactive']);
    const setCall = spawns[1];
    assert.equal(setCall?.args[0], 'env:set');
    assert.deepEqual(setCall?.args.slice(1, 5), ['--name', 'EXPO_PUBLIC_SUPABASE_URL', '--value', 'https://shop-production.scribase.app']);
    assert.deepEqual(setCall?.args.slice(-6), ['--environment', 'development', '--environment', 'preview', '--environment', 'production']);
    assert.equal(easLine(result), 'EAS env updated for development, preview, production');
  });

  it('skips when not linked or without credentials, and reports eas errors without throwing', async () => {
    const unlinked = await syncEas(easIo({ spawn: () => ({ code: 0, stdout: '', stderr: '' }) }).io, INPUT);
    assert.deepEqual(unlinked, { status: 'not_linked', targets: [] });
    assert.equal(easLine(unlinked), 'Not linked to EAS — skipped');

    const noCreds = await syncEas(
      easIo({ files: { [`${ROOT}/app.json`]: APP_JSON }, spawn: () => ({ code: 1, stdout: '', stderr: 'not logged in' }) }).io,
      INPUT,
    );
    assert.equal(noCreds.status, 'no_credentials');
    assert.equal(noCreds.project_id, 'eas-proj-abc123');
    assert.match(easLine(noCreds), /No EAS credentials/);

    const failed = await syncEas(
      easIo({
        files: { [`${ROOT}/app.json`]: APP_JSON },
        spawn: (call) => (call.args[0] === 'whoami' ? { code: 0, stdout: 'me', stderr: '' } : { code: 1, stdout: '', stderr: 'forbidden' }),
      }).io,
      INPUT,
    );
    assert.equal(failed.status, 'failed');
    assert.match(failed.error ?? '', /forbidden/);
    assert.deepEqual(failed.targets, []);

    const broken = await syncEas(easIo({ files: { [`${ROOT}/app.json`]: 'not json' } }).io, INPUT);
    assert.equal(broken.status, 'failed');

    const badEnv = await syncEas(easIo({ env: { EAS_PROJECT_ID: '../x' } }).io, INPUT);
    assert.equal(badEnv.status, 'failed');
  });
});

describe('init pushes to a linked EAS project, Expo only', () => {
  const KEYS = { api_url: 'https://shop-production.scribase.app', anon_key: 'eyJanon', service_role_key: null };

  function initIo(files: Record<string, string>, env: Record<string, string>, easExit = 0) {
    const easCalls: string[][] = [];
    const io: InitIo = {
      cwd: ROOT,
      env,
      fetch: (async (url: string | URL | Request) => {
        const target = new URL(String(url));
        const path = target.pathname;
        if (path === '/v1/organizations') return Response.json({ items: [{ organization_id: 'acme' }] });
        if (path.endsWith('/environments/production')) return Response.json({ phase: 'ready' });
        if (path.endsWith('/api-keys')) return Response.json(KEYS);
        return Response.json({}, { status: path === '/v1/environments' ? 202 : 200 });
      }) as typeof fetch,
      readFile: (path) => files[path] ?? null,
      writeFile: (path, contents) => {
        files[path] = contents;
      },
      exists: (path) => path in files,
      run: () => ({ ok: true, output: '' }),
      spawn: async (command, args) => {
        easCalls.push(args);
        return { code: easExit, stdout: args[0] === 'whoami' ? 'me' : '{}', stderr: easExit === 0 ? '' : 'nope' };
      },
      sleep: async () => {},
      log: () => {},
      credentials: () => ({}),
    };
    return { io, easCalls };
  }

  const EXPO_PKG = JSON.stringify({ dependencies: { expo: '52', 'react-native': '0.76', '@supabase/supabase-js': '2' } });
  const NEXT_PKG = JSON.stringify({ dependencies: { next: '15', '@supabase/supabase-js': '2' } });

  it('after writing .env, updates EAS and reports {status, targets}', async () => {
    const files = { [`${ROOT}/package.json`]: EXPO_PKG, [`${ROOT}/app.json`]: APP_JSON };
    const { io, easCalls } = initIo(files, { SCRIBASE_ACCESS_TOKEN: 'scb_pat' });
    const result = await runInit(parseInitArgs(['--yes', '--json', '--name', 'shop']), io);
    assert.equal(result.eas.status, 'updated');
    assert.deepEqual(result.eas.targets, ['development', 'preview', 'production']);
    assert.equal(result.eas.project_id, 'eas-proj-abc123');
    assert.equal(easCalls.filter((args) => args[0] === 'env:set').length, 4);
    assert.ok(files[`${ROOT}/.env`], 'env file written');
  });

  it('never fails init when eas refuses, and --no-eas skips it', async () => {
    const files = { [`${ROOT}/package.json`]: EXPO_PKG, [`${ROOT}/app.json`]: APP_JSON };
    const refused = initIo({ ...files }, { SCRIBASE_ACCESS_TOKEN: 'scb_pat' }, 1);
    const result = await runInit(parseInitArgs(['--yes', '--name', 'shop']), refused.io);
    assert.equal(result.ok, true);
    assert.equal(result.eas.status, 'no_credentials');

    const off = initIo({ ...files }, { SCRIBASE_ACCESS_TOKEN: 'scb_pat' });
    const skipped = await runInit(parseInitArgs(['--yes', '--no-eas', '--name', 'shop']), off.io);
    assert.equal(skipped.eas.status, 'disabled');
    assert.equal(off.easCalls.length, 0);
  });

  it('is disabled (never attempted) for a non-Expo framework', async () => {
    const files = { [`${ROOT}/package.json`]: NEXT_PKG };
    const { io, easCalls } = initIo(files, { SCRIBASE_ACCESS_TOKEN: 'scb_pat' });
    const result = await runInit(parseInitArgs(['--yes', '--name', 'shop']), io);
    assert.equal(result.framework, 'next');
    assert.deepEqual(result.eas, { status: 'disabled', targets: [] });
    assert.equal(easCalls.length, 0);
  });

  it('reports not_linked for an Expo app with no EAS project id', async () => {
    const { io } = initIo({ [`${ROOT}/package.json`]: EXPO_PKG }, { SCRIBASE_ACCESS_TOKEN: 'scb_pat' });
    const result = await runInit(parseInitArgs(['--yes', '--name', 'shop']), io);
    assert.deepEqual(result.eas, { status: 'not_linked', targets: [] });
  });
});
