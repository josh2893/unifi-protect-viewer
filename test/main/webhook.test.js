'use strict';

/**
 * @file test/main/webhook.test.js
 * @description Behavioral contract tests for src/main/webhook.js
 *
 * CONTEXT
 * -------
 * Added in 2.1.8 so Home Assistant can restart the viewer with one HTTP call,
 * for a physical wall button. The endpoint sits AHEAD of the session gate, is
 * reachable by anything on the LAN (the server binds 0.0.0.0:8088), and its
 * effect is to kill the app. So the guarantees below are load-bearing, not
 * cosmetic.
 *
 * Guarantees enforced here:
 *  - Fails CLOSED: no configured token => 503, never a restart.
 *  - A missing token is 401; a wrong token is 403; neither restarts.
 *  - Only an exact token match restarts.
 *  - Comparison is length-safe (a short or long candidate must not throw).
 *  - Debounce: a second call inside the window is 429 with Retry-After, and the
 *    first accepted call is NOT re-accepted.
 *  - The window is measured from the last ACCEPTED call, not from any call.
 *  - The token is never present in the log line or the response body.
 *  - Tokens are read from headers only - a query string must not authenticate.
 *  - clientIp ignores X-Forwarded-For (no proxy; it could only be forgery).
 *  - isValidToken accepts '' (disable) and rejects short/whitespace/control.
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const webhook = require('../../src/main/webhook');

const TOKEN = 's3cret-fleet-token-0123456789';
const IP = '192.168.12.20';

/** Convenience wrapper with sane defaults. */
function decide(over = {}) {
  return webhook.decide({
    expectedToken: TOKEN,
    headers: { 'x-upv-token': TOKEN },
    ip: IP,
    nowMs: 1_000_000,
    lastAcceptedMs: 0,
    ...over,
  });
}

describe('webhook.decideRestart - fail closed', () => {
  test('no configured token => 503 and no restart', () => {
    const d = decide({ expectedToken: '' });
    assert.equal(d.status, 503);
    assert.equal(d.accept, false);
    assert.equal(d.body.error, 'webhook disabled');
    assert.match(d.log, /no token configured/);
  });

  test('undefined configured token is treated as disabled', () => {
    const d = decide({ expectedToken: undefined });
    assert.equal(d.status, 503);
    assert.equal(d.accept, false);
  });

  test('a caller presenting a token still cannot restart when none is configured', () => {
    const d = decide({ expectedToken: '', headers: { 'x-upv-token': 'anything' } });
    assert.equal(d.accept, false);
    assert.equal(d.status, 503);
  });
});

describe('webhook.decideRestart - authentication', () => {
  test('no token presented => 401, no restart', () => {
    const d = decide({ headers: {} });
    assert.equal(d.status, 401);
    assert.equal(d.accept, false);
    assert.match(d.log, /no token presented/);
  });

  test('wrong token => 403, no restart', () => {
    const d = decide({ headers: { 'x-upv-token': 'wrong-but-long-enough-value' } });
    assert.equal(d.status, 403);
    assert.equal(d.accept, false);
    assert.match(d.log, /invalid token/);
  });

  test('correct token => 200 and accept', () => {
    const d = decide();
    assert.equal(d.status, 200);
    assert.equal(d.accept, true);
    assert.deepEqual(d.body, { ok: true, restarting: true });
    assert.match(d.log, /ACCEPTED/);
  });

  test('Authorization: Bearer form is accepted', () => {
    const d = decide({ headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(d.accept, true);
  });

  test('bearer matching is case-insensitive on the scheme', () => {
    const d = decide({ headers: { authorization: `bearer ${TOKEN}` } });
    assert.equal(d.accept, true);
  });

  test('X-UPV-Token wins when both headers are present', () => {
    const d = decide({
      headers: { 'x-upv-token': TOKEN, authorization: 'Bearer nonsense-value-here' },
    });
    assert.equal(d.accept, true);
  });

  test('surrounding whitespace in the header is tolerated', () => {
    const d = decide({ headers: { 'x-upv-token': `  ${TOKEN}  ` } });
    assert.equal(d.accept, true);
  });

  test('a token ONE character short does not match and does not throw', () => {
    const d = decide({ headers: { 'x-upv-token': TOKEN.slice(0, -1) } });
    assert.equal(d.status, 403);
    assert.equal(d.accept, false);
  });

  test('a much longer candidate does not match and does not throw', () => {
    const d = decide({ headers: { 'x-upv-token': TOKEN + 'x'.repeat(500) } });
    assert.equal(d.status, 403);
    assert.equal(d.accept, false);
  });

  test('an empty header value is treated as missing, not as a match', () => {
    const d = decide({ headers: { 'x-upv-token': '' } });
    assert.equal(d.status, 401);
    assert.equal(d.accept, false);
  });
});

describe('webhook.decideRestart - the token never leaks', () => {
  test('the log line contains neither the expected nor the presented token', () => {
    for (const d of [
      decide(),
      decide({ headers: { 'x-upv-token': 'wrong-but-long-enough-value' } }),
      decide({ headers: {} }),
      decide({ expectedToken: '' }),
    ]) {
      assert.ok(!d.log.includes(TOKEN), `log leaked the expected token: ${d.log}`);
      assert.ok(!d.log.includes('wrong-but-long-enough-value'), `log leaked a candidate: ${d.log}`);
    }
  });

  test('the response body never contains the token', () => {
    const bodies = [
      decide().body,
      decide({ headers: {} }).body,
      decide({ headers: { 'x-upv-token': 'nope-but-long-enough-value' } }).body,
      decide({ expectedToken: '' }).body,
    ];
    for (const b of bodies) {
      assert.ok(!JSON.stringify(b).includes(TOKEN));
    }
  });
});

describe('webhook.decideRestart - debounce', () => {
  test('a second call immediately after an accepted one is 429', () => {
    const d = decide({ nowMs: 1_000_500, lastAcceptedMs: 1_000_000 });
    assert.equal(d.status, 429);
    assert.equal(d.accept, false);
    assert.match(d.log, /THROTTLED/);
  });

  test('429 carries a Retry-After header and a matching body field', () => {
    const d = decide({ nowMs: 1_002_000, lastAcceptedMs: 1_000_000 });
    assert.equal(d.status, 429);
    assert.equal(d.headers['Retry-After'], '8');
    assert.equal(d.body.retryAfterSeconds, 8);
  });

  test('a call exactly at the window boundary is accepted', () => {
    const d = decide({
      nowMs: 1_000_000 + webhook.WEBHOOK_MIN_INTERVAL_MS,
      lastAcceptedMs: 1_000_000,
    });
    assert.equal(d.accept, true);
  });

  test('a call one millisecond before the boundary is throttled', () => {
    const d = decide({
      nowMs: 1_000_000 + webhook.WEBHOOK_MIN_INTERVAL_MS - 1,
      lastAcceptedMs: 1_000_000,
    });
    assert.equal(d.status, 429);
  });

  test('lastAcceptedMs of 0 (never fired) is not treated as "just fired"', () => {
    const d = decide({ nowMs: 5, lastAcceptedMs: 0 });
    assert.equal(d.accept, true);
  });

  test('throttling is checked AFTER auth, so a bad token never reveals timing', () => {
    // A wrong token inside the debounce window must still read as 403, not 429 -
    // otherwise the response code tells an unauthenticated caller that a
    // restart recently happened.
    const d = decide({
      headers: { 'x-upv-token': 'wrong-but-long-enough-value' },
      nowMs: 1_000_500,
      lastAcceptedMs: 1_000_000,
    });
    assert.equal(d.status, 403);
  });

  test('the debounce window is configurable', () => {
    const d = webhook.decide({
      expectedToken: TOKEN,
      headers: { 'x-upv-token': TOKEN },
      ip: IP,
      nowMs: 1_000_500,
      lastAcceptedMs: 1_000_000,
      minIntervalMs: 100,
    });
    assert.equal(d.accept, true);
  });
});

describe('webhook.presentedToken', () => {
  test('returns empty string for no headers at all', () => {
    assert.equal(webhook.presentedToken(undefined), '');
    assert.equal(webhook.presentedToken({}), '');
  });

  test('a non-Bearer Authorization scheme is ignored', () => {
    assert.equal(webhook.presentedToken({ authorization: 'Basic abc123' }), '');
  });

  test('a query-string style value is NOT consulted', () => {
    // Guards the decision to keep the token out of URLs. If someone later adds
    // query-string support, this test should be the thing that objects.
    assert.equal(webhook.presentedToken({ token: TOKEN }), '');
    assert.equal(webhook.presentedToken({ 'x-upv-token-extra': TOKEN }), '');
  });
});

describe('webhook.clientIp', () => {
  test('reads the socket address', () => {
    assert.equal(webhook.clientIp({ remoteAddress: '192.168.12.9' }), '192.168.12.9');
  });

  test('strips the IPv4-mapped IPv6 prefix', () => {
    assert.equal(webhook.clientIp({ remoteAddress: '::ffff:192.168.12.9' }), '192.168.12.9');
  });

  test('missing socket yields "unknown" rather than throwing', () => {
    assert.equal(webhook.clientIp(undefined), 'unknown');
    assert.equal(webhook.clientIp({}), 'unknown');
  });

  test('a forged X-Forwarded-For cannot influence the logged address', () => {
    // clientIp only ever sees the socket, so this is a structural guarantee.
    const ip = webhook.clientIp({ remoteAddress: '192.168.12.9' });
    assert.equal(ip, '192.168.12.9');
    const d = decide({ headers: { 'x-upv-token': TOKEN, 'x-forwarded-for': '10.0.0.1' }, ip });
    assert.ok(d.log.includes('192.168.12.9'));
    assert.ok(!d.log.includes('10.0.0.1'));
  });
});

describe('webhook.isValidToken', () => {
  test("accepts '' to mean disabled", () => {
    assert.equal(webhook.isValidToken(''), true);
  });

  test('accepts a realistic generated token', () => {
    assert.equal(webhook.isValidToken('Zm9vYmFyYmF6cXV1eC0xMjM0NTY3ODkw'), true);
  });

  test('rejects anything shorter than 16 characters', () => {
    assert.equal(webhook.isValidToken('short'), false);
    assert.equal(webhook.isValidToken('x'.repeat(15)), false);
    assert.equal(webhook.isValidToken('x'.repeat(16)), true);
  });

  test('rejects anything longer than 256 characters', () => {
    assert.equal(webhook.isValidToken('x'.repeat(256)), true);
    assert.equal(webhook.isValidToken('x'.repeat(257)), false);
  });

  test('rejects whitespace, newlines and control characters', () => {
    assert.equal(webhook.isValidToken('has a space in it here'), false);
    assert.equal(webhook.isValidToken('has\ta\ttab\tin\tit\there'), false);
    assert.equal(webhook.isValidToken('newline\ninjection\rattempt'), false);
    assert.equal(webhook.isValidToken('null\u0000byte\u0000attempt!'), false);
  });

  test('rejects non-strings', () => {
    for (const v of [null, undefined, 42, {}, [], true]) {
      assert.equal(webhook.isValidToken(v), false);
    }
  });
});

describe('webhook.tokensMatch', () => {
  test('matches identical strings', () => {
    assert.equal(webhook.tokensMatch(TOKEN, TOKEN), true);
  });

  test('rejects differing strings of equal length', () => {
    assert.equal(webhook.tokensMatch('a'.repeat(20), 'b'.repeat(20)), false);
  });

  test('rejects differing lengths without throwing', () => {
    assert.doesNotThrow(() => webhook.tokensMatch('a', 'b'.repeat(200)));
    assert.equal(webhook.tokensMatch('a', 'b'.repeat(200)), false);
  });

  test('treats empty values as non-matching, even against each other', () => {
    assert.equal(webhook.tokensMatch('', ''), false);
    assert.equal(webhook.tokensMatch(TOKEN, ''), false);
    assert.equal(webhook.tokensMatch('', TOKEN), false);
  });
});

describe('webhook.decide - reboot action', () => {
  const reboot = (over = {}) =>
    webhook.decide({
      action: 'reboot',
      expectedToken: TOKEN,
      headers: { 'x-upv-token': TOKEN },
      ip: IP,
      nowMs: 1_000_000,
      lastAcceptedMs: 0,
      ...over,
    });

  test('a correct token authorises a reboot', () => {
    const d = reboot();
    assert.equal(d.status, 200);
    assert.equal(d.accept, true);
    assert.deepEqual(d.body, { ok: true, rebooting: true });
  });

  test('the accepted body distinguishes reboot from restart', () => {
    assert.equal(reboot().body.rebooting, true);
    assert.equal(reboot().body.restarting, undefined);
    assert.equal(decide().body.restarting, true);
    assert.equal(decide().body.rebooting, undefined);
  });

  test('the log line names the action', () => {
    assert.match(reboot().log, /^reboot ACCEPTED/);
    assert.match(decide().log, /^restart ACCEPTED/);
  });

  test('reboot fails closed with no token configured', () => {
    const d = reboot({ expectedToken: '' });
    assert.equal(d.status, 503);
    assert.equal(d.accept, false);
    assert.match(d.log, /^reboot REFUSED/);
  });

  test('reboot rejects a missing token (401) and a wrong one (403)', () => {
    assert.equal(reboot({ headers: {} }).status, 401);
    assert.equal(reboot({ headers: { 'x-upv-token': 'wrong-but-long-enough' } }).status, 403);
  });

  test('reboot uses a 60 second window, not the restart 10 second one', () => {
    assert.equal(webhook.MIN_INTERVAL_MS.reboot, 60000);
    assert.equal(webhook.MIN_INTERVAL_MS.restart, 10000);
    // 30s after a reboot: still throttled, where a restart would be allowed.
    const d = reboot({ nowMs: 1_030_000, lastAcceptedMs: 1_000_000 });
    assert.equal(d.status, 429);
    assert.equal(d.body.retryAfterSeconds, 30);
    const r = decide({ nowMs: 1_030_000, lastAcceptedMs: 1_000_000 });
    assert.equal(r.accept, true, 'restart should not inherit the reboot window');
  });

  test('a reboot is accepted once the 60 second window has passed', () => {
    const d = reboot({ nowMs: 1_060_000, lastAcceptedMs: 1_000_000 });
    assert.equal(d.accept, true);
  });

  test('the reboot token is never logged', () => {
    for (const d of [reboot(), reboot({ headers: {} }), reboot({ expectedToken: '' })]) {
      assert.ok(!d.log.includes(TOKEN));
    }
  });

  test('an unknown action throws rather than silently defaulting', () => {
    // A typo in a route must not quietly authorise something else.
    assert.throws(
      () => webhook.decide({ action: 'shutdown', expectedToken: TOKEN, headers: {}, ip: IP, nowMs: 1, lastAcceptedMs: 0 }),
      /unknown webhook action/,
    );
  });

  test('ACTIONS lists exactly the supported capabilities', () => {
    assert.deepEqual([...webhook.ACTIONS].sort(), ['reboot', 'restart']);
  });
});
