import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { antigravityCredentials, antigravitySummaryWindows, antigravityModelWindows, createAntigravityCollector, withLastWeeklyWindows } from '../antigravity.mjs';
import { createQuotaCollector } from '../quotas.mjs';

const NOW = Date.UTC(2026, 10, 3, 14);
const token = { client_id: 'google-client', client_secret: 'PRIVATE-CLIENT-SECRET', refresh_token: 'PRIVATE-REFRESH-TOKEN',
  project_id: 'project-one', token_uri: 'https://untrusted.example/token' };
const bucket = (bucketId, remainingFraction = 0.75, window = '5h', extra = {}) => ({
  bucketId, remainingFraction, window, resetTime: new Date(NOW + 3600_000).toISOString(), ...extra,
});
const summary = (...buckets) => ({ groups: [{ displayName: 'Gemini Models', buckets }] });

async function fixture(t) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'agy-quotas-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const t3StateDir = path.join(home, '.t3', 'userdata');
  async function profile(name = 'profile-a', value = token, type = 'oauth-personal') {
    const dir = path.join(t3StateDir, 'providers', 'antigravity', name, 'antigravity-acp');
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, 'acp_token.json');
    await writeFile(file, typeof value === 'string' ? value : JSON.stringify(value));
    await writeFile(path.join(dir, 'settings.json'), JSON.stringify({ auth: { type } }));
    return file;
  }
  async function oauthProfile(name = 'profile-oauth', value = {
    token: { access_token: 'PRIVATE-OAUTH-ACCESS', refresh_token: 'PRIVATE-OAUTH-REFRESH', expiry: new Date(NOW + 3600_000).toISOString() },
    auth_method: 'consumer', id_token_email: 'second@example.com',
  }, type = 'oauth-personal') {
    const dir = path.join(t3StateDir, 'providers', 'antigravity', name, 'antigravity-acp');
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, 'antigravity-oauth-token');
    await writeFile(file, typeof value === 'string' ? value : JSON.stringify(value));
    await writeFile(path.join(dir, 'settings.json'), JSON.stringify({ auth: { type } }));
    return file;
  }
  return { home, t3StateDir, profile, oauthProfile, now: () => NOW, lastGoodFile: path.join(home, 'last-good.json') };
}

function upstream(handler = () => summary(bucket('gemini-5h'))) {
  const calls = [];
  let refreshes = 0;
  const fetchImpl = async (url, init) => {
    calls.push({ url, ...init });
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
    if (url === 'https://oauth2.googleapis.com/token') {
      refreshes++;
      assert.ok(init.body instanceof URLSearchParams);
      assert.equal(init.body.get('refresh_token'), token.refresh_token);
      return Response.json({ access_token: `PRIVATE-ACCESS-${refreshes}`, expires_in: 3600 });
    }
    if (url === 'https://www.googleapis.com/oauth2/v2/userinfo') return Response.json({ id: 'google-user', email: 'agy@example.com' });
    assert.ok(['daily-cloudcode-pa.googleapis.com', 'cloudcode-pa.googleapis.com'].includes(new URL(url).hostname));
    if (new URL(url).hostname !== 'daily-cloudcode-pa.googleapis.com') calls.otherPool = true;
    assert.equal(init.method, 'POST');
    assert.deepEqual(JSON.parse(init.body), { project: 'project-one' });
    assert.match(init.headers.Authorization, /^Bearer PRIVATE-ACCESS-/);
    const result = await handler(url, init);
    return result instanceof Response ? result : Response.json(result);
  };
  return { calls, fetchImpl };
}

test('discovers personal T3 logins, deduplicates copies, and ignores other auth modes', async (t) => {
  const f = await fixture(t);
  assert.deepEqual(antigravityCredentials(f.t3StateDir), []);
  await f.profile();
  await f.profile('copy');
  await f.profile('enterprise', { ...token, refresh_token: 'enterprise' }, 'oauth-business');
  await f.profile('key', token, 'gemini-api-key');
  const malformed = await f.profile('malformed', '{invalid json');
  await f.profile('other', { ...token, refresh_token: 'another-login' });
  const credentials = antigravityCredentials(f.t3StateDir);
  assert.equal(credentials.length, 3);
  assert.equal(credentials.filter((c) => c.token).length, 2);
  assert.ok(credentials.some((c) => !c.token));
  await rm(malformed);
  assert.equal(antigravityCredentials(f.t3StateDir).length, 2);
});

test('summary parsing preserves model groups, unknown figures, and genuine reset times', () => {
  const windows = antigravitySummaryWindows({ groups: [
    { buckets: [bucket('gemini-5h'), bucket('3p-weekly', 0, 'weekly'), bucket('disabled', 0, 'weekly', { disabled: true })] },
    { displayName: 'Gemini 4 Argon', buckets: [bucket('gemini-argon-weekly', 0.95, 'weekly'),
      bucket('unknown', null, 'monthly'), bucket('string', '0.9'), bucket('nan', NaN), bucket('clamped', 2)] },
  ] }, NOW);
  const byId = Object.fromEntries(windows.map((w) => [w.id, w]));
  assert.equal(byId['gemini-5h'].usedPct, 25);
  assert.equal(byId['gemini-5h'].resetsAt, NOW + 3600_000);
  assert.equal(byId['3p-weekly'].label, 'Claude & GPT (shared) · Weekly');
  assert.equal(byId['3p-weekly'].windowSec, 604800);
  assert.equal(byId['3p-weekly'].usedPct, 100);
  assert.equal(byId['gemini-argon-weekly'].label, 'Gemini 4 Argon · Weekly');
  assert.equal(byId.clamped.usedPct, 0);
  for (const id of ['unknown', 'string', 'nan']) assert.equal(byId[id].usedPct, null);
  assert.equal(byId.unknown.windowSec, null);
  assert.equal(byId.unknown.resetUnknown, true);
  assert.ok(!byId.disabled);
  for (const input of [null, {}, { groups: [null, 1, { buckets: {} }] }]) assert.deepEqual(antigravitySummaryWindows(input), []);
  assert.doesNotThrow(() => antigravitySummaryWindows({ groups: [{ displayName: 42, buckets: [bucket('gemini-argon-5h')] }] }));
});

test('suppresses moving idle resets but preserves annotated, used and fixed resets', () => {
  const resetTime = new Date(NOW + 18000_000).toISOString();
  const idle = bucket('gemini-5h', 1, '5h', { resetTime });
  assert.equal(antigravitySummaryWindows({ buckets: [idle] }, NOW)[0].resetsAt, null);
  assert.equal(antigravitySummaryWindows({ buckets: [{ ...idle, description: 'Window in progress' }] }, NOW)[0].resetsAt, NOW + 18000_000);
  assert.equal(antigravitySummaryWindows({ buckets: [{ ...idle, remainingFraction: 0.5 }] }, NOW)[0].resetsAt, NOW + 18000_000);
  assert.equal(antigravitySummaryWindows({ buckets: [{ ...idle, resetTime: 'invalid' }] }, NOW)[0].resetsAt, null);
});

test('legacy quotas keep the most-used model per family without inventing a cadence', () => {
  const windows = antigravityModelWindows({ models: {
    'gemini-one': { quotaInfo: { remainingFraction: 0.9 } },
    'gemini-two': { quotaInfo: { remainingFraction: 0.5 }, weeklyQuotaInfo: { remainingFraction: 0.7 } },
    'claude-test': { quotaInfo: { remainingFraction: 0 } },
    unknown: { modelProvider: 'MODEL_PROVIDER_OPENAI', quotaInfo: { remainingFraction: 0.8 } },
    invalid: null,
  } });
  const byId = Object.fromEntries(windows.map((w) => [w.id, w]));
  assert.equal(byId['gemini-quota'].usedPct, 50);
  assert.equal(byId['gemini-quota'].windowSec, null);
  assert.equal(byId['gemini-quota'].resetUnknown, true);
  assert.equal(byId['gemini-weekly'].windowSec, 604800);
  assert.equal(byId['claude-quota'].usedPct, 100);
  assert.ok(byId['gpt-quota']);
  assert.deepEqual(antigravityModelWindows({ models: [] }), []);
});

test('legacy quotas read a used-up model that reports only its reset time as 0% left', () => {
  const resetTime = new Date(NOW + 3300_000).toISOString();
  // As seen live: Google omits remainingFraction when it is zero, leaving just the reset time.
  const [exhausted] = antigravityModelWindows({ models: {
    'gemini-4-neon-high': { modelProvider: 'MODEL_PROVIDER_GOOGLE', quotaInfo: { resetTime } },
    tab_flash_lite_preview: { modelProvider: 'MODEL_PROVIDER_GOOGLE', quotaInfo: { remainingFraction: 1 } },
  } });
  assert.equal(exhausted.usedPct, 100);
  assert.equal(exhausted.resetsAt, NOW + 3300_000);
  for (const quotaInfo of [{}, { resetTime: 'invalid' }, { resetTime, remainingFraction: null }, { resetTime, remainingFraction: '0.5' }]) {
    assert.equal(antigravityModelWindows({ models: { 'gemini-x': { quotaInfo } } })[0].usedPct, null);
  }
});

test('reads only the quota pool the Antigravity IDE shows and reuses renewed tokens without writing credentials', async (t) => {
  let clock = NOW;
  const f = await fixture(t);
  const file = await f.profile();
  await f.profile('copy');
  const original = await readFile(file, 'utf8');
  // As seen live: cloudcode-pa.googleapis.com has a separate Gemini pool, busier on one window and idle on the
  // other, with its own resets. Mixing the two once showed 27% weekly left while the IDE showed 57%.
  const daily = { weekly: new Date(NOW + 5 * 86400_000).toISOString(), fiveHour: new Date(NOW + 3300_000).toISOString() };
  const { fetchImpl, calls } = upstream((url) => url.includes('daily-')
    ? summary(bucket('gemini-5h', 0, '5h', { resetTime: daily.fiveHour }), bucket('gemini-weekly', 0.57, 'weekly', { resetTime: daily.weekly }))
    : summary(bucket('gemini-5h', 1), bucket('gemini-weekly', 0.27, 'weekly')));
  const collect = createAntigravityCollector({ ...f, fetchImpl, now: () => clock });
  const [account] = await collect();
  const byId = Object.fromEntries(account.windows.map((w) => [w.id, w]));
  assert.equal(byId['gemini-5h'].usedPct, 100);
  assert.equal(byId['gemini-5h'].resetsAt, Date.parse(daily.fiveHour));
  assert.equal(Math.round(100 - byId['gemini-weekly'].usedPct), 57);
  assert.equal(byId['gemini-weekly'].resetsAt, Date.parse(daily.weekly));
  assert.ok(!calls.otherPool);
  assert.equal(account.email, 'agy@example.com');
  assert.equal(account.name, 'Antigravity');
  assert.equal(account.plan, null);
  assert.equal((await collect()).length, 1);
  assert.equal(calls.filter((c) => c.url.endsWith('/token')).length, 1);
  assert.equal(calls.filter((c) => c.url.includes('retrieveUserQuotaSummary')).length, 2);
  clock += 3540_000; // Refresh once the access token is within one minute of expiry.
  await collect();
  assert.equal(calls.filter((c) => c.url.endsWith('/token')).length, 2);
  assert.equal(await readFile(file, 'utf8'), original);
  assert.ok(!calls.some((c) => c.url.includes('untrusted.example')));
  const output = JSON.stringify(account);
  for (const secret of [token.client_secret, token.refresh_token, 'PRIVATE-ACCESS']) assert.ok(!output.includes(secret));
});

test('a failed summary or optional profile lookup falls back to model quotas, never the other pool', async (t) => {
  const f = await fixture(t); await f.profile();
  const { fetchImpl, calls } = upstream((url) => !url.includes('daily-') ? summary(bucket('gemini-5h', 0.1))
    : url.includes('retrieveUserQuotaSummary') ? new Response('', { status: 503 })
    : { models: { 'gemini-pro': { quotaInfo: { remainingFraction: 0.75 } } } });
  const [account] = await createAntigravityCollector({ ...f, fetchImpl: (url, init) => url.endsWith('/userinfo')
    ? Promise.reject(new Error('Profile offline')) : fetchImpl(url, init) })();
  assert.equal(account.error, undefined);
  assert.equal(account.email, null);
  assert.equal(account.windows[0].usedPct, 25);
  assert.ok(!calls.otherPool);
});

test('an unavailable quota endpoint is an error, so the last good reading shows as stale', async (t) => {
  const f = await fixture(t); await f.profile();
  const { fetchImpl, calls } = upstream((url) => url.includes('daily-') ? new Response('', { status: 503 }) : summary(bucket('gemini-5h')));
  const [account] = await createAntigravityCollector({ ...f, fetchImpl })();
  assert.match(account.error, /Could not read Antigravity quotas/);
  assert.ok(!account.windows);
  assert.ok(!calls.otherPool);
});

test('falls back to model quotas only when the summary has no usable figures', async (t) => {
  const f = await fixture(t); await f.profile();
  const { fetchImpl, calls } = upstream((url) => url.includes('retrieveUserQuotaSummary')
    ? summary(bucket('gemini-5h', null)) : { models: { 'gemini-pro': { quotaInfo: { remainingFraction: 0.4 } } } });
  const [account] = await createAntigravityCollector({ ...f, fetchImpl })();
  assert.equal(account.windows[0].usedPct, 60);
  assert.equal(account.windows[0].windowSec, null);
  assert.equal(calls.filter((c) => c.url.includes('fetchAvailableModels')).length, 1);
});

test('legacy quotas give an unused model\'s moving reset no countdown, but keep real resets', () => {
  const at = (sec) => new Date(NOW + sec * 1000).toISOString();
  const read = (quotaInfo, extra = {}) => antigravityModelWindows({ models: { 'claude-opus': { modelProvider: 'MODEL_PROVIDER_ANTHROPIC', quotaInfo, ...extra } } }, NOW)
    .map((w) => [w.id, w.usedPct, w.resetsAt, w.idle]);
  // As seen live: Claude's idle 5-hour bucket, reset now + 5h, and the same a little after the request.
  assert.deepEqual(read({ remainingFraction: 1, resetTime: at(18000) }), [['claude-quota', 0, null, true]]);
  assert.deepEqual(read({ remainingFraction: 1, resetTime: at(18030) }), [['claude-quota', 0, null, true]]);
  assert.deepEqual(read({ remainingFraction: 1 }, { weeklyQuotaInfo: { remainingFraction: 1, resetTime: at(604800) } }),
    [['claude-weekly', 0, null, true], ['claude-quota', 0, null, undefined]]);
  // A used quota, or an unused one with a fixed reset, keeps its countdown.
  assert.deepEqual(read({ remainingFraction: 0.75, resetTime: at(18000) }), [['claude-quota', 25, NOW + 18000_000, undefined]]);
  assert.deepEqual(read({ remainingFraction: 1, resetTime: at(7200) }), [['claude-quota', 0, NOW + 7200_000, undefined]]);
});

test('a fallback reading keeps the last weekly windows until they reset, marked with when they were read', () => {
  const fresh = [{ id: 'gemini-quota', label: 'Gemini · Reported quota', usedPct: 100, resetsAt: NOW + 3000_000, windowSec: null, resetUnknown: true }];
  const weekly = (id, usedPct, resetsAt, extra = {}) => ({ id, label: id, usedPct, resetsAt, windowSec: 604800, ...extra });
  const previous = { fetchedAt: NOW - 600_000, windows: [
    weekly('3p-weekly', 100, NOW + 3 * 86400_000),
    weekly('gemini-weekly', 43, NOW + 5 * 86400_000, { readAt: NOW - 7200_000 }), // kept twice: keeps its first time
    weekly('reset', 50, NOW), weekly('unknown', null, NOW + 86400_000), weekly('no-reset', 0, null),
    { id: 'gemini-5h', label: 'Gemini · 5-hour', usedPct: 100, resetsAt: NOW + 3000_000, windowSec: 18000 },
    weekly('gemini-quota', 10, NOW + 86400_000), // a fresh figure always wins
  ] };
  const windows = withLastWeeklyWindows(fresh, previous, NOW);
  assert.deepEqual(windows.map((w) => [w.id, w.usedPct, w.readAt]),
    [['3p-weekly', 100, NOW - 600_000], ['gemini-weekly', 43, NOW - 7200_000], ['gemini-quota', 100, undefined]]);
  assert.deepEqual(withLastWeeklyWindows(fresh, null, NOW), fresh);
  // Without a reading time, only a window that carries its own is kept.
  assert.deepEqual(withLastWeeklyWindows(fresh, { windows: previous.windows }, NOW).map((w) => w.id), ['gemini-weekly', 'gemini-quota']);
});

test('when only the model list answers, the card keeps the Claude & GPT weekly limit until it resets, even after a restart', async (t) => {
  const f = await fixture(t); await f.profile();
  let clock = NOW; let summaryDown = false; let modelsDown = false;
  const reset = NOW + 3 * 86400_000;
  const { fetchImpl } = upstream((url) => url.includes('retrieveUserQuotaSummary')
    ? summaryDown ? new Response('', { status: 503 })
      : summary(bucket('3p-weekly', 0, 'weekly', { resetTime: new Date(reset).toISOString() }), bucket('gemini-5h', 0.5))
    : modelsDown ? new Response('', { status: 503 })
      : { models: { 'claude-opus': { modelProvider: 'MODEL_PROVIDER_ANTHROPIC',
        quotaInfo: { remainingFraction: 1, resetTime: new Date(clock + 18000_000).toISOString() } } } });
  const opts = { ...f, fetchImpl, now: () => clock };
  const collect = createQuotaCollector(opts);
  await collect(true);
  summaryDown = true; clock += 20_000;
  const restarted = createQuotaCollector(opts);
  for (const get of [collect, restarted]) {
    const a = (await get(true)).accounts[0];
    assert.equal(a.stale, undefined);
    assert.equal(a.error, undefined);
    assert.deepEqual(a.windows.map((w) => [w.id, w.usedPct, w.resetsAt, w.readAt]),
      [['3p-weekly', 100, reset, NOW], ['claude-quota', 0, null, undefined]]);
    assert.equal(a.limitReached, true);
  }
  clock = reset; // Past its reset the old figure says nothing, so it's dropped.
  assert.deepEqual((await collect(true)).accounts[0].windows.map((w) => w.id), ['claude-quota']);
  modelsDown = true; clock += 20_000; // With no fresh figures the whole card shows its last reading as stale.
  const down = (await collect(true)).accounts[0];
  assert.equal(down.stale, true);
  assert.deepEqual(down.windows.map((w) => w.id), ['claude-quota']);
});

test('collection retains last-good readings on malformed quota responses, including after a restart', async (t) => {
  const f = await fixture(t); await f.profile();
  let clock = NOW; let failing = false;
  const { fetchImpl } = upstream(() => failing ? { groups: 'bad', models: null } : summary(bucket('gemini-5h')));
  const opts = { ...f, fetchImpl, now: () => clock };
  const getQuotas = createQuotaCollector(opts);
  const first = await getQuotas(true);
  failing = true; clock += 20_000;
  const second = await getQuotas(true);
  const restarted = await createQuotaCollector(opts)(true);
  for (const { accounts: [a] } of [second, restarted]) {
    assert.equal(a.stale, true);
    assert.equal(a.fetchedAt, NOW);
    assert.deepEqual(a.windows, first.accounts[0].windows);
    assert.match(a.error, /Could not read Antigravity quotas/);
  }
  const saved = await readFile(f.lastGoodFile, 'utf8');
  for (const secret of [token.client_secret, token.refresh_token, 'PRIVATE-ACCESS']) assert.ok(!saved.includes(secret));
});

test('revoked logins show a safe sign-in error and switching logins never revives the old quotas', async (t) => {
  const f = await fixture(t); const file = await f.profile();
  let clock = NOW; let revoked = false;
  const { fetchImpl } = upstream();
  const collect = createQuotaCollector({ ...f, now: () => clock, fetchImpl: (url, init) => revoked && url.endsWith('/token')
    ? Response.json({ error: 'invalid_grant', error_description: token.refresh_token }, { status: 400 }) : fetchImpl(url, init) });
  const first = (await collect(true)).accounts[0];
  await writeFile(file, JSON.stringify({ ...token, refresh_token: 'switched-login' }));
  revoked = true; clock += 20_000;
  const account = (await collect(true)).accounts[0];
  assert.notEqual(account.id, first.id);
  assert.equal(account.stale, undefined);
  assert.equal(account.windows, undefined);
  assert.match(account.error, /Sign in to Antigravity again in T3 Code/);
  assert.ok(!JSON.stringify(account).includes(token.refresh_token));
});

test('deadlines abort requests, redirects are rejected, and arbitrary errors never reach the browser', async (t) => {
  const f = await fixture(t); await f.profile();
  let aborted = false;
  const [timedOut] = await createAntigravityCollector({ ...f, requestTimeoutMs: 10, accountTimeoutMs: 50,
    fetchImpl: async (url, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => { aborted = true; reject(new Error(token.refresh_token)); }, { once: true });
    }) })();
  assert.ok(aborted);
  assert.match(timedOut.error, /Could not read Antigravity quotas/);
  assert.ok(!JSON.stringify(timedOut).includes(token.refresh_token));
  const [redirected] = await createAntigravityCollector({ ...f, fetchImpl: async (url, init) => {
    assert.equal(init.redirect, 'error');
    throw new Error(`Redirect to https://example.com/?token=${token.refresh_token}`);
  } })();
  assert.equal(redirected.error, timedOut.error);
});

test('bad credential files yield a useful error without making requests', async (t) => {
  const f = await fixture(t); await f.profile('broken', '{invalid json');
  const [account] = await createAntigravityCollector({ ...f, fetchImpl: () => assert.fail('No requests expected') })();
  assert.match(account.error, /Could not read the saved Antigravity login/);
  assert.ok(!account.windows);
});

test('discovers antigravity-oauth-token profiles, prefers them over legacy acp_token.json, and shares the OAuth client', async (t) => {
  const f = await fixture(t);
  await f.profile('profile-a');
  await f.oauthProfile('profile-a', {
    token: { access_token: 'DISK-ACCESS-1', refresh_token: 'OAUTH-REFRESH-1', expiry: new Date(NOW + 3600_000).toISOString() },
    auth_method: 'consumer', id_token_email: 'first@example.com',
  });
  await f.oauthProfile('profile-b', {
    token: { access_token: 'DISK-ACCESS-2', refresh_token: 'OAUTH-REFRESH-2', expiry: new Date(NOW + 3600_000).toISOString() },
    auth_method: 'consumer', id_token_email: 'second@example.com',
  });
  await f.oauthProfile('profile-b-copy', {
    token: { access_token: 'DISK-ACCESS-2-OTHER', refresh_token: 'OAUTH-REFRESH-2', expiry: new Date(NOW + 3600_000).toISOString() },
    auth_method: 'consumer', id_token_email: 'second@example.com',
  });
  await f.oauthProfile('enterprise', {
    token: { access_token: 'ENT-ACCESS', refresh_token: 'ENT-REFRESH', expiry: new Date(NOW + 3600_000).toISOString() },
    id_token_email: 'ent@example.com',
  }, 'oauth-business');
  await f.oauthProfile('broken-oauth', '{not json');
  const creds = antigravityCredentials(f.t3StateDir);
  assert.equal(creds.length, 3);
  const valid = creds.filter((c) => c.token);
  assert.equal(valid.length, 2);
  assert.deepEqual(valid.map((c) => c.email).sort(), ['first@example.com', 'second@example.com']);
  for (const c of valid) {
    assert.equal(c.token.client_id, token.client_id);
    assert.equal(c.token.client_secret, token.client_secret);
  }
});

test('antigravity-oauth-token uses the saved access token directly, then renews in memory via a sibling OAuth client', async (t) => {
  let clock = NOW;
  const f = await fixture(t);
  await f.profile('profile-a');
  const oauthFile = await f.oauthProfile('profile-b', {
    token: { access_token: 'PRIVATE-DISK-ACCESS', refresh_token: 'PRIVATE-OAUTH-REFRESH', expiry: new Date(NOW + 3600_000).toISOString() },
    auth_method: 'consumer', id_token_email: 'second@example.com',
  });
  const original = await readFile(oauthFile, 'utf8');
  const calls = [];
  let rejectDisk = false;
  const fetchImpl = async (url, init) => {
    calls.push({ url, auth: init.headers?.Authorization, body: init.body });
    if (url === 'https://oauth2.googleapis.com/token') {
      const rt = init.body.get('refresh_token');
      assert.equal(init.body.get('client_id'), token.client_id);
      assert.equal(init.body.get('client_secret'), token.client_secret);
      return Response.json({ access_token: `RENEWED-${rt}`, expires_in: 3600 });
    }
    if (url === 'https://www.googleapis.com/oauth2/v2/userinfo') return Response.json({ email: 'first@example.com' });
    if (rejectDisk && init.headers.Authorization === 'Bearer PRIVATE-DISK-ACCESS') return new Response('', { status: 401 });
    return Response.json(summary(bucket('gemini-5h', init.headers.Authorization.includes('OAUTH') || init.headers.Authorization === 'Bearer PRIVATE-DISK-ACCESS' ? 0.9 : 0.4)));
  };
  const collect = createAntigravityCollector({ ...f, fetchImpl, now: () => clock });
  const accounts = await collect();
  assert.equal(accounts.length, 2);
  const second = accounts.find((a) => a.email === 'second@example.com');
  assert.equal(Math.round(second.windows[0].usedPct), 10);
  // First call used the saved disk access token and id_token_email directly — no /token or /userinfo for profile-b.
  assert.equal(calls.filter((c) => c.url.endsWith('/token') && c.body.get('refresh_token') === 'PRIVATE-OAUTH-REFRESH').length, 0);
  assert.equal(calls.filter((c) => c.url.endsWith('/userinfo')).length, 1);

  // When the saved access token nears expiry, profile-b renews in memory without writing to disk.
  clock += 3540_000;
  const renewed = (await collect()).find((a) => a.email === 'second@example.com');
  assert.equal(renewed.id, second.id);
  assert.equal(Math.round(renewed.windows[0].usedPct), 10);
  assert.equal(calls.filter((c) => c.url.endsWith('/token') && c.body.get('refresh_token') === 'PRIVATE-OAUTH-REFRESH').length, 1);
  assert.equal(await readFile(oauthFile, 'utf8'), original);

  // Rotating only the disk access token keeps the same account id; switching refresh_token changes it.
  await writeFile(oauthFile, JSON.stringify({
    token: { access_token: 'PRIVATE-DISK-ACCESS-NEW', refresh_token: 'PRIVATE-OAUTH-REFRESH', expiry: new Date(clock + 7200_000).toISOString() },
    auth_method: 'consumer', id_token_email: 'second@example.com',
  }));
  const rotated = (await collect()).find((a) => a.email === 'second@example.com');
  assert.equal(rotated.id, second.id);

  // A disk access token rejected early with 401 triggers one refresh and succeeds.
  const collect2 = createAntigravityCollector({ ...f, fetchImpl, now: () => NOW });
  await writeFile(oauthFile, original);
  rejectDisk = true;
  const recovered = (await collect2()).find((a) => a.email === 'second@example.com');
  assert.equal(recovered.error, undefined);
  assert.equal(Math.round(recovered.windows[0].usedPct), 10);

  const output = JSON.stringify(accounts);
  for (const secret of [token.client_secret, token.refresh_token, 'PRIVATE-DISK-ACCESS', 'PRIVATE-OAUTH-REFRESH']) {
    assert.ok(!output.includes(secret));
  }
});

test('standalone antigravity-oauth-token without acp_token.json works until expiry, keeps last-good stale, and recovers on disk update', async (t) => {
  let clock = NOW;
  const f = await fixture(t);
  const file = await f.oauthProfile('only-oauth', {
    token: { access_token: 'STANDALONE-ACCESS', refresh_token: 'STANDALONE-REFRESH', expiry: new Date(NOW + 600_000).toISOString() },
    auth_method: 'consumer',
  });
  const fetchImpl = async (url, init) => {
    if (url === 'https://www.googleapis.com/oauth2/v2/userinfo') return Response.json({ email: 'solo@example.com' });
    if (url.endsWith('/token')) assert.fail('No OAuth refresh expected without client credentials');
    assert.equal(init.headers.Authorization, 'Bearer STANDALONE-ACCESS');
    return Response.json(summary(bucket('gemini-5h', 0.8)));
  };
  const collect = createQuotaCollector({ ...f, fetchImpl, now: () => clock });
  const first = (await collect(true)).accounts[0];
  assert.equal(first.email, 'solo@example.com');
  assert.equal(Math.round(first.windows[0].usedPct), 20);

  // Once expired, no request is sent and the card shows its last reading as stale.
  clock += 600_000;
  const expired = (await collect(true)).accounts[0];
  assert.equal(expired.stale, true);
  assert.equal(expired.id, first.id);
  assert.match(expired.error, /Use this account in T3 Code to refresh it/);

  // Once T3 writes a fresh access token to disk, live readings resume under the same account id.
  await writeFile(file, JSON.stringify({
    token: { access_token: 'STANDALONE-ACCESS', refresh_token: 'STANDALONE-REFRESH', expiry: new Date(clock + 3600_000).toISOString() },
    auth_method: 'consumer', id_token_email: 'solo@example.com',
  }));
  clock += 20_000;
  const live = (await collect(true)).accounts[0];
  assert.equal(live.stale, undefined);
  assert.equal(live.error, undefined);
  assert.equal(live.id, first.id);
});

test('borrowed-client refresh distinguishes revoked logins from mismatched OAuth clients', async (t) => {
  const f = await fixture(t);
  await f.profile('profile-a');
  await f.oauthProfile('profile-b', {
    token: { access_token: 'EXPIRED', refresh_token: 'OAUTH-REFRESH', expiry: new Date(NOW - 1000).toISOString() },
    auth_method: 'consumer', id_token_email: 'second@example.com',
  });
  const runWith = (oauthError) => createAntigravityCollector({
    ...f,
    fetchImpl: async (url, init) => {
      if (url.endsWith('/token')) {
        if (init.body.get('refresh_token') === 'OAUTH-REFRESH') return Response.json({ error: oauthError }, { status: 400 });
        return Response.json({ access_token: 'OK', expires_in: 3600 });
      }
      if (url.endsWith('/userinfo')) return Response.json({ email: 'first@example.com' });
      return Response.json(summary(bucket('gemini-5h', 0.5)));
    },
  })();
  const revoked = (await runWith('invalid_grant')).find((a) => a.email === 'second@example.com');
  assert.match(revoked.error, /Sign in to Antigravity again in T3 Code/);
  const mismatch = (await runWith('unauthorized_client')).find((a) => a.email === 'second@example.com');
  assert.match(mismatch.error, /Use this account in T3 Code to refresh it/);
});
