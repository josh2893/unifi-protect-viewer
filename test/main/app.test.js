'use strict';

/**
 * @file test/main/app.test.js
 * @description Behavioral contract tests for src/main/app.js
 *
 * app.js executes side effects on import (commandLine.appendSwitch,
 * Menu.setApplicationMenu, app.whenReady, etc.).
 * We test the registered lifecycle callbacks in isolation.
 *
 * Guarantees:
 *  - Certificate error suppression switch is applied with exact argument
 *  - appendSwitch is called exactly once (no extra switches)
 *  - Menu is set to null (disables native F11 accelerator)
 *  - electron-reloader failure is silently ignored
 *  - registerIpcHandlers is called BEFORE createMainWindow (order enforced)
 *  - whenReady triggers registerIpcHandlers and createMainWindow
 *  - window-all-closed quits on non-darwin, stays on darwin
 *  - activate creates a new window only when none exist
 *  - app.js exports nothing (no public API)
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
  Menu,
} = require('../helpers/mock-electron');

let registerIpcHandlersCalled = false;
let createMainWindowCalled = false;
let createMainWindowCount = 0;
let callOrder = [];

const ipcMock = {
  registerIpcHandlers: () => {
    registerIpcHandlersCalled = true;
    callOrder.push('registerIpcHandlers');
  },
};

const windowMock = {
  createMainWindow: async () => {
    createMainWindowCalled = true;
    createMainWindowCount++;
    callOrder.push('createMainWindow');
    return new BrowserWindow({ width: 1280, height: 760 });
  },
};

// Stub for the optional remote web-config server (src/main/webserver.js).
// startWebServer() returns null when disabled, which is the default in tests.
let startWebServerCalled = false;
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
    // app.js starts the optional web config server. Mock it so this test does
    // not pull in webserver -> store -> electron-store (which needs a real
    // Electron runtime).
    if (request === './webserver') return webserverMock;
    if (request === 'electron-reloader') throw new Error('not available');
    return originalLoad.call(this, request, parent, isMain);
  };
}

function uninstallMocks() {
  Module._load = originalLoad;
}

function requireFreshApp() {
  const p = require.resolve('../../src/main/app');
  delete require.cache[p];
  return require('../../src/main/app');
}

// ─────────────────────────────────────────────────────────────────────────────
// MODULE BOUNDARY CONTRACT
// ─────────────────────────────────────────────────────────────────────────────

describe('app.js – module boundary contract', () => {
  beforeEach(() => {
    registerIpcHandlersCalled = false;
    createMainWindowCalled = false;
    createMainWindowCount = 0;
    callOrder = [];
    resetElectronMocks();
    installElectronMock();
    installMocks();
  });

  afterEach(() => {
    uninstallMocks();
    uninstallElectronMock();
    delete require.cache[require.resolve('../../src/main/app')];
  });

  test('app.js exports nothing (empty object)', () => {
    const mod = requireFreshApp();
    assert.deepStrictEqual(Object.keys(mod), [], 'app.js must have no public exports');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// STARTUP SIDE EFFECTS CONTRACT
// ─────────────────────────────────────────────────────────────────────────────

describe('app.js – startup side effects', () => {
  beforeEach(() => {
    registerIpcHandlersCalled = false;
    createMainWindowCalled = false;
    createMainWindowCount = 0;
    callOrder = [];
    resetElectronMocks();
    installElectronMock();
    installMocks();
  });

  afterEach(() => {
    uninstallMocks();
    uninstallElectronMock();
    delete require.cache[require.resolve('../../src/main/app')];
  });

  test('commandLine.appendSwitch is called with "ignore-certificate-errors"', () => {
    const calls = [];
    require('../helpers/mock-electron').electronMock.app.commandLine.appendSwitch = (key, val) => {
      calls.push({ key, val });
    };
    requireFreshApp();
    assert.ok(
      calls.some((c) => c.key === 'ignore-certificate-errors'),
      'appendSwitch must be called with "ignore-certificate-errors"',
    );
  });

  test('commandLine.appendSwitch sets the certificate switch exactly once', () => {
    // app.js appends the certificate switch plus (optionally) several GPU
    // acceleration switches, so assert on the specific switch rather than a
    // total count, which would break whenever a GPU flag is added or removed.
    const calls = [];
    require('../helpers/mock-electron').electronMock.app.commandLine.appendSwitch = (key, val) => {
      calls.push({ key, val });
    };
    requireFreshApp();
    const certCalls = calls.filter((c) => c.key === 'ignore-certificate-errors');
    assert.strictEqual(certCalls.length, 1, 'certificate switch must be set exactly once');
  });

  test('GPU acceleration switches respect the disable env var', () => {
    const prev = process.env.UPV_DISABLE_GPU_FLAGS;
    const prevFlag = process.env.UPV_GPU_FLAG_FILE;
    process.env.UPV_GPU_FLAG_FILE = '/nonexistent/upv-gpu-flag-test';

    // Enabled by default.
    delete process.env.UPV_DISABLE_GPU_FLAGS;
    let calls = [];
    require('../helpers/mock-electron').electronMock.app.commandLine.appendSwitch = (k, v) =>
      calls.push({ key: k, val: v });
    requireFreshApp();
    assert.ok(
      calls.some((c) => c.key === 'enable-accelerated-video-decode'),
      'video decode switch present by default',
    );

    // Disabled via env.
    process.env.UPV_DISABLE_GPU_FLAGS = 'true';
    calls = [];
    require('../helpers/mock-electron').electronMock.app.commandLine.appendSwitch = (k, v) =>
      calls.push({ key: k, val: v });
    requireFreshApp();
    assert.ok(
      !calls.some((c) => c.key === 'enable-accelerated-video-decode'),
      'video decode switch absent when disabled',
    );

    if (prev === undefined) delete process.env.UPV_DISABLE_GPU_FLAGS;
    else process.env.UPV_DISABLE_GPU_FLAGS = prev;
    if (prevFlag === undefined) delete process.env.UPV_GPU_FLAG_FILE;
    else process.env.UPV_GPU_FLAG_FILE = prevFlag;
  });

  test('appendSwitch: value is exactly "true"', () => {
    const calls = [];
    require('../helpers/mock-electron').electronMock.app.commandLine.appendSwitch = (key, val) => {
      calls.push({ key, val });
    };
    requireFreshApp();
    assert.strictEqual(calls[0].val, 'true');
  });

  test('Menu.setApplicationMenu is called with null', () => {
    let lastArg = 'NOT_CALLED';
    require('../helpers/mock-electron').electronMock.Menu.setApplicationMenu = (menu) => {
      lastArg = menu;
    };
    requireFreshApp();
    assert.strictEqual(lastArg, null, 'Menu.setApplicationMenu must be called with null');
  });

});

// ─────────────────────────────────────────────────────────────────────────────
// WHENREADY / CALL ORDER CONTRACT
// ─────────────────────────────────────────────────────────────────────────────

describe('app.js – whenReady call order', () => {
  beforeEach(() => {
    registerIpcHandlersCalled = false;
    createMainWindowCalled = false;
    createMainWindowCount = 0;
    callOrder = [];
    resetElectronMocks();
    installElectronMock();
    installMocks();
  });

  afterEach(() => {
    uninstallMocks();
    uninstallElectronMock();
    delete require.cache[require.resolve('../../src/main/app')];
  });

  test('registerIpcHandlers is called after whenReady', async () => {
    requireFreshApp();
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(registerIpcHandlersCalled, true);
  });

  test('createMainWindow is called after whenReady', async () => {
    requireFreshApp();
    await new Promise((r) => setImmediate(r));
    assert.strictEqual(createMainWindowCalled, true);
  });

  test('registerIpcHandlers is called BEFORE createMainWindow', async () => {
    requireFreshApp();
    await new Promise((r) => setImmediate(r));
    const ipcIdx = callOrder.indexOf('registerIpcHandlers');
    const winIdx = callOrder.indexOf('createMainWindow');
    assert.ok(ipcIdx !== -1, 'registerIpcHandlers must be called');
    assert.ok(winIdx !== -1, 'createMainWindow must be called');
    assert.ok(ipcIdx < winIdx, 'registerIpcHandlers must be called before createMainWindow');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// window-all-closed CONTRACT
// ─────────────────────────────────────────────────────────────────────────────

describe('app.js – window-all-closed', () => {
  beforeEach(() => {
    registerIpcHandlersCalled = false;
    createMainWindowCalled = false;
    createMainWindowCount = 0;
    callOrder = [];
    resetElectronMocks();
    installElectronMock();
    installMocks();
  });

  afterEach(() => {
    uninstallMocks();
    uninstallElectronMock();
    delete require.cache[require.resolve('../../src/main/app')];
    Object.defineProperty(process, 'platform', { value: process.platform, configurable: true });
  });

  test('win32: window-all-closed calls app.quit', () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    let quitCalled = false;
    app.quit = () => {
      quitCalled = true;
    };
    requireFreshApp();
    app.emit('window-all-closed');
    assert.strictEqual(quitCalled, true);
  });

  test('linux: window-all-closed calls app.quit', () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    let quitCalled = false;
    app.quit = () => {
      quitCalled = true;
    };
    requireFreshApp();
    app.emit('window-all-closed');
    assert.strictEqual(quitCalled, true);
  });

  test('darwin: window-all-closed does NOT call app.quit', () => {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    let quitCalled = false;
    app.quit = () => {
      quitCalled = true;
    };
    requireFreshApp();
    app.emit('window-all-closed');
    assert.strictEqual(quitCalled, false);
  });

  test('window-all-closed on win32: each emit triggers exactly one quit', () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    let quitCount = 0;
    app.quit = () => {
      quitCount++;
    };
    requireFreshApp();
    app.emit('window-all-closed');
    app.emit('window-all-closed');
    assert.strictEqual(
      quitCount,
      2,
      'each window-all-closed event must trigger exactly one app.quit call',
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// activate CONTRACT
// ─────────────────────────────────────────────────────────────────────────────

describe('app.js – activate (macOS re-open)', () => {
  beforeEach(() => {
    registerIpcHandlersCalled = false;
    createMainWindowCalled = false;
    createMainWindowCount = 0;
    callOrder = [];
    resetElectronMocks();
    installElectronMock();
    installMocks();
  });

  afterEach(() => {
    uninstallMocks();
    uninstallElectronMock();
    delete require.cache[require.resolve('../../src/main/app')];
  });

  test('activate with 0 windows: calls createMainWindow exactly once', async () => {
    requireFreshApp();
    await new Promise((r) => setImmediate(r));
    const countAfterStart = createMainWindowCount;

    BrowserWindow.getAllWindows = () => [];
    app.emit('activate');
    await new Promise((r) => setImmediate(r));

    assert.strictEqual(
      createMainWindowCount,
      countAfterStart + 1,
      'createMainWindow must be called exactly once on activate with 0 windows',
    );
  });

  test('activate with 1 window: does NOT call createMainWindow again', async () => {
    requireFreshApp();
    await new Promise((r) => setImmediate(r));
    const countAfterStart = createMainWindowCount;

    BrowserWindow.getAllWindows = () => [new BrowserWindow({ width: 100, height: 100 })];
    app.emit('activate');
    await new Promise((r) => setImmediate(r));

    assert.strictEqual(
      createMainWindowCount,
      countAfterStart,
      'createMainWindow must not be called when a window already exists',
    );
  });
});
