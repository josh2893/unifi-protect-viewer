'use strict';

/**
 * @file webhook.js
 * @description Token-authenticated restart webhook: the decision logic, kept
 * free of HTTP and Electron so it can be tested directly.
 *
 * WHY THIS EXISTS
 * ---------------
 * The Controls tab can already restart the app, but reaching it means getting
 * a browser onto the right page. A wall button wired through Home Assistant
 * should be able to do the same thing with one HTTP call.
 *
 * SECURITY DECISIONS
 * ------------------
 *  * Token travels in a HEADER, never a query string. Query strings end up in
 *    access logs, browser history and referrers, and this token is a restart
 *    capability for the device.
 *  * Fails CLOSED. With no token configured the route refuses and does nothing.
 *    The web interface binds 0.0.0.0:8088, so an unauthenticated restart
 *    endpoint would be a one-line denial of service for anyone on the subnet.
 *  * Constant-time comparison over SHA-256 digests. timingSafeEqual throws when
 *    buffer lengths differ, and comparing raw secrets of unequal length would
 *    leak the expected length through that error; hashing first makes both
 *    sides exactly 32 bytes.
 *  * Debounced. An automation stuck in a retry loop would otherwise restart the
 *    app indefinitely - the launcher respawns it every time, so nothing would
 *    stop it.
 *  * The token is never logged. Only the caller's address and the outcome are.
 */

const crypto = require('node:crypto');
const { timingSafeEqual } = crypto;

/**
 * Minimum gap between two accepted calls, per action.
 *
 * Reboot is far longer than restart on purpose: a Pi takes roughly a minute to
 * come back, during which the button is still live from the caller's point of
 * view. A 10-second window would let an impatient second press stack another
 * reboot onto a machine that is already going down.
 */
const MIN_INTERVAL_MS = {
  restart: 10000,
  reboot: 60000,
};

/** Back-compat alias for the restart window. */
const WEBHOOK_MIN_INTERVAL_MS = MIN_INTERVAL_MS.restart;

/** Actions this module knows how to authorise. */
const ACTIONS = Object.keys(MIN_INTERVAL_MS);

/**
 * Constant-time token comparison.
 * @param {string} presented
 * @param {string} expected
 * @returns {boolean}
 */
function tokensMatch(presented, expected) {
  if (!presented || !expected) return false;
  const a = crypto.createHash('sha256').update(String(presented)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return timingSafeEqual(a, b);
}

/**
 * Pulls the token out of the request headers.
 * Accepts `X-UPV-Token: <t>` or `Authorization: Bearer <t>`. Header only -
 * a query-string form is intentionally not supported.
 *
 * @param {object} headers
 * @returns {string} the token, or '' when absent
 */
function presentedToken(headers) {
  const h = headers || {};
  const direct = h['x-upv-token'];
  if (direct) return String(direct).trim();
  const auth = h['authorization'];
  if (auth && /^Bearer\s+/i.test(String(auth))) {
    return String(auth).replace(/^Bearer\s+/i, '').trim();
  }
  return '';
}

/**
 * Caller's address, for the audit line.
 *
 * Deliberately ignores X-Forwarded-For. Nothing proxies this server, so an XFF
 * header could only be a caller forging the audit trail.
 *
 * @param {object} socket  req.socket
 * @returns {string}
 */
function clientIp(socket) {
  const raw = (socket && socket.remoteAddress) || 'unknown';
  return String(raw).replace(/^::ffff:/, '');
}

/**
 * Validates a token an operator is trying to store.
 * An empty string is valid and means "disabled".
 *
 * @param {unknown} t
 * @returns {boolean}
 */
function isValidToken(t) {
  if (typeof t !== 'string') return false;
  if (t === '') return true;
  // Printable ASCII, no spaces. Permissive enough for an existing fleet secret
  // of whatever shape, strict enough to keep control characters and newlines
  // out of the settings file and the log lines.
  return t.length >= 16 && t.length <= 256 && /^[\x21-\x7e]+$/.test(t);
}

/**
 * Decides what to do with a webhook restart request. Pure: no I/O, no clock,
 * no globals - the caller supplies everything and acts on the result.
 *
 * @param {object}  o
 * @param {'restart'|'reboot'} [o.action]  which capability is being invoked
 * @param {string}  o.expectedToken   configured token ('' = webhook disabled)
 * @param {object}  o.headers         request headers
 * @param {string}  o.ip              caller address, for logging
 * @param {number}  o.nowMs           current time
 * @param {number}  o.lastAcceptedMs  when a restart was last accepted (0 = never)
 * @param {number} [o.minIntervalMs]  debounce window
 * @returns {{status:number, body:object, headers:object, accept:boolean, log:string}}
 */
function decide({
  action = 'restart',
  expectedToken,
  headers,
  ip,
  nowMs,
  lastAcceptedMs,
  minIntervalMs,
}) {
  if (!ACTIONS.includes(action)) {
    throw new TypeError(`unknown webhook action: ${action}`);
  }
  const window = minIntervalMs == null ? MIN_INTERVAL_MS[action] : minIntervalMs;
  const expected = String(expectedToken || '');
  if (!expected) {
    return {
      status: 503,
      body: {
        error: 'webhook disabled',
        detail: 'Set a webhook token in the web interface (Controls tab) first.',
      },
      headers: {},
      accept: false,
      log: `${action} REFUSED from ${ip}: no token configured`,
    };
  }

  const presented = presentedToken(headers);
  if (!presented) {
    return {
      status: 401,
      body: { error: 'missing token', detail: 'Send the token in an X-UPV-Token header.' },
      headers: {},
      accept: false,
      log: `${action} REFUSED from ${ip}: no token presented`,
    };
  }

  if (!tokensMatch(presented, expected)) {
    return {
      status: 403,
      body: { error: 'invalid token' },
      headers: {},
      accept: false,
      log: `${action} REFUSED from ${ip}: invalid token`,
    };
  }

  const since = nowMs - lastAcceptedMs;
  if (lastAcceptedMs && since < window) {
    const retryAfter = Math.ceil((window - since) / 1000);
    return {
      status: 429,
      body: { error: 'too soon', retryAfterSeconds: retryAfter },
      headers: { 'Retry-After': String(retryAfter) },
      accept: false,
      log: `${action} THROTTLED from ${ip}: ${since}ms since the last accepted call`,
    };
  }

  return {
    status: 200,
    body: action === 'reboot' ? { ok: true, rebooting: true } : { ok: true, restarting: true },
    headers: {},
    accept: true,
    log: `${action} ACCEPTED from ${ip}`,
  };
}

module.exports = {
  WEBHOOK_MIN_INTERVAL_MS,
  MIN_INTERVAL_MS,
  ACTIONS,
  decide,
  tokensMatch,
  presentedToken,
  clientIp,
  isValidToken,
};
