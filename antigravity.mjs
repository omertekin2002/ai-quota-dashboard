// Google Antigravity quotas using the OAuth login saved by T3 Code. No AGY process or
// model turn is needed. Credential files are only read; renewed access tokens stay in memory.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// The Antigravity IDE and the CLI that T3 runs both use this endpoint, so its figures match the IDE.
// cloudcode-pa.googleapis.com keeps a separate Gemini quota pool with its own usage and resets: never
// read it as a fallback or merge it in, or the cards mix windows from two different pools.
const ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com';
const DURATIONS = { '5h': 18000, weekly: 604800 };
const LOGIN_ERROR = 'Google login expired or was revoked. Sign in to Antigravity again in T3 Code.';
const EXPIRED_ERROR = 'Antigravity access token expired. Use this account in T3 Code to refresh it.';
const digest = (s) => crypto.createHash('sha256').update(s).digest('hex');
const nonempty = (s) => typeof s === 'string' && s.trim().length > 0;
const list = (v) => Array.isArray(v) ? v : [];
const time = (v) => typeof v === 'string' && Number.isFinite(Date.parse(v)) ? Date.parse(v) : null;
const fraction = (v) => typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : null;

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

function parseAcpToken(file) {
  const token = readJson(file);
  const valid = Boolean(token && ['client_id', 'client_secret', 'refresh_token'].every((k) => nonempty(token[k])));
  const client = token && nonempty(token.client_id) && nonempty(token.client_secret)
    ? { client_id: token.client_id, client_secret: token.client_secret } : null;
  const project = nonempty(token?.project_id) ? token.project_id : null;
  return { token: valid ? token : null, client, project };
}

function parseOAuthToken(file) {
  const data = readJson(file);
  const tok = data?.token && typeof data.token === 'object' ? data.token : null;
  const accessToken = nonempty(tok?.access_token) ? tok.access_token : null;
  const refreshToken = nonempty(tok?.refresh_token) ? tok.refresh_token : null;
  const expiresAt = time(tok?.expiry);
  const email = nonempty(data?.id_token_email) ? data.id_token_email.trim() : null;
  const project = nonempty(data?.project_id) ? data.project_id : null;
  const valid = Boolean(accessToken || refreshToken);
  return {
    token: valid ? { access_token: accessToken, expires_at: expiresAt, refresh_token: refreshToken } : null,
    email,
    project,
  };
}

export function antigravityCredentials(t3StateDir) {
  const root = path.join(t3StateDir, 'providers', 'antigravity');
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return []; }
  const profiles = [];
  let sharedClient = null;
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(root, entry.name, 'antigravity-acp');
    const authType = readJson(path.join(dir, 'settings.json'))?.auth?.type;
    // The personal token file is not the credential source for enterprise/API-key logins.
    if (authType && authType !== 'oauth-personal') continue;
    const oauthFile = path.join(dir, 'antigravity-oauth-token');
    const acpFile = path.join(dir, 'acp_token.json');
    const oauthExists = fs.existsSync(oauthFile);
    const acpExists = fs.existsSync(acpFile);
    if (!oauthExists && !acpExists) continue;
    const oauth = oauthExists ? parseOAuthToken(oauthFile) : null;
    const acp = acpExists ? parseAcpToken(acpFile) : null;
    // Newer T3 profiles write only antigravity-oauth-token (no client_id/client_secret), while older
    // profiles also saved acp_token.json with the same Antigravity OAuth client. Reuse that client to
    // refresh newer profiles in memory once their saved access token expires.
    if (acp?.client && !sharedClient) sharedClient = acp.client;
    profiles.push({ oauthExists, oauthFile, oauth, acpExists, acpFile, acp });
  }
  const credentials = new Map();
  for (const { oauthExists, oauthFile, oauth, acpFile, acp } of profiles) {
    if (oauth?.token) {
      const client = acp?.client || sharedClient;
      const tok = oauth.token;
      // Include the login, not just the profile path: switching accounts must never revive
      // another account's last-good reading. Identical logins across profiles show once.
      const key = digest(tok.refresh_token
        ? JSON.stringify(['oauth-token', tok.refresh_token])
        : oauth.email ? JSON.stringify(['oauth-email', oauth.email])
        : JSON.stringify(['oauth-access', tok.access_token]));
      const token = client
        ? { ...tok, client_id: client.client_id, client_secret: client.client_secret, borrowed_client: true }
        : tok;
      credentials.set(key, { key, token, project: oauth.project, email: oauth.email });
    } else if (acp?.token) {
      const key = digest(JSON.stringify([acp.token.client_id, acp.token.refresh_token, acp.project]));
      credentials.set(key, { key, token: acp.token, project: acp.project, email: null });
    } else {
      const file = oauthExists ? oauthFile : acpFile;
      const key = digest(file);
      credentials.set(key, { key, token: null, project: null, email: null });
    }
  }
  return [...credentials.values()];
}

function window(id, label, quota, windowSec) {
  const remaining = fraction(quota?.remainingFraction);
  return {
    id, label, usedPct: remaining == null ? null : (1 - remaining) * 100,
    resetsAt: time(quota?.resetTime), windowSec,
    ...(windowSec == null ? { resetUnknown: true } : {}),
  };
}

function mergeWindows(responses) {
  const windows = new Map();
  for (const w of responses.flat()) {
    const previous = windows.get(w.id);
    if (!previous || (w.usedPct != null && (previous.usedPct == null || w.usedPct > previous.usedPct))) windows.set(w.id, w);
  }
  return [...windows.values()].sort((a, b) => (a.windowSec ?? Infinity) - (b.windowSec ?? Infinity) || a.label.localeCompare(b.label));
}

export function antigravitySummaryWindows(summary, requestedAt = Date.now()) {
  const groups = list(summary?.groups).some((g) => list(g?.buckets).length)
    ? summary.groups : [{ buckets: summary?.buckets }];
  const windows = [];
  for (const group of groups) for (const bucket of list(group?.buckets)) {
    if (!bucket || !nonempty(bucket.bucketId) || bucket.disabled) continue;
    const groupName = typeof group.displayName === 'string' ? group.displayName.trim() : '';
    const family = bucket.bucketId.startsWith('gemini-argon-') ? groupName || 'Gemini Argon'
      : bucket.bucketId.startsWith('gemini-') ? 'Gemini'
      : bucket.bucketId.startsWith('3p-') ? 'Claude & GPT (shared)'
      : groupName || bucket.bucketId;
    const duration = Object.hasOwn(DURATIONS, bucket.window) ? DURATIONS[bucket.window] : null;
    const cadence = bucket.window === '5h' ? '5-hour' : bucket.window === 'weekly' ? 'Weekly'
      : typeof bucket.displayName === 'string' ? bucket.displayName : 'Quota';
    const w = window(bucket.bucketId, `${family} · ${cadence}`, bucket, duration);
    // Google gives untouched buckets a moving now+duration reset. That is not a
    // running window, so don't turn it into a countdown or a pace projection.
    if (bucket.remainingFraction === 1 && bucket.description == null && duration && w.resetsAt != null
      && Math.abs(w.resetsAt - requestedAt - duration * 1000) <= 60_000) w.resetsAt = null;
    windows.push(w);
  }
  return mergeWindows([windows]);
}

export function antigravityModelWindows(response, requestedAt = Date.now()) {
  const windows = [];
  if (!response?.models || typeof response.models !== 'object' || Array.isArray(response.models)) return windows;
  for (const [id, model] of Object.entries(response.models)) {
    if (!model || typeof model !== 'object') continue;
    const family = model.modelProvider === 'MODEL_PROVIDER_GOOGLE' || id.startsWith('gemini-') ? 'Gemini'
      : model.modelProvider === 'MODEL_PROVIDER_ANTHROPIC' || id.startsWith('claude-') ? 'Claude'
      : model.modelProvider === 'MODEL_PROVIDER_OPENAI' || id.startsWith('gpt-') ? 'GPT' : null;
    if (!family) continue;
    for (const [key, suffix, label, duration] of [
      ['quotaInfo', 'quota', 'Reported quota', null], ['weeklyQuotaInfo', 'weekly', 'Weekly', 604800],
    ]) {
      const quota = model[key];
      if (!quota) continue;
      // Google leaves out a zero remainingFraction here: a used-up model reports only its reset time.
      const reported = quota.remainingFraction === undefined && time(quota.resetTime) != null ? { ...quota, remainingFraction: 0 } : quota;
      const w = window(`${family.toLowerCase()}-${suffix}`, `${family} · ${label}`, reported, duration);
      // As in the summary, an unused quota gets a moving reset of now plus a window length (Claude's idle
      // 5-hour bucket, for one). It isn't a running window: no countdown, and the page says it starts on first use.
      if (reported.remainingFraction === 1 && w.resetsAt != null
        && Object.values(DURATIONS).some((d) => Math.abs(w.resetsAt - requestedAt - d * 1000) <= 60_000)) {
        Object.assign(w, { resetsAt: null, idle: true });
      }
      windows.push(w);
    }
  }
  return mergeWindows([windows]);
}

// Google's model list has no weekly limits, so a fallback reading would drop them, the Claude & GPT one included.
// Usage only rises until a window resets, so the last reading that had them still holds the least that's used:
// keep its weekly windows until they reset, each marked with when it was read (readAt).
export function withLastWeeklyWindows(windows, previous, at) {
  const have = new Set(windows.map((w) => w.id));
  const kept = list(previous?.windows)
    .filter((w) => w?.windowSec === DURATIONS.weekly && !have.has(w.id) && Number.isFinite(w.usedPct)
      && Number.isFinite(w.resetsAt) && w.resetsAt > at)
    .map((w) => ({ ...w, readAt: Number.isFinite(w.readAt) ? w.readAt : previous.fetchedAt }))
    .filter((w) => Number.isFinite(w.readAt));
  return mergeWindows([windows, kept]);
}

// The options also allow short timeouts in tests. All destinations are fixed, including
// OAuth: token_uri and other URLs in credential files are never followed.
// `previous(id)` returns an account's last successful reading, if any.
export function createAntigravityCollector({ t3StateDir, fetchImpl = fetch, now = Date.now,
  platform = process.platform, requestTimeoutMs = 10_000, accountTimeoutMs = 30_000, previous = () => null }) {
  const accessTokens = new Map();
  const rejectedDiskTokens = new Map();
  async function request(url, init, signal) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    const timer = setTimeout(abort, requestTimeoutMs);
    try {
      const response = await fetchImpl(url, { ...init, redirect: 'error', signal: controller.signal });
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        const oauthError = typeof body?.error === 'string' ? body.error : null;
        throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status, oauthError });
      }
      return await response.json();
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    }
  }

  async function readAccount(cred) {
    const base = { id: `antigravity:${cred.key.slice(0, 24)}`, provider: 'antigravity', name: 'Antigravity',
      email: accessTokens.get(cred.key)?.email || cred.email || null, plan: null, sources: ['T3 Code'] };
    if (!cred.token) return { ...base, error: 'Could not read the saved Antigravity login. Sign in again in T3 Code.' };
    const canRefresh = nonempty(cred.token.client_id) && nonempty(cred.token.client_secret) && nonempty(cred.token.refresh_token);
    const diskToken = nonempty(cred.token.access_token) ? cred.token.access_token : null;
    const diskExpiresAt = Number.isFinite(cred.token.expires_at) ? cred.token.expires_at : null;
    const margin = canRefresh ? 60_000 : 0;
    const usable = (tok, exp) => Boolean(tok) && (exp == null ? !canRefresh : exp > now() + margin);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), accountTimeoutMs);
    const { signal } = controller;
    try {
      const resolveEmail = async (accessToken, current) => {
        if (current) return current;
        // Account email is optional; a profile lookup failure must not block quotas.
        const info = await request('https://www.googleapis.com/oauth2/v2/userinfo', {
          headers: { Authorization: `Bearer ${accessToken}` },
        }, signal).catch(() => null);
        return nonempty(info?.email) ? info.email : null;
      };
      const resolveToken = async (forceRefresh) => {
        let cached = accessTokens.get(cred.key);
        if (!forceRefresh) {
          if (cached && usable(cached.token, cached.expiresAt)) return cached;
          if (diskToken && diskToken !== rejectedDiskTokens.get(cred.key) && usable(diskToken, diskExpiresAt)) {
            const email = await resolveEmail(diskToken, cred.email || cached?.email || null);
            cached = { token: diskToken, expiresAt: diskExpiresAt, email, fromDisk: true };
            accessTokens.set(cred.key, cached);
            return cached;
          }
        }
        accessTokens.delete(cred.key);
        if (!canRefresh) throw new Error(EXPIRED_ERROR);
        let refreshed;
        try {
          refreshed = await request('https://oauth2.googleapis.com/token', {
            method: 'POST', body: new URLSearchParams({ client_id: cred.token.client_id,
              client_secret: cred.token.client_secret, refresh_token: cred.token.refresh_token, grant_type: 'refresh_token' }),
          }, signal);
        } catch (err) {
          if (cred.token.borrowed_client && [400, 401].includes(err?.status) && err?.oauthError !== 'invalid_grant') {
            throw new Error(EXPIRED_ERROR);
          }
          if ([400, 401, 403].includes(err?.status)) throw new Error(LOGIN_ERROR);
          throw err;
        }
        if (!nonempty(refreshed?.access_token) || !Number.isFinite(refreshed.expires_in) || refreshed.expires_in <= 0) {
          throw new Error('Invalid OAuth response');
        }
        const email = await resolveEmail(refreshed.access_token, base.email);
        cached = { token: refreshed.access_token, expiresAt: now() + refreshed.expires_in * 1000, email, fromDisk: false };
        accessTokens.set(cred.key, cached);
        return cached;
      };
      const fetchQuotas = async (accessToken) => {
        const query = async (operation, parse) => {
          try {
            const requestedAt = now();
            const data = await request(`${ENDPOINT}/v1internal:${operation}`, {
              method: 'POST', headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json',
                'User-Agent': `antigravity/hub/2.24.0 (aidev_client; os_type=${platform}; arch=${process.arch}; cl=963137146)` },
              body: JSON.stringify(cred.project ? { project: cred.project } : {}),
            }, signal);
            return { windows: parse(data, requestedAt) };
          } catch (error) { return { windows: [], error }; }
        };
        let result = await query('retrieveUserQuotaSummary', antigravitySummaryWindows);
        if (result.error?.status === 401) throw result.error;
        if (!result.windows.some((w) => w.usedPct != null)) {
          const fallback = await query('fetchAvailableModels', antigravityModelWindows);
          result = { windows: fallback.windows, error: fallback.error || result.error };
          // Only alongside fresh figures: with none, the whole card shows its last reading as stale instead.
          if (result.windows.some((w) => w.usedPct != null)) result.windows = withLastWeeklyWindows(result.windows, previous(base.id), now());
        }
        if (!result.windows.some((w) => w.usedPct != null)) throw result.error || new Error('No quota data');
        return result.windows;
      };
      let cached = await resolveToken(false);
      base.email = cached.email;
      let windows;
      try {
        windows = await fetchQuotas(cached.token);
      } catch (err) {
        if (err?.status === 401 && cached.fromDisk && canRefresh) {
          rejectedDiskTokens.set(cred.key, cached.token);
          cached = await resolveToken(true);
          base.email = cached.email;
          windows = await fetchQuotas(cached.token);
        } else {
          throw err;
        }
      }
      return { ...base, windows, limitReached: windows.some((w) => w.usedPct >= 100) };
    } catch (err) {
      if ([401, 403].includes(err?.status)) accessTokens.delete(cred.key);
      // Never expose response bodies or arbitrary fetch errors: either can contain credentials.
      const error = err?.message === EXPIRED_ERROR || (err?.status === 401 && !canRefresh) ? EXPIRED_ERROR
        : err?.message === LOGIN_ERROR || [401, 403].includes(err?.status) ? LOGIN_ERROR
        : err?.status === 429 ? 'Rate-limited by the usage endpoint; will retry shortly.'
        : 'Could not read Antigravity quotas. Will retry on the next refresh.';
      return { ...base, error };
    } finally { clearTimeout(timer); }
  }

  return async function collectAntigravity() {
    const credentials = antigravityCredentials(t3StateDir);
    const present = new Set(credentials.map((c) => c.key));
    for (const key of accessTokens.keys()) if (!present.has(key)) accessTokens.delete(key);
    for (const key of rejectedDiskTokens.keys()) if (!present.has(key)) rejectedDiskTokens.delete(key);
    // Like the other providers, bound the work by collecting saved logins in order.
    const accounts = [];
    for (const cred of credentials) accounts.push(await readAccount(cred));
    return accounts;
  };
}
