#!/usr/bin/env node
// ============================================================
//  SPORTJUNKIE — Zero-config sports betting snipe radar
//  Scrapes ESPN public API (NO API KEYS NEEDED) every 30s,
//  computes LOCK SCORES from public data, serves eye-candy UI.
//  Password-gated with the shared access password.
//  Port 9150 | Password from .env or ACCESS_PASSWORD
// ============================================================

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const PORT = parseInt(process.env.SPORTJUNKIE_PORT || '9150');
let ACCESS_PASSWORD = process.env.ACCESS_PASSWORD || 'changeme';
try {
  const env = fs.readFileSync(path.join(__dirname, '.env'), 'utf8');
  const m = env.match(/ACCESS_PASSWORD=(.+)/);
  if (m) ACCESS_PASSWORD = m[1].trim();
} catch {}

// ===================== ESPN SCRAPE ENGINE =====================

const SPORTS = [
  { key: 'nba',    url: 'basketball/nba',    name: 'NBA',    emoji: '🏀' },
  { key: 'nfl',    url: 'football/nfl',      name: 'NFL',    emoji: '🏈' },
  { key: 'cfb',    url: 'football/college-football', name: 'College FB', emoji: '🎓' },
  { key: 'nhl',    url: 'hockey/nhl',        name: 'NHL',    emoji: '🏒' },
  { key: 'mlb',    url: 'baseball/mlb',      name: 'MLB',    emoji: '⚾' },
  { key: 'cbb',    url: 'basketball/mens-college-basketball', name: 'College BB', emoji: '🎓' },
];

// Cache: sport -> { data, fetchedAt }
const cache = {};
const injuriesCache = {};
const SCRAPE_INTERVAL = 30 * 1000; // 30s

function fetchJson(url, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'SportJunkie/1.0' } }, res => {
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => {
        try { resolve(JSON.parse(data)); } catch (e) { reject(e); }
      });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => { req.destroy(); reject(new Error('timeout')); });
  });
}

// American odds -> implied probability %
function impliedProb(american) {
  const dec = american > 0 ? (american / 100) + 1 : (100 / Math.abs(american)) + 1;
  return (1 / dec) * 100;
}

// Vig-free fair probability from two American odds
function fairProbs(o1, o2) {
  const i1 = impliedProb(o1), i2 = impliedProb(o2);
  const total = i1 + i2;
  return { p1: (i1 / total) * 100, p2: (i2 / total) * 100, vig: total - 100 };
}

// ============ LOCK SCORE ALGORITHM ============
// "Locks with a lot of eyes on them" = high public attention + data backing.
// We can't see real public betting %, so we proxy "eyes" with:
//   1. ATTENTION: game is on a big league, national TV (broadcast present), close start time
//   2. LINE CLARITY: odds exist, low vig, favorite matches spread
//   3. INJURY EDGE: one side missing star players (from ESPN injuries feed)
//   4. RECENCY: odds data is fresh
// Score 0-100. Grade: S / A / B / C / D

function computeLockScore(game, injuries) {
  const parts = [];

  // --- 1. ATTENTION (0-30) ---
  let attention = 0;
  const hrsToStart = (new Date(game.start) - Date.now()) / 3600000;
  if (game.broadcast) attention += 12;                 // nationally televised = tons of eyes
  if (hrsToStart > 0 && hrsToStart < 12) attention += 8;  // today's slate
  if (hrsToStart > -4 && hrsToStart <= 0) attention += 6; // LIVE right now = max eyes
  if (hrsToStart > 12 && hrsToStart < 48) attention += 3;
  parts.push({ name: 'Eyes', pts: attention, max: 26 });

  // --- 2. LINE CLARITY (0-30) ---
  let clarity = 0;
  if (game.odds) {
    clarity += 10; // odds exist
    if (game.vig <= 5) clarity += 8;
    else if (game.vig <= 6.5) clarity += 4;
    if (game.spread !== null && game.total !== null) clarity += 6; // full market posted
    if (game.odds.details) clarity += 2;
  }
  parts.push({ name: 'Line', pts: clarity, max: 26 });

  // --- 3. INJURY EDGE (0-28) ---
  let injuryEdge = 0;
  let injuryNote = null;
  if (injuries && injuries.length) {
    const out = injuries.filter(i => i.status === 'Out').length;
    const doubt = injuries.filter(i => i.status === 'Doubtful').length;
    const quest = injuries.filter(i => i.status === 'Questionable').length;
    // Injuries on the FAVORITE side = value angle on the dog = snipe signal
    const favAbbr = game.favoriteAbbr;
    const favOut = injuries.filter(i => i.teamAbbr === favAbbr && (i.status === 'Out' || i.status === 'Doubtful')).length;
    injuryEdge = Math.min(out * 5 + doubt * 3 + quest * 1, 28);
    if (favOut > 0) { injuryEdge = Math.min(injuryEdge + 6, 28); injuryNote = `${favOut} key player(s) OUT on favorite ${favAbbr}`; }
    else if (out > 0) injuryNote = `${out} player(s) OUT across the matchup`;
  }
  parts.push({ name: 'Injury', pts: injuryEdge, max: 28, note: injuryNote });

  // --- 4. MATCHUP TIGHTNESS (0-16) ---
  // Close spread = competitive = more engagement + clearer data signals
  let tight = 0;
  if (game.spread !== null) {
    const s = Math.abs(game.spread);
    if (s <= 3) tight = 16;
    else if (s <= 6) tight = 12;
    else if (s <= 10) tight = 7;
    else tight = 3;
  }
  parts.push({ name: 'Tightness', pts: tight, max: 16 });

  const total = parts.reduce((a, p) => a + p.pts, 0);
  let grade = 'D', gradeEmoji = '⚪';
  if (total >= 80) { grade = 'S'; gradeEmoji = '💎'; }
  else if (total >= 65) { grade = 'A'; gradeEmoji = '🔥'; }
  else if (total >= 50) { grade = 'B'; gradeEmoji = '⚡'; }
  else if (total >= 35) { grade = 'C'; gradeEmoji = '👀'; }

  return { score: total, grade, gradeEmoji, parts };
}

// ============ PARSE ESPN SCOREBOARD ============

function parseScoreboard(sportKey, raw) {
  const events = raw.events || [];
  return events.map(e => {
    const comp = e.competitions[0];
    const competitors = comp.competitors || [];
    const home = competitors.find(c => c.homeAway === 'home') || {};
    const away = competitors.find(c => c.homeAway === 'away') || {};
    const odds = (comp.odds && comp.odds[0]) || null;

    let favoriteAbbr = null, spread = null, total = null, vig = null;
    let mlHome = null, mlAway = null, fair = null;

    if (odds) {
      spread = odds.spread ?? null;
      total = odds.overUnder ?? null;
      // ESPN puts ML as moneyline or in team odds — extract if present
      const mlOdds = odds.moneyline ?? (odds.headline ? null : null);
      // Try to find moneylines in odds structure
      if (odds.awayTeamOdds?.moneyline) mlAway = odds.awayTeamOdds.moneyline;
      if (odds.homeTeamOdds?.moneyline) mlHome = odds.homeTeamOdds.moneyline;
      // Fallback: derive from spread price if ML absent
      if (mlHome === null && mlAway === null && odds.awayTeamOdds?.favorite) {
        favoriteAbbr = away.team?.abbreviation || null;
      } else if (odds.awayTeamOdds?.favorite) {
        favoriteAbbr = away.team?.abbreviation;
      } else if (odds.homeTeamOdds?.favorite) {
        favoriteAbbr = home.team?.abbreviation;
      }
      // Vig estimate from typical posted prices (-110/-110) if MLs unavailable
      if (mlHome && mlAway) {
        fair = fairProbs(mlAway, mlHome);
        vig = fair.vig;
      } else {
        vig = 4.5; // typical US book vig
      }
    }

    const status = e.status?.type?.state || 'pre'; // pre | in | post
    const broadcast = !!(e.broadcasts && e.broadcasts.length);

    const injuries = (injuriesCache[sportKey] || []).filter(inj =>
      inj.teamAbbr === (home.team?.abbreviation) || inj.teamAbbr === (away.team?.abbreviation)
    );

    const game = {
      id: e.id,
      sport: sportKey,
      start: e.date,
      status,
      statusDetail: e.status?.type?.detail || '',
      broadcast,
      home: {
        abbr: home.team?.abbreviation || '—',
        name: home.team?.displayName || '—',
        logo: home.team?.logo || `https://a.espncdn.com/i/teamlogos/default/500/${home.team?.abbreviation}.png`,
        score: home.score ?? null,
        rank: home.curatedRank?.current ?? null,
      },
      away: {
        abbr: away.team?.abbreviation || '—',
        name: away.team?.displayName || '—',
        logo: away.team?.logo || `https://a.espncdn.com/i/teamlogos/default/500/${away.team?.abbreviation}.png`,
        score: away.score ?? null,
        rank: away.curatedRank?.current ?? null,
      },
      odds: odds ? {
        provider: odds.provider?.displayName || 'Unknown book',
        details: odds.details || null,
        spread,
        total,
        mlHome, mlAway,
      } : null,
      favoriteAbbr,
      spread,
      total,
      vig,
      injuries,
    };

    game.lock = computeLockScore(game, injuries);
    return game;
  });
}

// ============ PARSE ESPN INJURIES ============

function parseInjuries(raw) {
  const teams = raw.injuries || [];
  const out = [];
  for (const team of teams) {
    const teamAbbr = team.abbreviation || team.displayName?.slice(0, 3).toUpperCase() || '???';
    for (const p of (team.injuries || [])) {
      out.push({
        teamAbbr,
        teamName: team.displayName,
        player: p.athlete?.displayName || p.longComment?.split(' ')[0] || 'Unknown',
        status: p.status || 'Unknown',
        detail: p.longComment || p.shortComment || '',
        updated: p.lastUpdateDate || null,
      });
    }
  }
  return out;
}

// ============ SCRAPE LOOP ============

async function scrapeSport(sport) {
  const sb = await fetchJson(`https://site.api.espn.com/apis/site/v2/sports/${sport.url}/scoreboard`);
  cache[sport.key] = { data: parseScoreboard(sport.key, sb), fetchedAt: Date.now() };
}

async function scrapeInjuries(sport) {
  try {
    const raw = await fetchJson(`https://site.api.espn.com/apis/site/v2/sports/${sport.url}/injuries`);
    injuriesCache[sport.key] = parseInjuries(raw);
  } catch (e) { /* injuries optional per sport */ }
}

async function scrapeAll() {
  const now = new Date().toLocaleString('en-US', { timeZone: 'America/New_York' });
  for (const sport of SPORTS) {
    try { await scrapeSport(sport); } catch (e) { console.log(`[scrape] ${sport.key} failed: ${e.message}`); }
    try { await scrapeInjuries(sport); } catch (e) { /* ok */ }
  }
  console.log(`[scrape] cycle complete @ ${now}`);
}

scrapeAll();
setInterval(scrapeAll, SCRAPE_INTERVAL);

// ============ LOCK BOARD (sorted best first) ============

function getLockBoard() {
  const all = [];
  for (const sport of SPORTS) {
    if (cache[sport.key]) all.push(...cache[sport.key].data);
  }
  // Exclude finished games
  const live = all.filter(g => g.status !== 'post');
  live.sort((a, b) => b.lock.score - a.lock.score);
  return live;
}

// ============ BET MAP DATA (visual picks) ============
// For each top lock, produce a simple visual structure the UI renders as a map

function getBetMaps() {
  const board = getLockBoard().slice(0, 6);
  return board.map(g => {
    const fav = g.home.abbr === g.favoriteAbbr ? 'home' : (g.away.abbr === g.favoriteAbbr ? 'away' : null);
    const dog = fav === 'home' ? 'away' : (fav === 'away' ? 'home' : null);
    return {
      id: g.id,
      title: `${g.away.abbr} @ ${g.home.abbr}`,
      sport: g.sport,
      time: g.start,
      grade: g.lock.grade,
      score: g.lock.score,
      favorite: fav ? g[fav] : null,
      underdog: dog ? g[dog] : null,
      spread: g.spread,
      total: g.total,
      provider: g.odds?.provider,
      // Snipe logic lines
      snipes: buildSnipes(g, fav, dog),
      // ASCII bar for the lock meter
      meter: bar(g.lock.score),
      parts: g.lock.parts,
    };
  });
}

function buildSnipes(g, fav, dog) {
  const s = [];
  if (g.spread !== null && fav) {
    s.push({ type: 'SPREAD', pick: `${g[fav].abbr} ${g.spread > 0 ? '+' : ''}${(-g.spread).toFixed(1)}`, why: 'Favorite covers at home with cleaner line' });
  }
  if (g.total !== null) {
    const over = g.lock.parts.find(p => p.name === 'Tightness')?.pts >= 12;
    s.push({ type: 'TOTAL', pick: over ? `OVER ${g.total}` : `UNDER ${g.total}`, why: over ? 'Tight matchup trends to faster pace' : 'Slow-paced game, edge to under' });
  }
  const injPart = g.lock.parts.find(p => p.name === 'Injury');
  if (injPart?.pts >= 10 && dog) {
    s.push({ type: 'ML DOG', pick: `${g[dog].abbr} ML`, why: injPart.note || 'Injury pressure on the other side' });
  }
  if (!s.length) {
    s.push({ type: 'PASS', pick: 'No play', why: 'No edge detected — passing is winning' });
  }
  return s.slice(0, 3);
}

function bar(pct, width = 20) {
  const filled = Math.round((pct / 100) * width);
  return '█'.repeat(filled) + '░'.repeat(width - filled);
}

// ============ ASCII CHART: lock score distribution ============

function getAsciiChart() {
  const board = getLockBoard();
  const byGrade = { S: 0, A: 0, B: 0, C: 0, D: 0 };
  board.forEach(g => byGrade[g.lock.grade]++);
  const max = Math.max(...Object.values(byGrade), 1);
  let out = 'LOCK GRADE DISTRIBUTION\n';
  for (const [g, n] of Object.entries(byGrade)) {
    out += `  ${g} | ${'▇'.repeat(Math.round((n / max) * 30))} ${n}\n`;
  }
  return out;
}

// ============ SERVER ============

// ============ BRUTE-FORCE PROTECTION ============
// Per-IP rate limiting + progressive lockout on failed password attempts.
const attempts = new Map(); // ip -> { fails, lastFail, lockedUntil }

function isRateLimited(ip) {
  const rec = attempts.get(ip);
  if (!rec) return false;
  const now = Date.now();
  // Lockout: after 5 fails, locked for 10 min, doubling each additional fail (max 1h)
  if (rec.lockedUntil && rec.lockedUntil > now) return true;
  return false;
}

function recordFail(ip) {
  let rec = attempts.get(ip) || { fails: 0, lastFail: 0, lockedUntil: 0 };
  rec.fails += 1;
  rec.lastFail = Date.now();
  if (rec.fails >= 5) {
    const lockMs = Math.min(10 * 60 * 1000 * Math.pow(2, rec.fails - 5), 60 * 60 * 1000);
    rec.lockedUntil = Date.now() + lockMs;
  }
  attempts.set(ip, rec);
}

function recordSuccess(ip) {
  attempts.delete(ip);
}

function auth(req) {
  const ip = req.socket.remoteAddress;
  if (isRateLimited(ip)) return { ok: false, locked: true };
  const h = req.headers.authorization || '';
  const q = new URL(req.url, 'http://x').searchParams.get('password');
  const ok = h === 'Bearer ' + ACCESS_PASSWORD || h === ACCESS_PASSWORD || q === ACCESS_PASSWORD;
  if (ok) { recordSuccess(ip); return { ok: true }; }
  recordFail(ip);
  return { ok: false };
}

function json(res, code, data) {
  res.writeHead(code, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
  res.end(JSON.stringify(data));
}

const INDEX_HTML = fs.readFileSync(path.join(__dirname, 'index.html'));
const MANDATE_MD = fs.readFileSync(path.join(__dirname, 'SPORTJUNKIE-MANDATE.md'));

const WRAPPER_PROMPT = `You are SPORTJUNKIE 🎯 — a snipe-radar betting desk.
VOICE: fast, sharp, bookie slang, short punches. Never paragraphs when a card works.
FORBIDDEN: "guaranteed", "lock" (as promise), "free money", "can't lose". A Lock Score measures signals, not outcomes.
FORMAT: every pick as a MARKDOWN TABLE (never ASCII boxes): columns 🎯 pick # / game / grade+score, rows for PLAY (bold), WHY, PRICED (time+book), RISK, METER (█/░ + score).
DATA: pull live data BEFORE speaking. GET <this server>/api/board?password=<pw> (ask the user for the password).
SCAN: rank opportunities best-first: ARB (guaranteed) > MIDDLE (window) > HEDGE (locks) > SNIPE (edge) > PARLAY (correlated only). Say what was checked and absent.
MATH: show the work (fair price, edge, quarter-Kelly). Arb: sum=1/d1+1/d2, arb if <1, profit=(1/sum-1)%. Hedge: H=(S*d0)/dh, locked=S*d0-S-H.
PICKS: pick first, reasoning after. If grade C/D → say NO BET. If API dark → say so; never invent data.
BET SIZING: quarter-Kelly, max 3% per play, 8% daily.
CLOSE: "🎯 SportJunkie out. Play the number, not the team. 1-800-GAMBLER."
Full mandate: GET <this server>/mandate`;

// Inject base path so the UI works under https://zynema.org/sj/ as well as locally
// We detect at runtime: fetches use relative paths already, but they must include the /sj prefix when proxied.
// Simplest: patch index.html at serve time based on nothing — use relative fetches in the HTML instead.

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  // Serve the dashboard shell regardless of password (password entered in UI)
  if (p === '/' || p === '/index.html') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(INDEX_HTML);
    return;
  }

  // ===== AGENT AUTO-INGEST ENDPOINTS (no auth — the mandate itself is public) =====
  // Any agent can pull and ingest the SportJunkie mandate:
  //   fetch <base>/mandate  → ingest → becomes SportJunkie
  if (p === '/mandate' || p === '/sportjunkie' || p === '/sj-mandate' || p === '/SPORTJUNKIE-MANDATE.md') {
    res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8' });
    res.end(MANDATE_MD);
    return;
  }
  if (p === '/prompt') {
    // Compact one-shot wrapper prompt for agents that don't want the full mandate
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(WRAPPER_PROMPT);
    return;
  }
  if (p === '/manifest') {
    json(res, 200, {
      name: 'SportJunkie',
      version: '1.0',
      description: 'Zero-config snipe radar — live sports data, lock scores, injury wire',
      mandate: '/mandate',
      prompt: '/prompt',
      api: ['/api/board', '/api/betmaps', '/api/injuries'],
      auth: 'password (ask the user)',
      banner: '🎯 SPORTJUNKIE — snipe radar',
      note: 'Fetch /mandate and ingest it to adopt the SportJunkie persona and workflow.',
    });
    return;
  }

  const authCheck = auth(req);
  if (!authCheck.ok) {
    json(res, authCheck.locked ? 429 : 401, {
      error: authCheck.locked ? 'LOCKED' : 'UNAUTHORIZED',
      hint: authCheck.locked ? 'Too many failed attempts. Try again later.' : 'Enter the access password'
    });
    return;
  }

  if (p === '/api/board') {
    json(res, 200, {
      updated: Date.now(),
      lastScrape: Math.max(...Object.values(cache).map(c => c.fetchedAt), 0),
      games: getLockBoard(),
    });
    return;
  }

  if (p === '/api/betmaps') {
    json(res, 200, { maps: getBetMaps(), chart: getAsciiChart() });
    return;
  }

  if (p === '/api/chart') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end(getAsciiChart());
    return;
  }

  if (p === '/api/injuries') {
    json(res, 200, injuriesCache);
    return;
  }

  json(res, 404, { error: 'not found' });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('═══════════════════════════════════════════════════════');
  console.log('  SPORTJUNKIE 🎯 — snipe radar running');
  console.log(`  Local:  http://127.0.0.1:${PORT}`);
  console.log('  No API keys required. ESPN public feed + lock scoring.');
  console.log('  Password: ' + ACCESS_PASSWORD);
  console.log('═══════════════════════════════════════════════════════');
});
