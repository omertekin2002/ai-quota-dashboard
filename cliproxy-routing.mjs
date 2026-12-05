import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// CLIProxyAPI routing: how the proxy picks which signed-in account serves a new conversation.
// The strategy, session affinity and each account's weight are read and changed through CLIProxyAPI's own
// management API (/v8/management), which only answers on localhost and needs its management key. The proxy
// validates and saves every change itself, to its config and the account's credential file, and applies it
// without a restart, so the dashboard never edits those files.
//
// The page only ever sees the fields below. Credential file names, paths and tokens stay on the server: the page
// names an account by CLIProxyAPI's `auth_index`, and the server maps it back to the credential on each change.

export const STRATEGIES = ['round-robin', 'weighted-round-robin', 'fill-first'];
// CLIProxyAPI accepts up to 1,000,000; a share of new conversations doesn't need more than this. A weight of 0 leaves
// the account out of weighted routing (the other modes ignore weights).
export const MAX_WEIGHT = 100;
const TIMEOUT_MS = 10_000;
const AUTH_INDEX = /^[0-9a-f]{6,64}$/;

// A refused request (status 400), a missing key (503) or a failed proxy call (502). Its message is safe to show.
export class RoutingError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const plain = (v) => v && typeof v === 'object' && !Array.isArray(v);
const PROVIDER_NAMES = { codex: 'ChatGPT', claude: 'Claude', gemini: 'Gemini', antigravity: 'Antigravity' };

// Whether CLIProxyAPI can send a new conversation to this account under `strategy`: it's turned on and, in weighted
// mode, has a weight above 0. A resting account counts, since it comes back by itself.
const usable = (a, strategy) => !a.disabled && (strategy !== 'weighted-round-robin' || a.weight > 0);

// The providers that `before` leaves at least one usable account and `after` leaves none, by name. With none,
// every request for that provider fails, so a change may not do that.
export function providersLeftWithout(before, after) {
  const has = (view) => new Set(view.accounts.filter((a) => usable(a, view.strategy)).map((a) => a.provider));
  const now = has(after);
  return [...has(before)].filter((p) => !now.has(p)).map((p) => PROVIDER_NAMES[p] || p);
}

// One account as the page sees it.
function account(f) {
  const signals = f.quota?.signals || {};
  let limit = null;
  try { limit = JSON.parse(f.status_message || 'null')?.error?.type || null; } catch {}
  return {
    id: String(f.auth_index),
    provider: typeof f.provider === 'string' ? f.provider : typeof f.type === 'string' ? f.type : 'unknown',
    label: f.label || f.email || f.account || 'unnamed account',
    plan: typeof signals['X-Codex-Plan-Type'] === 'string' ? signals['X-Codex-Plan-Type'] : null,
    // Unset means CLIProxyAPI's default of 1; it reads a negative weight as 0.
    weight: Number.isInteger(f.weight) ? Math.max(0, f.weight) : 1,
    weightSet: Number.isInteger(f.weight),
    disabled: f.disabled === true,
    needsSignIn: f.requires_sign_in === true,
    // Skipped for now (usually a usage limit), until restAt when CLIProxyAPI says.
    resting: f.unavailable === true && f.disabled !== true,
    restAt: f.unavailable === true && typeof f.next_retry_after === 'string' ? Date.parse(f.next_retry_after) || null : null,
    restReason: limit === 'usage_limit_reached' ? 'usage limit reached' : f.unavailable === true ? 'failing' : null,
  };
}

export function createCliproxyRouting({
  baseUrl = process.env.CLIPROXY_URL || 'http://127.0.0.1:8317',
  keyFile = process.env.CLIPROXY_MANAGEMENT_KEY_FILE || path.join(os.homedir(), '.config/ai-quota-dashboard/cliproxyapi-management-key'),
  fetchImpl = (...args) => fetch(...args), timeoutMs = TIMEOUT_MS,
} = {}) {
  const base = `${baseUrl.replace(/\/+$/, '')}/v8/management`;

  function readKey() {
    try { return fs.readFileSync(keyFile, 'utf8').trim() || null; } catch { return null; }
  }

  // Calls the management API. Resolves to the parsed body; rejects with a RoutingError whose message holds no
  // body text, since CLIProxyAPI's errors can name files on disk.
  async function call(key, method, route, body) {
    let res;
    try {
      res = await fetchImpl(`${base}${route}`, {
        method,
        headers: { Authorization: `Bearer ${key}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new RoutingError(502, 'CLIProxyAPI didn’t answer');
    }
    if (res.status === 401 || res.status === 403) throw new RoutingError(502, 'CLIProxyAPI refused the management key');
    if (res.status === 404) throw new RoutingError(502, 'CLIProxyAPI’s management API is turned off');
    if (!res.ok) throw new RoutingError(502, `CLIProxyAPI answered HTTP ${res.status}`);
    try { return await res.json(); } catch { throw new RoutingError(502, 'CLIProxyAPI sent an unreadable answer'); }
  }

  async function read(key) {
    const [routing, credentials] = await Promise.all([call(key, 'GET', '/config/routing'), call(key, 'GET', '/credentials')]);
    const files = Array.isArray(credentials?.files) ? credentials.files : [];
    return {
      version: 1, available: true,
      strategy: typeof routing?.strategy === 'string' && routing.strategy ? routing.strategy : 'round-robin',
      sessionAffinity: routing?.['session-affinity'] === true,
      // How long a conversation keeps its account between requests, as CLIProxyAPI writes it (e.g. "1h").
      sessionAffinityTtl: /^(\d+(\.\d+)?(h|m|s|ms))+$/.test(routing?.['session-affinity-ttl'] ?? '') ? routing['session-affinity-ttl'] : null,
      strategies: STRATEGIES, maxWeight: MAX_WEIGHT,
      accounts: files.filter((f) => AUTH_INDEX.test(String(f?.auth_index ?? ''))).map(account),
      names: new Map(files.map((f) => [String(f?.auth_index), f?.name])),
    };
  }

  // The view for the page. A missing key or an unreachable proxy is a reading too, so the page can say which.
  async function get() {
    const key = readKey();
    if (!key) return { version: 1, available: false, problem: 'no-key' };
    try {
      const { names, ...view } = await read(key);
      return view;
    } catch (err) {
      if (!(err instanceof RoutingError)) throw err;
      return { version: 1, available: false, problem: err.message };
    }
  }

  // `changes` is the request body: any of { strategy, sessionAffinity, weights: { <account id>: n },
  // enabled: { <account id>: true|false } }. Throws RoutingError(400) for a bad request before anything is written.
  async function set(changes) {
    if (!plain(changes)) throw new RoutingError(400, 'send a JSON object');
    const entries = Object.entries(changes);
    if (!entries.length) throw new RoutingError(400, 'nothing to change');
    for (const [name] of entries) {
      if (!['strategy', 'sessionAffinity', 'weights', 'enabled'].includes(name)) throw new RoutingError(400, `unknown setting: ${name}`);
    }
    if (Object.hasOwn(changes, 'strategy') && !STRATEGIES.includes(changes.strategy)) {
      throw new RoutingError(400, `strategy must be one of ${STRATEGIES.join(', ')}`);
    }
    if (Object.hasOwn(changes, 'sessionAffinity') && typeof changes.sessionAffinity !== 'boolean') {
      throw new RoutingError(400, 'sessionAffinity must be true or false');
    }
    const perAccount = (name, valid, rule) => {
      if (!Object.hasOwn(changes, name)) return {};
      const value = changes[name];
      if (!plain(value) || !Object.keys(value).length) throw new RoutingError(400, `${name} must be an object of account ids and ${rule}`);
      for (const [id, v] of Object.entries(value)) {
        if (!AUTH_INDEX.test(id)) throw new RoutingError(400, `unknown account: ${id}`);
        if (!valid(v)) throw new RoutingError(400, `${name === 'weights' ? 'a weight' : 'enabled'} must be ${rule}`);
      }
      return value;
    };
    const weights = perAccount('weights', (n) => Number.isInteger(n) && n >= 0 && n <= MAX_WEIGHT, `a whole number from 0 to ${MAX_WEIGHT}`);
    const enabled = perAccount('enabled', (v) => typeof v === 'boolean', 'true or false');
    const key = readKey();
    if (!key) throw new RoutingError(503, 'the dashboard has no CLIProxyAPI management key');

    const { names, ...before } = await read(key);
    for (const id of [...Object.keys(weights), ...Object.keys(enabled)]) {
      if (typeof names.get(id) !== 'string' || !before.accounts.some((a) => a.id === id)) throw new RoutingError(400, `unknown account: ${id}`);
    }
    const after = {
      strategy: changes.strategy ?? before.strategy,
      accounts: before.accounts.map((a) => ({ ...a, weight: weights[a.id] ?? a.weight, disabled: Object.hasOwn(enabled, a.id) ? !enabled[a.id] : a.disabled })),
    };
    const stranded = providersLeftWithout(before, after);
    if (stranded.length) {
      throw new RoutingError(400, `keep at least one ${stranded.join(' and ')} account in use: with none, every request to it fails`);
    }
    // Accounts turned on go first and accounts turned off last, so no moment between the writes has fewer in use.
    const status = (want) => Object.entries(enabled).filter(([, on]) => on === want);
    for (const [id] of status(true)) await call(key, 'PATCH', '/credentials/status', { name: names.get(id), disabled: false });
    for (const [id, n] of Object.entries(weights)) await call(key, 'PATCH', '/credentials/fields', { name: names.get(id), weight: n });
    if (Object.hasOwn(changes, 'strategy')) await call(key, 'PUT', '/config/routing/strategy', changes.strategy);
    if (Object.hasOwn(changes, 'sessionAffinity')) await call(key, 'PUT', '/config/routing/session-affinity', changes.sessionAffinity);
    for (const [id] of status(false)) await call(key, 'PATCH', '/credentials/status', { name: names.get(id), disabled: true });
    return get();
  }

  return { get, set };
}

export const cliproxyRouting = createCliproxyRouting();
