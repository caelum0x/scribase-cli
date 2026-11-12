// PY1.0: `npx scribase add <railyard slot>` dispatch. Run:
//   node --import tsx/esm --test src/cli/capabilities/railyard/railyard.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { RAILYARD_SLOTS, railyardAddHandler, setLinkRailyard, slotPath } from './index.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const project = { organization_id: 'org_a', project_id: 'shop', environment_id: 'prod' };
const CLAIM = 'claim_0123456789abcdefghijklmnop';

function io(answer, status = 200) {
  const files = new Map([['/app/.scribase/project.json', JSON.stringify(project)], ['/app/.env.local', 'NEXT_PUBLIC_SUPABASE_URL=https://x\n']]);
  const logs = [];
  const calls = [];
  return {
    logs,
    calls,
    files,
    io: {
      cwd: '/app',
      env: { SCRIBASE_API_URL: 'https://api.test', SCRIBASE_ACCESS_TOKEN: 'scb_pat_test' },
      fetch: async (url, init) => {
        calls.push({ url, init });
        return new Response(JSON.stringify(answer), { status });
      },
      readFile: (p) => files.get(p) ?? null,
      writeFile: (p, c) => files.set(p, c),
      credentials: () => ({}),
      sleep: async () => {},
      now: () => 0,
      log: (l) => logs.push(l),
      openBrowser: () => {},
    },
  };
}
const opts = { slot: 'deploy', list: false, own: false, resend: false, json: false, wait: true, browser: false, waitSeconds: 1 };

test('every Railyard slot has a handler; errors and unknown slots stay on the generic path', () => {
  for (const slot of RAILYARD_SLOTS) assert.equal(typeof railyardAddHandler(slot), 'function', slot);
  assert.equal(railyardAddHandler('errors'), null);
  assert.equal(railyardAddHandler('email'), null);
  assert.equal(slotPath(project, 'deploy'), '/v1/organizations/org_a/projects/shop/environments/prod/railyard/deploy');
});

test('an arriving slot says so and changes nothing', async () => {
  const t = io({ slot: 'analytics', state: 'arriving', live: false, proof: null, next: 'Analytics is arriving (PY1.3).', env: {} });
  await assert.rejects(railyardAddHandler('analytics')(opts, t.io), (e) => e.code === 'capability_arriving' && /PY1\.3/.test(e.message));
  assert.equal(t.calls[0].url, 'https://api.test/v1/organizations/org_a/projects/shop/environments/prod/railyard/analytics');
  assert.equal(t.calls[0].init.headers.authorization, 'Bearer scb_pat_test');
  assert.equal(t.files.get('/app/.env.local'), 'NEXT_PUBLIC_SUPABASE_URL=https://x\n');
});

test('a live slot returns its proof; a claim goes only to the Railyard CLI stdin and is never logged or written', async () => {
  const piped = [];
  const previous = setLinkRailyard(async (input) => {
    piped.push(input);
    return 0;
  });
  try {
    const t = io({
      slot: 'flags',
      state: 'live',
      live: true,
      proof: { kind: 'flag_flip', id: 'd1', at: '2026-09-29T12:00:00.000Z' },
      next: null,
      env: { PUBLIC_X: '1', RAILYARD_TOKEN_SECRET: 'nope' },
      claim: { claim: CLAIM, console: 'https://railyard.example' },
    });
    const r = await railyardAddHandler('flags')(opts, t.io);
    assert.equal(r.live, true);
    assert.deepEqual(r.proof, { kind: 'flag_flip', id: 'd1', at: 1790683200 });
    assert.deepEqual(r.env_written, ['PUBLIC_X']);
    assert.deepEqual(r.env_refused, ['RAILYARD_TOKEN_SECRET']);
    assert.deepEqual(JSON.parse(piped[0]), { claim: CLAIM, console: 'https://railyard.example' });
    const everything = [...t.logs, ...t.files.values(), JSON.stringify(r)].join('\n');
    assert.ok(!everything.includes(CLAIM), 'the claim is never printed, logged or written');
  } finally {
    setLinkRailyard(previous);
  }
});

test('a missing add-on is a plain 402 with the next step', async () => {
  const t = io({ code: 'addon_required', detail: 'Deploy comes with the Portfolio add-on, which is off for this organization.' }, 402);
  await assert.rejects(railyardAddHandler('deploy')(opts, t.io), (e) => e.code === 'addon_required' && /Billing, Add-ons/.test(e.next));
});

test('no file in this folder prints to the console directly (grep test)', () => {
  for (const f of readdirSync(HERE).filter((f) => f.endsWith('.ts'))) {
    assert.doesNotMatch(readFileSync(join(HERE, f), 'utf8'), /console\.(log|info|warn|error|debug)|process\.(stdout|stderr)/, f);
  }
});

test('deploy (PY1.2): link with the claim, then deploy, and the live URL is the proof; vendor lines are not shown', async () => {
  const { setRunDeploy, liveUrl, shownLines } = await import('./deploy.ts');
  const piped = [];
  const prevLink = setLinkRailyard(async (input) => {
    piped.push(input);
    return 0;
  });
  const prevRun = setRunDeploy(async () => ({
    code: 0,
    lines: ['Deploying vite app shop (branch main) as shop', 'Using the Scribase project settings: VITE_SUPABASE_ANON_KEY, VITE_SUPABASE_URL', 'Run railyard login first.', 'Live: https://shop.founder.workers.dev'],
  }));
  try {
    const t = io({ slot: 'deploy', state: 'no_proof_yet', live: true, proof: null, next: 'Deploy from the project folder.', env: {}, claim: { claim: CLAIM, console: 'https://r.example' } });
    t.io.now = () => 1790683200000;
    const r = await railyardAddHandler('deploy')(opts, t.io);
    assert.equal(piped.length, 1);
    assert.deepEqual(r.proof, { kind: 'deploy', id: 'https://shop.founder.workers.dev', at: 1790683200 });
    assert.ok(!t.logs.some((l) => /railyard/i.test(l)), 'vendor lines are not shown');
    assert.ok(t.logs.includes('Live: https://shop.founder.workers.dev'));
    assert.ok(![...t.logs, JSON.stringify(r)].join('\n').includes(CLAIM));
  } finally {
    setLinkRailyard(prevLink);
    setRunDeploy(prevRun);
  }
  assert.equal(liveUrl(['nope']), null);
  assert.deepEqual(shownLines(['Railyard x', 'ok']), ['ok']);
});

test('a failed deploy is an error with the next step, not a proof', async () => {
  const { setRunDeploy } = await import('./deploy.ts');
  const prevLink = setLinkRailyard(async () => 0);
  const prevRun = setRunDeploy(async () => ({ code: 1, lines: ['X [ERROR] build failed'] }));
  try {
    const t = io({ slot: 'deploy', state: 'no_proof_yet', live: true, proof: null, next: null, env: {}, claim: { claim: CLAIM, console: 'https://r.example' } });
    await assert.rejects(railyardAddHandler('deploy')(opts, t.io), (e) => e.code === 'deploy_failed');
  } finally {
    setLinkRailyard(prevLink);
    setRunDeploy(prevRun);
  }
});

test('analytics (PY1.3): public site values go to the env file, one check event is sent, and the first event is the proof', async () => {
  const answers = [
    { slot: 'analytics', state: 'no_proof_yet', live: true, proof: null, next: 'Waiting.', env: { NEXT_PUBLIC_ANALYTICS_SITE: 'ry_site_abcdefgh12', ANALYTICS_SCRIPT_URL: 'https://i.example/s.js', ANALYTICS_COLLECTOR_URL: 'https://i.example' } },
  ];
  const t = io(answers[0]);
  const sends = [];
  let polls = 0;
  let clock = 1790683200000;
  t.io.now = () => clock;
  t.io.sleep = async (ms) => void (clock += ms);
  t.io.fetch = async (url, init) => {
    if (url === 'https://i.example/api/send') {
      sends.push({ body: JSON.parse(init.body), ua: init.headers['user-agent'] });
      return new Response('', { status: 202 });
    }
    if (init.method === 'GET') {
      polls += 1;
      const live = polls >= 2;
      return new Response(JSON.stringify({ slot: 'analytics', state: live ? 'live' : 'no_proof_yet', live: true, proof: live ? { kind: 'first_event', id: 'app1', at: '2026-09-29T12:00:06.000Z' } : null, next: null }), { status: 200 });
    }
    return new Response(JSON.stringify(answers[0]), { status: 200 });
  };
  const r = await railyardAddHandler('analytics')(opts, t.io);
  assert.deepEqual(r.env_written.sort(), ['ANALYTICS_COLLECTOR_URL', 'ANALYTICS_SCRIPT_URL', 'NEXT_PUBLIC_ANALYTICS_SITE']);
  assert.equal(sends.length, 1);
  assert.equal(sends[0].body.payload.website, 'ry_site_abcdefgh12');
  assert.doesNotMatch(sends[0].ua, /bot|curl|node/i);
  assert.deepEqual(r.proof, { kind: 'first_event', id: 'app1', at: 1790683206 });
  assert.ok(t.logs.some((l) => l.includes('data-site="ry_site_abcdefgh12"')));
  assert.ok(clock - 1790683200000 <= 60_000, 'within 60 s');
});

test('analytics (QY1.2): host and project key reach the env file; the check event also goes to product analytics; the first product event is the proof', async () => {
  const env = {
    NEXT_PUBLIC_ANALYTICS_SITE: 'ry_site_abcdefgh12',
    ANALYTICS_SCRIPT_URL: 'https://i.example/s.js',
    ANALYTICS_COLLECTOR_URL: 'https://i.example',
    NEXT_PUBLIC_ANALYTICS_HOST: 'https://pa.example',
    NEXT_PUBLIC_ANALYTICS_KEY: 'ry_site_abcdefgh12',
  };
  const answer = { slot: 'analytics', state: 'no_proof_yet', live: true, proof: null, next: 'Waiting.', env };
  const t = io(answer);
  const sends = [];
  let polls = 0;
  let clock = 1790683200000;
  t.io.now = () => clock;
  t.io.sleep = async (ms) => void (clock += ms);
  t.io.fetch = async (url, init) => {
    if (url === 'https://i.example/api/send' || url === 'https://pa.example/capture/') {
      sends.push({ url, body: JSON.parse(init.body), headers: init.headers });
      return new Response('{"status":1}', { status: url.includes('pa.example') ? 200 : 202 });
    }
    if (init.method === 'GET') {
      polls += 1;
      const live = polls >= 2;
      return new Response(JSON.stringify({ slot: 'analytics', state: live ? 'live' : 'no_proof_yet', live: true, proof: live ? { kind: 'first_product_event', id: 'app1', at: '2026-09-29T12:00:04.000Z' } : null, next: null }), { status: 200 });
    }
    return new Response(JSON.stringify(answer), { status: 200 });
  };
  const r = await railyardAddHandler('analytics')(opts, t.io);
  assert.deepEqual(r.env_written.sort(), Object.keys(env).sort());
  assert.deepEqual(sends.map((s) => s.url), ['https://i.example/api/send', 'https://pa.example/capture/'], 'the page-tag path is kept; product analytics gets the same check');
  const product = sends[1].body;
  assert.equal(product.api_key, 'ry_site_abcdefgh12');
  assert.equal(product.event, 'scribase_proof');
  assert.equal(product.properties.$process_person_profile, false);
  assert.doesNotMatch(sends[1].headers['user-agent'], /bot|curl|node/i);
  assert.deepEqual(r.proof, { kind: 'first_product_event', id: 'app1', at: 1790683204 });
  assert.ok(t.logs.some((l) => l.includes('https://pa.example') && l.includes('NEXT_PUBLIC_ANALYTICS_KEY')));
  assert.ok(!t.logs.join('\n').includes('ry_pak_'), 'no server key is ever printed');
  // An SDK-only stack (no collector) still sends its check to product analytics.
  const onlyPa = { ...answer, env: { NEXT_PUBLIC_ANALYTICS_SITE: 'ry_site_abcdefgh12', NEXT_PUBLIC_ANALYTICS_HOST: 'https://pa.example', NEXT_PUBLIC_ANALYTICS_KEY: 'ry_site_abcdefgh12' } };
  const t2 = io(onlyPa);
  const urls = [];
  t2.io.fetch = async (url, init) => {
    if (init.method === 'GET') return new Response(JSON.stringify({ slot: 'analytics', state: 'live', live: true, proof: { kind: 'first_product_event', id: 'app1', at: '2026-09-29T12:00:04.000Z' }, next: null }), { status: 200 });
    urls.push(url);
    return new Response(JSON.stringify(url.includes('/capture/') ? { status: 1 } : onlyPa), { status: 200 });
  };
  t2.io.now = () => 1790683200000;
  await railyardAddHandler('analytics')(opts, t2.io);
  assert.ok(urls.includes('https://pa.example/capture/'));
  assert.ok(!urls.some((u) => u.endsWith('/api/send')));
});

test('ai (PY1.4): only the public gateway URL reaches the env file; the connect page opens in the browser; connected provider is the proof', async () => {
  const answer = { slot: 'ai', state: 'needs_connect', live: false, proof: null, next: 'Open the connect link.', env: { AI_GATEWAY_URL: 'https://r.example/api/v1/ai' }, connect_url: 'https://r.example/connect/ai?t=ry_ct_0123456789abcdefghijkl' };
  const t = io(answer);
  const opened = [];
  let polls = 0;
  let clock = 1790683200000;
  t.io.now = () => clock;
  t.io.sleep = async (ms) => void (clock += ms);
  t.io.openBrowser = (u) => opened.push(u);
  t.io.fetch = async (url, init) => {
    if (init.method === 'GET') {
      polls += 1;
      const live = polls >= 2;
      return new Response(JSON.stringify({ slot: 'ai', state: live ? 'live' : 'needs_connect', live, proof: live ? { kind: 'gateway_key', id: 'anthropic', at: '2026-09-29T12:00:09.000Z' } : null, next: null }), { status: 200 });
    }
    return new Response(JSON.stringify(answer), { status: 200 });
  };
  const r = await railyardAddHandler('ai')({ ...opts, browser: true, waitSeconds: 60 }, t.io);
  assert.deepEqual(r.env_written, ['AI_GATEWAY_URL']);
  assert.deepEqual(opened, [answer.connect_url]);
  assert.deepEqual(r.proof, { kind: 'gateway_key', id: 'anthropic', at: 1790683209 });
  const envFile = t.files.get('/app/.env.local');
  assert.ok(!/ry_ai_|AI_GATEWAY_KEY/.test(envFile), 'the key never reaches the env file');
});

test('flags (PY2.1): public flags values go to the env file, one read the way the app reads, and the first read is the proof', async () => {
  const KEY = 'ry_flags_abcdefghijklmnopqrstuvwxyz012345';
  const answer = { slot: 'flags', state: 'no_proof_yet', live: true, proof: null, next: 'Read a flag.', env: { NEXT_PUBLIC_FLAGS_KEY: KEY, EXPO_PUBLIC_FLAGS_KEY: KEY, VITE_FLAGS_KEY: KEY, FLAGS_URL: 'https://r.example/api/v1/flags/client' } };
  const t = io(answer);
  const reads = [];
  let polls = 0;
  let clock = 1790683200000;
  t.io.now = () => clock;
  t.io.sleep = async (ms) => void (clock += ms);
  t.io.fetch = async (url, init) => {
    if (url.startsWith('https://r.example/api/v1/flags/client')) {
      reads.push(url);
      return new Response(JSON.stringify({ env: 'prod', flags: {} }), { status: 200 });
    }
    if (init.method === 'GET') {
      polls += 1;
      const live = polls >= 2;
      return new Response(JSON.stringify({ slot: 'flags', state: live ? 'live' : 'no_proof_yet', live: true, proof: live ? { kind: 'first_flag_read', id: 'shop/prod', at: '2026-09-29T12:00:04.000Z' } : null, next: null }), { status: 200 });
    }
    return new Response(JSON.stringify(answer), { status: 200 });
  };
  const r = await railyardAddHandler('flags')(opts, t.io);
  assert.deepEqual(r.env_written.sort(), ['EXPO_PUBLIC_FLAGS_KEY', 'FLAGS_URL', 'NEXT_PUBLIC_FLAGS_KEY', 'VITE_FLAGS_KEY']);
  assert.deepEqual(reads, [`https://r.example/api/v1/flags/client?key=${KEY}`]);
  assert.deepEqual(r.proof, { kind: 'first_flag_read', id: 'shop/prod', at: 1790683204 });
  assert.ok(clock - 1790683200000 <= 60_000, 'within 60 s');
  const bad = io({ ...answer, env: { FLAGS_URL: 'https://r.example/x' } });
  await assert.rejects(railyardAddHandler('flags')(opts, bad.io), (e) => e.code === 'invalid_response');
});

test('uptime (PY2.2): the site address from the env file is sent, the status page is printed, the first result is the proof', async () => {
  const answer = { slot: 'uptime', state: 'no_proof_yet', live: true, proof: null, next: 'The first result arrives within two minutes. Status page: https://r.example/status/shop-abc123', env: {} };
  const t = io(answer);
  t.files.set('/app/.env.local', 'NEXT_PUBLIC_SITE_URL=https://shop.example.com\n');
  const posted = [];
  let polls = 0;
  let clock = 1790683200000;
  t.io.now = () => clock;
  t.io.sleep = async (ms) => void (clock += ms);
  t.io.fetch = async (url, init) => {
    if (init.method === 'GET') {
      polls += 1;
      const live = polls >= 3;
      return new Response(JSON.stringify({ slot: 'uptime', state: live ? 'live' : 'no_proof_yet', live: true, proof: live ? { kind: 'check_result', id: 'c1', at: '2026-09-29T12:01:30.000Z' } : null, next: 'Status page: https://r.example/status/shop-abc123' }), { status: 200 });
    }
    posted.push(JSON.parse(init.body));
    return new Response(JSON.stringify(answer), { status: 200 });
  };
  const r = await railyardAddHandler('uptime')(opts, t.io);
  assert.deepEqual(posted, [{ url: 'https://shop.example.com' }]);
  assert.ok(t.logs.some((l) => l.includes('https://r.example/status/shop-abc123')));
  assert.deepEqual(r.proof, { kind: 'check_result', id: 'c1', at: 1790683290 });
  assert.ok(clock - 1790683200000 <= 180_000);
  const none = io(answer);
  none.files.delete('/app/.env.local');
  const bodies = [];
  none.io.fetch = async (url, init) => (bodies.push(init.body), new Response(JSON.stringify({ ...answer, state: 'live', proof: { kind: 'check_result', id: 'c1', at: 1 } }), { status: 200 }));
  await railyardAddHandler('uptime')(opts, none.io);
  assert.deepEqual(bodies, ['{}'], 'no address known: the project\'s latest live deploy is checked');
});

test('billing (PY2.3): the connect page opens in the browser, no key is asked or written, and the connection is awaited', async () => {
  const answer = { slot: 'billing', state: 'needs_connect', live: false, proof: null, next: 'Open the connect link.', env: {}, connect_url: 'https://mint.example/mint/connect/' + 'a'.repeat(64) };
  const t = io(answer);
  const opened = [];
  let polls = 0;
  let clock = 1790683200000;
  t.io.now = () => clock;
  t.io.sleep = async (ms) => void (clock += ms);
  t.io.openBrowser = (u) => opened.push(u);
  t.io.fetch = async (url, init) => {
    if (init.method === 'GET') {
      polls += 1;
      return new Response(JSON.stringify({ slot: 'billing', state: polls >= 2 ? 'no_proof_yet' : 'needs_connect', live: polls >= 2, proof: null, next: null }), { status: 200 });
    }
    return new Response(JSON.stringify(answer), { status: 200 });
  };
  const r = await railyardAddHandler('billing')({ ...opts, browser: true, waitSeconds: 60 }, t.io);
  assert.deepEqual(opened, [answer.connect_url]);
  assert.match(r.next, /test purchase/);
  assert.deepEqual(r.env_written, []);
  assert.equal(t.files.get('/app/.env.local'), 'NEXT_PUBLIC_SUPABASE_URL=https://x\n', 'nothing is written');
  assert.ok(!t.logs.some((l) => /api_key|secret/i.test(l)));
});

test('consent (PY2.5): the template files are copied, Next.js gets its banner, nothing is overwritten', async () => {
  const answer = { slot: 'consent', state: 'no_proof_yet', live: true, proof: null, next: null, env: { NEXT_PUBLIC_CONSENT_POLICY_VERSION: '1' } };
  const t = io(answer);
  t.files.set('/app/package.json', JSON.stringify({ dependencies: { next: '15.0.0' } }));
  t.files.set('/app/consent/banner.js', '// mine');
  const r = await railyardAddHandler('consent')(opts, t.io);
  assert.equal(r.ok, true);
  assert.ok(t.files.get('/app/consent/consent-core.js').includes('loadAnalyticsWhenAllowed'));
  assert.equal(t.files.get('/app/consent/banner.js'), '// mine', 'never overwritten');
  assert.ok(t.files.get('/app/components/ConsentBanner.tsx').includes('ConsentBanner'));
  assert.deepEqual(r.env_written, ['NEXT_PUBLIC_CONSENT_POLICY_VERSION']);
  const plain = io(answer);
  await railyardAddHandler('consent')(opts, plain.io);
  assert.equal(plain.files.get('/app/components/ConsentBanner.tsx'), undefined, 'no Next.js banner without Next.js');
});

// The upstream monorepo (not shipped here) keeps canonical copies of these
// templates under `templates/consent/**` and asserts `consent-files.ts`
// stays byte-identical to them. This standalone repo ships only the
// already-embedded `contents` strings in `consent-files.ts`, which is what
// the CLI actually writes, so that cross-check has nothing to compare
// against here and is intentionally not reproduced.
