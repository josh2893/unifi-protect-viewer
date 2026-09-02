'use strict';

/**
 * @file sysmanage.js
 * @description System-management helpers for the remote web interface:
 *   - live system stats (CPU, memory, temperature, storage; GPU clock/throttle)
 *   - reading app + system logs
 *   - pause/resume the auto-restart launcher (maintenance stop/start)
 *   - running OS updates (apt) with streamed output
 *   - staged self-update from an uploaded zip, with rollback
 *
 * Everything here is Node built-ins + shelling out to standard Pi/Linux tools.
 * Commands that need root are run via sudo and rely on a narrow sudoers rule
 * installed by setup.sh (see SUDOERS_COMMANDS below for the exact allowlist).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');

// Paths the launcher and installer agree on (see setup.sh).
const INSTALL_DIR = process.env.UPV_INSTALL_DIR || '/opt/unifi-protect-viewer';
const PAUSE_FLAG = '/tmp/upv-paused'; // launcher skips relaunch while this exists
// The app log path must match what logger.js actually writes. It previously
// pointed at ".../logs/app.log" while logger.js writes "<userData>/upv.log" -
// a different filename in a different directory - so the web interface's Logs
// tab could only ever report "App log not found". Derive it from the same
// source instead of maintaining a second, drifting copy of the path.
const { LOG_FILE_NAME } = require('./logger');

function resolveAppLog() {
  if (process.env.UPV_LOG_FILE) return process.env.UPV_LOG_FILE;
  try {
    // userData is the authoritative location; only available inside Electron.
    const { app } = require('electron');
    if (app && typeof app.getPath === 'function') {
      return path.join(app.getPath('userData'), LOG_FILE_NAME);
    }
  } catch (_) {
    /* not running under Electron (tests) - fall through */
  }
  return path.join(os.homedir(), '.config', 'unifi-protect-viewer', LOG_FILE_NAME);
}

const APP_LOG = resolveAppLog();
const STAGING_DIR = '/tmp/upv-update-staging';
const BACKUP_DIR = '/opt/upv-backup';

// ── Small promisified exec helper ───────────────────────────────────────────────

function run(cmd, args, { timeoutMs = 15000 } = {}) {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || ''), err });
      },
    );
  });
}

// ── System stats ────────────────────────────────────────────────────────────────

// CPU usage needs two samples to compute a delta. Keep the last sample.
let _lastCpu = null;

function readCpuTimes() {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const c of cpus) {
    for (const t of Object.keys(c.times)) total += c.times[t];
    idle += c.times.idle;
  }
  return { idle, total };
}

function cpuPercent() {
  const now = readCpuTimes();
  if (!_lastCpu) {
    _lastCpu = now;
    return null; // need a second sample
  }
  const idleDelta = now.idle - _lastCpu.idle;
  const totalDelta = now.total - _lastCpu.total;
  _lastCpu = now;
  if (totalDelta <= 0) return null;
  return Math.max(0, Math.min(100, Math.round((1 - idleDelta / totalDelta) * 100)));
}

async function getTemperature() {
  // Prefer vcgencmd (Pi); fall back to thermal zone.
  const vc = await run('vcgencmd', ['measure_temp'], { timeoutMs: 3000 });
  if (vc.ok) {
    const m = vc.stdout.match(/temp=([\d.]+)/);
    if (m) return parseFloat(m[1]);
  }
  try {
    const raw = fs.readFileSync('/sys/class/thermal/thermal_zone0/temp', 'utf8');
    const v = parseInt(raw, 10);
    if (Number.isFinite(v)) return Math.round((v / 1000) * 10) / 10;
  } catch (_) {
    /* not available */
  }
  return null;
}

async function getGpuInfo() {
  // No clean "GPU %" on a Pi. Report what's actually available: V3D clock and
  // throttling state. throttled=0x0 means healthy.
  const out = {
    v3dClockMhz: null,
    throttled: null,
    throttledRaw: null,
    accel: null,
    flagsEnabled: null,
  };
  const clk = await run('vcgencmd', ['measure_clock', 'v3d'], { timeoutMs: 3000 });
  if (clk.ok) {
    const m = clk.stdout.match(/=(\d+)/);
    if (m) out.v3dClockMhz = Math.round(parseInt(m[1], 10) / 1e6);
  }
  const thr = await run('vcgencmd', ['get_throttled'], { timeoutMs: 3000 });
  if (thr.ok) {
    const m = thr.stdout.match(/throttled=(0x[0-9a-fA-F]+)/);
    if (m) {
      out.throttledRaw = m[1];
      const bits = parseInt(m[1], 16);
      out.throttled = {
        underVoltageNow: !!(bits & 0x1),
        throttledNow: !!(bits & 0x4),
        underVoltageOccurred: !!(bits & 0x10000),
        throttledOccurred: !!(bits & 0x40000),
      };
    }
  }
  // Ground truth: what Chromium itself reports + whether our flags are enabled.
  try {
    const { app } = require('electron');
    const status = app.getGPUFeatureStatus ? app.getGPUFeatureStatus() : null;
    if (status) {
      // The fields we care about for video on a kiosk.
      out.accel = {
        gpuCompositing: status.gpu_compositing || status.gpuCompositing || null,
        videoDecode: status.video_decode || status.videoDecode || null,
        rasterization: status.rasterization || null,
        webgl: status.webgl || null,
      };
    }
  } catch (_) {
    /* not in main process or unavailable */
  }
  // Whether OUR acceleration flags are currently enabled (flag file or env).
  try {
    const os = require('node:os');
    const pathMod = require('node:path');
    const flagPath =
      process.env.UPV_GPU_FLAG_FILE ||
      pathMod.join(os.homedir(), '.config', 'unifi-protect-viewer', 'gpu-enabled');
    if (fs.existsSync(flagPath)) {
      out.flagsEnabled = fs.readFileSync(flagPath, 'utf8').trim() !== '0';
    } else {
      out.flagsEnabled = process.env.UPV_DISABLE_GPU_FLAGS !== 'true';
    }
  } catch (_) {
    out.flagsEnabled = null;
  }
  // The actual command-line switches Chromium was launched with (proof of what's
  // active in the running process).
  try {
    const { app } = require('electron');
    if (app && app.commandLine) {
      out.activeSwitches = {
        ignoreGpuBlocklist: app.commandLine.hasSwitch('ignore-gpu-blocklist'),
        acceleratedVideoDecode: app.commandLine.hasSwitch('enable-accelerated-video-decode'),
        gpuRasterization: app.commandLine.hasSwitch('enable-gpu-rasterization'),
      };
    }
  } catch (_) {
    /* ignore */
  }
  return out;
}

async function getStorage() {
  // Root filesystem usage.
  const df = await run('df', ['-B1', '--output=size,used,avail,pcent', '/'], { timeoutMs: 4000 });
  if (df.ok) {
    const lines = df.stdout.trim().split('\n');
    if (lines.length >= 2) {
      const parts = lines[1].trim().split(/\s+/);
      const size = parseInt(parts[0], 10);
      const used = parseInt(parts[1], 10);
      const avail = parseInt(parts[2], 10);
      const pct = parseInt(parts[3], 10);
      return { totalBytes: size, usedBytes: used, availBytes: avail, usedPercent: pct };
    }
  }
  return null;
}

/**
 * Collects a full stats snapshot. CPU% needs a prior sample; the first call
 * after process start may return cpuPercent=null (UI handles it).
 */
async function getStats() {
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const usedMem = totalMem - freeMem;
  const [temperature, gpu, storage] = await Promise.all([
    getTemperature(),
    getGpuInfo(),
    getStorage(),
  ]);
  return {
    timestamp: Date.now(),
    cpu: { percent: cpuPercent(), cores: os.cpus().length, loadAvg: os.loadavg() },
    memory: {
      totalBytes: totalMem,
      usedBytes: usedMem,
      freeBytes: freeMem,
      usedPercent: Math.round((usedMem / totalMem) * 100),
    },
    temperature, // °C or null
    gpu, // { v3dClockMhz, throttled, throttledRaw }
    storage, // { totalBytes, usedBytes, availBytes, usedPercent } or null
    uptimeSec: Math.round(os.uptime()),
    hostname: os.hostname(),
  };
}

// ── Logs ────────────────────────────────────────────────────────────────────────

/**
 * Returns the last N lines of a log source.
 * @param {'app'|'system'} source
 * @param {number} lines
 */
async function getLogs(source, lines = 200) {
  const n = Math.max(1, Math.min(2000, parseInt(lines, 10) || 200));
  if (source === 'system') {
    // journalctl for this user's session + the app unit if present.
    const j = await run('journalctl', ['-n', String(n), '--no-pager'], { timeoutMs: 8000 });
    if (j.ok) return j.stdout;
    return j.stderr || 'journalctl not available';
  }
  // app log file
  try {
    if (!fs.existsSync(APP_LOG)) return `App log not found at ${APP_LOG}`;
    const tail = await run('tail', ['-n', String(n), APP_LOG], { timeoutMs: 5000 });
    if (tail.ok) return tail.stdout;
    return fs.readFileSync(APP_LOG, 'utf8').split('\n').slice(-n).join('\n');
  } catch (e) {
    return `Error reading app log: ${e.message}`;
  }
}

// ── Pause / resume (maintenance stop/start) ─────────────────────────────────────

function isPaused() {
  return fs.existsSync(PAUSE_FLAG);
}

/** Reboots the whole Pi (needs the sudoers rule for /sbin/reboot). */
function rebootSystem(logger) {
  if (logger) logger.log('app', '[web] system reboot requested');
  const child = spawn('sudo', ['-n', '/sbin/reboot'], { detached: true, stdio: 'ignore' });
  child.unref();
  return true;
}

/**
 * Stop: create the pause flag so the launcher won't relaunch, then kill the
 * running app. Resume: remove the flag and reload/show the window.
 *
 * IMPORTANT: we do NOT exit the Electron process, because the web server lives
 * inside it — killing the process would make this very web interface
 * unreachable, so you could never press "Start" again. Instead we navigate the
 * window to a black maintenance page (which stops all camera decoding and frees
 * CPU, and shows black on screen rather than a frozen frame) and keep the main
 * process and web server alive. window.hide() is unreliable on a Wayland/labwc
 * fullscreen kiosk, so we do NOT rely on it — the black page is what the user
 * sees. The pause flag also tells the launcher loop not to spawn a 2nd instance.
 */
async function pauseApp(logger) {
  try {
    fs.writeFileSync(PAUSE_FLAG, String(Date.now()));
  } catch (e) {
    if (logger) logger.log('app', `[web] pause: could not write flag: ${e.message}`);
    return false;
  }
  try {
    const { BrowserWindow } = require('electron');
    const win = BrowserWindow.getAllWindows()[0];
    if (win) {
      // Load a self-contained black maintenance page. data: URL needs no network
      // and guarantees decoding stops and the screen goes black immediately.
      const blackPage =
        'data:text/html,' +
        encodeURIComponent(
          '<html><body style="margin:0;background:#000;color:#444;font-family:sans-serif;' +
            'height:100vh;display:flex;align-items:center;justify-content:center">' +
            '<div>Maintenance mode &mdash; app paused</div></body></html>',
        );
      try {
        await win.webContents.loadURL(blackPage);
        if (logger)
          logger.log('app', '[web] pause: navigated to black maintenance page (decoding stopped)');
      } catch (e) {
        if (logger) logger.log('app', `[web] pause: navigate failed: ${e.message}`);
      }
      // Best-effort hide too (harmless if the compositor ignores it).
      try {
        win.hide();
      } catch (_) {
        /* ignore */
      }
    } else {
      if (logger) logger.log('app', '[web] pause: no window found');
    }
    return true;
  } catch (e) {
    if (logger) logger.log('app', `[web] pause: ${e.message}`);
    return false;
  }
}

async function resumeApp(logger) {
  // Remove the pause flag and bring the camera view back. If a window exists we
  // reload the active profile into it and show it; otherwise (no window — e.g.
  // it was closed) we relaunch via the launcher.
  try {
    if (fs.existsSync(PAUSE_FLAG)) fs.unlinkSync(PAUSE_FLAG);
  } catch (e) {
    if (logger) logger.log('app', `[web] resume: could not remove flag: ${e.message}`);
  }
  try {
    const { BrowserWindow } = require('electron');
    const store = require('./store');
    const win = BrowserWindow.getAllWindows()[0];
    if (win) {
      const active = store.getActiveProfile && store.getActiveProfile();
      const url = active && active.url;
      win.show();
      if (url) {
        const USER_AGENT =
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
        try {
          await win.loadURL(url, { userAgent: USER_AGENT });
        } catch (_) {
          /* ignore */
        }
      }
      if (logger) logger.log('app', '[web] resume: window shown and reloaded');
      return true;
    }
    // No window: relaunch via launcher.
    const launcher = path.join(INSTALL_DIR, 'upv-launch.sh');
    const child = spawn('bash', [launcher], { detached: true, stdio: 'ignore', env: process.env });
    child.unref();
    if (logger) logger.log('app', '[web] resume: relaunched app via launcher');
    return true;
  } catch (e) {
    if (logger) logger.log('app', `[web] resume: ${e.message}`);
    return false;
  }
}

// ── Streaming command runner (for apt updates / build logs over SSE) ────────────

/**
 * Spawns a command and invokes onData for each output chunk, onDone at the end.
 * Returns a handle with a kill() method.
 */
function streamCommand(cmd, args, { onData, onDone, env, cwd } = {}) {
  const child = spawn(cmd, args, { env: env || process.env, cwd });
  const push = (b) => onData && onData(b.toString());
  child.stdout.on('data', push);
  child.stderr.on('data', push);
  child.on('close', (code) => onDone && onDone(code));
  child.on('error', (e) => {
    if (onData) onData(`\n[error] ${e.message}\n`);
    if (onDone) onDone(-1);
  });
  return { kill: () => child.kill('SIGTERM') };
}

/** Runs the OS update (apt) with streamed output. Needs the sudoers rule. */
function runOsUpdate({ onData, onDone }) {
  // DEBIAN_FRONTEND noninteractive prevents apt from blocking on prompts.
  const env = { ...process.env, DEBIAN_FRONTEND: 'noninteractive' };
  onData && onData('=== apt-get update ===\n');
  const updater = streamCommand('sudo', ['-n', 'apt-get', 'update', '-y'], {
    env,
    onData,
    onDone: (code1) => {
      if (code1 !== 0) {
        onData && onData(`\n[apt-get update exited ${code1}]\n`);
        onDone && onDone(code1);
        return;
      }
      onData && onData('\n=== apt-get upgrade ===\n');
      streamCommand('sudo', ['-n', 'apt-get', 'upgrade', '-y'], {
        env,
        onData,
        onDone: (code2) => {
          onData && onData(`\n[done; upgrade exited ${code2}]\n`);
          onDone && onDone(code2);
        },
      });
    },
  });
  return updater;
}

// ── Staged self-update from uploaded zip ────────────────────────────────────────

/**
 * Validates and stages an uploaded project zip, builds it, and on success swaps
 * it into INSTALL_DIR (backing up the current install for rollback). Streams
 * progress text. This is intentionally conservative: a failed build never
 * touches the live install.
 *
 * @param {string} zipPath absolute path to the uploaded zip on disk
 */
function runStagedUpdate(zipPath, { onData, onDone }) {
  const log = (s) => onData && onData(s);
  const fail = (msg, code = 1) => {
    log(`\n[update failed] ${msg}\n`);
    onDone && onDone(code);
  };

  if (!fs.existsSync(zipPath)) {
    return fail(`uploaded file not found: ${zipPath}`);
  }

  log('=== Preparing staging area ===\n');
  // Clean staging.
  streamCommand('rm', ['-rf', STAGING_DIR], {
    onData: log,
    onDone: () => {
      fs.mkdirSync(STAGING_DIR, { recursive: true });
      log('=== Extracting zip ===\n');
      streamCommand('unzip', ['-q', zipPath, '-d', STAGING_DIR], {
        onData: log,
        onDone: (uz) => {
          if (uz !== 0) return fail('unzip failed');
          // The zip contains a top-level project dir; find it.
          let projRoot = STAGING_DIR;
          const entries = fs.readdirSync(STAGING_DIR);
          if (
            entries.length === 1 &&
            fs.statSync(path.join(STAGING_DIR, entries[0])).isDirectory()
          ) {
            projRoot = path.join(STAGING_DIR, entries[0]);
          }
          // Sanity check: must look like our project.
          if (
            !fs.existsSync(path.join(projRoot, 'package.json')) ||
            !fs.existsSync(path.join(projRoot, 'src', 'main', 'app.js'))
          ) {
            return fail(
              'zip does not look like the unifi-protect-viewer project (missing package.json/src)',
            );
          }
          log(
            `=== Project root: ${projRoot} ===\n=== npm install (may take several minutes) ===\n`,
          );
          streamCommand('npm', ['install', '--no-audit', '--no-fund'], {
            cwd: projRoot,
            onData: log,
            onDone: (ni) => {
              if (ni !== 0) return fail('npm install failed');
              log('\n=== Building (npm run build:linux:arm64) ===\n');
              streamCommand('npm', ['run', 'build:linux:arm64'], {
                cwd: projRoot,
                onData: log,
                onDone: (bd) => {
                  if (bd !== 0) return fail('build failed - live install untouched');
                  // Find the build output.
                  const buildsDir = path.join(projRoot, 'builds');
                  let built = null;
                  try {
                    const dirs = fs
                      .readdirSync(buildsDir)
                      .filter((d) => d.startsWith('unifi-protect-viewer-linux-arm64'));
                    if (dirs.length) built = path.join(buildsDir, dirs[0]);
                  } catch (_) {
                    /* none */
                  }
                  if (!built) return fail('build output not found');
                  const swapHelper = path.join(INSTALL_DIR, 'upv-swap-install.sh');
                  log(`\n=== Backing up current install to ${BACKUP_DIR} ===\n`);
                  streamCommand('sudo', ['-n', swapHelper, 'backup'], {
                    onData: log,
                    onDone: (bk) => {
                      if (bk !== 0) return fail('backup failed - aborting before swap');
                      log('\n=== Installing new build ===\n');
                      streamCommand('sudo', ['-n', swapHelper, 'install', built], {
                        onData: log,
                        onDone: (sw) => {
                          if (sw !== 0) {
                            log('\n[swap failed; attempting rollback]\n');
                            streamCommand('sudo', ['-n', swapHelper, 'rollback'], {
                              onData: log,
                              onDone: () => fail('swap failed - rolled back to previous version'),
                            });
                            return;
                          }
                          log(
                            '\n=== Update complete. Restart the app to run the new version. ===\n',
                          );
                          onDone && onDone(0);
                        },
                      });
                    },
                  });
                },
              });
            },
          });
        },
      });
    },
  });
}

// ── Maintenance window reconciliation ───────────────────────────────────────────

/**
 * Push the stored maintenance-window setting into the systemd timer.
 *
 * The timer is system state; the setting is app state. Without this they drift,
 * and a maintenance window switched OFF in the UI still ran apt-get upgrade
 * every night. upv-set-maintenance.sh is a narrow root helper (see setup.sh)
 * that only ever rewrites and enables/disables upv-maintenance.timer.
 *
 * Best-effort: on a non-systemd host, or where the sudoers rule is absent, this
 * logs and returns false rather than throwing. The maintenance script re-checks
 * the stored settings at run time, so a failure here is not a safety hole.
 *
 * @param {{enabled?: boolean, time?: string}} mw   maintenanceWindow settings
 * @param {object} [logger]
 * @returns {Promise<boolean>} true when the helper applied the change
 */
async function reconcileMaintenanceWindow(mw = {}, logger = null) {
  const enabled = mw.enabled ? 'true' : 'false';
  const time = /^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(mw.time || '') ? mw.time : '03:00';
  const helper = path.join(INSTALL_DIR, 'upv-set-maintenance.sh');

  if (!fs.existsSync(helper)) {
    if (logger) {
      logger.log('app', `[maint] reconcile skipped - helper not installed at ${helper}`);
    }
    return false;
  }

  const res = await run('sudo', ['-n', helper, 'apply', enabled, time], { timeoutMs: 20000 });
  if (logger) {
    if (res.ok) {
      logger.log('app', `[maint] timer reconciled: enabled=${enabled} time=${time}`);
    } else {
      const detail = (res.stderr || res.stdout || '').trim().split('\n')[0] || 'unknown error';
      logger.log(
        'app',
        `[maint] timer reconcile FAILED (enabled=${enabled} time=${time}): ${detail}`,
      );
    }
  }
  return res.ok;
}

module.exports = {
  getStats,
  getLogs,
  isPaused,
  pauseApp,
  resumeApp,
  rebootSystem,
  runOsUpdate,
  runStagedUpdate,
  reconcileMaintenanceWindow,
  streamCommand,
  PAUSE_FLAG,
  INSTALL_DIR,
  APP_LOG,
};
