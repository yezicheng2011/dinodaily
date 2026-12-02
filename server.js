const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const REQUIRE_SESSION = process.env.ALLOW_DIRECT_POST !== '1';
const DATA_FILE = path.join(__dirname, 'scores.json');
const GHOSTS_FILE = path.join(__dirname, 'ghosts.json');
const HTML_FILE = path.join(__dirname, 'index.html');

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

function aggregateBestByPlayer(entries) {
  const map = new Map();
  for (const item of entries) {
    const key = String(item.name || '').toLowerCase();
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

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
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

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = urlObj.pathname;

  // CORS preflight
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    });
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

  // GET /api/health
  if (req.method === 'GET' && pathname === '/api/health') {
    return sendJson(res, 200, {
      ok: true,
      date: getTodayDateStr(),
      time: Date.now(),
      antiCheat: REQUIRE_SESSION,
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
      entries: ranked.slice(0, limit).map((e, i) => ({ rank: i + 1, ...e })),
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
      entries: ranked.slice(0, limit).map((e, i) => ({ rank: i + 1, ...e })),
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
      entries: ranked.slice(0, limit).map((e, i) => ({ rank: i + 1, ...e })),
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
      const name = String(body.name || '').trim().slice(0, 20);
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
            saveGhosts(ghosts);
          }
        }
      }

      const weekStart = getWeekStartTimestamp();
      const todayRanked = aggregateBestByPlayer(all.filter((s) => s.date === date));
      const weekRanked = aggregateBestByPlayer(all.filter((s) => (s.createdAt || 0) >= weekStart));
      const totalRanked = aggregateBestByPlayer(all);
      const key = name.toLowerCase();
      const todayIdx = todayRanked.findIndex((e) => e.name.toLowerCase() === key);
      const weekIdx = weekRanked.findIndex((e) => e.name.toLowerCase() === key);
      const totalIdx = totalRanked.findIndex((e) => e.name.toLowerCase() === key);

      return sendJson(res, 201, {
        ok: true,
        entry,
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

server.listen(PORT, HOST, () => {
  console.log(`Chrome Dino server running at http://localhost:${PORT}`);
  console.log(`Anti-cheat session check: ${REQUIRE_SESSION ? 'ENABLED' : 'DISABLED'}`);
  console.log(`API endpoints:`);
  console.log(`  GET  http://localhost:${PORT}/api/health`);
  console.log(`  POST http://localhost:${PORT}/api/sessions/start`);
  console.log(`  GET  http://localhost:${PORT}/api/leaderboard/today`);
  console.log(`  GET  http://localhost:${PORT}/api/leaderboard/week`);
  console.log(`  GET  http://localhost:${PORT}/api/leaderboard/total`);
  console.log(`  GET  http://localhost:${PORT}/api/ghost/today`);
  console.log(`  POST http://localhost:${PORT}/api/scores`);
  console.log(`  GET  http://localhost:${PORT}/api/stats`);
});
