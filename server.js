const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const REQUIRE_SESSION = process.env.ALLOW_DIRECT_POST !== '1';
const GOOGLE_CLIENT_ID = String(process.env.GOOGLE_CLIENT_ID || '').trim();
const SESSION_SECRET = String(process.env.SESSION_SECRET || '').trim();
const COOKIE_SECURE = process.env.COOKIE_SECURE !== '0';
const AUTH_COOKIE = 'dino_session';
const SESSION_TTL_SEC = 30 * 24 * 60 * 60; // 30 days
const DATA_FILE = path.join(__dirname, 'scores.json');
const GHOSTS_FILE = path.join(__dirname, 'ghosts.json');
const HTML_FILE = path.join(__dirname, 'index.html');
const OG_IMAGE_FILE = path.join(__dirname, 'og-image.png');

const AUTH_CONFIGURED = Boolean(GOOGLE_CLIENT_ID && SESSION_SECRET);

// In-memory game sessions (anti-cheat) and IP rate limits
const sessions = new Map(); // sessionId -> { startedAt, ip, used }
const rateLimits = new Map(); // ip -> { count, resetAt }
const SESSION_TTL_MS = 2 * 60 * 60 * 1000; // 2 hours
const RATE_WINDOW_MS = 60 * 1000; // 1 minute
const MAX_POSTS_PER_WINDOW = 30;
const MAX_POINTS_PER_SEC = 23; // Max game speed is ~20.25 pts/sec; small margin for jitter

const ALLOWED_COUNTRIES = new Set([
  'GLOBAL', 'US', 'CN', 'TW', 'HK', 'JP', 'KR', 'SG', 'GB', 'DE', 'FR', 'CA', 'AU', 'BR', 'IN',
]);

const GOOGLE_ISSUERS = new Set(['https://accounts.google.com', 'accounts.google.com']);
const ALLOWED_WEB_ORIGINS = new Set([
  'https://dinodaily.org',
  'https://www.dinodaily.org',
]);

let googleCerts = { keysByKid: new Map(), fetchedAt: 0, ttlMs: 60 * 60 * 1000 };

function getTodayDateStr() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function getWeekStartTimestamp() {
  const now = new Date();
  const day = now.getDay(); // 0 (Sun) - 6 (Sat)
  const diffToMonday = day === 0 ? 6 : day - 1;
  const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - diffToMonday);
  monday.setHours(0, 0, 0, 0);
  return monday.getTime();
}

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length > 0) {
    return fwd.split(',')[0].trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

function checkRateLimit(ip) {
  const now = Date.now();
  const rec = rateLimits.get(ip);
  if (!rec || now >= rec.resetAt) {
    rateLimits.set(ip, { count: 1, resetAt: now + RATE_WINDOW_MS });
    return true;
  }
  if (rec.count >= MAX_POSTS_PER_WINDOW) {
    return false;
  }
  rec.count += 1;
  return true;
}

function cleanupExpiredSessions() {
  const now = Date.now();
  for (const [id, sess] of sessions.entries()) {
    if (now - sess.startedAt > SESSION_TTL_MS || sess.used) {
      sessions.delete(id);
    }
  }
}

function loadScores() {
  try {
    if (!fs.existsSync(DATA_FILE)) return [];
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveScores(scores) {
  const tmpFile = `${DATA_FILE}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(scores, null, 2), 'utf8');
  fs.renameSync(tmpFile, DATA_FILE);
}

function loadGhosts() {
  try {
    if (!fs.existsSync(GHOSTS_FILE)) return {};
    const raw = fs.readFileSync(GHOSTS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function saveGhosts(ghosts) {
  const tmpFile = `${GHOSTS_FILE}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(ghosts), 'utf8');
  fs.renameSync(tmpFile, GHOSTS_FILE);
}

function sanitizeGhostFrames(rawFrames) {
  if (!Array.isArray(rawFrames) || rawFrames.length === 0) return null;
  const maxFrames = 3000;
  const step = rawFrames.length > maxFrames ? Math.ceil(rawFrames.length / maxFrames) : 1;
  const out = [];
  for (let i = 0; i < rawFrames.length && out.length < maxFrames; i += step) {
    const f = rawFrames[i];
    if (!Array.isArray(f) || f.length < 2) continue;
    const d = Math.round(Number(f[0]));
    const y = Math.round(Number(f[1]));
    const dk = f[2] ? 1 : 0;
    if (Number.isFinite(d) && Number.isFinite(y)) {
      out.push([d, y, dk]);
    }
  }
  return out.length > 0 ? out : null;
}

function playerKey(item) {
  const sub = item && item.googleSub ? String(item.googleSub) : '';
  if (sub) return `sub:${sub}`;
  return `name:${String((item && item.name) || '').toLowerCase()}`;
}

function aggregateBestByPlayer(entries) {
  const map = new Map();
  for (const item of entries) {
    const key = playerKey(item);
    const prev = map.get(key);
    if (!prev || item.score > prev.score || (item.score === prev.score && item.createdAt < prev.createdAt)) {
      map.set(key, item);
    }
  }
  return Array.from(map.values()).sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.createdAt - b.createdAt;
  });
}

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
}

function sendJson(res, statusCode, payload, extraHeaders) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    ...corsHeaders(),
    ...(extraHeaders || {}),
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 256 * 1024) {
        reject(new Error('Payload too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function parseCookies(req) {
  const header = req.headers.cookie;
  const out = {};
  if (typeof header !== 'string' || !header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function signSession(user) {
  if (!SESSION_SECRET) throw new Error('SESSION_SECRET missing');
  const payload = {
    sub: user.sub,
    name: user.name,
    picture: user.picture || '',
    email: user.email || '',
    exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SEC,
  };
  const body = b64url(JSON.stringify(payload));
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function verifySessionToken(token) {
  if (!SESSION_SECRET || typeof token !== 'string') return null;
  const dot = token.lastIndexOf('.');
  if (dot < 1) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(body).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!payload || typeof payload.sub !== 'string' || !payload.sub) return null;
    if (!Number.isFinite(payload.exp) || payload.exp < Math.floor(Date.now() / 1000)) return null;
    return {
      sub: payload.sub,
      name: String(payload.name || '').slice(0, 80),
      picture: String(payload.picture || '').slice(0, 500),
      email: String(payload.email || '').slice(0, 254),
    };
  } catch {
    return null;
  }
}

function getSessionUser(req) {
  const token = parseCookies(req)[AUTH_COOKIE];
  return token ? verifySessionToken(token) : null;
}

function publicUser(user) {
  if (!user) return null;
  return {
    name: user.name || '',
    picture: user.picture || '',
    email: user.email || '',
  };
}

function cookieHeader(value, maxAge) {
  const parts = [
    `${AUTH_COOKIE}=${encodeURIComponent(value)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (COOKIE_SECURE) parts.push('Secure');
  if (Number.isFinite(maxAge)) parts.push(`Max-Age=${maxAge}`);
  return parts.join('; ');
}

function isAllowedRequestOrigin(req) {
  const origin = req.headers.origin;
  if (typeof origin === 'string' && origin) {
    if (ALLOWED_WEB_ORIGINS.has(origin)) return true;
    // Local/dev: allow same-host origins (http://127.0.0.1:PORT)
    try {
      const u = new URL(origin);
      const host = req.headers.host || '';
      if ((u.hostname === '127.0.0.1' || u.hostname === 'localhost') && `${u.hostname}${u.port ? ':' + u.port : ''}` === host) {
        return true;
      }
    } catch {
      return false;
    }
    return false;
  }
  // Same-origin POSTs should include Origin; reject if missing on auth routes
  return false;
}

function httpsGetJson(url) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: 8000 }, (res) => {
      let data = '';
      res.on('data', (chunk) => {
        data += chunk;
        if (data.length > 1024 * 1024) {
          req.destroy();
          reject(new Error('Response too large'));
        }
      });
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, headers: res.headers, json: JSON.parse(data) });
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('Request timed out'));
    });
  });
}

function parseCacheTtlMs(headers, fallbackMs) {
  const cc = String((headers && headers['cache-control']) || '');
  const m = /max-age=(\d+)/i.exec(cc);
  if (m) return Math.max(60 * 1000, Math.min(24 * 60 * 60 * 1000, Number(m[1]) * 1000));
  return fallbackMs;
}

async function getGooglePublicKey(kid) {
  const now = Date.now();
  if (kid && googleCerts.keysByKid.has(kid) && now - googleCerts.fetchedAt < googleCerts.ttlMs) {
    return googleCerts.keysByKid.get(kid);
  }
  const fresh = now - googleCerts.fetchedAt > googleCerts.ttlMs || !googleCerts.keysByKid.has(kid);
  if (fresh) {
    const res = await httpsGetJson('https://www.googleapis.com/oauth2/v3/certs');
    if (!res.json || !Array.isArray(res.json.keys)) {
      throw new Error('Could not load Google signing keys');
    }
    const next = new Map();
    for (const jwk of res.json.keys) {
      if (!jwk || jwk.kty !== 'RSA' || !jwk.kid) continue;
      try {
        next.set(jwk.kid, crypto.createPublicKey({ key: jwk, format: 'jwk' }));
      } catch {
        // skip unusable keys
      }
    }
    if (next.size === 0) throw new Error('No Google signing keys');
    googleCerts = {
      keysByKid: next,
      fetchedAt: Date.now(),
      ttlMs: parseCacheTtlMs(res.headers, 60 * 60 * 1000),
    };
  }
  return kid ? googleCerts.keysByKid.get(kid) || null : null;
}

function decodeJwtPart(part) {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
}

async function verifyGoogleIdToken(idToken) {
  if (typeof idToken !== 'string' || idToken.length < 20 || idToken.length > 8192) {
    throw new Error('Invalid ID token');
  }
  const parts = idToken.split('.');
  if (parts.length !== 3) throw new Error('Invalid ID token');
  let header;
  let payload;
  try {
    header = decodeJwtPart(parts[0]);
    payload = decodeJwtPart(parts[1]);
  } catch {
    throw new Error('Invalid ID token');
  }
  if (header.alg !== 'RS256' || !header.kid) throw new Error('Invalid ID token algorithm');
  const key = await getGooglePublicKey(header.kid);
  if (!key) throw new Error('Unknown token signing key');
  const ok = crypto.createVerify('RSA-SHA256')
    .update(`${parts[0]}.${parts[1]}`)
    .verify(key, Buffer.from(parts[2], 'base64url'));
  if (!ok) throw new Error('Invalid ID token signature');
  const now = Math.floor(Date.now() / 1000);
  if (!GOOGLE_ISSUERS.has(payload.iss)) throw new Error('Invalid token issuer');
  if (payload.aud !== GOOGLE_CLIENT_ID) throw new Error('Invalid token audience');
  if (!payload.sub || typeof payload.sub !== 'string') throw new Error('Invalid token subject');
  if (!Number.isFinite(payload.exp) || payload.exp < now - 30) throw new Error('Token expired');
  if (Number.isFinite(payload.nbf) && payload.nbf > now + 30) throw new Error('Token not yet valid');
  if (Number.isFinite(payload.iat) && payload.iat > now + 60) throw new Error('Invalid token issue time');
  const email = typeof payload.email === 'string' ? payload.email : '';
  if (payload.email_verified === false && email) {
    // Still allow login by sub; do not surface an unverified email
  }
  const name = String(payload.name || payload.given_name || email.split('@')[0] || 'Google Player').trim();
  return {
    sub: payload.sub,
    name: name.slice(0, 80),
    picture: typeof payload.picture === 'string' ? payload.picture : '',
    email: payload.email_verified === false ? '' : email,
  };
}

function displayNameFrom(bodyName, sessionUser) {
  const requested = String(bodyName || '').trim().slice(0, 20);
  if (requested) return requested;
  if (sessionUser && sessionUser.name) return String(sessionUser.name).trim().slice(0, 20) || 'Google Player';
  return '';
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = urlObj.pathname;

  // CORS preflight
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders());
    res.end();
    return;
  }

  // Serve index.html
  if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
    try {
      const html = fs.readFileSync(HTML_FILE, 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
    } catch {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('index.html not found');
    }
    return;
  }

  // Serve og-image.png only (no general static file server)
  if (req.method === 'GET' && pathname === '/og-image.png') {
    try {
      const img = fs.readFileSync(OG_IMAGE_FILE);
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Content-Length': img.length,
        'Cache-Control': 'public, max-age=86400',
      });
      res.end(img);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    }
    return;
  }

  // GET /api/health
  if (req.method === 'GET' && pathname === '/api/health') {
    return sendJson(res, 200, {
      ok: true,
      date: getTodayDateStr(),
      time: Date.now(),
      antiCheat: REQUIRE_SESSION,
    });
  }

  // GET /api/auth/config — public client id only, never the secret
  if (req.method === 'GET' && pathname === '/api/auth/config') {
    return sendJson(res, 200, {
      ok: true,
      configured: AUTH_CONFIGURED,
      clientId: AUTH_CONFIGURED ? GOOGLE_CLIENT_ID : '',
    });
  }

  // GET /api/auth/me
  if (req.method === 'GET' && pathname === '/api/auth/me') {
    const user = getSessionUser(req);
    return sendJson(res, 200, { ok: true, user: publicUser(user) });
  }

  // POST /api/auth/google { idToken }
  if (req.method === 'POST' && pathname === '/api/auth/google') {
    if (!checkRateLimit(getClientIp(req))) {
      return sendJson(res, 429, { ok: false, error: 'Too many requests, please wait a moment' });
    }
    if (!AUTH_CONFIGURED) {
      return sendJson(res, 503, { ok: false, error: 'Google sign-in is not configured' });
    }
    if (!isAllowedRequestOrigin(req)) {
      return sendJson(res, 403, { ok: false, error: 'Invalid request origin' });
    }
    try {
      const body = await readJsonBody(req);
      const idToken = typeof body.idToken === 'string' ? body.idToken.trim() : '';
      const googleUser = await verifyGoogleIdToken(idToken);
      const token = signSession(googleUser);
      return sendJson(res, 200, { ok: true, user: publicUser(googleUser) }, {
        'Set-Cookie': cookieHeader(token, SESSION_TTL_SEC),
      });
    } catch (err) {
      return sendJson(res, 401, { ok: false, error: err.message || 'Google sign-in failed' });
    }
  }

  // POST /api/auth/logout
  if (req.method === 'POST' && pathname === '/api/auth/logout') {
    return sendJson(res, 200, { ok: true }, {
      'Set-Cookie': cookieHeader('', 0),
    });
  }

  // POST /api/sessions/start (Anti-cheat one-time run token)
  if (req.method === 'POST' && pathname === '/api/sessions/start') {
    cleanupExpiredSessions();
    const sessionId = crypto.randomBytes(16).toString('hex');
    const startedAt = Date.now();
    sessions.set(sessionId, { startedAt, ip: getClientIp(req), used: false });
    return sendJson(res, 201, { ok: true, sessionId, startedAt });
  }

  // GET /api/leaderboard/today?limit=20&date=YYYY-MM-DD
  if (req.method === 'GET' && pathname === '/api/leaderboard/today') {
    const limit = Math.min(100, Math.max(1, parseInt(urlObj.searchParams.get('limit') || '20', 10) || 20));
    const dateParam = urlObj.searchParams.get('date');
    const date = dateParam && /^\d{4}-\d{2}-\d{2}$/.test(dateParam) ? dateParam : getTodayDateStr();

    const all = loadScores();
    const todayEntries = all.filter((s) => s.date === date);
    const ranked = aggregateBestByPlayer(todayEntries);

    return sendJson(res, 200, {
      type: 'today',
      date,
      totalPlayers: ranked.length,
      entries: ranked.slice(0, limit).map((e, i) => ({
        rank: i + 1,
        name: e.name,
        country: e.country,
        mode: e.mode,
        score: e.score,
        date: e.date,
        createdAt: e.createdAt,
        id: e.id,
        signedIn: Boolean(e.googleSub),
      })),
    });
  }

  // GET /api/leaderboard/week?limit=20
  if (req.method === 'GET' && pathname === '/api/leaderboard/week') {
    const limit = Math.min(100, Math.max(1, parseInt(urlObj.searchParams.get('limit') || '20', 10) || 20));
    const weekStart = getWeekStartTimestamp();

    const all = loadScores();
    const weekEntries = all.filter((s) => (s.createdAt || 0) >= weekStart);
    const ranked = aggregateBestByPlayer(weekEntries);

    return sendJson(res, 200, {
      type: 'week',
      weekStart,
      totalPlayers: ranked.length,
      entries: ranked.slice(0, limit).map((e, i) => ({
        rank: i + 1,
        name: e.name,
        country: e.country,
        mode: e.mode,
        score: e.score,
        date: e.date,
        createdAt: e.createdAt,
        id: e.id,
        signedIn: Boolean(e.googleSub),
      })),
    });
  }

  // GET /api/leaderboard/total?limit=20
  if (req.method === 'GET' && pathname === '/api/leaderboard/total') {
    const limit = Math.min(100, Math.max(1, parseInt(urlObj.searchParams.get('limit') || '20', 10) || 20));
    const all = loadScores();
    const ranked = aggregateBestByPlayer(all);

    return sendJson(res, 200, {
      type: 'total',
      totalPlayers: ranked.length,
      entries: ranked.slice(0, limit).map((e, i) => ({
        rank: i + 1,
        name: e.name,
        country: e.country,
        mode: e.mode,
        score: e.score,
        date: e.date,
        createdAt: e.createdAt,
        id: e.id,
        signedIn: Boolean(e.googleSub),
      })),
    });
  }

  // GET /api/ghost/today?date=YYYY-MM-DD (Top Daily Challenge ghost replay)
  if (req.method === 'GET' && pathname === '/api/ghost/today') {
    const dateParam = urlObj.searchParams.get('date');
    const date = dateParam && /^\d{4}-\d{2}-\d{2}$/.test(dateParam) ? dateParam : getTodayDateStr();
    const ghosts = loadGhosts();
    const ghost = ghosts[date] || null;
    return sendJson(res, 200, { ok: true, date, ghost });
  }

  // GET /api/stats
  if (req.method === 'GET' && pathname === '/api/stats') {
    const date = getTodayDateStr();
    const weekStart = getWeekStartTimestamp();
    const all = loadScores();
    const todayEntries = all.filter((s) => s.date === date);
    const weekEntries = all.filter((s) => (s.createdAt || 0) >= weekStart);
    return sendJson(res, 200, {
      date,
      totalRuns: all.length,
      todayRuns: todayEntries.length,
      weekRuns: weekEntries.length,
      totalPlayers: aggregateBestByPlayer(all).length,
      todayPlayers: aggregateBestByPlayer(todayEntries).length,
      weekPlayers: aggregateBestByPlayer(weekEntries).length,
    });
  }

  // POST /api/scores
  if (req.method === 'POST' && pathname === '/api/scores') {
    const ip = getClientIp(req);
    if (!checkRateLimit(ip)) {
      return sendJson(res, 429, { ok: false, error: 'Too many requests, please wait a moment' });
    }

    try {
      const body = await readJsonBody(req);
      const sessionUser = getSessionUser(req);
      const name = displayNameFrom(body.name, sessionUser);
      const score = Math.floor(Number(body.score));
      const rawCountry = String(body.country || 'GLOBAL').toUpperCase();
      const country = ALLOWED_COUNTRIES.has(rawCountry) ? rawCountry : 'GLOBAL';
      const date = getTodayDateStr();

      if (!name) {
        return sendJson(res, 400, { ok: false, error: 'name is required' });
      }
      if (!Number.isFinite(score) || score < 0 || score > 99999) {
        return sendJson(res, 400, { ok: false, error: 'score must be a valid integer between 0 and 99999' });
      }

      // Never trust a client-supplied googleSub
      if (Object.prototype.hasOwnProperty.call(body, 'googleSub') && !sessionUser) {
        // Ignore spoof attempts; guests stay name-keyed
      }

      // Anti-cheat session & elapsed-time validation
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
      if (REQUIRE_SESSION) {
        const sess = sessions.get(sessionId);
        if (!sess || sess.used) {
          return sendJson(res, 403, {
            ok: false,
            error: 'Valid sessionId required (call POST /api/sessions/start before playing)',
          });
        }
        const elapsedSec = Math.max(0, (Date.now() - sess.startedAt) / 1000);
        const maxPlausibleScore = Math.ceil(elapsedSec * MAX_POINTS_PER_SEC + 35);
        if (score > maxPlausibleScore) {
          sess.used = true;
          return sendJson(res, 422, {
            ok: false,
            error: 'Score rejected by anti-cheat duration check',
          });
        }
        sess.used = true;
      }

      const all = loadScores();
      const mode = body.mode === 'classic' ? 'classic' : 'daily';
      const entry = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        name,
        country,
        mode,
        score,
        date,
        createdAt: Date.now(),
      };
      if (sessionUser) {
        entry.googleSub = sessionUser.sub;
      }
      all.push(entry);
      saveScores(all);

      // Save top ghost replay for today's Daily Challenge
      if (mode === 'daily' && Array.isArray(body.ghost)) {
        const cleanGhost = sanitizeGhostFrames(body.ghost);
        if (cleanGhost) {
          const ghosts = loadGhosts();
          const currentBest = ghosts[date];
          if (!currentBest || score > currentBest.score) {
            ghosts[date] = {
              name,
              country,
              score,
              date,
              frames: cleanGhost,
              updatedAt: Date.now(),
            };
            if (sessionUser) ghosts[date].googleSub = sessionUser.sub;
            saveGhosts(ghosts);
          }
        }
      }

      const weekStart = getWeekStartTimestamp();
      const todayRanked = aggregateBestByPlayer(all.filter((s) => s.date === date));
      const weekRanked = aggregateBestByPlayer(all.filter((s) => (s.createdAt || 0) >= weekStart));
      const totalRanked = aggregateBestByPlayer(all);
      const key = playerKey(entry);
      const todayIdx = todayRanked.findIndex((e) => playerKey(e) === key);
      const weekIdx = weekRanked.findIndex((e) => playerKey(e) === key);
      const totalIdx = totalRanked.findIndex((e) => playerKey(e) === key);

      return sendJson(res, 201, {
        ok: true,
        entry: {
          id: entry.id,
          name: entry.name,
          country: entry.country,
          mode: entry.mode,
          score: entry.score,
          date: entry.date,
          createdAt: entry.createdAt,
          signedIn: Boolean(entry.googleSub),
        },
        todayRank: todayIdx >= 0 ? todayIdx + 1 : null,
        weekRank: weekIdx >= 0 ? weekIdx + 1 : null,
        totalRank: totalIdx >= 0 ? totalIdx + 1 : null,
        todayBest: todayIdx >= 0 ? todayRanked[todayIdx].score : score,
        weekBest: weekIdx >= 0 ? weekRanked[weekIdx].score : score,
        totalBest: totalIdx >= 0 ? totalRanked[totalIdx].score : score,
      });
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message || 'Bad Request' });
    }
  }

  sendJson(res, 404, { ok: false, error: 'Not Found' });
});

if (require.main === module) {
  server.listen(PORT, HOST, () => {
    console.log(`Chrome Dino server running at http://localhost:${PORT}`);
    console.log(`Anti-cheat session check: ${REQUIRE_SESSION ? 'ENABLED' : 'DISABLED'}`);
    console.log(`Google sign-in: ${AUTH_CONFIGURED ? 'ENABLED' : 'NOT CONFIGURED'}`);
    console.log(`API endpoints:`);
    console.log(`  GET  http://localhost:${PORT}/api/health`);
    console.log(`  GET  http://localhost:${PORT}/api/auth/config`);
    console.log(`  GET  http://localhost:${PORT}/api/auth/me`);
    console.log(`  POST http://localhost:${PORT}/api/auth/google`);
    console.log(`  POST http://localhost:${PORT}/api/auth/logout`);
    console.log(`  POST http://localhost:${PORT}/api/sessions/start`);
    console.log(`  GET  http://localhost:${PORT}/api/leaderboard/today`);
    console.log(`  GET  http://localhost:${PORT}/api/leaderboard/week`);
    console.log(`  GET  http://localhost:${PORT}/api/leaderboard/total`);
    console.log(`  GET  http://localhost:${PORT}/api/ghost/today`);
    console.log(`  POST http://localhost:${PORT}/api/scores`);
    console.log(`  GET  http://localhost:${PORT}/api/stats`);
  });
}

module.exports = {
  server,
  playerKey,
  aggregateBestByPlayer,
  signSession,
  verifySessionToken,
  parseCookies,
  AUTH_COOKIE,
};
