'use strict';

/**
 * @file app.js  (main entry point)
 * @description Application bootstrap – initialises Electron, registers IPC
 *              handlers, and creates the main window.
 */

const { app, Menu } = require('electron');
const { registerIpcHandlers } = require('./ipc');
const { createMainWindow } = require('./window');
const { createLogger, LOG_SOURCE_APP } = require('./logger');
const { parseCliArgs } = require('./cli');
const { startWebServer } = require('./webserver');

// ── Single-instance guard ─────────────────────────────────────────────────────
// Backstop to the restart guard in restart.js. Two live instances each decode
// every camera stream, which saturates a Raspberry Pi's CPU, and only one of
// them can bind the web-config port - so the second silently comes up without
// a web UI. If another instance already holds the lock, refuse to start.
//
// This is deliberately evaluated before anything else: no window, no web
// server, no logger. The launcher reaps strays before each spawn, so a lost
// lock here means a genuine duplicate, not a transient race.
if (!app.requestSingleInstanceLock()) {
  // Logger isn't available this early; stderr is captured by the launcher.
  process.stderr.write('[upv] another instance is already running - exiting\n');
  app.exit(0);
  // app.exit() terminates immediately under Electron, but return explicitly so
  // that nothing below can run if it ever does not. Starting a window and a web
  // server from a duplicate is precisely the failure this guard exists to stop.
  return;
}

// If a second instance is attempted, surface the existing window instead.
app.on('second-instance', () => {
  const { BrowserWindow } = require('electron');
  const win = BrowserWindow.getAllWindows()[0];
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
});

// ── Certificate handling ──────────────────────────────────────────────────────
// Unifi Protect commonly uses self-signed certificates, so we skip TLS errors.
app.commandLine.appendSwitch('ignore-certificate-errors', 'true');

// -- Hardware acceleration (best-effort) --------------------------------------
// On constrained kiosks (e.g. Raspberry Pi) Chromium often decodes video on the
// CPU, which saturates it when showing many camera streams. These switches ask
// Chromium to use GPU rasterization and the VA-API / V4L2 video decoders. They
// are best-effort: whether hardware decode actually engages depends on the
// platform, GPU driver, and Electron build. They are harmless if unsupported.
//
// Enable/disable precedence (so the web interface toggle works):
//   1. The flag file written by the web Settings tab ('1' = on, '0' = off)
//      wins when present (persisted under the user's config dir).
//   2. Otherwise the env var UPV_DISABLE_GPU_FLAGS=true disables them.
//   3. Otherwise they are enabled (default).
function gpuFlagsEnabled() {
  try {
    const fs = require('node:fs');
    const os = require('node:os');
    const flagPath =
      process.env.UPV_GPU_FLAG_FILE ||
      require('node:path').join(os.homedir(), '.config', 'unifi-protect-viewer', 'gpu-enabled');
    if (fs.existsSync(flagPath)) {
      return fs.readFileSync(flagPath, 'utf8').trim() !== '0';
    }
  } catch (_) {
    /* fall through to env */
  }
  return process.env.UPV_DISABLE_GPU_FLAGS !== 'true';
}

if (gpuFlagsEnabled()) {
  app.commandLine.appendSwitch('ignore-gpu-blocklist');
  app.commandLine.appendSwitch('enable-gpu-rasterization');
  app.commandLine.appendSwitch('enable-zero-copy');
  app.commandLine.appendSwitch('enable-accelerated-video-decode');
  app.commandLine.appendSwitch(
    'enable-features',
    'VaapiVideoDecoder,VaapiVideoDecodeLinuxGL,AcceleratedVideoDecodeLinuxGL',
  );
}

// ── Remove default menu (disables native F11 accelerator and menu bar) ────────
Menu.setApplicationMenu(null);

// ── App lifecycle ─────────────────────────────────────────────────────────────

// Logger is created once the app is ready (userData path available then).
let _logger = null;
function getLogger() {
  return _logger;
}

app.whenReady().then(async () => {
  // Initialise persistent logger (requires userData path → must be inside whenReady)
  _logger = createLogger({ app });
  _logger.log(LOG_SOURCE_APP, 'app ready – starting up');

  // Parse CLI startup arguments (runtime-only overrides, not persisted to store)
  const cliArgs = parseCliArgs();
  if (cliArgs.monitor !== null || cliArgs.fullscreen !== null || cliArgs.profile !== null) {
    _logger.log(LOG_SOURCE_APP, `CLI args: ${JSON.stringify(cliArgs)}`);
  }

  registerIpcHandlers(getLogger);
  await createMainWindow(cliArgs);

  // Optional remote-config web server (off unless UPV_WEB_ENABLED=true).
  // Started after the window exists so live profile switching has a target.
  startWebServer({ getLogger });

  // macOS: re-create the window when the dock icon is clicked and no windows exist.
  // Do NOT pass cliArgs here – the CLI overrides only apply to the initial launch.
  app.on('activate', async () => {
    const { BrowserWindow } = require('electron');
    if (BrowserWindow.getAllWindows().length === 0) {
      await createMainWindow();
    }
  });
});

app.on('window-all-closed', () => {
  // On macOS, apps conventionally stay active until the user quits via Cmd+Q
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
