'use strict';

/**
 * @file test/main/webserver-login.test.js
 * @description End-to-end login test against a REAL running webserver.
 *
 * WHY THIS EXISTS
 * ---------------
 * 2.1.8 shipped and the web interface would not log in: credentials entered,
 * "Sign in" pressed, nothing happened. Every existing test passed, because
 * nothing in the suite ever started the HTTP server or performed a login - the
 * unit tests exercise helpers, and the page's client script is only a string to
 * Node, never executed.
 *
 * This test closes that gap. It boots webserver.js with electron and
 * electron-store stubbed, then drives the whole authentication flow over real
 * HTTP: unauthenticated refusal, wrong password, correct password, the forced
 * first-run password change, session reuse, and repeat logins.
 *
 * It also asserts the webhook route's shape, because that route sits AHEAD of
 * the session gate and a mistake there could expose or break authentication for
 * everything behind it.
 *
 * Guarantees enforced here:
 *  - requiring webserver.js does not throw (a missing ./webhook would)
 *  - startWebServer() returns a listening server
 *  - GET / serves a page containing the login button
 *  - /api/state is 401 without a session
 *  - wrong password is 401, correct password is 200 and sets a cookie
 *  - first run forces a password change, and the change unblocks /api/state
 *  - the session cookie is accepted on subsequent requests
 *  - a second login succeeds (no single-use session bug)
 *  - the webhook route fails closed, rejects GET, and honours its token
 *  - adding the webhook route did NOT make any /api/* route public
 */

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { Module } = require('node:module');
const http = require('node:http');
const path = require('node:path');
const vm = require('node:vm');

const PORT = 18900 + (process.pid % 300);
const USER = 'admin';
const PASS = 'harness-initial-pass-123';
const NEWPASS = 'harness-changed-pass-456';

// ── stubs ───────────────────────────────────────────────────────────────────
const data = {
  profiles: [
    {
      id: 'p1',
      name: 'Protect',
      url: 'https://10.0.0.1/protect/dashboard/x',
      username: 'u',
      password: 'p',
      quality: 'low',
    },
  ],
  activeProfileId: 'p1',
  startupSettings: { fullscreen: true, displayIndex: 0, profileId: 'p1' },
};
class FakeStore {
  get(k, d) {
    return k in data ? data[k] : d;
  }
  // store.has() is used by getProfiles()/getActiveProfileId(); omitting it
  // makes /api/state return 500 and looks exactly like a product bug.
  has(k) {
    return k in data;
  }
  set(k, v) {
    data[k] = v;
  }
  delete(k) {
    delete data[k];
  }
  clear() {
    for (const k of Object.keys(data)) delete data[k];
  }
  get store() {
    return data;
  }
  get path() {
    return '/tmp/upv-test-config.json';
  }
}

const electronStub = {
  app: {
    getPath: () => '/tmp/upv-test-userdata',
    getVersion: () => '1.1.3',
    getName: () => 'unifi-protect-viewer',
    relaunch() {},
    quit() {},
    exit() {},
    on() {},
    once() {},
    whenReady: () => Promise.resolve(),
    commandLine: { appendSwitch() {} },
    requestSingleInstanceLock: () => true,
    getGPUFeatureStatus: () => ({}),
  },
  BrowserWindow: class {
    static getAllWindows() {
      return [];
    }
  },
  ipcMain: { on() {}, handle() {}, removeHandler() {} },
  shell: { openExternal() {}, openPath() {} },
  Menu: { setApplicationMenu() {}, buildFromTemplate: () => ({}) },
  Tray: class {
    setToolTip() {}
    setContextMenu() {}
    on() {}
  },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true, resize: () => ({}) }) },
  globalShortcut: { register() {}, unregisterAll() {} },
  dialog: {},
  screen: { getAllDisplays: () => [], getPrimaryDisplay: () => ({ bounds: {} }) },
};

const originalLoad = Module._load;
const savedEnv = {};
function setEnv(k, v) {
  savedEnv[k] = process.env[k];
  process.env[k] = v;
}

let server = null;
let cookie = '';

function req(method, p, { body, headers = {}, useCookie = false } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const h = { ...headers };
    if (payload) {
      h['Content-Type'] = 'application/json';
      h['Content-Length'] = Buffer.byteLength(payload);
    }
    if (useCookie && cookie) h['Cookie'] = cookie;
    const r = http.request(
      { host: '127.0.0.1', port: PORT, method, path: p, headers: h },
      (res) => {
        let buf = '';
        res.on('data', (c) => (buf += c));
        res.on('end', () => {
          let json = null;
          try {
            json = JSON.parse(buf);
          } catch (_) {
            /* not json */
          }
          resolve({
            status: res.statusCode,
            headers: res.headers,
            setCookie: res.headers['set-cookie'] || null,
            body: buf,
            json,
          });
        });
      },
    );
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

describe('webserver.js - real login flow over HTTP', () => {
  before(async () => {
    Module._load = function (request, parent, isMain) {
      if (request === 'electron') return electronStub;
      if (request === 'electron-store') return FakeStore;
      return originalLoad.call(this, request, parent, isMain);
    };
    setEnv('UPV_WEB_ENABLED', 'true');
    setEnv('UPV_WEB_HOST', '127.0.0.1');
    setEnv('UPV_WEB_PORT', String(PORT));
    setEnv('UPV_WEB_DEFAULT_USER', USER);
    setEnv('UPV_WEB_DEFAULT_PASS', PASS);
    setEnv('UPV_UNDER_LAUNCHER', '1');
    // Keep the env fallback out of play so the webhook starts disabled.
    setEnv('UPV_WEBHOOK_SECRET', '');

    const webserver = require(path.join(__dirname, '../../src/main/webserver.js'));
    server = await webserver.startWebServer({ log: () => {}, LOG_FILE_NAME: 'upv.log' });
    assert.ok(server, 'startWebServer must return a server');
    await new Promise((r) => setTimeout(r, 300));
  });

  after(() => {
    if (server) server.close();
    Module._load = originalLoad;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  test('GET / serves a page containing the login button', async () => {
    const r = await req('GET', '/');
    assert.equal(r.status, 200);
    assert.match(r.body, /id="loginBtn"/);
  });

  // THE test this file exists for.
  //
  // 2.1.8 shipped a page whose <script> did not parse. The client JS lives
  // inside the PAGE_HTML template literal, so a single-backslash escape in the
  // source (\n, \s, \t ...) is consumed by Node at module load and emitted
  // into the page as a REAL newline - breaking string literals across lines.
  // The browser then throws SyntaxError, no handlers are ever registered, and
  // the login button silently does nothing.
  //
  // Nothing else catches this: webserver.js itself parses fine, and the suite
  // never looked at the emitted page. Parsing the served script does.
  test('the served page script parses as JavaScript', async () => {
    const r = await req('GET', '/');
    const m = r.body.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(m, 'no <script> block in the served page');
    // vm.Script parses without executing - no DOM needed.
    assert.doesNotThrow(
      () => new vm.Script(m[1]),
      'the served client script has a syntax error; check for single-backslash escapes in PAGE_HTML',
    );
  });

  test('no string literal in the served script is broken across lines', async () => {
    const r = await req('GET', '/');
    const m = r.body.match(/<script>([\s\S]*?)<\/script>/);
    const lines = m[1].split('\n');
    const offenders = [];
    lines.forEach((ln, i) => {
      // An odd number of unescaped single quotes means a literal was left open
      // at end of line - the signature of the 2.1.8 defect.
      const quotes = (ln.match(/(?<!\\)'/g) || []).length;
      if (quotes % 2 === 1 && !ln.trim().startsWith('//')) offenders.push(`${i + 1}: ${ln.trim().slice(0, 70)}`);
    });
    assert.deepEqual(offenders, [], 'unterminated string literal(s) in the served script');
  });

  test('GET /api/state without a session is 401', async () => {
    const r = await req('GET', '/api/state');
    assert.equal(r.status, 401);
  });

  test('login with the wrong password is 401 and sets no cookie', async () => {
    const r = await req('POST', '/api/login', { body: { user: USER, password: 'nope' } });
    assert.equal(r.status, 401);
    assert.equal(r.setCookie, null);
  });

  test('login with the correct password is 200 and sets a session cookie', async () => {
    const r = await req('POST', '/api/login', {
      body: { user: USER, password: PASS, remember: false },
    });
    assert.equal(r.status, 200);
    assert.ok(r.setCookie, 'no Set-Cookie on a successful login');
    cookie = r.setCookie.map((c) => c.split(';')[0]).join('; ');
    assert.ok(cookie.length > 0);
  });

  test('first run forces a password change', async () => {
    const r = await req('GET', '/api/state', { useCookie: true });
    assert.equal(r.status, 423);
    assert.equal(r.json.mustChange, true);
  });

  test('changing the password unblocks the rest of the API', async () => {
    const ch = await req('POST', '/api/change-password', {
      useCookie: true,
      body: { current: PASS, next: NEWPASS },
    });
    assert.equal(ch.status, 200);

    const st = await req('GET', '/api/state', { useCookie: true });
    assert.equal(st.status, 200, `/api/state after change: ${st.body.slice(0, 200)}`);
    assert.ok(st.json.settings, '/api/state must include settings');
    assert.ok(st.json.version, '/api/state must include version');
  });

  test('settings include the webhookToken key, defaulting to empty', async () => {
    const st = await req('GET', '/api/state', { useCookie: true });
    assert.ok('webhookToken' in st.json.settings);
    assert.equal(st.json.settings.webhookToken, '');
  });

  test('the session cookie keeps working across requests', async () => {
    for (let i = 0; i < 3; i++) {
      const r = await req('GET', '/api/state', { useCookie: true });
      assert.equal(r.status, 200, `request ${i + 1} lost the session`);
    }
  });

  test('a second login with the new password also succeeds', async () => {
    const r = await req('POST', '/api/login', { body: { user: USER, password: NEWPASS } });
    assert.equal(r.status, 200);
  });

  test('the old password no longer works', async () => {
    const r = await req('POST', '/api/login', { body: { user: USER, password: PASS } });
    assert.equal(r.status, 401);
  });

  // ---- webhook route shape (same server, same session) ----

  test('adding a public webhook route did not make other /api routes public', async () => {
    // The webhook sits ahead of the session gate. If that block were written
    // with a loose match (a startsWith, say) it could bypass auth for more than
    // intended. These must all still require a session.
    for (const p of ['/api/state', '/api/settings', '/api/restart', '/api/reboot', '/api/logs']) {
      const r = await req(p === '/api/state' || p === '/api/logs' ? 'GET' : 'POST', p);
      assert.equal(r.status, 401, `${p} was reachable without a session`);
    }
  });

  test('webhook fails closed with no token configured', async () => {
    const r = await req('POST', '/api/webhook/restart');
    assert.equal(r.status, 503);
  });

  test('webhook rejects GET with 405 and an Allow header', async () => {
    const r = await req('GET', '/api/webhook/restart');
    assert.equal(r.status, 405);
    assert.equal(r.headers['allow'], 'POST');
  });

  test('a short webhook token is rejected with 400', async () => {
    const r = await req('POST', '/api/settings', { useCookie: true, body: { webhookToken: 'tiny' } });
    assert.equal(r.status, 400);
  });

  test('a valid token saves, then authenticates the webhook', async () => {
    const tok = 'integration-token-abcdef123456';
    const save = await req('POST', '/api/settings', { useCookie: true, body: { webhookToken: tok } });
    assert.equal(save.status, 200, save.body.slice(0, 200));

    const wrong = await req('POST', '/api/webhook/restart', {
      headers: { 'X-UPV-Token': 'wrong-token-but-long-enough' },
    });
    assert.equal(wrong.status, 403);

    const missing = await req('POST', '/api/webhook/restart');
    assert.equal(missing.status, 401);
  });

  // ---- reboot webhook ----
  //
  // SAFETY: these only ever exercise the REFUSAL paths. A valid token on
  // /api/webhook/reboot would spawn `sudo -n /sbin/reboot` on whatever machine
  // is running the suite. The accept path is covered by the pure decide()
  // tests in webhook.test.js, which have no side effects.

  test('reboot route fails closed with no token configured', async () => {
    await req('POST', '/api/settings', { useCookie: true, body: { webhookToken: '' } });
    const r = await req('POST', '/api/webhook/reboot');
    assert.equal(r.status, 503);
  });

  test('reboot route rejects GET with 405 and an Allow header', async () => {
    const r = await req('GET', '/api/webhook/reboot');
    assert.equal(r.status, 405);
    assert.equal(r.headers['allow'], 'POST');
  });

  test('reboot route rejects a missing token (401) and a wrong one (403)', async () => {
    const tok = 'integration-token-abcdef123456';
    const save = await req('POST', '/api/settings', { useCookie: true, body: { webhookToken: tok } });
    assert.equal(save.status, 200);

    const missing = await req('POST', '/api/webhook/reboot');
    assert.equal(missing.status, 401, 'a tokenless reboot must never be accepted');

    const wrong = await req('POST', '/api/webhook/reboot', {
      headers: { 'X-UPV-Token': 'wrong-token-but-long-enough' },
    });
    assert.equal(wrong.status, 403, 'a wrong token must never reboot the machine');

    // leave the webhook disabled for anything that runs after this
    await req('POST', '/api/settings', { useCookie: true, body: { webhookToken: '' } });
  });

  test('an accepted restart is throttled on the immediate retry', async () => {
    // The restart accept path is safe to exercise here: restartApp() honours
    // UPV_UNDER_LAUNCHER (set in before()) so it never calls relaunch(), and
    // the electron stub's app.exit() is a no-op.
    //
    // The REBOOT accept path is deliberately NOT exercised anywhere in this
    // file - it would spawn `sudo -n /sbin/reboot` on the test host. That the
    // two actions keep SEPARATE debounce timestamps is covered by the pure
    // decide() tests in webhook.test.js.
    const tok = 'integration-token-abcdef123456';
    await req('POST', '/api/settings', { useCookie: true, body: { webhookToken: tok } });

    const first = await req('POST', '/api/webhook/restart', { headers: { 'X-UPV-Token': tok } });
    assert.equal(first.status, 200);
    assert.equal(first.json.restarting, true);

    const second = await req('POST', '/api/webhook/restart', { headers: { 'X-UPV-Token': tok } });
    assert.equal(second.status, 429, 'the debounce is not wired through to the route');
    assert.ok(second.headers['retry-after'], '429 must carry Retry-After');

    await req('POST', '/api/settings', { useCookie: true, body: { webhookToken: '' } });
  });

  test('an unknown webhook sub-path is not routed', async () => {
    // Guards against the route match being loosened to a prefix later, which
    // would expose whatever else lives under /api/webhook/.
    const r = await req('POST', '/api/webhook/shutdown');
    assert.equal(r.status, 401, 'unknown webhook paths must fall through to the session gate');
  });

  test('clearing the token disables the webhook again', async () => {
    const save = await req('POST', '/api/settings', { useCookie: true, body: { webhookToken: '' } });
    assert.equal(save.status, 200);
    const r = await req('POST', '/api/webhook/restart');
    assert.equal(r.status, 503);
  });
});
