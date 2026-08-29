'use strict';

/**
 * @file test/main/single-instance.test.js
 * @description Contract tests for the single-instance guard in src/main/app.js
 *
 * REGRESSION CONTEXT
 * ------------------
 * Two live instances of this app on a Raspberry Pi decode every camera stream
 * twice, saturating the CPU, and only one of them can bind the web-config port
 * - so the duplicate comes up with no web UI and no obvious symptom beyond the
 * load average. app.js must therefore refuse to start when another instance
 * already holds the lock.
 *
 * Guarantees:
 *  - The lock is requested on startup.
 *  - When the lock is unavailable, the process exits and does NOT create a
 *    window or start the web server.
 *  - When the lock is held, normal startup proceeds.
 *  - A 'second-instance' handler is registered so the existing window surfaces.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { Module } = require('node:module');

const {
  installElectronMock,
  uninstallElectronMock,
  resetElectronMocks,
  getAppHandlers,
  app,
  BrowserWindow,
} = require('../helpers/mock-electron');

let createMainWindowCount = 0;
let startWebServerCalled = false;
let exitCalls = [];

const ipcMock = { registerIpcHandlers: () => {} };
const windowMock = {
  createMainWindow: async () => {
    createMainWindowCount++;
    return new BrowserWindow({ width: 1280, height: 760 });
  },
};
const webserverMock = {
  startWebServer: () => {
    startWebServerCalled = true;
    return null;
  },
};

const originalLoad = Module._load;

function installMocks() {
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return require('../helpers/mock-electron').electronMock;
    if (request === './ipc') return ipcMock;
    if (request === './window') return windowMock;
    if (request === './webserver') return webserverMock;
    if (request === 'electron-reloader') throw new Error('not available');
    return originalLoad.call(this, request, parent, isMain);
  };
}

function requireFreshApp() {
  const p = require.resolve('../../src/main/app');
  delete require.cache[p];
  return require('../../src/main/app');
}

describe('app.js – single-instance guard', () => {
  beforeEach(() => {
    createMainWindowCount = 0;
    startWebServerCalled = false;
    exitCalls = [];
    resetElectronMocks();
    installElectronMock();
    installMocks();
    app.exit = (code) => exitCalls.push(code);
  });

  afterEach(() => {
    Module._load = originalLoad;
    uninstallElectronMock();
  });

  test('requests the single-instance lock on startup', () => {
    app._singleInstanceLockAvailable = true;
    requireFreshApp();
    assert.equal(app._singleInstanceLockCalls, 1);
  });

  test('lock held: startup proceeds, no exit', async () => {
    app._singleInstanceLockAvailable = true;
    requireFreshApp();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(exitCalls, []);
    assert.equal(createMainWindowCount, 1);
    assert.equal(startWebServerCalled, true);
  });

  test('lock unavailable: exits immediately with code 0', () => {
    app._singleInstanceLockAvailable = false;
    requireFreshApp();
    assert.deepEqual(exitCalls, [0], 'a duplicate instance must exit');
  });

  test('lock unavailable: does NOT create a window or start the web server', async () => {
    app._singleInstanceLockAvailable = false;
    requireFreshApp();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(createMainWindowCount, 0, 'duplicate must not double the decode load');
    assert.equal(startWebServerCalled, false, 'duplicate must not fight for the web port');
  });

  test('registers a second-instance handler to surface the existing window', () => {
    app._singleInstanceLockAvailable = true;
    requireFreshApp();
    const handlers = getAppHandlers();
    assert.ok(
      Array.isArray(handlers['second-instance']) && handlers['second-instance'].length >= 1,
      'a second-instance handler must be registered',
    );
  });

  test('second-instance handler shows and focuses the existing window', async () => {
    app._singleInstanceLockAvailable = true;
    requireFreshApp();
    await new Promise((resolve) => setTimeout(resolve, 10));

    const win = BrowserWindow.getAllWindows()[0];
    assert.ok(win, 'expected a window from startup');
    win.hide();
    assert.equal(win.isVisible(), false);

    app.emit('second-instance');
    assert.equal(win.isVisible(), true, 'existing window should be surfaced');
  });
});
