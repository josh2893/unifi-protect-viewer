'use strict';

/**
 * @file test/main/restart.test.js
 * @description Behavioral contract tests for src/main/restart.js
 *
 * REGRESSION CONTEXT
 * ------------------
 * Field incident: a Raspberry Pi kiosk sat at 100% CPU with a load average of
 * 17 on 4 cores. Root cause was TWO live instances of the app, each decoding
 * every camera stream. They were spawned 3 seconds apart - the launcher's retry
 * delay - because the scheduled-restart path called app.relaunch() (spawning a
 * detached copy) AND then exited, which made the launcher loop spawn a second
 * copy. Only one of the two could bind the web-config port, so the web UI
 * appeared to die at random.
 *
 * Guarantees enforced here:
 *  - Under the launcher (UPV_UNDER_LAUNCHER=1), relaunch() is NEVER called.
 *  - Standalone, relaunch() IS called, exactly once, before exiting.
 *  - The process always terminates exactly once per restartApp() call.
 *  - graceful:true uses quit() (fires window 'close', persisting bounds).
 *  - delayMs defers termination so an HTTP response can flush first.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { Module } = require('node:module');

let calls = [];

const appMock = {
  relaunch: () => calls.push('relaunch'),
  quit: () => calls.push('quit'),
  exit: (code) => calls.push(`exit(${code})`),
};

const originalLoad = Module._load;
const originalEnv = process.env.UPV_UNDER_LAUNCHER;

function installMocks() {
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return { app: appMock };
    return originalLoad.call(this, request, parent, isMain);
  };
}

function uninstallMocks() {
  Module._load = originalLoad;
}

function requireFreshRestart() {
  const p = require.resolve('../../src/main/restart');
  delete require.cache[p];
  return require('../../src/main/restart');
}

function makeLogger() {
  const lines = [];
  return { lines, log: (source, message) => lines.push(`${source}: ${message}`) };
}

describe('restart.js – under the auto-restart launcher', () => {
  beforeEach(() => {
    calls = [];
    process.env.UPV_UNDER_LAUNCHER = '1';
    installMocks();
  });

  afterEach(() => {
    uninstallMocks();
    if (originalEnv === undefined) delete process.env.UPV_UNDER_LAUNCHER;
    else process.env.UPV_UNDER_LAUNCHER = originalEnv;
  });

  test('isUnderLauncher() reports true', () => {
    const { isUnderLauncher } = requireFreshRestart();
    assert.equal(isUnderLauncher(), true);
  });

  test('does NOT call app.relaunch() – this is the double-spawn bug', () => {
    const { restartApp } = requireFreshRestart();
    restartApp({ reason: 'scheduled restart' });
    assert.ok(!calls.includes('relaunch'), `relaunch must not run under the launcher: ${calls}`);
  });

  test('exits exactly once so the launcher performs a single respawn', () => {
    const { restartApp } = requireFreshRestart();
    restartApp({ reason: 'scheduled restart' });
    assert.equal(calls.filter((c) => c === 'exit(0)').length, 1);
  });

  test('graceful:true still does not relaunch', () => {
    const { restartApp } = requireFreshRestart();
    restartApp({ reason: 'config reset', graceful: true });
    assert.ok(!calls.includes('relaunch'));
    assert.ok(calls.includes('quit'));
  });

  test('logs the launcher state for post-incident diagnosis', () => {
    const { restartApp } = requireFreshRestart();
    const logger = makeLogger();
    restartApp({ logger, reason: 'scheduled restart' });
    assert.ok(logger.lines.some((l) => l.includes('launcher=yes')));
    assert.ok(logger.lines.some((l) => l.includes('scheduled restart')));
  });
});

describe('restart.js – standalone (no launcher)', () => {
  beforeEach(() => {
    calls = [];
    delete process.env.UPV_UNDER_LAUNCHER;
    installMocks();
  });

  afterEach(() => {
    uninstallMocks();
    if (originalEnv === undefined) delete process.env.UPV_UNDER_LAUNCHER;
    else process.env.UPV_UNDER_LAUNCHER = originalEnv;
  });

  test('isUnderLauncher() reports false', () => {
    const { isUnderLauncher } = requireFreshRestart();
    assert.equal(isUnderLauncher(), false);
  });

  test('calls app.relaunch() exactly once – nothing else would restart us', () => {
    const { restartApp } = requireFreshRestart();
    restartApp({ reason: 'tray restart' });
    assert.equal(calls.filter((c) => c === 'relaunch').length, 1);
  });

  test('relaunch is registered before the process exits', () => {
    const { restartApp } = requireFreshRestart();
    restartApp({ reason: 'tray restart' });
    assert.ok(calls.indexOf('relaunch') < calls.indexOf('exit(0)'));
  });

  test('a value other than "1" is not treated as being under the launcher', () => {
    process.env.UPV_UNDER_LAUNCHER = 'true';
    const { restartApp, isUnderLauncher } = requireFreshRestart();
    assert.equal(isUnderLauncher(), false);
    restartApp({ reason: 'tray restart' });
    assert.ok(calls.includes('relaunch'));
  });
});

describe('restart.js – delayed restart', () => {
  beforeEach(() => {
    calls = [];
    process.env.UPV_UNDER_LAUNCHER = '1';
    installMocks();
  });

  afterEach(() => {
    uninstallMocks();
    if (originalEnv === undefined) delete process.env.UPV_UNDER_LAUNCHER;
    else process.env.UPV_UNDER_LAUNCHER = originalEnv;
  });

  test('delayMs defers termination so the HTTP response can flush', async () => {
    const { restartApp } = requireFreshRestart();
    restartApp({ reason: 'web restart requested', delayMs: 30 });
    assert.equal(calls.length, 0, 'must not exit synchronously');
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.ok(calls.includes('exit(0)'));
    assert.ok(!calls.includes('relaunch'));
  });
});
