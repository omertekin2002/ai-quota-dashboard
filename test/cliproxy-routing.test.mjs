import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createCliproxyRouting, RoutingError, STRATEGIES, MAX_WEIGHT } from '../cliproxy-routing.mjs';
import { createDashboardServer } from '../server.mjs';
import { parseAllowedHosts } from '../hosts.mjs';

const KEY = 'cpamgmt-test-key';
const HOTMAIL = { name: 'codex-1111-a@example.com-plus.json', auth_index: '5f96784e7e4ea919' };
const GMAIL = { name: 'codex-2222-b@example.com-plus.json', auth_index: '4087c18bc05c19f4' };

function keyFile(t, contents = `${KEY}\n`) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cliproxy-routing-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'key');
  if (contents !== null) fs.writeFileSync(file, contents);
  return file;
}

// A fake CLIProxyAPI management API holding the routing config and two credentials, shaped like v8.1.9's answers.
// `fail(route)` may return a reply to send instead (or throw, for a proxy that's down).
function fakeProxy({ fail } = {}) {
  const state = {
    routing: { strategy: 'weighted-round-robin', 'session-affinity': true, 'session-affinity-ttl': '1h', retry: { 'request-retry': 3 } },
    files: [
      {
        ...HOTMAIL, id: HOTMAIL.name, provider: 'codex', type: 'codex', label: 'a@example.com', email: 'a@example.com', weight: 2,
        disabled: false, unavailable: true, status: 'error', next_retry_after: '2026-12-05T01:50:13.008364153+03:00', requires_sign_in: false,
        status_message: JSON.stringify({ error: { type: 'usage_limit_reached', message: 'The usage limit has been reached' } }),
        path: '/home/someone/.cli-proxy-api/codex-1111-a@example.com-plus.json', id_token: 'eyJ.secret.token',
        quota: { signals: { 'X-Codex-Plan-Type': 'plus' } },
      },
      {
        ...GMAIL, id: GMAIL.name, provider: 'codex', type: 'codex', label: 'b@example.com', email: 'b@example.com',
        disabled: false, unavailable: false, status: 'active', status_message: '', requires_sign_in: false,
        path: '/home/someone/.cli-proxy-api/codex-2222-b@example.com-plus.json', id_token: 'eyJ.other.token',
        quota: { signals: { 'X-Codex-Plan-Type': 'plus' } },
      },
    ],
  };
  const calls = [];
  const reply = (status, body) => ({ ok: status < 300, status, json: async () => body });
  async function fetchImpl(url, init = {}) {
    const route = url.replace('http://proxy.test/v8/management', '');
    const body = init.body === undefined ? undefined : JSON.parse(init.body);
    calls.push({ method: init.method, route, body, auth: init.headers?.Authorization });
    const failed = await fail?.(route, init);
    if (failed) return failed;
    if (init.headers?.Authorization !== `Bearer ${KEY}`) return reply(401, { error: 'invalid management key' });
    if (init.method === 'GET' && route === '/config/routing') return reply(200, state.routing);
    if (init.method === 'GET' && route === '/credentials') return reply(200, { files: state.files, observed_at: 'now' });
    if (init.method === 'PUT' && route === '/config/routing/strategy') { state.routing.strategy = body; return reply(200, { status: 'ok' }); }
    if (init.method === 'PUT' && route === '/config/routing/session-affinity') { state.routing['session-affinity'] = body; return reply(200, { status: 'ok' }); }
    if (init.method === 'PATCH' && route === '/credentials/fields') {
      const f = state.files.find((x) => x.name === body.name);
      if (!f) return reply(404, { error: `credential ${body.name} not found` });
      if (body.weight === null) delete f.weight; else f.weight = body.weight;
      return reply(200, { status: 'ok' });
    }
    if (init.method === 'PATCH' && route === '/credentials/status') {
      const f = state.files.find((x) => x.name === body.name);
      if (!f) return reply(404, { error: 'auth file not found' });
      f.disabled = body.disabled;
      return reply(200, { status: 'ok', disabled: body.disabled });
    }
    return reply(404, { error: 'not found' });
  }
  return { state, calls, fetchImpl };
}

const routingFor = (t, proxy, { key } = {}) => createCliproxyRouting({ baseUrl: 'http://proxy.test/', keyFile: keyFile(t, key), fetchImpl: proxy.fetchImpl });

test('the reading names each account by its auth index and never passes on file names, paths or tokens', async (t) => {
  const proxy = fakeProxy();
  const view = await routingFor(t, proxy).get();
  assert.deepEqual(view, {
    version: 1, available: true, strategy: 'weighted-round-robin', sessionAffinity: true, sessionAffinityTtl: '1h',
    strategies: STRATEGIES, maxWeight: MAX_WEIGHT,
    accounts: [
      {
        id: HOTMAIL.auth_index, provider: 'codex', label: 'a@example.com', plan: 'plus', weight: 2, weightSet: true, disabled: false,
        needsSignIn: false, resting: true, restAt: Date.parse('2026-12-05T01:50:13.008+03:00'), restReason: 'usage limit reached',
      },
      {
        id: GMAIL.auth_index, provider: 'codex', label: 'b@example.com', plan: 'plus', weight: 1, weightSet: false, disabled: false,
        needsSignIn: false, resting: false, restAt: null, restReason: null,
      },
    ],
  });
  const text = JSON.stringify(view);
  for (const secret of ['.json', '/home/', 'eyJ', KEY]) assert.ok(!text.includes(secret), secret);
  assert.deepEqual(proxy.calls.map((c) => [c.method, c.route, c.auth]), [
    ['GET', '/config/routing', `Bearer ${KEY}`], ['GET', '/credentials', `Bearer ${KEY}`],
  ]);
});

test('a change sets the weights by credential name, then the mode, then session affinity, and answers with a new reading', async (t) => {
  const proxy = fakeProxy();
  const view = await routingFor(t, proxy).set({ sessionAffinity: false, strategy: 'round-robin', weights: { [GMAIL.auth_index]: 3, [HOTMAIL.auth_index]: 1 } });
  const writes = proxy.calls.filter((c) => c.method !== 'GET').map((c) => [c.method, c.route, c.body]);
  assert.deepEqual(writes, [
    ['PATCH', '/credentials/fields', { name: GMAIL.name, weight: 3 }],
    ['PATCH', '/credentials/fields', { name: HOTMAIL.name, weight: 1 }],
    ['PUT', '/config/routing/strategy', 'round-robin'],
    ['PUT', '/config/routing/session-affinity', false],
  ]);
  assert.equal(view.strategy, 'round-robin');
  assert.equal(view.sessionAffinity, false);
  assert.deepEqual(view.accounts.map((a) => a.weight), [1, 3]);
  // The last requests are the fresh reading.
  assert.deepEqual(proxy.calls.slice(-2).map((c) => c.route), ['/config/routing', '/credentials']);
});

test('every change reads the routing first, so it can check what the change leaves in use', async (t) => {
  const proxy = fakeProxy();
  await routingFor(t, proxy).set({ strategy: 'fill-first' });
  assert.deepEqual(proxy.calls.map((c) => `${c.method} ${c.route}`), [
    'GET /config/routing', 'GET /credentials', 'PUT /config/routing/strategy', 'GET /config/routing', 'GET /credentials',
  ]);
});

test('an account can be turned off or on, and given weight 0: turned on first, then weights, then turned off last', async (t) => {
  const proxy = fakeProxy();
  proxy.state.files[0].disabled = true; // the first account starts turned off
  proxy.state.files[1].weight = -3; // CLIProxyAPI reads a negative weight as 0
  assert.deepEqual((await routingFor(t, proxy).get()).accounts.map((a) => [a.disabled, a.weight]), [[true, 2], [false, 0]]);
  proxy.calls.length = 0;
  const view = await routingFor(t, proxy).set({ enabled: { [GMAIL.auth_index]: false, [HOTMAIL.auth_index]: true }, weights: { [GMAIL.auth_index]: 0 }, strategy: 'round-robin' });
  assert.deepEqual(proxy.calls.filter((c) => c.method !== 'GET').map((c) => [c.method, c.route, c.body]), [
    ['PATCH', '/credentials/status', { name: HOTMAIL.name, disabled: false }],
    ['PATCH', '/credentials/fields', { name: GMAIL.name, weight: 0 }],
    ['PUT', '/config/routing/strategy', 'round-robin'],
    ['PATCH', '/credentials/status', { name: GMAIL.name, disabled: true }],
  ]);
  assert.deepEqual(view.accounts.map((a) => [a.disabled, a.weight]), [[false, 2], [true, 0]]);
});

test('a change that would leave ChatGPT without an account in use is refused before anything is written', async (t) => {
  const refused = [
    { enabled: { [HOTMAIL.auth_index]: false, [GMAIL.auth_index]: false } },
    { weights: { [HOTMAIL.auth_index]: 0, [GMAIL.auth_index]: 0 } }, // weighted mode skips weight 0
    { enabled: { [GMAIL.auth_index]: false }, weights: { [HOTMAIL.auth_index]: 0 } },
  ];
  for (const body of refused) {
    const proxy = fakeProxy();
    await assert.rejects(routingFor(t, proxy).set(body), (err) => err.status === 400
      && err.message === 'keep at least one ChatGPT account in use: with none, every request to it fails', JSON.stringify(body));
    assert.deepEqual(proxy.calls.filter((c) => c.method !== 'GET'), []);
  }
  // Weight 0 everywhere is fine in a mode that ignores weights, and so is one account left, even one that is resting.
  const proxy = fakeProxy();
  proxy.state.routing.strategy = 'round-robin';
  await routingFor(t, proxy).set({ weights: { [HOTMAIL.auth_index]: 0, [GMAIL.auth_index]: 0 } });
  await assert.rejects(routingFor(t, proxy).set({ strategy: 'weighted-round-robin' }), (err) => err.status === 400);
  await routingFor(t, proxy).set({ weights: { [HOTMAIL.auth_index]: 1 }, enabled: { [GMAIL.auth_index]: false } });
  assert.equal(proxy.state.files[1].disabled, true);
  // A provider that already had no account in use doesn't block other changes.
  proxy.state.files[0].disabled = true;
  await routingFor(t, proxy).set({ sessionAffinity: false });
  assert.equal(proxy.state.routing['session-affinity'], false);
});

test('bad changes are refused with 400 before anything is written', async (t) => {
  const proxy = fakeProxy();
  const routing = routingFor(t, proxy);
  const bad = [
    null, [], 'round-robin', {}, { strategy: 'random' }, { strategy: 1 }, { sessionAffinity: 'yes' }, { mode: 'fill-first' },
    { weights: {} }, { weights: [] }, { weights: { [GMAIL.auth_index]: -1 } }, { weights: { [GMAIL.auth_index]: MAX_WEIGHT + 1 } },
    { enabled: {} }, { enabled: { [GMAIL.auth_index]: 'no' } }, { enabled: { [GMAIL.auth_index]: 0 } }, { enabled: { [GMAIL.name]: false } },
    { enabled: { abcdef0123456789: false } },
    { weights: { [GMAIL.auth_index]: 1.5 } }, { weights: { [GMAIL.auth_index]: '2' } }, { weights: { '../config': 2 } },
    { weights: { [GMAIL.name]: 2 } }, { strategy: 'fill-first', weights: { [GMAIL.auth_index]: -1 } },
    // Shaped like an auth index, but no such account: the list is read, nothing is written.
    { weights: { abcdef0123456789: 2 } },
  ];
  for (const body of bad) {
    await assert.rejects(routing.set(body), (err) => err instanceof RoutingError && err.status === 400, JSON.stringify(body));
  }
  assert.deepEqual(proxy.calls.filter((c) => c.method !== 'GET'), []);
});

test('without a management key nothing is sent: the reading says so and a change is refused with 503', async (t) => {
  for (const contents of [null, '', '  \n']) {
    const proxy = fakeProxy();
    const routing = routingFor(t, proxy, { key: contents });
    assert.deepEqual(await routing.get(), { version: 1, available: false, problem: 'no-key' });
    await assert.rejects(routing.set({ strategy: 'round-robin' }), (err) => err instanceof RoutingError && err.status === 503);
    assert.deepEqual(proxy.calls, []);
  }
});

test('a proxy that is down, refuses the key or fails is a reading without details, and a failed change is a 502', async (t) => {
  const cases = [
    [() => { throw new Error('connect ECONNREFUSED 127.0.0.1:8317'); }, 'CLIProxyAPI didn’t answer'],
    [() => ({ ok: false, status: 401, json: async () => ({ error: 'bad key' }) }), 'CLIProxyAPI refused the management key'],
    [() => ({ ok: false, status: 404, json: async () => ({}) }), 'CLIProxyAPI’s management API is turned off'],
    [() => ({ ok: false, status: 500, json: async () => ({ error: 'open /home/someone/.cli-proxy-api/x.json: denied' }) }), 'CLIProxyAPI answered HTTP 500'],
    [() => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token'); } }), 'CLIProxyAPI sent an unreadable answer'],
  ];
  for (const [fail, problem] of cases) {
    const routing = routingFor(t, fakeProxy({ fail }));
    assert.deepEqual(await routing.get(), { version: 1, available: false, problem });
    await assert.rejects(routing.set({ strategy: 'round-robin' }), (err) => err instanceof RoutingError && err.status === 502 && err.message === problem);
  }
  // A key the proxy doesn't accept.
  assert.equal((await routingFor(t, fakeProxy(), { key: 'wrong' }).get()).problem, 'CLIProxyAPI refused the management key');
});

test('a write that fails part-way stops there and reports it', async (t) => {
  const proxy = fakeProxy({ fail: (route, init) => (init.method === 'PUT' && route === '/config/routing/strategy' ? { ok: false, status: 409, json: async () => ({}) } : null) });
  await assert.rejects(routingFor(t, proxy).set({ weights: { [GMAIL.auth_index]: 4 }, strategy: 'fill-first', sessionAffinity: false }),
    (err) => err.status === 502 && err.message === 'CLIProxyAPI answered HTTP 409');
  assert.equal(proxy.state.files[1].weight, 4);
  assert.equal(proxy.state.routing['session-affinity'], true);
});

async function start(t, routing) {
  const logged = [];
  const none = async () => ({});
  const server = createDashboardServer({
    getQuotas: none, getWorkspaceStatus: none, getPipelineOverview: none, routing,
    allowedHosts: parseAllowedHosts('dash.example.ts.net'), log: (...a) => logged.push(a),
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  function request(method, { body, headers = {}, host = 'dash.example.ts.net:8443' } = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method, path: '/api/cliproxy/routing', headers: { Host: host, ...headers } }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (text += c));
        res.on('end', () => resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null }));
      });
      req.on('error', reject);
      req.end(body);
    });
  }
  const ok = { Origin: 'https://dash.example.ts.net:8443', 'Content-Type': 'application/json' };
  return { request, logged, ok };
}

test('GET /api/cliproxy/routing reads the routing; POST from the page changes it', async (t) => {
  const proxy = fakeProxy();
  const { request, ok } = await start(t, routingFor(t, proxy));
  const read = await request('GET');
  assert.equal(read.status, 200);
  assert.equal(read.body.strategy, 'weighted-round-robin');
  const saved = await request('POST', { headers: ok, body: JSON.stringify({ weights: { [HOTMAIL.auth_index]: 3 } }) });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.accounts[0].weight, 3);
  assert.equal(proxy.state.files[0].weight, 3);
  const refused = await request('POST', { headers: ok, body: JSON.stringify({ strategy: 'random' }) });
  assert.deepEqual(refused, { status: 400, body: { error: 'strategy must be one of round-robin, weighted-round-robin, fill-first' } });
  assert.equal((await request('PUT', { headers: ok, body: '{}' })).status, 405);
});

test('routing writes from other sites, forms or other hosts are refused before CLIProxyAPI is called', async (t) => {
  const proxy = fakeProxy();
  const { request, ok } = await start(t, routingFor(t, proxy));
  const body = JSON.stringify({ strategy: 'fill-first' });
  assert.equal((await request('POST', { headers: { ...ok, Origin: 'https://evil.example' }, body })).status, 403);
  assert.equal((await request('POST', { headers: { 'Content-Type': 'application/json' }, body })).status, 403);
  assert.equal((await request('POST', { headers: { ...ok, 'Content-Type': 'application/x-www-form-urlencoded' }, body })).status, 415);
  assert.equal((await request('POST', { headers: ok, body, host: 'evil.example' })).status, 403);
  assert.equal((await request('POST', { headers: ok, body: '{"strategy":' })).status, 400);
  assert.equal((await request('POST', { headers: ok, body: JSON.stringify({ strategy: 'x'.repeat(5000) }) })).status, 413);
  assert.deepEqual(proxy.calls, []);
});

test('a CLIProxyAPI failure on a change is a 502 with a safe message, not an internal error', async (t) => {
  const proxy = fakeProxy({ fail: (route, init) => (init.method === 'PUT' ? { ok: false, status: 500, json: async () => ({ error: '/home/someone/secret' }) } : null) });
  const { request, ok, logged } = await start(t, routingFor(t, proxy));
  const res = await request('POST', { headers: ok, body: JSON.stringify({ strategy: 'fill-first' }) });
  assert.deepEqual(res, { status: 502, body: { error: 'CLIProxyAPI answered HTTP 500' } });
  assert.deepEqual(logged, []);
});
