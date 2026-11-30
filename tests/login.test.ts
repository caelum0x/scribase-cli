/**
 * Tests for `npx scribase login` (RFC 8628 device login) and for `init`
 * signing in through it: a scripted control plane, a fake clock, an
 * in-memory pending store. No network, no keychain.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  GRANT_TYPE,
  LoginError,
  parseLoginArgs,
  parsePending,
  publicResult,
  renderPending,
  runLogin,
} from '../src/cli/login.js';
import type { LoginIo, Pending } from '../src/cli/login.js';
import { macStoreCommand, parseCredentialsFile } from '../src/cli/credentials.js';
import { InitError, parseInitArgs, runInit } from '../src/cli/init.js';
import type { InitIo } from '../src/cli/init.js';

const API = 'https://api.example.test';
const TOKEN = 'scb_agt_1p-rw-sqlw-mig-x2609260412_0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const DEVICE = {
  device_code: 'scb_dc_secret',
  user_code: 'SCRB-7F3K-Q2MX',
  verification_uri: 'https://console.example.test/device',
  verification_uri_complete: 'https://console.example.test/device?code=SCRB-7F3K-Q2MX',
  expires_in: 600,
  interval: 5,
};

const GRANTED = {
  access_token: TOKEN,
  token_type: 'Bearer',
  expires_in: 28800,
  scope: 'project:web:write sql:write migrations:write',
  organization_id: 'acme',
  project_id: 'web',
  token_id: 'pat-1',
};

interface Posted {
  path: string;
  contentType: string | null;
  fields: Record<string, string>;
}

function harness(tokenAnswers: { status: number; body: unknown }[], deviceAnswer: { status: number; body: unknown } = { status: 200, body: DEVICE }) {
  let clock = 1_790_000_000_000;
  const posted: Posted[] = [];
  const sleeps: number[] = [];
  const emitted: unknown[] = [];
  const logs: string[] = [];
  const opened: string[] = [];
  const stored: [string, string][] = [];
  let pendingText: string | null = null;
  let polls = 0;
  const io: LoginIo = {
    env: {},
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      const target = new URL(String(url));
      const headers = new Headers(init?.headers);
      const fields = Object.fromEntries(new URLSearchParams(String(init?.body ?? '')));
      posted.push({ path: target.pathname, contentType: headers.get('content-type'), fields });
      if (target.pathname === '/v1/oauth/device/code') {
        return new Response(JSON.stringify(deviceAnswer.body), { status: deviceAnswer.status });
      }
      const answer = tokenAnswers[polls] ?? { status: 400, body: { error: 'authorization_pending' } };
      polls += 1;
      return new Response(JSON.stringify(answer.body), { status: answer.status });
    }) as typeof fetch,
    sleep: async (ms) => {
      sleeps.push(ms / 1000);
      clock += ms;
    },
    now: () => clock,
    log: (line) => logs.push(line),
    emit: (value) => emitted.push(value),
    openBrowser: (url) => opened.push(url),
    interactive: true,
    store: (apiUrl, token) => {
      stored.push([apiUrl, token]);
      return 'the test keychain';
    },
    pending: {
      read: () => pendingText,
      write: (text) => {
        pendingText = text;
      },
      clear: () => {
        pendingText = null;
      },
    },
  };
  return {
    io,
    posted,
    sleeps,
    emitted,
    logs,
    opened,
    stored,
    pending: () => pendingText,
    setPending: (text: string | null) => {
      pendingText = text;
    },
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe('login arguments', () => {
  it('parses flags, repeats scopes, and refuses pasted tokens', () => {
    const options = parseLoginArgs(['--json', '--no-wait', '--scope', 'project:read,sql:read', '--scope=org:read', '--name', 'Claude Code', '--no-browser']);
    assert.equal(options.json, true);
    assert.equal(options.noWait, true);
    assert.equal(options.browser, false);
    assert.deepEqual(options.scopes, ['project:read', 'sql:read', 'org:read']);
    assert.equal(options.name, 'Claude Code');
    assert.throws(() => parseLoginArgs(['--token', 'scb_pat_x']), LoginError);
    assert.throws(() => parseLoginArgs(['--bogus']), LoginError);
    assert.throws(() => parseLoginArgs(['--api-url']), LoginError);
  });

  it('keeps the pending request in the Rust CLI format', () => {
    const pending: Pending = {
      api_url: API,
      device_code: 'scb_dc_x',
      user_code: 'SCRB-7F3K-Q2MX',
      verification_uri: DEVICE.verification_uri,
      verification_uri_complete: DEVICE.verification_uri_complete,
      expires_at: 1_790_000_600,
      interval: 5,
    };
    const text = renderPending(pending);
    assert.match(text, /^api_url=https:\/\/api\.example\.test\ndevice_code=scb_dc_x\n/);
    assert.deepEqual(parsePending(text), pending);
    assert.equal(parsePending('api_url=x\n'), null);
  });
});

describe('device login', () => {
  it('prints the prompt, polls through pending and slow_down, stores the token and never prints it', async () => {
    const h = harness([
      { status: 400, body: { error: 'authorization_pending' } },
      { status: 400, body: { error: 'slow_down', interval: 10 } },
      { status: 200, body: GRANTED },
    ]);
    const result = await runLogin(parseLoginArgs(['--json', '--api-url', API, '--name', 'Claude Code']), h.io);
    assert.equal(result.status, 'approved');
    assert.equal(result.organization_id, 'acme');
    assert.equal(result.project_id, 'web');
    assert.deepEqual(result.scopes, ['project:web:write', 'sql:write', 'migrations:write']);
    assert.equal(result.stored_in, 'the test keychain');
    assert.deepEqual(h.stored, [[API, TOKEN]]);
    assert.deepEqual(h.sleeps, [5, 5, 10], 'slow_down raises the interval');
    assert.equal(h.pending(), null, 'finished logins are forgotten');

    const [device, ...polls] = h.posted;
    assert.equal(device?.path, '/v1/oauth/device/code');
    assert.equal(device?.contentType, 'application/x-www-form-urlencoded');
    assert.equal(device?.fields.client_name, 'Claude Code');
    assert.equal(device?.fields.scope, 'project:write sql:write migrations:write functions:deploy branches:write');
    for (const poll of polls) {
      assert.equal(poll.path, '/v1/oauth/token');
      assert.deepEqual(poll.fields, { grant_type: GRANT_TYPE, device_code: 'scb_dc_secret' });
    }

    assert.deepEqual(h.emitted[0], {
      event: 'device_authorization',
      verification_uri: DEVICE.verification_uri,
      verification_uri_complete: DEVICE.verification_uri_complete,
      user_code: 'SCRB-7F3K-Q2MX',
      expires_in: 600,
      message: `Ask the person to open ${DEVICE.verification_uri_complete} and approve code SCRB-7F3K-Q2MX. Never ask them for a key.`,
    });
    assert.equal(h.opened.length, 0, 'no browser in --json mode');
    const printed = JSON.stringify([h.emitted, h.logs, publicResult(result)]);
    assert.ok(!printed.includes(TOKEN), 'the token is never printed');
    assert.ok(!printed.includes('scb_dc_secret'), 'the device code is never printed');
  });

  it('opens the browser for a person at a terminal', async () => {
    const h = harness([{ status: 200, body: GRANTED }]);
    await runLogin(parseLoginArgs(['--api-url', API]), h.io);
    assert.deepEqual(h.opened, [DEVICE.verification_uri_complete]);
    assert.ok(h.logs.some((line) => line.includes('SCRB-7F3K-Q2MX')));
  });

  it('--no-wait returns the link, and the next run resumes the same request', async () => {
    const h = harness([{ status: 200, body: GRANTED }]);
    const first = await runLogin(parseLoginArgs(['--json', '--no-wait', '--api-url', API]), h.io);
    assert.equal(first.status, 'pending');
    assert.equal(first.user_code, 'SCRB-7F3K-Q2MX');
    assert.ok(h.pending(), 'the pending request is remembered');
    h.advance(60_000);
    const second = await runLogin(parseLoginArgs(['--json', '--api-url', API]), h.io);
    assert.equal(second.status, 'approved');
    assert.equal(h.posted.filter((call) => call.path === '/v1/oauth/device/code').length, 1, 'no second code');
    assert.equal((h.emitted[1] as { expires_in: number }).expires_in, 540);
  });

  it('a --no-wait rerun finishes once approved, and stays pending until then', async () => {
    const h = harness([{ status: 400, body: { error: 'authorization_pending' } }, { status: 200, body: GRANTED }]);
    const first = await runLogin(parseLoginArgs(['--json', '--no-wait', '--api-url', API]), h.io);
    assert.equal(first.status, 'pending');
    const second = await runLogin(parseLoginArgs(['--json', '--no-wait', '--api-url', API]), h.io);
    assert.equal(second.status, 'pending', 'not approved yet');
    assert.ok(h.pending(), 'still remembered');
    const third = await runLogin(parseLoginArgs(['--json', '--no-wait', '--api-url', API]), h.io);
    assert.equal(third.status, 'approved');
    assert.deepEqual(h.stored, [[API, TOKEN]]);
    assert.equal(h.pending(), null);
    assert.equal(h.posted.filter((call) => call.path === '/v1/oauth/device/code').length, 1, 'one code for all three runs');
    assert.deepEqual(h.sleeps, [], 'never sleeps with --no-wait');
  });

  it('starts over when the remembered request expired or is for another API', async () => {
    const h = harness([{ status: 200, body: GRANTED }]);
    h.setPending(
      renderPending({
        api_url: 'https://other.test',
        device_code: 'x',
        user_code: 'y',
        verification_uri: 'z',
        verification_uri_complete: 'w',
        expires_at: 9_999_999_999,
        interval: 5,
      }),
    );
    await runLogin(parseLoginArgs(['--api-url', API]), h.io);
    assert.equal(h.posted[0]?.path, '/v1/oauth/device/code');
  });

  for (const [code, pattern] of [
    ['access_denied', /denied/],
    ['expired_token', /expired/],
    ['invalid_grant', /already used/],
  ] as const) {
    it(`stops on ${code}`, async () => {
      const h = harness([{ status: 400, body: { error: code } }, { status: 200, body: GRANTED }]);
      await assert.rejects(runLogin(parseLoginArgs(['--api-url', API]), h.io), (error: unknown) => {
        assert.ok(error instanceof LoginError);
        assert.equal(error.code, code);
        assert.match(error.message, pattern);
        return true;
      });
      assert.equal(h.stored.length, 0);
      assert.equal(h.pending(), null);
    });
  }

  it('gives up locally when the code runs out', async () => {
    const h = harness([], { status: 200, body: { ...DEVICE, expires_in: 12 } });
    await assert.rejects(runLogin(parseLoginArgs(['--api-url', API]), h.io), (error: unknown) => {
      assert.ok(error instanceof LoginError);
      assert.equal(error.code, 'expired_token');
      return true;
    });
    assert.equal(h.posted.filter((call) => call.path === '/v1/oauth/token').length, 3);
  });

  it('reports a refused device-code request and insecure URLs', async () => {
    const h = harness([], { status: 429, body: { error: 'slow_down', error_description: 'too many login requests' } });
    await assert.rejects(runLogin(parseLoginArgs(['--api-url', API]), h.io), /too many login requests/);
    await assert.rejects(runLogin(parseLoginArgs(['--api-url', 'http://api.example.test']), harness([]).io), /https/);
  });
});

describe('credentials', () => {
  it('reads the shared credentials file and keeps secrets off the command line', () => {
    assert.deepEqual(parseCredentialsFile('api_url=https://a\ntoken_store=keychain\n'), { apiUrl: 'https://a', tokenStore: 'keychain' });
    assert.deepEqual(parseCredentialsFile('api_url=https://a\naccess_token=scb_agt_x\n'), { apiUrl: 'https://a', token: 'scb_agt_x' });
    const command = macStoreCommand('https://a', 'scb_agt_x');
    assert.match(command, /^add-generic-password -U -s scribase .* -a "https:\/\/a" -w "scb_agt_x"\n$/);
  });
});

/* ------------------------------ init + login ------------------------------ */

const KEYS = { api_url: 'https://acme-shop-production.scribase.app', anon_key: 'eyJanon', service_role_key: null };

function initIo(login: InitIo['login']) {
  const files: Record<string, string> = { '/work/shop/package.json': JSON.stringify({ dependencies: { '@supabase/supabase-js': '2' } }) };
  const calls: { method: string; path: string; auth: string | null }[] = [];
  const io: InitIo = {
    cwd: '/work/shop',
    env: {},
    fetch: (async (url: string | URL | Request, init?: RequestInit) => {
      const target = new URL(String(url));
      const auth = new Headers(init?.headers).get('authorization');
      calls.push({ method: init?.method ?? 'GET', path: target.pathname, auth });
      if (target.pathname.endsWith('/projects/shop') && init?.method === 'PUT') return new Response('{}', { status: 201 });
      if (target.pathname === '/v1/environments') return new Response('{}', { status: 202 });
      if (target.pathname.endsWith('/environments/production')) return new Response('{"phase":"ready"}', { status: 200 });
      if (target.pathname.endsWith('/api-keys')) return new Response(JSON.stringify(KEYS), { status: 200 });
      return new Response('{}', { status: 404 });
    }) as typeof fetch,
    readFile: (path) => files[path] ?? null,
    writeFile: (path, contents) => {
      files[path] = contents;
    },
    exists: (path) => path in files,
    run: () => ({ ok: true, output: '' }),
    sleep: async () => {},
    log: () => {},
    credentials: () => ({}),
    ...(login ? { login } : {}),
  };
  return { io, calls, files };
}

describe('init when not signed in', () => {
  it('with --account, asks for a browser approval for this app’s project, then provisions with that token', async () => {
    const requests: unknown[] = [];
    const { io, calls } = initIo(async (apiUrl, request) => {
      requests.push({ apiUrl, ...request });
      return { status: 'approved', token: TOKEN, organizationId: 'acme' };
    });
    const result = await runInit(parseInitArgs(['--account', '--yes', '--json', '--api-url', API]), io);
    assert.deepEqual(requests, [{ apiUrl: API, project: 'shop', json: true, noWait: false }]);
    assert.equal(result.organization_id, 'acme');
    assert.equal(result.project_id, 'shop');
    assert.equal(result.temporary, false);
    assert.ok(calls.length > 0 && calls.filter((call) => !call.path.includes("/rest/v1/")).every((call) => call.auth === `Bearer ${TOKEN}`));
    assert.ok(!calls.some((call) => call.path === '/v1/organizations'), 'the approved organization is used');
    assert.ok(!calls.some((call) => call.path.startsWith('/v1/temporary-projects')), 'no temporary project');
  });

  it('with --no-wait, returns the link as a coded error the agent can show', async () => {
    const { io } = initIo(async () => ({
      status: 'pending',
      userCode: 'SCRB-7F3K-Q2MX',
      verificationUriComplete: DEVICE.verification_uri_complete,
    }));
    await assert.rejects(runInit(parseInitArgs(['--account', '--yes', '--json', '--no-wait', '--api-url', API]), io), (error: unknown) => {
      assert.ok(error instanceof InitError);
      assert.equal(error.code, 'authorization_pending');
      assert.equal(error.details?.user_code, 'SCRB-7F3K-Q2MX');
      assert.match(error.next ?? '', /approve code SCRB-7F3K-Q2MX/);
      return true;
    });
  });

  it('never signs in for --temp', async () => {
    let asked = false;
    const { io } = initIo(async () => {
      asked = true;
      return { status: 'approved', token: TOKEN };
    });
    await assert.rejects(runInit(parseInitArgs(['--temp', '--yes', '--api-url', API]), io));
    assert.equal(asked, false);
  });
});
