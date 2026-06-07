'use strict';

/**
 * @file webserver.js
 * @description Optional HTTP server that exposes a remote configuration UI.
 *
 * Lets you configure the viewer (profiles, startup settings) and switch the
 * live profile from a browser on another machine — without touching the Pi.
 *
 * AUTH MODEL (session-based, with forced first-login password change):
 *  - Credentials live in the app's encrypted store (store.getWebAuth/setWebAuth).
 *  - Password is stored as a salted scrypt hash, never plaintext.
 *  - On first run the username/password are seeded to admin/admin with a
 *    `mustChange` flag. The UI forces a password change before anything else is
 *    reachable, and the API refuses all non-auth endpoints until it's cleared.
 *  - Login issues an in-memory session cookie (cleared on app restart).
 *
 * Zero external dependencies — Node built-ins only (http, crypto).
 *
 * SECURITY: this server can read/write NVR credentials and switch what the
 * screen displays. Plain HTTP, no TLS — keep it on a trusted management VLAN
 * only, never the public internet. Use an SSH tunnel / TLS reverse proxy if it
 * must traverse anything untrusted.
 *
 * Environment (read at startup):
 *   UPV_WEB_ENABLED   "true" to start the server        (default: off)
 *   UPV_WEB_HOST      bind address                       (default: 127.0.0.1)
 *   UPV_WEB_PORT      listen port                        (default: 8088)
 *   UPV_WEB_DEFAULT_USER  initial username on first run  (default: admin)
 *   UPV_WEB_DEFAULT_PASS  initial password on first run  (default: admin)
 */

const http = require('node:http');
const crypto = require('node:crypto');
const { randomUUID, randomBytes, scryptSync, timingSafeEqual } = crypto;

const store = require('./store');

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const SESSION_COOKIE = 'upv_sid';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours

// In-memory session table: sid -> { created, user }. Cleared on restart.
const sessions = new Map();

// ── Config from environment ────────────────────────────────────────────────────

function readWebConfig() {
  return {
    enabled: process.env.UPV_WEB_ENABLED === 'true',
    host: process.env.UPV_WEB_HOST || '127.0.0.1',
    port: parseInt(process.env.UPV_WEB_PORT || '8088', 10),
    defaultUser: process.env.UPV_WEB_DEFAULT_USER || 'admin',
    defaultPass: process.env.UPV_WEB_DEFAULT_PASS || 'admin',
  };
}

// ── Password hashing (scrypt) ────────────────────────────────────────────────────

function hashPassword(password, saltHex) {
  const salt = saltHex ? Buffer.from(saltHex, 'hex') : randomBytes(16);
  const derived = scryptSync(String(password), salt, 32);
  return { salt: salt.toString('hex'), hash: derived.toString('hex') };
}

function verifyPassword(password, record) {
  if (!record || !record.salt || !record.hash) return false;
  const { hash } = hashPassword(password, record.salt);
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(record.hash, 'hex');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * Ensures a web-auth record exists; seeds default creds with mustChange=true on
 * first run. Returns the (possibly freshly seeded) record.
 */
function ensureWebAuth(cfg, logger) {
  let record = store.getWebAuth();
  if (!record) {
    const { salt, hash } = hashPassword(cfg.defaultPass);
    record = { user: cfg.defaultUser, salt, hash, mustChange: true };
    store.setWebAuth(record);
    if (logger) {
      logger.log(
        'app',
        `[web] seeded default web credentials (user="${cfg.defaultUser}", password change forced on first login)`,
      );
    }
  }
  return record;
}

// ── Sessions ────────────────────────────────────────────────────────────────────

function parseCookies(req) {
  const out = {};
  const raw = req.headers['cookie'];
  if (!raw) return out;
  raw.split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx > -1) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  });
  return out;
}

function getSession(req) {
  const sid = parseCookies(req)[SESSION_COOKIE];
  if (!sid) return null;
  const s = sessions.get(sid);
  if (!s) return null;
  if (Date.now() - s.created > SESSION_TTL_MS) {
    sessions.delete(sid);
    return null;
  }
  return { sid, ...s };
}

function createSession(user) {
  const sid = randomBytes(24).toString('hex');
  sessions.set(sid, { created: Date.now(), user });
  return sid;
}

// ── HTTP helpers ─────────────────────────────────────────────────────────────────

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function readBody(req, limitBytes = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limitBytes) {
        reject(new Error('payload too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sanitiseProfiles(profiles) {
  return profiles.map((p) => ({
    id: p.id,
    name: p.name || '',
    url: p.url || '',
    username: p.username || '',
    hasPassword: Boolean(p.password),
    quality: p.quality || 'low',
  }));
}

/** Normalises a quality string to one of low|auto|high (default low). */
function normaliseQuality(q) {
  const v = String(q || '').toLowerCase();
  return v === 'auto' || v === 'high' ? v : 'low';
}

/**
 * Runs the grid-quality routine inside the live Protect page via executeJavaScript.
 * Self-contained (does not depend on the preload), because executeJavaScript runs
 * in the page's main world which is isolated from the preload world.
 * @param {'low'|'auto'|'high'} quality
 * @returns {Promise<boolean>}
 */
async function setLiveQuality(quality, logger) {
  const { BrowserWindow } = require('electron');
  const win = BrowserWindow.getAllWindows()[0];
  if (!win) return false;
  const q = normaliseQuality(quality);
  // data-id mapping: low=2, auto=1, high=0 (Protect's internal enum).
  const script = `(async () => {
    const DATA_ID = { low: '2', auto: '1', high: '0' };
    const targetId = DATA_ID[${JSON.stringify(q)}] || '2';
    const wait = (cond, t = 3000) => new Promise((res) => {
      let n = 0; const i = setInterval(() => {
        if (cond() || ++n > t / 50) { clearInterval(i); res(cond()); }
      }, 50);
    });
    const click = (el) => { if (!el) return; if (el.click) el.click();
      else el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window })); };
    const root = document.querySelector('[class^=QualityControls__Root]');
    if (!root) return 'no-controls';
    const isChecked = () => { const inp = document.querySelector('input[role=radio][data-id="' + targetId + '"]');
      return inp ? (inp.getAttribute('aria-checked') === 'true' || inp.checked) : false; };
    const btn = root.querySelector('button') || root;
    click(btn);
    const ready = await wait(() => document.querySelectorAll('input[role=radio][data-id]').length > 0, 3000);
    if (!ready) return 'no-menu';
    if (isChecked()) { click(btn); return 'already'; }
    const inp = document.querySelector('input[role=radio][data-id="' + targetId + '"]');
    if (!inp) return 'no-option';
    click(inp.closest('label') || inp); click(inp);
    const applied = await wait(() => isChecked(), 2000);
    click(btn);
    return applied ? 'applied' : 'failed';
  })();`;
  try {
    const result = await win.webContents.executeJavaScript(script, true);
    if (logger) logger.log('app', `[web] live quality set to "${q}": ${result}`);
    return result === 'applied' || result === 'already';
  } catch (e) {
    if (logger) logger.log('app', `[web] live quality error: ${e && e.message}`);
    return false;
  }
}

// ── Live profile switch (mirrors ipc.onLaunchProfile) ───────────────────────────

function liveSwitchProfile(profileId, logger) {
  const { BrowserWindow } = require('electron');
  const profiles = store.getProfiles();
  const profile = profiles.find((p) => p.id === profileId);
  if (!profile) return false;

  store.setActiveProfileId(profileId);

  const win = BrowserWindow.getAllWindows()[0];
  if (!win) return true; // active id set; next window creation picks it up

  try {
    const { updateTrayMenu } = require('./tray');
    updateTrayMenu(win);
  } catch (e) {
    if (logger) logger.log('app', `[web] tray update failed: ${e.message}`);
  }

  win.webContents
    .executeJavaScript(
      `document.body && document.body.insertAdjacentHTML('beforeend','<div style="position:fixed;inset:0;z-index:2147483647;background:#0f1117"></div>')`,
    )
    .catch(() => {})
    .finally(() => {
      win.loadURL(profile.url, { userAgent: USER_AGENT }).catch(() => {});
    });
  return true;
}

// ── Auth endpoints ───────────────────────────────────────────────────────────────

async function handleLogin(req, res, logger) {
  let payload;
  try {
    payload = JSON.parse(await readBody(req));
  } catch (_) {
    return sendJson(res, 400, { error: 'invalid JSON' });
  }
  const record = store.getWebAuth();
  const user = String((payload && payload.user) || '');
  const pass = String((payload && payload.password) || '');
  const okUser = record && user === record.user;
  const okPass = verifyPassword(pass, record);
  if (!okUser || !okPass) {
    if (logger) logger.log('app', `[web] failed login attempt for user "${user}"`);
    return sendJson(res, 401, { error: 'invalid credentials' });
  }
  const sid = createSession(record.user);
  const cookie = `${SESSION_COOKIE}=${sid}; HttpOnly; Path=/; SameSite=Strict; Max-Age=${Math.floor(
    SESSION_TTL_MS / 1000,
  )}`;
  if (logger) logger.log('app', `[web] login ok for user "${record.user}"`);
  return sendJson(res, 200, { ok: true, mustChange: Boolean(record.mustChange) }, { 'Set-Cookie': cookie });
}

function handleLogout(req, res) {
  const s = getSession(req);
  if (s) sessions.delete(s.sid);
  const cookie = `${SESSION_COOKIE}=; HttpOnly; Path=/; SameSite=Strict; Max-Age=0`;
  return sendJson(res, 200, { ok: true }, { 'Set-Cookie': cookie });
}

async function handleChangePassword(req, res, logger) {
  let payload;
  try {
    payload = JSON.parse(await readBody(req));
  } catch (_) {
    return sendJson(res, 400, { error: 'invalid JSON' });
  }
  const record = store.getWebAuth();
  const current = String((payload && payload.current) || '');
  const next = String((payload && payload.next) || '');

  // Require the current password even when mustChange is set — prevents a
  // hijacked session from blind-rotating creds and confirms operator intent.
  if (!verifyPassword(current, record)) {
    return sendJson(res, 401, { error: 'current password is incorrect' });
  }
  if (next.length < 8) {
    return sendJson(res, 400, { error: 'new password must be at least 8 characters' });
  }
  if (next === current) {
    return sendJson(res, 400, { error: 'new password must differ from the current one' });
  }
  const { salt, hash } = hashPassword(next);
  store.setWebAuth({ user: record.user, salt, hash, mustChange: false });
  // Invalidate every other session; keep the caller logged in.
  const caller = getSession(req);
  for (const sid of [...sessions.keys()]) {
    if (!caller || sid !== caller.sid) sessions.delete(sid);
  }
  if (logger) logger.log('app', `[web] web password changed for user "${record.user}"`);
  return sendJson(res, 200, { ok: true });
}

// ── Protected API router ───────────────────────────────────────────────────────

async function handleApi(req, res, url, logger) {
  const { pathname } = url;
  const record = store.getWebAuth();

  // Block everything except change-password/logout until the forced change is done.
  if (record && record.mustChange && pathname !== '/api/change-password' && pathname !== '/api/logout') {
    return sendJson(res, 423, { error: 'password change required', mustChange: true });
  }

  if (req.method === 'GET' && pathname === '/api/state') {
    return sendJson(res, 200, {
      profiles: sanitiseProfiles(store.getProfiles()),
      activeProfileId: store.getActiveProfileId() || null,
      startupSettings: store.getStartupSettings(),
      user: record ? record.user : null,
    });
  }

  if (req.method === 'POST' && pathname === '/api/profiles') {
    let payload;
    try {
      payload = JSON.parse(await readBody(req));
    } catch (_) {
      return sendJson(res, 400, { error: 'invalid JSON' });
    }
    if (!payload || !Array.isArray(payload.profiles)) {
      return sendJson(res, 400, { error: 'profiles array required' });
    }
    const existing = store.getProfiles();
    const byId = new Map(existing.map((p) => [p.id, p]));
    const cleaned = [];
    for (const raw of payload.profiles) {
      if (!raw || typeof raw !== 'object') {
        return sendJson(res, 400, { error: 'each profile must be an object' });
      }
      const name = String(raw.name || '').trim();
      const urlStr = String(raw.url || '').trim();
      const username = String(raw.username || '').trim();
      if (!urlStr) {
        return sendJson(res, 400, { error: `profile "${name || '(unnamed)'}" needs a URL` });
      }
      const id = raw.id && byId.has(raw.id) ? raw.id : randomUUID();
      const prior = byId.get(id);
      let password;
      if (typeof raw.password === 'string' && raw.password.length > 0) {
        password = raw.password;
      } else {
        password = prior ? prior.password : '';
      }
      const quality = normaliseQuality(raw.quality || (prior && prior.quality) || 'low');
      cleaned.push({ id, name: name || 'Profile', url: urlStr, username, password, quality });
    }
    if (cleaned.length === 0) {
      return sendJson(res, 400, { error: 'at least one profile is required' });
    }
    store.saveProfiles(cleaned);
    const activeId = store.getActiveProfileId();
    if (!cleaned.some((p) => p.id === activeId)) {
      store.setActiveProfileId(cleaned[0].id);
    }
    if (logger) logger.log('app', `[web] profiles saved (${cleaned.length})`);
    return sendJson(res, 200, {
      ok: true,
      profiles: sanitiseProfiles(store.getProfiles()),
      activeProfileId: store.getActiveProfileId() || null,
    });
  }

  if (req.method === 'POST' && pathname === '/api/startup') {
    let payload;
    try {
      payload = JSON.parse(await readBody(req));
    } catch (_) {
      return sendJson(res, 400, { error: 'invalid JSON' });
    }
    const patch = {};
    if ('profileId' in payload) patch.profileId = payload.profileId || null;
    if ('fullscreen' in payload) patch.fullscreen = Boolean(payload.fullscreen);
    if ('displayIndex' in payload) {
      const di = parseInt(payload.displayIndex, 10);
      patch.displayIndex = Number.isFinite(di) ? di : 0;
    }
    store.setStartupSettings(patch);
    if (logger) logger.log('app', `[web] startup settings updated`);
    return sendJson(res, 200, { ok: true, startupSettings: store.getStartupSettings() });
  }

  if (req.method === 'POST' && pathname === '/api/switch') {
    let payload;
    try {
      payload = JSON.parse(await readBody(req));
    } catch (_) {
      return sendJson(res, 400, { error: 'invalid JSON' });
    }
    const id = payload && payload.profileId;
    if (!id) return sendJson(res, 400, { error: 'profileId required' });
    const ok = liveSwitchProfile(id, logger);
    if (!ok) return sendJson(res, 404, { error: 'profile not found' });
    if (logger) logger.log('app', `[web] live-switched to profile ${id}`);
    return sendJson(res, 200, { ok: true, activeProfileId: store.getActiveProfileId() });
  }

  if (req.method === 'POST' && pathname === '/api/quality') {
    let payload;
    try {
      payload = JSON.parse(await readBody(req));
    } catch (_) {
      return sendJson(res, 400, { error: 'invalid JSON' });
    }
    const q = normaliseQuality(payload && payload.quality);
    const ok = await setLiveQuality(q, logger);
    // Also persist it onto the active profile so it survives reloads/restarts.
    if (payload && payload.persist !== false) {
      const profiles = store.getProfiles();
      const activeId = store.getActiveProfileId();
      const idx = profiles.findIndex((p) => p.id === activeId);
      if (idx >= 0) {
        profiles[idx] = { ...profiles[idx], quality: q };
        store.saveProfiles(profiles);
      }
    }
    if (!ok) return sendJson(res, 200, { ok: false, quality: q, note: 'set attempted; live view may not have controls yet' });
    return sendJson(res, 200, { ok: true, quality: q });
  }

  if (req.method === 'POST' && pathname === '/api/restart') {
    sendJson(res, 200, { ok: true });
    if (logger) logger.log('app', `[web] restart requested`);
    const { app } = require('electron');
    setTimeout(() => {
      app.relaunch();
      app.exit(0);
    }, 250);
    return;
  }

  return sendJson(res, 404, { error: 'not found' });
}

// ── Server factory ──────────────────────────────────────────────────────────────

function startWebServer(opts = {}) {
  const cfg = readWebConfig();
  const logger = opts.getLogger ? opts.getLogger() : null;

  if (!cfg.enabled) {
    if (logger) logger.log('app', '[web] remote config disabled (UPV_WEB_ENABLED != true)');
    return null;
  }

  ensureWebAuth(cfg, logger);

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const { pathname } = url;

      // ── Public routes ──
      if (req.method === 'POST' && pathname === '/api/login') {
        return await handleLogin(req, res, logger);
      }
      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        const html = PAGE_HTML;
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Length': Buffer.byteLength(html),
          'Cache-Control': 'no-store',
        });
        res.end(html);
        return;
      }

      // ── Authenticated routes ──
      const session = getSession(req);
      if (!session) {
        return sendJson(res, 401, { error: 'not authenticated' });
      }
      if (req.method === 'POST' && pathname === '/api/logout') {
        return handleLogout(req, res);
      }
      if (req.method === 'POST' && pathname === '/api/change-password') {
        return await handleChangePassword(req, res, logger);
      }
      if (pathname.startsWith('/api/')) {
        return await handleApi(req, res, url, logger);
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
    } catch (e) {
      if (logger) logger.log('app', `[web] request error: ${e && e.message}`);
      try {
        sendJson(res, 500, { error: 'internal error' });
      } catch (_) {
        /* response already sent */
      }
    }
  });

  server.on('error', (e) => {
    if (logger) logger.log('app', `[web] server error: ${e.message}`);
  });

  server.listen(cfg.port, cfg.host, () => {
    if (logger) {
      logger.log('app', `[web] remote config listening on http://${cfg.host}:${cfg.port}`);
    }
  });

  return server;
}

module.exports = { startWebServer };

// ── Embedded single-page UI ─────────────────────────────────────────────────────

const PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>UniFi Protect Viewer — Remote Config</title>
<style>
  :root {
    --bg:#0f1117; --panel:#171a23; --panel-2:#1e2230; --border:#2a2f3e;
    --text:#e6e9f0; --muted:#9aa3b2; --accent:#2f80ed; --accent-2:#1f6fd6;
    --danger:#e05260; --ok:#36b37e; --radius:10px; --gap:14px;
  }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--bg); color:var(--text);
    font:15px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif; }
  header { padding:18px 22px; border-bottom:1px solid var(--border);
    display:flex; align-items:center; gap:12px; }
  header h1 { font-size:17px; margin:0; font-weight:600; }
  header .tag { color:var(--muted); font-size:13px; }
  header .spacer { flex:1; }
  main { max-width:880px; margin:0 auto; padding:22px; }
  .hidden { display:none !important; }
  .card { background:var(--panel); border:1px solid var(--border);
    border-radius:var(--radius); padding:18px; margin-bottom:var(--gap); }
  .card h2 { font-size:14px; margin:0 0 12px; color:var(--muted);
    text-transform:uppercase; letter-spacing:.04em; font-weight:600; }
  .profile { background:var(--panel-2); border:1px solid var(--border);
    border-radius:var(--radius); padding:14px; margin-bottom:12px; }
  .profile.active { border-color:var(--accent); }
  .row { display:flex; gap:10px; flex-wrap:wrap; align-items:center; }
  .field { display:flex; flex-direction:column; gap:4px; flex:1 1 200px; }
  .field label { font-size:12px; color:var(--muted); }
  input[type=text],input[type=password],select { background:var(--bg);
    color:var(--text); border:1px solid var(--border); border-radius:8px;
    padding:9px 10px; font-size:14px; width:100%; }
  input:focus,select:focus { outline:none; border-color:var(--accent); }
  .btn { background:var(--accent); color:#fff; border:none; border-radius:8px;
    padding:9px 14px; font-size:14px; cursor:pointer; font-weight:500; }
  .btn:hover { background:var(--accent-2); }
  .btn.secondary { background:var(--panel-2); border:1px solid var(--border); color:var(--text); }
  .btn.secondary:hover { background:#252a3a; }
  .btn.danger { background:transparent; border:1px solid var(--danger); color:var(--danger); }
  .btn.danger:hover { background:rgba(224,82,96,.12); }
  .btn.small { padding:6px 10px; font-size:13px; }
  .profile-head { display:flex; align-items:center; gap:10px; margin-bottom:12px; }
  .profile-head .badge { font-size:11px; padding:2px 8px; border-radius:20px;
    background:var(--accent); color:#fff; }
  .profile-actions { display:flex; gap:8px; margin-top:12px; flex-wrap:wrap; }
  .spacer { flex:1; }
  .pw-hint { font-size:11px; color:var(--muted); margin-top:2px; }
  .toolbar { display:flex; gap:10px; margin-top:16px; flex-wrap:wrap; }
  .toast { position:fixed; bottom:20px; left:50%; transform:translateX(-50%);
    background:var(--panel-2); border:1px solid var(--border); color:var(--text);
    padding:11px 16px; border-radius:8px; opacity:0; transition:opacity .2s;
    pointer-events:none; max-width:90%; z-index:50; }
  .toast.show { opacity:1; }
  .toast.ok { border-color:var(--ok); }
  .toast.err { border-color:var(--danger); }
  .startup-grid { display:grid; grid-template-columns:1fr 1fr; gap:12px; }
  @media (max-width:560px){ .startup-grid { grid-template-columns:1fr; } }
  label.check { display:flex; align-items:center; gap:8px; font-size:14px; color:var(--text); }
  .center { min-height:70vh; display:flex; align-items:center; justify-content:center; }
  .auth-card { width:360px; max-width:92vw; }
  .auth-card .field { flex:1 1 100%; margin-bottom:12px; }
  .warn-note { color:var(--danger); font-size:13px; margin:0 0 12px; }
</style>
</head>
<body>
<header>
  <h1>UniFi Protect Viewer</h1>
  <span class="tag">Remote Configuration</span>
  <span class="spacer"></span>
  <button class="btn secondary small hidden" id="logoutBtn">Log out</button>
</header>

<div id="loginView" class="center">
  <div class="card auth-card">
    <h2>Sign in</h2>
    <div class="field"><label>Username</label><input type="text" id="loginUser" value="admin" autocomplete="username"></div>
    <div class="field"><label>Password</label><input type="password" id="loginPass" autocomplete="current-password"></div>
    <button class="btn" id="loginBtn" style="width:100%">Sign in</button>
  </div>
</div>

<div id="changeView" class="center hidden">
  <div class="card auth-card">
    <h2>Set a new password</h2>
    <p class="warn-note">You're using the default password. Set a new one to continue.</p>
    <div class="field"><label>Current password</label><input type="password" id="curPass" autocomplete="current-password"></div>
    <div class="field"><label>New password (min 8 chars)</label><input type="password" id="newPass" autocomplete="new-password"></div>
    <div class="field"><label>Confirm new password</label><input type="password" id="newPass2" autocomplete="new-password"></div>
    <button class="btn" id="changeBtn" style="width:100%">Update password</button>
  </div>
</div>

<main id="appView" class="hidden">
  <div class="card">
    <h2>Profiles</h2>
    <div id="profiles"></div>
    <div class="toolbar">
      <button class="btn secondary" id="addBtn">+ Add profile</button>
      <div class="spacer"></div>
      <button class="btn" id="saveBtn">Save profiles</button>
    </div>
  </div>

  <div class="card">
    <h2>Startup</h2>
    <div class="startup-grid">
      <div class="field">
        <label>Startup profile</label>
        <select id="startupProfile"><option value="">Show profile selector</option></select>
      </div>
      <div class="field">
        <label>Display index (0 = primary)</label>
        <input type="text" id="displayIndex" inputmode="numeric">
      </div>
    </div>
    <div style="margin-top:12px">
      <label class="check"><input type="checkbox" id="fullscreen"> Start in fullscreen</label>
    </div>
    <div class="toolbar"><div class="spacer"></div>
      <button class="btn" id="saveStartupBtn">Save startup settings</button></div>
  </div>

  <div class="card">
    <h2>Now showing</h2>
    <p class="pw-hint" style="margin-top:0">Switch what the screen displays right now — immediate, no restart.</p>
    <div class="row">
      <select id="switchProfile" style="flex:1 1 240px"></select>
      <button class="btn" id="switchBtn">Switch now</button>
      <button class="btn secondary" id="restartBtn">Restart app</button>
    </div>
    <p class="pw-hint" style="margin-top:14px">Set stream quality on the live view right now (also saved to the active profile):</p>
    <div class="row">
      <select id="liveQuality" style="flex:1 1 200px">
        <option value="low">Low</option>
        <option value="auto">Automatic</option>
        <option value="high">High</option>
      </select>
      <button class="btn" id="liveQualityBtn">Apply quality now</button>
    </div>
  </div>

  <div class="card">
    <h2>Security</h2>
    <div class="row">
      <button class="btn secondary small" id="showChangeBtn">Change web password</button>
    </div>
  </div>
</main>

<div class="toast" id="toast"></div>

<script>
  let state = { profiles: [], activeProfileId: null, startupSettings: {} };
  let forcedChange = false;
  const $ = (id) => document.getElementById(id);

  function show(view) {
    // Accept short names ('login'/'change'/'app') and map to the element IDs.
    const target = view.endsWith('View') ? view : view + 'View';
    ['loginView','changeView','appView'].forEach((v) =>
      $(v).classList.toggle('hidden', v !== target));
    $('logoutBtn').classList.toggle('hidden', target === 'loginView');
  }

  function toast(msg, kind) {
    const t = $('toast');
    t.textContent = msg;
    t.className = 'toast show ' + (kind || '');
    clearTimeout(t._timer);
    t._timer = setTimeout(() => { t.className = 'toast ' + (kind || ''); }, 2800);
  }

  async function api(method, path, body) {
    const opts = { method, headers: {}, credentials: 'same-origin' };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    const res = await fetch(path, opts);
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) { show('login'); throw new Error(data.error || 'not authenticated'); }
    if (res.status === 423 || (data && data.mustChange)) { forcedChange = true; show('change'); }
    if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
    return data;
  }

  function escapeAttr(s){ return String(s).replace(/[&<>"]/g,(c)=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])); }
  function escapeHtml(s){ return String(s).replace(/[&<>]/g,(c)=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c])); }

  function profileCard(p) {
    const active = p.id === state.activeProfileId;
    const el = document.createElement('div');
    el.className = 'profile' + (active ? ' active' : '');
    el.dataset.id = p.id || '';
    el.innerHTML = \`
      <div class="profile-head"><strong>\${p.name ? escapeHtml(p.name) : 'Untitled'}</strong>
        \${active ? '<span class="badge">active</span>' : ''}</div>
      <div class="row">
        <div class="field"><label>Profile name</label>
          <input type="text" class="f-name" value="\${escapeAttr(p.name||'')}"></div>
        <div class="field"><label>Username</label>
          <input type="text" class="f-username" value="\${escapeAttr(p.username||'')}"></div>
      </div>
      <div class="row" style="margin-top:10px">
        <div class="field"><label>Liveview URL</label>
          <input type="text" class="f-url" value="\${escapeAttr(p.url||'')}"
            placeholder="https://192.168.1.1/protect/dashboard/..."></div>
      </div>
      <div class="row" style="margin-top:10px">
        <div class="field"><label>Password</label>
          <input type="password" class="f-password" placeholder="\${p.hasPassword?'•••••••• (unchanged)':'set a password'}">
          <span class="pw-hint">Leave blank to keep the \${p.hasPassword?'existing':'(none)'} password.</span></div>
        <div class="field"><label>Stream quality (applied on load)</label>
          <select class="f-quality">
            <option value="low"\${(p.quality||'low')==='low'?' selected':''}>Low</option>
            <option value="auto"\${(p.quality||'low')==='auto'?' selected':''}>Automatic</option>
            <option value="high"\${(p.quality||'low')==='high'?' selected':''}>High</option>
          </select></div>
      </div>
      <div class="profile-actions"><button class="btn small danger remove">Delete</button></div>\`;
    el.querySelector('.remove').addEventListener('click', () => el.remove());
    return el;
  }

  function renderProfiles() {
    const wrap = $('profiles'); wrap.innerHTML = '';
    state.profiles.forEach((p) => wrap.appendChild(profileCard(p)));
    refreshSelectors();
  }

  function refreshSelectors() {
    const startup = $('startupProfile'), sw = $('switchProfile');
    const startupVal = state.startupSettings.profileId || '';
    startup.innerHTML = '<option value="">Show profile selector</option>';
    sw.innerHTML = '';
    state.profiles.forEach((p) => {
      const o1 = document.createElement('option');
      o1.value = p.id; o1.textContent = p.name || 'Untitled';
      if (p.id === startupVal) o1.selected = true; startup.appendChild(o1);
      const o2 = document.createElement('option');
      o2.value = p.id; o2.textContent = p.name || 'Untitled';
      if (p.id === state.activeProfileId) o2.selected = true; sw.appendChild(o2);
    });
  }

  function collectProfiles() {
    return [...document.querySelectorAll('.profile')].map((c) => {
      const out = { id: c.dataset.id || undefined,
        name: c.querySelector('.f-name').value,
        username: c.querySelector('.f-username').value,
        url: c.querySelector('.f-url').value,
        quality: c.querySelector('.f-quality') ? c.querySelector('.f-quality').value : 'low' };
      const pw = c.querySelector('.f-password').value;
      if (pw) out.password = pw;
      return out;
    });
  }

  async function loadState() {
    state = await api('GET', '/api/state');
    renderProfiles();
    $('fullscreen').checked = Boolean(state.startupSettings.fullscreen);
    $('displayIndex').value = state.startupSettings.displayIndex ?? 0;
    const activeProfile = state.profiles.find((p) => p.id === state.activeProfileId);
    if (activeProfile && $('liveQuality')) $('liveQuality').value = activeProfile.quality || 'low';
    show('app');
  }

  $('loginBtn').addEventListener('click', async () => {
    try {
      const data = await api('POST', '/api/login',
        { user: $('loginUser').value, password: $('loginPass').value });
      if (data.mustChange) { forcedChange = true; $('curPass').value = $('loginPass').value; show('change'); }
      else { forcedChange = false; await loadState(); }
    } catch (e) { toast(e.message, 'err'); }
  });
  $('loginPass').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('loginBtn').click(); });

  $('changeBtn').addEventListener('click', async () => {
    if ($('newPass').value !== $('newPass2').value) { toast('New passwords do not match', 'err'); return; }
    try {
      await api('POST', '/api/change-password',
        { current: $('curPass').value, next: $('newPass').value });
      forcedChange = false;
      toast('Password updated', 'ok');
      await loadState();
    } catch (e) { toast(e.message, 'err'); }
  });

  $('logoutBtn').addEventListener('click', async () => {
    try { await api('POST', '/api/logout'); } catch (_) {}
    show('login'); $('loginPass').value = '';
  });

  $('showChangeBtn').addEventListener('click', () => {
    $('curPass').value = ''; $('newPass').value = ''; $('newPass2').value = '';
    $('changeView').querySelector('.warn-note').style.display = 'none';
    show('change');
  });

  $('addBtn').addEventListener('click', () => {
    $('profiles').appendChild(profileCard({ id:'', name:'New profile', url:'', username:'', hasPassword:false }));
  });
  $('saveBtn').addEventListener('click', async () => {
    try {
      const data = await api('POST', '/api/profiles', { profiles: collectProfiles() });
      state.profiles = data.profiles; state.activeProfileId = data.activeProfileId;
      renderProfiles(); toast('Profiles saved', 'ok');
    } catch (e) { toast('Save failed: ' + e.message, 'err'); }
  });
  $('saveStartupBtn').addEventListener('click', async () => {
    try {
      const data = await api('POST', '/api/startup',
        { profileId: $('startupProfile').value || null,
          fullscreen: $('fullscreen').checked, displayIndex: $('displayIndex').value });
      state.startupSettings = data.startupSettings; toast('Startup settings saved', 'ok');
    } catch (e) { toast('Save failed: ' + e.message, 'err'); }
  });
  $('switchBtn').addEventListener('click', async () => {
    const id = $('switchProfile').value; if (!id) return;
    try {
      const data = await api('POST', '/api/switch', { profileId: id });
      state.activeProfileId = data.activeProfileId; renderProfiles();
      toast('Switched live view', 'ok');
    } catch (e) { toast('Switch failed: ' + e.message, 'err'); }
  });
  $('restartBtn').addEventListener('click', async () => {
    if (!confirm('Restart the viewer app now?')) return;
    try { await api('POST', '/api/restart'); toast('Restarting…', 'ok'); }
    catch (e) { toast('Restart failed: ' + e.message, 'err'); }
  });
  $('liveQualityBtn').addEventListener('click', async () => {
    const q = $('liveQuality').value;
    try {
      const data = await api('POST', '/api/quality', { quality: q, persist: true });
      if (data.ok) toast('Quality set to ' + q, 'ok');
      else toast('Quality set attempted (' + q + ') - live view may not be ready', 'err');
    } catch (e) { toast('Quality failed: ' + e.message, 'err'); }
  });

  (async () => {
    try { await loadState(); }
    catch (_) { if (!forcedChange) show('login'); }
  })();
</script>
</body>
</html>`;
