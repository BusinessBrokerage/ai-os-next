import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';

const GITHUB_AUTHORIZE_URL = 'https://github.com/login/oauth/authorize';
const GITHUB_TOKEN_URL = 'https://github.com/login/oauth/access_token';
const GITHUB_USER_URL = 'https://api.github.com/user';
const GITHUB_SCOPE = 'repo workflow read:user';

const STATE_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING_STATES = 1000;
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 5000;

export const STATE_COOKIE_NAME = 'oauth_state_nonce';
export const SESSION_COOKIE_NAME = 'oauth_session';

const globalStore = globalThis;
const pendingStates = (globalStore.__aiOsOAuthStates ??= new Map());
const sessions = (globalStore.__aiOsOAuthSessions ??= new Map());

const BASE_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: true,
  sameSite: 'none',
  path: '/',
};

const STATE_COOKIE_BASE = {
  httpOnly: true,
  secure: true,
  sameSite: 'none',
  path: '/auth/callback',
};

export function getAppUrl() {
  const raw = String(process.env.APP_URL || 'http://localhost:3000').trim();
  return raw.replace(/\/+$/, '');
}

export function getExpectedOrigin() {
  try {
    return new URL(getAppUrl()).origin;
  } catch {
    return 'http://localhost:3000';
  }
}

export function getRedirectUri() {
  return `${getAppUrl()}/auth/callback`;
}

export function isOAuthConfigured() {
  return Boolean(
    String(process.env.GITHUB_CLIENT_ID || '').trim() &&
      String(process.env.GITHUB_CLIENT_SECRET || '').trim()
  );
}

export function isAllowedRequestOrigin(originHeader) {
  if (!originHeader || typeof originHeader !== 'string') return false;
  return originHeader === getExpectedOrigin();
}

export function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawVal = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(rawVal);
    } catch {
      out[key] = rawVal;
    }
  }
  return out;
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function pruneMap(map, maxEntries) {
  const now = Date.now();
  for (const [k, v] of map.entries()) {
    if (!v || v.expiresAt <= now) map.delete(k);
  }
  while (map.size >= maxEntries) {
    const oldest = map.keys().next().value;
    if (!oldest) break;
    map.delete(oldest);
  }
}

export function createOAuthState() {
  pruneMap(pendingStates, MAX_PENDING_STATES);
  const state = crypto.randomBytes(32).toString('hex');
  const nonce = crypto.randomBytes(32).toString('hex');
  pendingStates.set(state, {
    nonceHash: sha256Hex(nonce),
    expiresAt: Date.now() + STATE_TTL_MS,
  });
  return { state, nonce };
}

export function consumeOAuthState(incomingState, cookieNonce) {
  if (!incomingState || !cookieNonce) return false;
  const entry = pendingStates.get(incomingState);
  if (!entry) return false;
  pendingStates.delete(incomingState);
  if (entry.expiresAt <= Date.now()) return false;

  const expected = Buffer.from(entry.nonceHash, 'utf8');
  const actual = Buffer.from(sha256Hex(cookieNonce), 'utf8');
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

export function getSessionFromRequest(req) {
  const cookies = parseCookies(req?.headers?.cookie);
  const sid = cookies[SESSION_COOKIE_NAME];
  if (!sid) return null;
  const entry = sessions.get(sid);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    sessions.delete(sid);
    return null;
  }
  return { sid, ...entry };
}

export function saveSession(sid, data) {
  pruneMap(sessions, MAX_SESSIONS);
  sessions.set(sid, {
    accessToken: data.accessToken,
    login: data.login || '',
    avatarUrl: data.avatarUrl || '',
    cacheKey: sha256Hex(sid).slice(0, 12),
    expiresAt: Date.now() + SESSION_TTL_MS,
  });
}

export function deleteSession(sid) {
  if (sid) sessions.delete(sid);
}

function safeAvatarUrl(raw) {
  try {
    const u = new URL(String(raw || ''));
    if (u.protocol !== 'https:') return '';
    if (u.hostname.toLowerCase().endsWith('githubusercontent.com')) return u.toString();
    return '';
  } catch {
    return '';
  }
}

export function renderOAuthCallbackHtml(success, errorMessage) {
  const payload = success
    ? { type: 'OAUTH_AUTH_SUCCESS' }
    : { type: 'OAUTH_AUTH_ERROR', error: String(errorMessage || 'Authentication failed').slice(0, 180) };
  const safeJson = JSON.stringify(payload).replace(/</g, '\\u003c');
  const statusText = success
    ? 'GitHub connected successfully. This window will close automatically.'
    : 'GitHub sign-in failed. You can close this window and try again.';

  return `<!doctype html>
<html>
  <head><meta charset="utf-8" /><title>GitHub Sign-In</title></head>
  <body style="font-family:system-ui,sans-serif;background:#05070c;color:#f8fafc;padding:28px;text-align:center">
    <script>
      (function () {
        var msg = ${safeJson};
        if (window.opener) {
          window.opener.postMessage(msg, window.location.origin);
          window.close();
        } else {
          window.location.href = '/';
        }
      })();
    </script>
    <p>${statusText}</p>
  </body>
</html>`;
}

export function registerGithubOAuthRoutes(app) {
  app.get('/api/auth/url', (_req, res) => {
    const clientId = String(process.env.GITHUB_CLIENT_ID || '').trim();
    const clientSecret = String(process.env.GITHUB_CLIENT_SECRET || '').trim();
    if (!clientId || !clientSecret) {
      return res.status(400).json({
        ok: false,
        configured: false,
        error: 'Add GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET in Settings ΓåÆ Secrets first.',
        callback_url: getRedirectUri(),
      });
    }

    const { state, nonce } = createOAuthState();
    res.cookie(STATE_COOKIE_NAME, nonce, {
      ...STATE_COOKIE_BASE,
      maxAge: STATE_TTL_MS,
    });

    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: getRedirectUri(),
      response_type: 'code',
      scope: GITHUB_SCOPE,
      state,
    });

    return res.json({
      ok: true,
      url: `${GITHUB_AUTHORIZE_URL}?${params.toString()}`,
    });
  });

  app.get(['/auth/callback', '/auth/callback/'], async (req, res) => {
    const cookies = parseCookies(req.headers.cookie);
    const error = typeof req.query.error === 'string' ? req.query.error : '';
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    const stateNonce = cookies[STATE_COOKIE_NAME];

    res.clearCookie(STATE_COOKIE_NAME, STATE_COOKIE_BASE);

    if (error || !code || !consumeOAuthState(state, stateNonce)) {
      return res
        .status(400)
        .type('html')
        .send(renderOAuthCallbackHtml(false, error || 'Invalid or expired sign-in state. Please try again.'));
    }

    try {
      const tokenResp = await fetch(GITHUB_TOKEN_URL, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'ai-os-studio/2.4',
        },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: String(process.env.GITHUB_CLIENT_ID || '').trim(),
          client_secret: String(process.env.GITHUB_CLIENT_SECRET || '').trim(),
          code,
          redirect_uri: getRedirectUri(),
        }),
        signal: AbortSignal.timeout(10000),
      });

      const tokenText = await tokenResp.text();
      let tokenData = null;
      try {
        tokenData = JSON.parse(tokenText);
      } catch {
        tokenData = null;
      }

      if (!tokenResp.ok || !tokenData?.access_token) {
        const msg = tokenData?.error_description || tokenData?.error || 'GitHub token exchange failed.';
        return res.status(400).type('html').send(renderOAuthCallbackHtml(false, msg));
      }

      let login = '';
      let avatarUrl = '';
      try {
        const userResp = await fetch(GITHUB_USER_URL, {
          headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${tokenData.access_token}`,
            'User-Agent': 'ai-os-studio/2.4',
            'X-GitHub-Api-Version': '2022-11-28',
          },
          signal: AbortSignal.timeout(8000),
        });
        if (userResp.ok) {
          const u = await userResp.json();
          login = String(u?.login || '');
          avatarUrl = safeAvatarUrl(u?.avatar_url);
        }
      } catch {
        // Non-fatal: still create authenticated session
      }

      const sid = crypto.randomBytes(32).toString('hex');
      saveSession(sid, {
        accessToken: tokenData.access_token,
        login,
        avatarUrl,
      });

      res.cookie(SESSION_COOKIE_NAME, sid, {
        ...BASE_COOKIE_OPTIONS,
        maxAge: SESSION_TTL_MS,
      });

      return res.status(200).type('html').send(renderOAuthCallbackHtml(true));
    } catch (err) {
      console.error('GitHub OAuth callback error:', err?.message || err);
      // Avoid 502/503/504 (intercepted by AI Studio proxy warmup page)
      return res.status(500).type('html').send(renderOAuthCallbackHtml(false, 'GitHub sign-in failed.'));
    }
  });

  app.get('/api/auth/status', (req, res) => {
    const sess = getSessionFromRequest(req);
    const hasPat = Boolean(String(process.env.GITHUB_TOKEN || '').trim());
    return res.json({
      configured: isOAuthConfigured(),
      connected: Boolean(sess),
      auth_mode: sess ? 'oauth' : hasPat ? 'pat' : 'public',
      has_pat_fallback: hasPat,
      callback_url: getRedirectUri(),
      user: sess
        ? {
            login: sess.login,
            avatar_url: sess.avatarUrl,
          }
        : null,
    });
  });

  app.post('/api/auth/logout', (req, res) => {
    if (!isAllowedRequestOrigin(req.headers.origin)) {
      return res.status(403).json({ ok: false, error: 'Forbidden origin.' });
    }
    const sess = getSessionFromRequest(req);
    if (sess) deleteSession(sess.sid);
    res.clearCookie(SESSION_COOKIE_NAME, BASE_COOKIE_OPTIONS);
    return res.json({ ok: true });
  });
}
