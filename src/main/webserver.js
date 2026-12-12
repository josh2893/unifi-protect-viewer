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
const sysmanage = require('./sysmanage');
const tilesApi = require('./tiles');
const { restartApp } = require('./restart');
const webhook = require('./webhook');

// Web interface version, read from the WEBCONFIG_VERSION file at project root.
let WEBCONFIG_VERSION = 'unknown';
try {
  const fs = require('node:fs');
  const path = require('node:path');
  // From src/main/ -> project root is two levels up.
  const vfile = path.join(__dirname, '..', '..', 'WEBCONFIG_VERSION');
  if (fs.existsSync(vfile)) WEBCONFIG_VERSION = fs.readFileSync(vfile, 'utf8').trim();
} catch (_) {
  /* leave as unknown */
}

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

// ── "Remember me" persistent tokens ─────────────────────────────────────────────
// A long-lived token stored (hashed) in the encrypted store and as a cookie.
// On boot, a valid remember-token auto-creates a session. Tokens persist across
// app restarts (sessions do not). Limited to a small ring to bound growth.

const REMEMBER_COOKIE = 'upv_remember';
const REMEMBER_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const REMEMBER_MAX = 10;

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function issueRememberToken(user) {
  const raw = randomBytes(32).toString('hex');
  const settings = store.getWebSettings();
  const tokens = (settings.rememberTokens || []).slice(-(REMEMBER_MAX - 1));
  tokens.push({ hash: hashToken(raw), user, created: Date.now() });
  store.setWebSettings({ rememberTokens: tokens });
  return raw;
}

function validateRememberToken(req) {
  const raw = parseCookies(req)[REMEMBER_COOKIE];
  if (!raw) return null;
  const h = hashToken(raw);
  const settings = store.getWebSettings();
  const now = Date.now();
  const tokens = settings.rememberTokens || [];
  const match = tokens.find((t) => t.hash === h && now - t.created < REMEMBER_TTL_MS);
  return match ? match.user : null;
}

function revokeRememberToken(req) {
  const raw = parseCookies(req)[REMEMBER_COOKIE];
  if (!raw) return;
  const h = hashToken(raw);
  const settings = store.getWebSettings();
  const tokens = (settings.rememberTokens || []).filter((t) => t.hash !== h);
  store.setWebSettings({ rememberTokens: tokens });
}

/** Resolves a session OR a remember-token into an active session. */
function resolveAuth(req, res) {
  const session = getSession(req);
  if (session) return session;
  // Try remember-me: if valid, mint a fresh session cookie transparently.
  const user = validateRememberToken(req);
  if (user) {
    const sid = createSession(user);
    if (res) {
      const cookie = `${SESSION_COOKIE}=${sid}; HttpOnly; Path=/; SameSite=Strict; Max-Age=${Math.floor(
        SESSION_TTL_MS / 1000,
      )}`;
      // Stash so the caller can attach it; we set it directly here.
      res.setHeader('Set-Cookie', cookie);
    }
    return { sid, created: Date.now(), user };
  }
  return null;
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

/** Validates a HH:MM 24-hour time string (00-23 : 00-59). */
function isValidTime(t) {
  const m = /^(\d{2}):(\d{2})$/.exec(String(t || ''));
  if (!m) return false;
  const h = parseInt(m[1], 10);
  const min = parseInt(m[2], 10);
  return h >= 0 && h <= 23 && min >= 0 && min <= 59;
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

/**
 * Toggles the kiosk UI hiding (mouse cursor + bottom control bar) live in the
 * page. show=true reveals them (for maintenance); show=false re-hides them.
 * Works by adding/removing a <style> override injected into the page.
 */
async function setKioskUiVisible(show, logger) {
  const { BrowserWindow } = require('electron');
  const win = BrowserWindow.getAllWindows()[0];
  if (!win) return false;
  // When showing: neutralise the kiosk-hide rules by inserting a higher-priority
  // override that restores the cursor and the control bar. When hiding: remove
  // that override so the original kiosk CSS takes effect again.
  const script = `(() => {
    const id = '__upv_kiosk_reveal';
    const existing = document.getElementById(id);
    if (${show ? 'true' : 'false'}) {
      if (!existing) {
        const s = document.createElement('style');
        s.id = id;
        s.textContent = [
          '*{cursor:auto !important;}',
          '[class^=LiveviewControls__LiveControlsContainer]{display:flex !important;}',
          '[data-testid="option"]{display:flex !important;}',
          '[class^=dashboard__Widgets]{display:block !important;}'
        ].join('');
        document.head.appendChild(s);
      }
      return 'shown';
    } else {
      if (existing) existing.remove();
      return 'hidden';
    }
  })();`;
  try {
    const r = await win.webContents.executeJavaScript(script, true);
    if (logger) logger.log('app', `[web] kiosk UI ${show ? 'revealed' : 're-hidden'} (${r})`);
    return true;
  } catch (e) {
    if (logger) logger.log('app', `[web] kiosk UI toggle error: ${e && e.message}`);
    return false;
  }
}

// ── Scheduled app restart ────────────────────────────────────────────────────────
// A simple in-process daily timer. Checks every minute whether the configured
// restart time has arrived, and avoids colliding with the maintenance window
// (skips if within 30 min of the maintenance time).

let _scheduleTimer = null;
let _lastScheduledFire = null; // 'YYYY-MM-DD HH:MM' to prevent double-fire

function minutesBetween(hhmmA, hhmmB) {
  const [ah, am] = hhmmA.split(':').map(Number);
  const [bh, bm] = hhmmB.split(':').map(Number);
  return Math.abs(ah * 60 + am - (bh * 60 + bm));
}

function reconcileScheduledRestart(settings, logger) {
  if (_scheduleTimer) {
    clearInterval(_scheduleTimer);
    _scheduleTimer = null;
  }
  const sched = settings.scheduledRestart || {};
  if (!sched.enabled) {
    if (logger) logger.log('app', '[web] scheduled restart disabled');
    return;
  }
  const mw = settings.maintenanceWindow || {};
  if (logger) logger.log('app', `[web] scheduled restart armed for ${sched.time} daily`);
  _scheduleTimer = setInterval(() => {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    const cur = `${hh}:${mm}`;
    const stamp = `${now.toISOString().slice(0, 10)} ${cur}`;
    if (cur !== sched.time) return;
    if (_lastScheduledFire === stamp) return; // already fired this minute
    _lastScheduledFire = stamp;
    // Collision avoidance: skip if within 30 min of an enabled maintenance window.
    if (mw.enabled && minutesBetween(sched.time, mw.time) < 30) {
      if (logger) {
        logger.log(
          'app',
          `[web] scheduled restart skipped (too close to maintenance window ${mw.time})`,
        );
      }
      return;
    }
    if (logger) logger.log('app', '[web] scheduled restart firing now');
    restartApp({ logger, reason: 'scheduled restart' });
  }, 60_000);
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

// ── Webhook restart (token auth, no session) ────────────────────────────
// The decision logic lives in ./webhook.js as a pure function so it can be
// tested without an HTTP server or an Electron stub. This is the wiring: read
// the configured token, ask webhook.js what to do, then do it.

// Separate timestamps per action: a recent app restart must not throttle a
// reboot, and vice versa - they are different capabilities with different
// windows.
const lastWebhookAccepted = { restart: 0, reboot: 0 };

/** Configured token, falling back to the install-time environment value. */
function getWebhookToken() {
  let fromSettings = '';
  try {
    fromSettings = String(store.getWebSettings().webhookToken || '');
  } catch (_) {
    /* settings unreadable - fall through to the environment */
  }
  return fromSettings || String(process.env.UPV_WEBHOOK_SECRET || '');
}

/**
 * Shared handler for both webhook capabilities. The authorisation decision is
 * identical for each; only what happens on acceptance differs.
 *
 * @param {'restart'|'reboot'} action
 */
async function handleWebhookAction(action, req, res, logger) {
  const ip = webhook.clientIp(req.socket);
  const now = Date.now();
  const d = webhook.decide({
    action,
    expectedToken: getWebhookToken(),
    headers: req.headers,
    ip,
    nowMs: now,
    lastAcceptedMs: lastWebhookAccepted[action],
  });

  if (logger) logger.log('app', `[webhook] ${d.log}`);

  if (!d.accept) return sendJson(res, d.status, d.body, d.headers);

  lastWebhookAccepted[action] = now;
  // Respond first so the caller gets a result; the delay lets it flush before
  // the process exits or the machine goes down.
  sendJson(res, d.status, d.body, d.headers);

  if (action === 'reboot') {
    setTimeout(() => sysmanage.rebootSystem(logger), 400);
  } else {
    restartApp({ logger, reason: `webhook restart from ${ip}`, delayMs: 300 });
  }
}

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
  const cookies = [
    `${SESSION_COOKIE}=${sid}; HttpOnly; Path=/; SameSite=Strict; Max-Age=${Math.floor(
      SESSION_TTL_MS / 1000,
    )}`,
  ];
  // "Remember me": issue a long-lived token cookie if requested and not in the
  // forced-change state (don't persist auth while still on default creds).
  if (payload && payload.remember && !record.mustChange) {
    const raw = issueRememberToken(record.user);
    cookies.push(
      `${REMEMBER_COOKIE}=${raw}; HttpOnly; Path=/; SameSite=Strict; Max-Age=${Math.floor(
        REMEMBER_TTL_MS / 1000,
      )}`,
    );
  }
  if (logger) logger.log('app', `[web] login ok for user "${record.user}"`);
  return sendJson(
    res,
    200,
    { ok: true, mustChange: Boolean(record.mustChange) },
    { 'Set-Cookie': cookies },
  );
}

function handleLogout(req, res) {
  const s = getSession(req);
  if (s) sessions.delete(s.sid);
  revokeRememberToken(req);
  const cookies = [
    `${SESSION_COOKIE}=; HttpOnly; Path=/; SameSite=Strict; Max-Age=0`,
    `${REMEMBER_COOKIE}=; HttpOnly; Path=/; SameSite=Strict; Max-Age=0`,
  ];
  return sendJson(res, 200, { ok: true }, { 'Set-Cookie': cookies });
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
  if (
    record &&
    record.mustChange &&
    pathname !== '/api/change-password' &&
    pathname !== '/api/logout'
  ) {
    return sendJson(res, 423, { error: 'password change required', mustChange: true });
  }

  if (req.method === 'GET' && pathname === '/api/state') {
    return sendJson(res, 200, {
      profiles: sanitiseProfiles(store.getProfiles()),
      activeProfileId: store.getActiveProfileId() || null,
      startupSettings: store.getStartupSettings(),
      settings: store.getWebSettings(),
      version: WEBCONFIG_VERSION,
      paused: sysmanage.isPaused(),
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
    if (!ok)
      return sendJson(res, 200, {
        ok: false,
        quality: q,
        note: 'set attempted; live view may not have controls yet',
      });
    return sendJson(res, 200, { ok: true, quality: q });
  }

  // ── Per-tile controls ──
  // Some cameras (G6 Entry doorbells) render a tile with several streams and
  // offer a camera-mode selector plus a picture-fit toggle. Those controls are
  // hover-activated, so on a mouseless kiosk they are unreachable - these
  // endpoints drive them remotely. See src/main/tiles.js for the mechanics.

  if (req.method === 'GET' && pathname === '/api/tiles') {
    const r = await tilesApi.listTiles(logger);
    if (!r.ok) return sendJson(res, 200, { ok: false, error: r.error, tiles: [] });
    return sendJson(res, 200, { ok: true, tiles: r.result });
  }

  if (req.method === 'GET' && pathname === '/api/tiles/measure') {
    const ms = Number(url.searchParams.get('ms')) || 5000;
    const r = await tilesApi.measureStreams(ms, logger);
    if (!r.ok) return sendJson(res, 200, { ok: false, error: r.error });
    return sendJson(res, 200, { ok: true, ...r.result });
  }

  if (req.method === 'GET' && pathname === '/api/tiles/inspect') {
    const r = await tilesApi.inspectTiles(logger);
    if (!r.ok) return sendJson(res, 200, { ok: false, error: r.error });
    return sendJson(res, 200, { ok: true, ...r.result });
  }

  if (req.method === 'POST' && pathname === '/api/tiles/mode') {
    let payload;
    try {
      payload = JSON.parse(await readBody(req));
    } catch (_) {
      return sendJson(res, 400, { error: 'invalid JSON' });
    }
    const tile = Number(payload && payload.tileIndex);
    const mode = Number(payload && payload.modeIndex);
    if (!Number.isInteger(tile) || tile < 0)
      return sendJson(res, 400, { error: 'tileIndex required' });
    if (!Number.isInteger(mode) || mode < 0)
      return sendJson(res, 400, { error: 'modeIndex required' });
    const r = await tilesApi.setTileMode(tile, mode, logger);
    if (!r.ok) return sendJson(res, 200, { ok: false, error: r.error });
    return sendJson(res, 200, { ok: true, ...r.result });
  }

  if (req.method === 'POST' && pathname === '/api/tiles/aspect') {
    let payload;
    try {
      payload = JSON.parse(await readBody(req));
    } catch (_) {
      return sendJson(res, 400, { error: 'invalid JSON' });
    }
    const tile = Number(payload && payload.tileIndex);
    if (!Number.isInteger(tile) || tile < 0)
      return sendJson(res, 400, { error: 'tileIndex required' });
    const btn = Number.isInteger(Number(payload && payload.buttonIndex))
      ? Number(payload.buttonIndex)
      : 0;
    const r = await tilesApi.toggleTileAspect(tile, btn, logger);
    if (!r.ok) return sendJson(res, 200, { ok: false, error: r.error });
    return sendJson(res, 200, { ok: true, ...r.result });
  }

  if (req.method === 'GET' && pathname === '/api/tiles/idle-stats') {
    const r = await tilesApi.idlePauseStats(logger);
    if (!r.ok) return sendJson(res, 200, { ok: false, error: r.error });
    return sendJson(res, 200, { ok: true, ...r.result });
  }

  // Generate a fresh webhook token. Authenticated (this route is inside
  // handleApi, which sits behind the session gate).
  if (req.method === 'POST' && pathname === '/api/webhook/token') {
    const token = randomBytes(24).toString('base64url');
    store.setWebSettings({ webhookToken: token });
    if (logger) logger.log('app', '[webhook] token regenerated from the web interface');
    return sendJson(res, 200, { ok: true, webhookToken: token });
  }

  if (req.method === 'POST' && pathname === '/api/restart') {
    sendJson(res, 200, { ok: true });
    // Delay briefly so the HTTP response flushes before the process exits.
    restartApp({ logger, reason: 'web restart requested', delayMs: 300 });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/reboot') {
    sendJson(res, 200, { ok: true });
    if (logger) logger.log('app', `[web] system reboot requested`);
    setTimeout(() => sysmanage.rebootSystem(logger), 400);
    return;
  }

  // ── System stats ──
  if (req.method === 'GET' && pathname === '/api/stats') {
    const stats = await sysmanage.getStats();
    return sendJson(res, 200, stats);
  }

  // ── Logs ──
  if (req.method === 'GET' && pathname === '/api/logs') {
    const source = url.searchParams.get('source') === 'system' ? 'system' : 'app';
    const lines = url.searchParams.get('lines') || '200';
    const text = await sysmanage.getLogs(source, lines);
    return sendJson(res, 200, { source, text });
  }

  // ── Pause / resume (maintenance stop/start) ──
  if (req.method === 'GET' && pathname === '/api/app-state') {
    return sendJson(res, 200, { paused: sysmanage.isPaused() });
  }
  if (req.method === 'POST' && pathname === '/api/pause') {
    const ok = await sysmanage.pauseApp(logger);
    return sendJson(res, 200, { ok, paused: true });
  }
  if (req.method === 'POST' && pathname === '/api/resume') {
    const ok = await sysmanage.resumeApp(logger);
    return sendJson(res, 200, { ok, paused: false });
  }

  // ── Settings (GPU flag, schedules, maintenance window) ──
  if (req.method === 'GET' && pathname === '/api/settings') {
    return sendJson(res, 200, { settings: store.getWebSettings(), version: WEBCONFIG_VERSION });
  }
  if (req.method === 'POST' && pathname === '/api/settings') {
    let payload;
    try {
      payload = JSON.parse(await readBody(req));
    } catch (_) {
      return sendJson(res, 400, { error: 'invalid JSON' });
    }
    const patch = {};
    if ('gpuEnabled' in payload) patch.gpuEnabled = Boolean(payload.gpuEnabled);
    if ('pauseIdleStreams' in payload) patch.pauseIdleStreams = Boolean(payload.pauseIdleStreams);
    if ('webhookToken' in payload) {
      const t = typeof payload.webhookToken === 'string' ? payload.webhookToken.trim() : null;
      if (!webhook.isValidToken(t)) {
        return sendJson(res, 400, {
          error: 'invalid webhook token',
          detail: 'Use 16-256 printable characters with no spaces, or empty to disable.',
        });
      }
      patch.webhookToken = t;
    }
    if (payload.scheduledRestart) {
      patch.scheduledRestart = {
        enabled: Boolean(payload.scheduledRestart.enabled),
        time: isValidTime(payload.scheduledRestart.time) ? payload.scheduledRestart.time : '04:00',
      };
    }
    if (payload.maintenanceWindow) {
      patch.maintenanceWindow = {
        enabled: Boolean(payload.maintenanceWindow.enabled),
        time: isValidTime(payload.maintenanceWindow.time)
          ? payload.maintenanceWindow.time
          : '03:00',
        autoUpdate: Boolean(payload.maintenanceWindow.autoUpdate),
      };
    }
    const next = store.setWebSettings(patch);
    // Persist the GPU flag to a file app.js reads at startup, so the toggle
    // survives reboots (under the user's config dir, not /tmp).
    try {
      const fs = require('node:fs');
      const os = require('node:os');
      const pathMod = require('node:path');
      const cfgDir = pathMod.join(os.homedir(), '.config', 'unifi-protect-viewer');
      fs.mkdirSync(cfgDir, { recursive: true });
      const flagPath = process.env.UPV_GPU_FLAG_FILE || pathMod.join(cfgDir, 'gpu-enabled');
      // Write + fsync so the value is durably on disk before any restart fires.
      const fd = fs.openSync(flagPath, 'w');
      fs.writeSync(fd, next.gpuEnabled ? '1' : '0');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      if (logger) logger.log('app', `[web] GPU flag file written: ${next.gpuEnabled ? '1' : '0'}`);
    } catch (e) {
      if (logger) logger.log('app', `[web] GPU flag write failed: ${e && e.message}`);
    }
    // Reconcile the scheduled-restart timer in-process.
    reconcileScheduledRestart(next, logger);
    // Reconcile the OS-update systemd timer with the saved maintenance window.
    // Fire-and-forget: the UI must not block on sudo, and the maintenance script
    // re-checks these settings at run time regardless of the timer's state.
    Promise.resolve(sysmanage.reconcileMaintenanceWindow(next.maintenanceWindow, logger)).catch(
      (e) => {
        if (logger) logger.log('app', `[maint] reconcile error: ${e && e.message}`);
      },
    );
    // Apply the idle-stream setting to the live page immediately, so the
    // toggle takes effect without waiting for a reload.
    if ('pauseIdleStreams' in payload) {
      Promise.resolve(tilesApi.setIdlePause(next.pauseIdleStreams, logger)).catch(() => {});
    }
    if (logger) logger.log('app', '[web] settings updated');
    return sendJson(res, 200, { ok: true, settings: next });
  }

  // ── Live cursor / bottom-bar visibility toggle ──
  if (req.method === 'POST' && pathname === '/api/kiosk-ui') {
    let payload;
    try {
      payload = JSON.parse(await readBody(req));
    } catch (_) {
      return sendJson(res, 400, { error: 'invalid JSON' });
    }
    const show = Boolean(payload && payload.show); // true = reveal cursor+bar
    const ok = await setKioskUiVisible(show, logger);
    return sendJson(res, 200, { ok, showing: show });
  }

  // ── OS update (streamed via SSE) ──
  if (req.method === 'GET' && pathname === '/api/os-update-stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    const send = (line) => res.write(`data: ${JSON.stringify(line)}\n\n`);
    send('Starting OS update...\n');
    sysmanage.runOsUpdate({
      onData: (chunk) => send(chunk),
      onDone: (code) => {
        res.write(`event: done\ndata: ${JSON.stringify({ code })}\n\n`);
        res.end();
      },
    });
    return;
  }

  // ── Self-update: upload zip (raw body) then stream staged build ──
  if (req.method === 'POST' && pathname === '/api/update-upload') {
    // Accept a raw zip body and write it to a temp file. Limit ~200 MB.
    const fs = require('node:fs');
    const tmpZip = '/tmp/upv-update-upload.zip';
    try {
      const chunks = [];
      let size = 0;
      const MAX = 200 * 1024 * 1024;
      await new Promise((resolve, reject) => {
        req.on('data', (c) => {
          size += c.length;
          if (size > MAX) {
            reject(new Error('upload too large (>200MB)'));
            req.destroy();
            return;
          }
          chunks.push(c);
        });
        req.on('end', resolve);
        req.on('error', reject);
      });
      fs.writeFileSync(tmpZip, Buffer.concat(chunks));
      if (logger) logger.log('app', `[web] update zip uploaded (${size} bytes)`);
      return sendJson(res, 200, { ok: true, path: tmpZip, bytes: size });
    } catch (e) {
      return sendJson(res, 400, { error: `upload failed: ${e.message}` });
    }
  }
  if (req.method === 'GET' && pathname === '/api/update-stream') {
    const fs = require('node:fs');
    const tmpZip = '/tmp/upv-update-upload.zip';
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    const send = (line) => res.write(`data: ${JSON.stringify(line)}\n\n`);
    if (!fs.existsSync(tmpZip)) {
      send('No uploaded update found. Upload a zip first.\n');
      res.write(`event: done\ndata: ${JSON.stringify({ code: 1 })}\n\n`);
      res.end();
      return;
    }
    send(
      'Starting staged update (build runs in a staging area; live install is only swapped on success)...\n',
    );
    sysmanage.runStagedUpdate(tmpZip, {
      onData: (chunk) => send(chunk),
      onDone: (code) => {
        res.write(`event: done\ndata: ${JSON.stringify({ code })}\n\n`);
        res.end();
      },
    });
    return;
  }

  // ── Version ──
  if (req.method === 'GET' && pathname === '/api/version') {
    return sendJson(res, 200, { version: WEBCONFIG_VERSION });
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

  // Arm the scheduled-restart timer from persisted settings on startup.
  try {
    const startupSettings = store.getWebSettings();
    reconcileScheduledRestart(startupSettings, logger);
    // Also re-assert the maintenance timer, so a drifted or externally-enabled
    // timer is corrected on every app start rather than only on settings save.
    Promise.resolve(
      sysmanage.reconcileMaintenanceWindow(startupSettings.maintenanceWindow, logger),
    ).catch((e) => {
      if (logger) logger.log('app', `[maint] startup reconcile error: ${e && e.message}`);
    });
  } catch (e) {
    if (logger) logger.log('app', `[web] schedule init error: ${e && e.message}`);
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      const { pathname } = url;

      // ── Public routes ──
      if (req.method === 'POST' && pathname === '/api/login') {
        return await handleLogin(req, res, logger);
      }
      // Token-authenticated, deliberately ahead of the session gate so Home
      // Assistant can call it without a login cookie. POST only: a GET would be
      // reachable by a stray link or a page prefetch.
      if (pathname === '/api/webhook/restart' || pathname === '/api/webhook/reboot') {
        if (req.method !== 'POST') {
          return sendJson(
            res,
            405,
            { error: 'method not allowed', detail: 'Use POST.' },
            { Allow: 'POST' },
          );
        }
        const action = pathname === '/api/webhook/reboot' ? 'reboot' : 'restart';
        return await handleWebhookAction(action, req, res, logger);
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

      // ── Authenticated routes (session OR remember-me token) ──
      const session = resolveAuth(req, res);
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

  // Bind failures used to be logged once at the same level as any other socket
  // error and then forgotten, leaving the app running with no web UI and no
  // obvious reason why. EADDRINUSE in particular means something else already
  // holds the port - historically a duplicate instance of this very app - so
  // retry with backoff and say so loudly.
  const MAX_BIND_ATTEMPTS = 10;
  let bindAttempts = 0;
  let bound = false;

  server.on('error', (e) => {
    if (e && e.code === 'EADDRINUSE' && !bound) {
      bindAttempts += 1;
      if (bindAttempts >= MAX_BIND_ATTEMPTS) {
        if (logger) {
          logger.log(
            'app',
            `[web] FATAL: ${cfg.host}:${cfg.port} still in use after ${bindAttempts} attempts - ` +
              `the remote config UI is NOT running. Another process (most likely a second ` +
              `instance of this app) is holding the port.`,
          );
        }
        return;
      }
      const delayMs = Math.min(30000, 1000 * 2 ** (bindAttempts - 1));
      if (logger) {
        logger.log(
          'app',
          `[web] ${cfg.host}:${cfg.port} in use - retry ${bindAttempts}/${MAX_BIND_ATTEMPTS} in ${delayMs}ms`,
        );
      }
      setTimeout(() => {
        if (!bound) server.listen(cfg.port, cfg.host);
      }, delayMs);
      return;
    }
    if (logger) logger.log('app', `[web] server error: ${e && e.message}`);
  });

  server.listen(cfg.port, cfg.host, () => {
    bound = true;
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
    --danger:#e05260; --ok:#36b37e; --warn:#e0a23a; --radius:10px; --gap:14px;
  }
  * { box-sizing:border-box; }
  body { margin:0; background:var(--bg); color:var(--text);
    font:15px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif; }
  header { padding:16px 22px; border-bottom:1px solid var(--border);
    display:flex; align-items:center; gap:12px; flex-wrap:wrap; }
  header h1 { font-size:17px; margin:0; font-weight:600; }
  header .tag { color:var(--muted); font-size:13px; }
  header .ver { color:var(--muted); font-size:12px; border:1px solid var(--border);
    padding:2px 8px; border-radius:20px; }
  header .spacer { flex:1; }
  .pausebadge { font-size:12px; color:var(--warn); border:1px solid var(--warn);
    padding:3px 9px; border-radius:20px; }
  nav.tabs { display:flex; gap:4px; padding:0 22px; border-bottom:1px solid var(--border);
    overflow-x:auto; }
  nav.tabs button { background:none; border:none; color:var(--muted); padding:12px 14px;
    font-size:14px; cursor:pointer; border-bottom:2px solid transparent; white-space:nowrap; }
  nav.tabs button.active { color:var(--text); border-bottom-color:var(--accent); }
  main { max-width:920px; margin:0 auto; padding:22px; }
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
  input[type=text],input[type=password],input[type=time],select { background:var(--bg);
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
  .btn.warn { background:transparent; border:1px solid var(--warn); color:var(--warn); }
  .btn.small { padding:6px 10px; font-size:13px; }
  /* Disabled buttons read as genuinely unavailable, not just faded: no accent
     colour, no hover response. Used for Start/Stop, which are mutually
     exclusive depending on whether the app is running. */
  .btn:disabled,
  .btn:disabled:hover { opacity:.45; cursor:not-allowed; filter:grayscale(1);
    background:var(--panel-2); border:1px solid var(--border); color:var(--muted); }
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
  /* Stat bars */
  .stat { margin-bottom:16px; }
  .stat-head { display:flex; justify-content:space-between; font-size:13px; margin-bottom:6px; }
  .stat-head .val { color:var(--muted); }
  .bar { height:10px; background:var(--panel-2); border-radius:6px; overflow:hidden;
    border:1px solid var(--border); }
  .bar-fill { height:100%; width:0%; border-radius:6px; transition:width .4s ease, background .4s;
    background:var(--accent); }
  .bar-fill.warn { background:var(--warn); }
  .bar-fill.crit { background:var(--danger); }
  .stat-grid { display:grid; grid-template-columns:1fr 1fr; gap:18px; }
  @media (max-width:620px){ .stat-grid { grid-template-columns:1fr; } }
  .kv { display:flex; justify-content:space-between; font-size:13px; padding:4px 0;
    border-bottom:1px solid var(--border); }
  .kv:last-child { border-bottom:none; }
  .kv .k { color:var(--muted); }
  pre.log { background:#0a0c12; border:1px solid var(--border); border-radius:8px;
    padding:12px; font:12px/1.4 ui-monospace,Menlo,Consolas,monospace; color:#cdd3e0;
    max-height:460px; overflow:auto; white-space:pre-wrap; word-break:break-word; }
  .pill { font-size:11px; padding:2px 8px; border-radius:20px; border:1px solid var(--border);
    color:var(--muted); }
  .pill.ok { color:var(--ok); border-color:var(--ok); }
  .pill.bad { color:var(--danger); border-color:var(--danger); }
  progress { width:100%; height:10px; }
</style>
</head>
<body>
<header>
  <h1>UniFi Protect Viewer</h1>
  <span class="tag">Remote Configuration</span>
  <span class="ver" id="verBadge">v?</span>
  <span class="spacer"></span>
  <span class="pausebadge hidden" id="pauseBadge">App paused</span>
  <button class="btn secondary small hidden" id="logoutBtn">Log out</button>
</header>

<!-- LOGIN -->
<div id="loginView" class="center">
  <div class="card auth-card">
    <h2>Sign in</h2>
    <div class="field"><label>Username</label><input type="text" id="loginUser" value="admin" autocomplete="username"></div>
    <div class="field"><label>Password</label><input type="password" id="loginPass" autocomplete="current-password"></div>
    <label class="check" style="margin-bottom:12px"><input type="checkbox" id="rememberMe"> Remember me on this device</label>
    <button class="btn" id="loginBtn" style="width:100%">Sign in</button>
  </div>
</div>

<!-- FORCED CHANGE -->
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

<!-- APP -->
<nav class="tabs hidden" id="tabs">
  <button data-tab="profiles" class="active">Profiles</button>
  <button data-tab="stats">System Stats</button>
  <button data-tab="tiles">Tiles</button>
  <button data-tab="control">Control</button>
  <button data-tab="logs">Logs</button>
  <button data-tab="maintenance">Maintenance</button>
  <button data-tab="settings">Settings</button>
</nav>

<main id="appView" class="hidden">
  <!-- PROFILES TAB -->
  <section data-pane="profiles">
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
        <div class="field"><label>Startup profile</label>
          <select id="startupProfile"><option value="">Show profile selector</option></select></div>
        <div class="field"><label>Display index (0 = primary)</label>
          <input type="text" id="displayIndex" inputmode="numeric"></div>
      </div>
      <div style="margin-top:12px"><label class="check"><input type="checkbox" id="fullscreen"> Start in fullscreen</label></div>
      <div class="toolbar"><div class="spacer"></div><button class="btn" id="saveStartupBtn">Save startup settings</button></div>
    </div>
    <div class="card">
      <h2>Now showing</h2>
      <p class="pw-hint" style="margin-top:0">Switch what the screen displays right now — immediate, no restart.</p>
      <div class="row">
        <select id="switchProfile" style="flex:1 1 240px"></select>
        <button class="btn" id="switchBtn">Switch now</button>
      </div>
      <p class="pw-hint" style="margin-top:14px">Set stream quality on the live view right now (also saved to the active profile):</p>
      <div class="row">
        <select id="liveQuality" style="flex:1 1 200px">
          <option value="low">Low</option><option value="auto">Automatic</option><option value="high">High</option>
        </select>
        <button class="btn" id="liveQualityBtn">Apply quality now</button>
      </div>
    </div>
  </section>

  <!-- TILES TAB -->
  <section data-pane="tiles" class="hidden">
    <div class="card">
      <h2>Idle Stream Pausing</h2>
      <p class="muted" style="margin:6px 0 12px">
        Some Protect tiles keep decoding a camera that is rendered into a zero-pixel
        box &mdash; invisible, but still costing CPU. On a G6 Entry doorbell this was
        measured at 24 megapixels/sec (28% of the whole dashboard) for a stream showing
        nothing. Neither the quality setting nor the camera-mode buttons stop it.
        This pauses any stream that renders no pixels, and resumes it the moment it
        has a size again.
      </p>
      <label style="display:flex;align-items:center;gap:8px">
        <input type="checkbox" id="idlePauseEnabled" />
        <span>Pause streams that render nothing</span>
      </label>
      <div class="muted" id="idleStats" style="margin-top:8px">&mdash;</div>
    </div>

    <div class="card">
      <h2>Stream Cost</h2>
      <p class="muted" style="margin:6px 0 12px">
        Measures real decode work per stream. Megapixels per <em>second</em>, not per
        frame &mdash; streams run at very different frame rates and per-second is what
        costs CPU.
      </p>
      <button class="btn" id="measureBtn">Measure for 5 seconds</button>
      <div id="measureOut" style="margin-top:12px"></div>
    </div>

    <div class="card">
      <h2>Tiles</h2>
      <p class="muted" style="margin:6px 0 12px">
        Camera mode and picture-fit controls for each tile. These are normally only
        reachable by hovering a tile with a mouse, which a kiosk does not have.
      </p>
      <button class="btn secondary" id="tilesRefreshBtn">Refresh</button>
      <div id="tilesOut" style="margin-top:12px"></div>
    </div>

    <div class="card">
      <h2>Page Inspector</h2>
      <p class="muted" style="margin:6px 0 12px">
        Dumps the live tile and button structure. Protect's class names carry build
        hashes and change between releases; if the controls above stop working, run
        this to see the current markup rather than guessing.
      </p>
      <button class="btn secondary" id="inspectBtn">Inspect page</button>
      <pre id="inspectOut" style="margin-top:12px;max-height:340px;overflow:auto;
        background:var(--panel-2);border:1px solid var(--border);border-radius:8px;
        padding:10px;font-size:12px;white-space:pre-wrap"></pre>
    </div>
  </section>

  <!-- STATS TAB -->
  <section data-pane="stats" class="hidden">
    <div class="card">
      <h2>Live System Stats</h2>
      <div class="stat-grid">
        <div>
          <div class="stat"><div class="stat-head"><span>CPU</span><span class="val" id="cpuVal">—</span></div>
            <div class="bar"><div class="bar-fill" id="cpuBar"></div></div></div>
          <div class="stat"><div class="stat-head"><span>Memory</span><span class="val" id="memVal">—</span></div>
            <div class="bar"><div class="bar-fill" id="memBar"></div></div></div>
          <div class="stat"><div class="stat-head"><span>Storage (/)</span><span class="val" id="diskVal">—</span></div>
            <div class="bar"><div class="bar-fill" id="diskBar"></div></div></div>
          <div class="stat"><div class="stat-head"><span>Temperature</span><span class="val" id="tempVal">—</span></div>
            <div class="bar"><div class="bar-fill" id="tempBar"></div></div></div>
        </div>
        <div>
          <div class="kv"><span class="k">Load average (1/5/15m)</span><span id="loadVal">—</span></div>
          <div class="kv"><span class="k">CPU cores</span><span id="coreVal">—</span></div>
          <div class="kv"><span class="k">GPU (V3D) clock</span><span id="gpuClock">—</span></div>
          <div class="kv"><span class="k">Throttling now</span><span id="gpuThrottle">—</span></div>
          <div class="kv"><span class="k">Throttling occurred</span><span id="gpuThrottleEver">—</span></div>
          <div class="kv"><span class="k">Uptime</span><span id="uptimeVal">—</span></div>
          <div class="kv"><span class="k">Hostname</span><span id="hostVal">—</span></div>
        </div>
      </div>
      <h2 style="margin-top:18px">Hardware Acceleration (ground truth)</h2>
      <div class="stat-grid">
        <div>
          <div class="kv"><span class="k">Accel flags enabled (our setting)</span><span id="accFlags">—</span></div>
          <div class="kv"><span class="k">Launch switch: video decode</span><span id="accSwitchVid">—</span></div>
          <div class="kv"><span class="k">Launch switch: GPU raster</span><span id="accSwitchRaster">—</span></div>
        </div>
        <div>
          <div class="kv"><span class="k">Chromium: GPU compositing</span><span id="accComposit">—</span></div>
          <div class="kv"><span class="k">Chromium: video decode</span><span id="accVideo">—</span></div>
          <div class="kv"><span class="k">Chromium: rasterization</span><span id="accRaster">—</span></div>
        </div>
      </div>
      <p class="pw-hint" style="margin-top:14px">Note: Raspberry Pi GPUs don't expose a simple "percent busy" figure, so GPU is shown as clock speed + throttling state rather than a percentage. "Ground truth" below reads Chromium's own GPU feature status from the running app — this is what tells you whether the app is actually using the GPU or falling back to CPU.</p>
    </div>
  </section>

  <!-- CONTROL TAB -->
  <section data-pane="control" class="hidden">
    <div class="card">
      <h2>App Control</h2>
      <p class="pw-hint" style="margin-top:0">Stop the app for maintenance (it goes to a black screen and stops decoding; it will not auto-restart until you start it again).</p>
      <div class="row">
        <button class="btn warn" id="pauseBtn">Stop app (maintenance)</button>
        <button class="btn" id="resumeBtn">Start app</button>
        <button class="btn secondary" id="restartBtn">Restart app now</button>
      </div>
    </div>
    <div class="card">
      <h2>Restart Webhook</h2>
      <p class="pw-hint" style="margin-top:0">Lets Home Assistant (or a wall button driving it) restart the app &mdash; or reboot the whole Pi &mdash; with a single HTTP call. One token covers both. An empty token disables them entirely.</p>
      <div class="field">
        <label>Webhook token</label>
        <input type="text" id="webhookToken" autocomplete="off" spellcheck="false" placeholder="(disabled &mdash; generate one, or paste your fleet secret)">
      </div>
      <div class="row">
        <button class="btn" id="webhookGenBtn">Generate new token</button>
        <button class="btn secondary" id="webhookSaveBtn">Save token</button>
        <button class="btn secondary" id="webhookCopyBtn">Copy HA config</button>
      </div>
      <p class="pw-hint">Paste into Home Assistant <code>configuration.yaml</code>, then point a button at each <code>rest_command</code>. Restart is rate-limited to one every 10 seconds, reboot to one a minute. Every attempt is logged with its source IP.</p>
      <pre class="log" id="webhookYaml" style="max-height:220px">Save a token to see the config.</pre>
    </div>
    <div class="card">
      <h2>System</h2>
      <p class="pw-hint" style="margin-top:0">Reboot the whole Raspberry Pi. The app will come back automatically on boot.</p>
      <div class="row">
        <button class="btn danger" id="rebootBtn">Reboot Pi</button>
      </div>
    </div>
    <div class="card">
      <h2>Kiosk Display</h2>
      <p class="pw-hint" style="margin-top:0">Temporarily reveal the mouse cursor and the bottom navigation bar (e.g. to interact on the screen during maintenance), then hide them again.</p>
      <div class="row">
        <button class="btn secondary" id="revealUiBtn">Show cursor &amp; bottom bar</button>
        <button class="btn secondary" id="hideUiBtn">Hide cursor &amp; bottom bar</button>
      </div>
    </div>
  </section>

  <!-- LOGS TAB -->
  <section data-pane="logs" class="hidden">
    <div class="card">
      <h2>Logs</h2>
      <div class="row" style="margin-bottom:12px">
        <select id="logSource" style="flex:1 1 200px">
          <option value="app">App log</option><option value="system">System (journalctl)</option>
        </select>
        <select id="logLines" style="flex:0 1 140px">
          <option value="100">100 lines</option><option value="200" selected>200 lines</option>
          <option value="500">500 lines</option><option value="1000">1000 lines</option>
        </select>
        <button class="btn" id="logRefresh">Refresh</button>
        <label class="check"><input type="checkbox" id="logAuto"> Auto</label>
      </div>
      <pre class="log" id="logOut">Select a source and refresh.</pre>
    </div>
  </section>

  <!-- MAINTENANCE TAB -->
  <section data-pane="maintenance" class="hidden">
    <div class="card">
      <h2>OS Updates</h2>
      <p class="pw-hint" style="margin-top:0">Runs apt-get update &amp; upgrade on the device. Output streams live below.</p>
      <div class="row"><button class="btn" id="osUpdateBtn">Run OS update now</button></div>
      <pre class="log hidden" id="osUpdateOut"></pre>
    </div>
    <div class="card">
      <h2>Maintenance Window</h2>
      <p class="pw-hint" style="margin-top:0">A scheduled time for automated maintenance. (OS auto-update runs via a system timer installed by setup.sh.)</p>
      <div class="row">
        <label class="check"><input type="checkbox" id="mwEnabled"> Enable window</label>
        <div class="field" style="flex:0 1 140px"><label>Time</label><input type="time" id="mwTime" value="03:00"></div>
        <label class="check"><input type="checkbox" id="mwAuto"> Auto-run OS updates</label>
      </div>
    </div>
    <div class="card">
      <h2>Scheduled App Restart</h2>
      <p class="pw-hint" style="margin-top:0">Restart the app daily (helps with overnight tile freezes). Skips automatically if within 30 minutes of the maintenance window.</p>
      <div class="row">
        <label class="check"><input type="checkbox" id="srEnabled"> Enable daily restart</label>
        <div class="field" style="flex:0 1 140px"><label>Time</label><input type="time" id="srTime" value="04:00"></div>
      </div>
      <div class="toolbar"><div class="spacer"></div><button class="btn" id="saveSchedBtn">Save schedules</button></div>
    </div>
    <div class="card">
      <h2>Update Web Interface (from zip)</h2>
      <p class="pw-hint" style="margin-top:0">Upload a new project zip. It is built in a staging area; the live install is only swapped if the build succeeds, and the previous version is backed up for rollback. The build can take several minutes.</p>
      <div class="row">
        <input type="file" id="updateFile" accept=".zip" style="flex:1 1 240px; color:var(--muted)">
        <button class="btn" id="updateBtn">Upload &amp; update</button>
      </div>
      <pre class="log hidden" id="updateOut"></pre>
      <!-- Shown only once a build has succeeded: the new version is staged and
           swapped, but the running process still holds the old code, so a
           restart is the required next step. Offering it here saves hunting
           for it on the Control tab. -->
      <div class="row hidden" id="updateDone" style="margin-top:12px;align-items:center;gap:10px">
        <span style="color:var(--ok, #7bd88f)">Update installed. Restart the app to run it.</span>
        <button class="btn" id="updateRestartBtn">Restart app now</button>
      </div>
    </div>
  </section>

  <!-- SETTINGS TAB -->
  <section data-pane="settings" class="hidden">
    <div class="card">
      <h2>Performance</h2>
      <label class="check"><input type="checkbox" id="gpuEnabled"> Enable GPU hardware acceleration flags</label>
      <p class="pw-hint">Toggles Chromium GPU/video-decode flags. Takes effect after the app restarts. Turn off to compare CPU-only rendering.</p>
      <div class="toolbar"><div class="spacer"></div><button class="btn" id="saveSettingsBtn">Save &amp; restart app</button></div>
    </div>
    <div class="card">
      <h2>Security</h2>
      <div class="row"><button class="btn secondary small" id="showChangeBtn">Change web password</button></div>
    </div>
    <div class="card">
      <h2>About</h2>
      <div class="kv"><span class="k">Web interface version</span><span id="aboutVer">—</span></div>
    </div>
  </section>
</main>

<div class="toast" id="toast"></div>

<script>
  let state = { profiles: [], activeProfileId: null, startupSettings: {}, settings: {}, version: '?' };
  let forcedChange = false;
  let statsTimer = null, logTimer = null;
  const $ = (id) => document.getElementById(id);

  function show(view) {
    const target = view.endsWith('View') ? view : view + 'View';
    ['loginView','changeView','appView'].forEach((v) => $(v).classList.toggle('hidden', v !== target));
    $('tabs').classList.toggle('hidden', target !== 'appView');
    $('logoutBtn').classList.toggle('hidden', target === 'loginView');
  }

  function toast(msg, kind) {
    const t = $('toast'); t.textContent = msg; t.className = 'toast show ' + (kind || '');
    clearTimeout(t._timer); t._timer = setTimeout(() => { t.className = 'toast ' + (kind || ''); }, 2800);
  }

  async function api(method, path, body) {
    const opts = { method, headers: {}, credentials: 'same-origin' };
    if (body !== undefined) { opts.headers['Content-Type'] = 'application/json'; opts.body = JSON.stringify(body); }
    const res = await fetch(path, opts);
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) { show('login'); throw new Error(data.error || 'not authenticated'); }
    if (res.status === 423 || (data && data.mustChange)) { forcedChange = true; show('change'); }
    if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
    return data;
  }

  function escapeAttr(s){ return String(s).replace(/[&<>"]/g,(c)=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c])); }
  function escapeHtml(s){ return String(s).replace(/[&<>]/g,(c)=>({'&':'&amp;','<':'&lt;','>':'&gt;'}[c])); }
  function fmtBytes(b){ if(!b&&b!==0)return '—'; const u=['B','KB','MB','GB','TB']; let i=0,v=b; while(v>=1024&&i<u.length-1){v/=1024;i++;} return v.toFixed(1)+' '+u[i]; }
  function fmtUptime(s){ const d=Math.floor(s/86400),h=Math.floor((s%86400)/3600),m=Math.floor((s%3600)/60); return (d?d+'d ':'')+(h?h+'h ':'')+m+'m'; }

  // ── Tabs ──
  document.querySelectorAll('nav.tabs button').forEach((b) => {
    b.addEventListener('click', () => {
      document.querySelectorAll('nav.tabs button').forEach((x) => x.classList.remove('active'));
      b.classList.add('active');
      const tab = b.dataset.tab;
      document.querySelectorAll('main section').forEach((s) => s.classList.toggle('hidden', s.dataset.pane !== tab));
      onTabShown(tab);
    });
  });
  function onTabShown(tab) {
    if (statsTimer) { clearInterval(statsTimer); statsTimer = null; }
    if (logTimer) { clearInterval(logTimer); logTimer = null; }
    if (tab === 'stats') { refreshStats(); statsTimer = setInterval(refreshStats, 2000); }
    if (tab === 'logs') { refreshLogs(); }
    if (tab === 'tiles') { refreshTiles(); refreshIdleStats(); }
    // The app may have been stopped or started from elsewhere since this page
    // loaded, so re-read it rather than trusting the state from page load.
    if (tab === 'control') { refreshRunState(); }
  }

  // ── Profiles ──
  function profileCard(p) {
    const active = p.id === state.activeProfileId;
    const el = document.createElement('div');
    el.className = 'profile' + (active ? ' active' : '');
    el.dataset.id = p.id || '';
    el.innerHTML = \`
      <div class="profile-head"><strong>\${p.name ? escapeHtml(p.name) : 'Untitled'}</strong>
        \${active ? '<span class="badge">active</span>' : ''}</div>
      <div class="row">
        <div class="field"><label>Profile name</label><input type="text" class="f-name" value="\${escapeAttr(p.name||'')}"></div>
        <div class="field"><label>Username</label><input type="text" class="f-username" value="\${escapeAttr(p.username||'')}"></div>
      </div>
      <div class="row" style="margin-top:10px">
        <div class="field"><label>Liveview URL</label><input type="text" class="f-url" value="\${escapeAttr(p.url||'')}" placeholder="https://192.168.1.1/protect/dashboard/..."></div>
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
    startup.innerHTML = '<option value="">Show profile selector</option>'; sw.innerHTML = '';
    state.profiles.forEach((p) => {
      const o1 = document.createElement('option'); o1.value = p.id; o1.textContent = p.name || 'Untitled';
      if (p.id === startupVal) o1.selected = true; startup.appendChild(o1);
      const o2 = document.createElement('option'); o2.value = p.id; o2.textContent = p.name || 'Untitled';
      if (p.id === state.activeProfileId) o2.selected = true; sw.appendChild(o2);
    });
  }
  function collectProfiles() {
    return [...document.querySelectorAll('.profile')].map((c) => {
      const out = { id: c.dataset.id || undefined, name: c.querySelector('.f-name').value,
        username: c.querySelector('.f-username').value, url: c.querySelector('.f-url').value,
        quality: c.querySelector('.f-quality') ? c.querySelector('.f-quality').value : 'low' };
      const pw = c.querySelector('.f-password').value; if (pw) out.password = pw;
      return out;
    });
  }

  // ── Stats ──
  function setBar(barId, valId, percent, text) {
    const bar = $(barId), val = $(valId);
    if (percent === null || percent === undefined) { bar.style.width = '0%'; val.textContent = text || 'n/a'; return; }
    bar.style.width = Math.max(0, Math.min(100, percent)) + '%';
    bar.className = 'bar-fill' + (percent >= 90 ? ' crit' : percent >= 75 ? ' warn' : '');
    val.textContent = text;
  }
  async function refreshStats() {
    try {
      const s = await api('GET', '/api/stats');
      setBar('cpuBar','cpuVal', s.cpu.percent, s.cpu.percent===null?'sampling…':s.cpu.percent+'%');
      setBar('memBar','memVal', s.memory.usedPercent, s.memory.usedPercent+'% ('+fmtBytes(s.memory.usedBytes)+' / '+fmtBytes(s.memory.totalBytes)+')');
      if (s.storage) setBar('diskBar','diskVal', s.storage.usedPercent, s.storage.usedPercent+'% ('+fmtBytes(s.storage.usedBytes)+' / '+fmtBytes(s.storage.totalBytes)+')');
      else setBar('diskBar','diskVal', null, 'n/a');
      if (s.temperature !== null) { const tp = Math.min(100, Math.round((s.temperature/85)*100)); setBar('tempBar','tempVal', tp, s.temperature+'°C'); }
      else setBar('tempBar','tempVal', null, 'n/a');
      $('loadVal').textContent = s.cpu.loadAvg.map((x)=>x.toFixed(2)).join(' / ');
      $('coreVal').textContent = s.cpu.cores;
      $('gpuClock').textContent = s.gpu.v3dClockMhz!=null ? s.gpu.v3dClockMhz+' MHz' : 'n/a';
      if (s.gpu.throttled) {
        $('gpuThrottle').innerHTML = (s.gpu.throttled.throttledNow||s.gpu.throttled.underVoltageNow)
          ? '<span class="pill bad">yes</span>' : '<span class="pill ok">no</span>';
        $('gpuThrottleEver').innerHTML = (s.gpu.throttled.throttledOccurred||s.gpu.throttled.underVoltageOccurred)
          ? '<span class="pill bad">yes</span>' : '<span class="pill ok">no</span>';
      } else { $('gpuThrottle').textContent='n/a'; $('gpuThrottleEver').textContent='n/a'; }
      $('uptimeVal').textContent = fmtUptime(s.uptimeSec);
      $('hostVal').textContent = s.hostname;
      // Hardware acceleration ground truth.
      const pill = (v) => v ? '<span class="pill ok">yes</span>' : '<span class="pill bad">no</span>';
      const g = s.gpu || {};
      $('accFlags').innerHTML = g.flagsEnabled==null ? 'n/a' : pill(g.flagsEnabled);
      if (g.activeSwitches) {
        $('accSwitchVid').innerHTML = pill(g.activeSwitches.acceleratedVideoDecode);
        $('accSwitchRaster').innerHTML = pill(g.activeSwitches.gpuRasterization);
      } else { $('accSwitchVid').textContent='n/a'; $('accSwitchRaster').textContent='n/a'; }
      if (g.accel) {
        const fmt = (x) => x ? String(x).replace(/_/g,' ') : 'n/a';
        const good = (x) => x && /enabled/i.test(String(x));
        $('accComposit').innerHTML = '<span class="pill '+(good(g.accel.gpuCompositing)?'ok':'bad')+'">'+fmt(g.accel.gpuCompositing)+'</span>';
        $('accVideo').innerHTML = '<span class="pill '+(good(g.accel.videoDecode)?'ok':'bad')+'">'+fmt(g.accel.videoDecode)+'</span>';
        $('accRaster').innerHTML = '<span class="pill '+(good(g.accel.rasterization)?'ok':'bad')+'">'+fmt(g.accel.rasterization)+'</span>';
      } else { $('accComposit').textContent='n/a'; $('accVideo').textContent='n/a'; $('accRaster').textContent='n/a'; }
    } catch (e) { /* tab may have changed */ }
  }

  // ── Logs ──
  async function refreshLogs() {
    try {
      const src = $('logSource').value, lines = $('logLines').value;
      const d = await api('GET', '/api/logs?source='+src+'&lines='+lines);
      $('logOut').textContent = d.text || '(empty)';
      $('logOut').scrollTop = $('logOut').scrollHeight;
    } catch (e) { $('logOut').textContent = 'Error: ' + e.message; }
  }

  // ── SSE helper for streamed commands ──
  function streamSSE(url, outEl, onDone) {
    outEl.classList.remove('hidden'); outEl.textContent = '';
    const es = new EventSource(url);
    es.onmessage = (ev) => { try { outEl.textContent += JSON.parse(ev.data); } catch(_){ outEl.textContent += ev.data; } outEl.scrollTop = outEl.scrollHeight; };
    es.addEventListener('done', (ev) => { es.close(); let code=0; try{code=JSON.parse(ev.data).code;}catch(_){} if(onDone) onDone(code); });
    es.onerror = () => { es.close(); if(onDone) onDone(-1); };
    return es;
  }

  // ── Load + boot ──
  async function loadState() {
    state = await api('GET', '/api/state');
    renderProfiles();
    $('fullscreen').checked = Boolean(state.startupSettings.fullscreen);
    $('displayIndex').value = state.startupSettings.displayIndex ?? 0;
    const ap = state.profiles.find((p) => p.id === state.activeProfileId);
    if (ap && $('liveQuality')) $('liveQuality').value = ap.quality || 'low';
    // settings
    const st = state.settings || {};
    $('gpuEnabled').checked = st.gpuEnabled !== false;
    if ($('idlePauseEnabled')) $('idlePauseEnabled').checked = st.pauseIdleStreams !== false;
    if (st.scheduledRestart) { $('srEnabled').checked = !!st.scheduledRestart.enabled; $('srTime').value = st.scheduledRestart.time || '04:00'; }
    if (st.maintenanceWindow) { $('mwEnabled').checked = !!st.maintenanceWindow.enabled; $('mwTime').value = st.maintenanceWindow.time || '03:00'; $('mwAuto').checked = !!st.maintenanceWindow.autoUpdate; }
    // Guarded deliberately. Everything between the /api/state fetch and
    // show('app') is load-bearing for LOGIN: if any line here throws, the app
    // pane never becomes visible and the user is left staring at the login
    // screen with no obvious reason why. A cosmetic card must never be able to
    // do that, so its failure is contained and logged instead.
    try {
      if ($('webhookToken')) { $('webhookToken').value = st.webhookToken || ''; renderWebhookYaml(); }
    } catch (e) { console.error('[upv] webhook card render failed (ignored):', e); }
    // version + pause
    $('verBadge').textContent = 'v' + (state.version || '?');
    $('aboutVer').textContent = state.version || '?';
    $('pauseBadge').classList.toggle('hidden', !state.paused);
    applyRunState(state.paused);
    show('app');
  }

  // Stop and Start are mutually exclusive: only one is ever actionable. Showing
  // "Start app" in accent blue while the app is already running invited a click
  // that could do nothing, so the unavailable one is greyed out instead.
  function applyRunState(paused) {
    const running = !paused;
    if ($('resumeBtn')) {
      $('resumeBtn').disabled = running;
      $('resumeBtn').title = running ? 'The app is already running' : 'Start the app';
    }
    if ($('pauseBtn')) {
      $('pauseBtn').disabled = paused;
      $('pauseBtn').title = paused ? 'The app is already stopped' : 'Stop the app for maintenance';
    }
    if ($('restartBtn')) {
      $('restartBtn').disabled = paused;
      $('restartBtn').title = paused ? 'Start the app first' : 'Restart the app now';
    }
  }

  // Re-read the live pause state; the app may have been stopped or started
  // from elsewhere (tray, SSH, a previous browser session).
  async function refreshRunState() {
    try {
      const d = await api('GET', '/api/app-state');
      state.paused = !!d.paused;
      $('pauseBadge').classList.toggle('hidden', !state.paused);
      applyRunState(state.paused);
    } catch (_) {
      /* leave the last known state in place */
    }
  }

  // ── Auth handlers ──
  $('loginBtn').addEventListener('click', async () => {
    try {
      const data = await api('POST', '/api/login', { user: $('loginUser').value, password: $('loginPass').value, remember: $('rememberMe').checked });
      if (data.mustChange) { forcedChange = true; $('curPass').value = $('loginPass').value; show('change'); }
      else { forcedChange = false; await loadState(); }
    } catch (e) { toast(e.message, 'err'); }
  });
  $('loginPass').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('loginBtn').click(); });
  $('changeBtn').addEventListener('click', async () => {
    if ($('newPass').value !== $('newPass2').value) { toast('New passwords do not match', 'err'); return; }
    try { await api('POST', '/api/change-password', { current: $('curPass').value, next: $('newPass').value });
      forcedChange = false; toast('Password updated', 'ok'); await loadState();
    } catch (e) { toast(e.message, 'err'); }
  });
  $('logoutBtn').addEventListener('click', async () => { try { await api('POST', '/api/logout'); } catch(_){} show('login'); $('loginPass').value=''; });
  $('showChangeBtn').addEventListener('click', () => { $('curPass').value=''; $('newPass').value=''; $('newPass2').value='';
    $('changeView').querySelector('.warn-note').style.display='none'; show('change'); });

  // ── Profile handlers ──
  $('addBtn').addEventListener('click', () => { $('profiles').appendChild(profileCard({ id:'', name:'New profile', url:'', username:'', hasPassword:false, quality:'low' })); });
  $('saveBtn').addEventListener('click', async () => {
    try { const data = await api('POST', '/api/profiles', { profiles: collectProfiles() });
      state.profiles = data.profiles; state.activeProfileId = data.activeProfileId; renderProfiles(); toast('Profiles saved', 'ok');
    } catch (e) { toast('Save failed: ' + e.message, 'err'); }
  });
  $('saveStartupBtn').addEventListener('click', async () => {
    try { const data = await api('POST', '/api/startup', { profileId: $('startupProfile').value || null, fullscreen: $('fullscreen').checked, displayIndex: $('displayIndex').value });
      state.startupSettings = data.startupSettings; toast('Startup settings saved', 'ok');
    } catch (e) { toast('Save failed: ' + e.message, 'err'); }
  });
  $('switchBtn').addEventListener('click', async () => {
    const id = $('switchProfile').value; if (!id) return;
    try { const data = await api('POST', '/api/switch', { profileId: id }); state.activeProfileId = data.activeProfileId; renderProfiles(); toast('Switched live view', 'ok'); }
    catch (e) { toast('Switch failed: ' + e.message, 'err'); }
  });
  $('liveQualityBtn').addEventListener('click', async () => {
    const q = $('liveQuality').value;
    try { const data = await api('POST', '/api/quality', { quality: q, persist: true });
      toast(data.ok ? ('Quality set to ' + q) : ('Quality attempted (' + q + ') — live view may not be ready'), data.ok ? 'ok' : 'err');
    } catch (e) { toast('Quality failed: ' + e.message, 'err'); }
  });

  // ── Tiles handlers ──
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"]/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

  async function refreshIdleStats() {
    if (!$('idleStats')) return;
    try {
      const d = await api('GET', '/api/tiles/idle-stats');
      if (!d.ok) { $('idleStats').textContent = d.error || 'unavailable'; return; }
      const s = d.stats || {};
      $('idleStats').textContent =
        'Watcher ' + (s.watching ? 'running' : 'stopped') +
        ' — paused ' + (s.paused || 0) + ', resumed ' + (s.resumed || 0) +
        (s.gaveUp ? ', gave up on ' + s.gaveUp : '');
    } catch (e) { $('idleStats').textContent = 'unavailable'; }
  }

  if ($('idlePauseEnabled')) $('idlePauseEnabled').addEventListener('change', async (e) => {
    try {
      await api('PATCH', '/api/settings', { pauseIdleStreams: e.target.checked });
      toast(e.target.checked ? 'Idle stream pausing on' : 'Idle stream pausing off', 'ok');
      setTimeout(refreshIdleStats, 500);
    } catch (err) { toast('Failed: ' + err.message, 'err'); }
  });

  if ($('measureBtn')) $('measureBtn').addEventListener('click', async () => {
    $('measureBtn').disabled = true;
    $('measureOut').innerHTML = '<span class="muted">Sampling for 5 seconds…</span>';
    try {
      const d = await api('GET', '/api/tiles/measure?ms=5000');
      if (!d.ok) { $('measureOut').innerHTML = '<span class="muted">' + esc(d.error) + '</span>'; return; }
      const rows = (d.rows || []).map((r) =>
        '<tr><td>' + esc(r.native) + '</td><td>' + esc(r.box) + '</td><td>' + r.fps +
        '</td><td><b>' + r.mpPerSec + '</b></td><td>' +
        (r.paused ? '<span style="color:#7bd88f">paused</span>'
          : r.hidden ? '<span style="color:#ff6b6b">hidden, decoding</span>' : 'visible') +
        '</td></tr>').join('');
      $('measureOut').innerHTML =
        '<div style="margin-bottom:8px">Total <b>' + d.totalMpPerSec + '</b> MP/sec' +
        (d.wastedMpPerSec ? ' — <span style="color:#ff6b6b"><b>' + d.wastedMpPerSec +
          '</b> MP/sec (' + d.wastedPercent + '%) decoded but never shown</span>' : '') + '</div>' +
        '<table style="width:100%;border-collapse:collapse;font-size:13px">' +
        '<tr class="muted"><th align="left">Stream</th><th align="left">Rendered</th>' +
        '<th align="left">fps</th><th align="left">MP/sec</th><th align="left">State</th></tr>' +
        rows + '</table>';
    } catch (e) { $('measureOut').innerHTML = '<span class="muted">' + esc(e.message) + '</span>'; }
    finally { $('measureBtn').disabled = false; }
  });

  async function refreshTiles() {
    if (!$('tilesOut')) return;
    $('tilesOut').innerHTML = '<span class="muted">Loading…</span>';
    try {
      const d = await api('GET', '/api/tiles');
      if (!d.ok) { $('tilesOut').innerHTML = '<span class="muted">' + esc(d.error) + '</span>'; return; }
      if (!d.tiles.length) { $('tilesOut').innerHTML = '<span class="muted">No tiles found — is the live view loaded?</span>'; return; }
      $('tilesOut').innerHTML = d.tiles.map((t) => {
        const streams = t.streams.map((s) =>
          '<div class="muted" style="font-size:12px">' + esc(s.native) + ' in ' + esc(s.box) +
          (s.paused ? ' — <span style="color:#7bd88f">paused</span>'
            : s.hidden ? ' — <span style="color:#ff6b6b">hidden, still decoding</span>' : '') +
          '</div>').join('');
        const modes = t.modeCount
          ? '<div style="margin-top:6px">' + Array.from({ length: t.modeCount }, (_, i) =>
              '<button class="btn secondary tile-mode" data-tile="' + t.index + '" data-mode="' + i +
              '" style="margin-right:6px">Mode ' + (i + 1) + '</button>').join('') + '</div>'
          : '<div class="muted" style="font-size:12px;margin-top:6px">No camera modes</div>';
        const aspect = t.fitButtonCount
          ? '<button class="btn secondary tile-aspect" data-tile="' + t.index + '">Toggle fit</button>'
          : '';
        return '<div class="profile" style="margin-bottom:10px"><b>' + esc(t.name) + '</b>' +
          streams + modes + '<div style="margin-top:6px">' + aspect + '</div></div>';
      }).join('');
      document.querySelectorAll('.tile-mode').forEach((b) => b.addEventListener('click', async () => {
        try {
          const d2 = await api('POST', '/api/tiles/mode',
            { tileIndex: +b.dataset.tile, modeIndex: +b.dataset.mode });
          toast(d2.ok ? 'Mode applied' : ('Failed: ' + (d2.error || '')), d2.ok ? 'ok' : 'err');
          setTimeout(refreshTiles, 1200);
        } catch (e) { toast('Failed: ' + e.message, 'err'); }
      }));
      document.querySelectorAll('.tile-aspect').forEach((b) => b.addEventListener('click', async () => {
        try {
          const d2 = await api('POST', '/api/tiles/aspect', { tileIndex: +b.dataset.tile });
          toast(d2.ok ? 'Fit toggled' : ('Failed: ' + (d2.error || '')), d2.ok ? 'ok' : 'err');
          setTimeout(refreshTiles, 1200);
        } catch (e) { toast('Failed: ' + e.message, 'err'); }
      }));
    } catch (e) { $('tilesOut').innerHTML = '<span class="muted">' + esc(e.message) + '</span>'; }
  }

  if ($('tilesRefreshBtn')) $('tilesRefreshBtn').addEventListener('click', refreshTiles);

  if ($('inspectBtn')) $('inspectBtn').addEventListener('click', async () => {
    $('inspectOut').textContent = 'Inspecting…';
    try {
      const d = await api('GET', '/api/tiles/inspect');
      $('inspectOut').textContent = JSON.stringify(d, null, 2);
    } catch (e) { $('inspectOut').textContent = 'Failed: ' + e.message; }
  });

  // ── Control handlers ──
  $('restartBtn').addEventListener('click', async () => { if (!confirm('Restart the viewer app now?')) return;
    try { await api('POST', '/api/restart'); toast('Restarting…', 'ok'); } catch (e) { toast('Restart failed: ' + e.message, 'err'); } });
  $('pauseBtn').addEventListener('click', async () => { if (!confirm('Stop the app? It will NOT restart until you press Start.')) return;
    try { await api('POST', '/api/pause'); toast('App stopping; auto-restart disabled', 'ok'); state.paused = true; $('pauseBadge').classList.remove('hidden'); applyRunState(true); } catch (e) { toast('Stop failed: ' + e.message, 'err'); } });
  $('resumeBtn').addEventListener('click', async () => {
    try { await api('POST', '/api/resume'); toast('App starting…', 'ok'); state.paused = false; $('pauseBadge').classList.add('hidden'); applyRunState(false); } catch (e) { toast('Start failed: ' + e.message, 'err'); } });
  // ── Restart webhook ──
  // Built with string concatenation rather than a template literal: this whole
  // page lives inside a server-side template literal, so every \${ would need
  // escaping and is easy to get wrong.
  function renderWebhookYaml() {
    const box = $('webhookYaml');
    if (!box) return;
    const tok = ($('webhookToken') ? $('webhookToken').value : '').trim();
    if (!tok) {
      box.textContent = 'No token set - the webhook is disabled and returns 503.';
      return;
    }
    // location.host already carries the right address and port for this Pi.
    const host = location.host;
    const slug = (location.hostname || 'viewer').replace(/[^a-zA-Z0-9]+/g, '_').toLowerCase();
    // NOTE: every backslash here is DOUBLED on purpose. This code is inside
    // the server-side PAGE_HTML template literal, so a single \\n would be
    // turned into a real newline when webserver.js loads - breaking these
    // string literals across lines and making the whole <script> fail to
    // parse in the browser. That is exactly what broke login in 2.1.8.
    box.textContent =
      'rest_command:\\n' +
      '  restart_' + slug + ':\\n' +
      '    url: "http://' + host + '/api/webhook/restart"\\n' +
      '    method: post\\n' +
      '    timeout: 10\\n' +
      '    headers:\\n' +
      '      X-UPV-Token: "' + tok + '"\\n' +
      '\\n' +
      '  reboot_' + slug + ':\\n' +
      '    url: "http://' + host + '/api/webhook/reboot"\\n' +
      '    method: post\\n' +
      '    timeout: 10\\n' +
      '    headers:\\n' +
      '      X-UPV-Token: "' + tok + '"\\n' +
      '\\n' +
      '# Call from a script, automation or button:\\n' +
      '#   service: rest_command.restart_' + slug + '   # app only, ~5s\\n' +
      '#   service: rest_command.reboot_' + slug + '    # whole Pi, ~60s\\n';
  }

  // Attachment is guarded for the same reason the render call is: this runs in
  // the same init pass that wires up the login button's siblings, and a throw
  // here would abort the rest of the handler registration.
  try {
    if ($('webhookToken')) $('webhookToken').addEventListener('input', renderWebhookYaml);
  } catch (e) { console.error('[upv] webhook input listener failed (ignored):', e); }

  if ($('webhookGenBtn')) $('webhookGenBtn').addEventListener('click', async () => {
    if (!confirm('Generate a new token? Any Home Assistant config using the old one will stop working until you update it.')) return;
    try {
      const d = await api('POST', '/api/webhook/token');
      $('webhookToken').value = d.webhookToken || '';
      if (state.settings) state.settings.webhookToken = d.webhookToken || '';
      renderWebhookYaml();
      toast('New token generated and saved', 'ok');
    } catch (e) { toast('Failed: ' + e.message, 'err'); }
  });

  if ($('webhookSaveBtn')) $('webhookSaveBtn').addEventListener('click', async () => {
    const tok = $('webhookToken').value.trim();
    if (tok && (tok.length < 16 || /\\s/.test(tok))) {
      toast('Token must be at least 16 characters with no spaces', 'err');
      return;
    }
    try {
      const d = await api('POST', '/api/settings', { webhookToken: tok });
      if (d.settings) state.settings = d.settings;
      renderWebhookYaml();
      toast(tok ? 'Webhook token saved' : 'Webhook disabled', 'ok');
    } catch (e) { toast('Failed: ' + e.message, 'err'); }
  });

  if ($('webhookCopyBtn')) $('webhookCopyBtn').addEventListener('click', async () => {
    const txt = $('webhookYaml').textContent || '';
    try {
      await navigator.clipboard.writeText(txt);
      toast('Copied to clipboard', 'ok');
    } catch (_) {
      // Clipboard API needs a secure context; this page is plain http.
      toast('Copy failed - select the text and copy manually', 'err');
    }
  });

  $('rebootBtn').addEventListener('click', async () => { if (!confirm('Reboot the whole Raspberry Pi now?')) return;
    try { await api('POST', '/api/reboot'); toast('Rebooting Pi… (this page will disconnect)', 'ok'); } catch (e) { toast('Reboot failed: ' + e.message, 'err'); } });
  $('revealUiBtn').addEventListener('click', async () => {
    try { await api('POST', '/api/kiosk-ui', { show: true }); toast('Cursor & bar shown on screen', 'ok'); } catch (e) { toast('Failed: ' + e.message, 'err'); } });
  $('hideUiBtn').addEventListener('click', async () => {
    try { await api('POST', '/api/kiosk-ui', { show: false }); toast('Cursor & bar hidden', 'ok'); } catch (e) { toast('Failed: ' + e.message, 'err'); } });

  // ── Logs handlers ──
  $('logRefresh').addEventListener('click', refreshLogs);
  $('logSource').addEventListener('change', refreshLogs);
  $('logLines').addEventListener('change', refreshLogs);
  $('logAuto').addEventListener('change', () => {
    if (logTimer) { clearInterval(logTimer); logTimer = null; }
    if ($('logAuto').checked) logTimer = setInterval(refreshLogs, 3000);
  });

  // ── Maintenance handlers ──
  $('osUpdateBtn').addEventListener('click', () => {
    if (!confirm('Run OS updates now? This may take several minutes.')) return;
    $('osUpdateBtn').disabled = true;
    streamSSE('/api/os-update-stream', $('osUpdateOut'), (code) => { $('osUpdateBtn').disabled = false; toast(code===0?'OS update finished':'OS update exited '+code, code===0?'ok':'err'); });
  });
  $('saveSchedBtn').addEventListener('click', async () => {
    try { const data = await api('POST', '/api/settings', {
        scheduledRestart: { enabled: $('srEnabled').checked, time: $('srTime').value },
        maintenanceWindow: { enabled: $('mwEnabled').checked, time: $('mwTime').value, autoUpdate: $('mwAuto').checked },
      });
      state.settings = data.settings; toast('Schedules saved', 'ok');
    } catch (e) { toast('Save failed: ' + e.message, 'err'); }
  });
  $('updateBtn').addEventListener('click', async () => {
    const f = $('updateFile').files[0];
    if (!f) { toast('Choose a zip file first', 'err'); return; }
    if (!confirm('Upload and update from "' + f.name + '"? The app will be rebuilt; this takes several minutes.')) return;
    $('updateBtn').disabled = true;
    $('updateDone').classList.add('hidden');
    try {
      $('updateOut').classList.remove('hidden'); $('updateOut').textContent = 'Uploading ' + f.name + '…\\n';
      const res = await fetch('/api/update-upload', { method:'POST', headers:{'Content-Type':'application/zip'}, body: f, credentials:'same-origin' });
      const d = await res.json();
      if (!res.ok || !d.ok) throw new Error(d.error || 'upload failed');
      $('updateOut').textContent += 'Uploaded ' + d.bytes + ' bytes. Building…\\n';
      streamSSE('/api/update-stream', $('updateOut'), (code) => {
        $('updateBtn').disabled = false;
        // Only offer the restart when the build actually swapped a new version in.
        $('updateDone').classList.toggle('hidden', code !== 0);
        toast(code===0?'Update built successfully — restart to apply':'Update failed (see log)', code===0?'ok':'err');
      });
    } catch (e) { $('updateBtn').disabled = false; toast('Update failed: ' + e.message, 'err'); }
  });

  $('updateRestartBtn').addEventListener('click', async () => {
    if (!confirm('Restart the viewer app now to run the new version?')) return;
    try {
      await api('POST', '/api/restart');
      toast('Restarting… this page will reconnect shortly', 'ok');
      $('updateRestartBtn').disabled = true;
    } catch (e) { toast('Restart failed: ' + e.message, 'err'); }
  });

  // ── Settings handlers ──
  $('saveSettingsBtn').addEventListener('click', async () => {
    try { await api('POST', '/api/settings', { gpuEnabled: $('gpuEnabled').checked });
      toast('Settings saved — restarting to apply', 'ok');
      setTimeout(async () => { try { await api('POST', '/api/restart'); } catch(_){} }, 600);
    } catch (e) { toast('Save failed: ' + e.message, 'err'); }
  });

  (async () => { try { await loadState(); } catch (_) { if (!forcedChange) show('login'); } })();
</script>
</body>
</html>`;
