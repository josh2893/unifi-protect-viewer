'use strict';

/**
 * @file restart.js
 * @description Single, guarded entry point for restarting the application.
 *
 * Why this exists
 * ---------------
 * The app can be started two ways:
 *
 *   1. Directly (development, desktop shortcut, `unifi-protect-viewer &`).
 *      Nothing else will bring the app back after it exits, so on a restart it
 *      must relaunch itself via app.relaunch().
 *
 *   2. Under the auto-restart launcher loop (`upv-launch.sh`), which respawns
 *      the app whenever it exits. The launcher exports UPV_UNDER_LAUNCHER=1.
 *
 * In case 2, calling app.relaunch() spawns a DETACHED copy immediately while
 * the launcher ALSO spawns one after its retry delay. The result is two live
 * instances, each decoding every camera stream. On a Raspberry Pi that pegs the
 * CPU, and only one of the two can bind the web-config port - so the web UI
 * appears to "randomly" stop working. Because the app never exits on its own,
 * the duplicates accumulate: one extra instance per scheduled restart.
 *
 * Every restart path in the app MUST go through restartApp(). This module is
 * the only place in the codebase allowed to call app.relaunch().
 */

const { app } = require('electron');

/** True when the auto-restart launcher loop owns this process. */
function isUnderLauncher() {
  return process.env.UPV_UNDER_LAUNCHER === '1';
}

/**
 * Restart the application, exactly once.
 *
 * @param {object}  [options]
 * @param {object}  [options.logger]    Logger instance (optional).
 * @param {string}  [options.reason]    Short description for the log line.
 * @param {boolean} [options.graceful]  Use app.quit() (fires window 'close',
 *                                      so window bounds persist) instead of
 *                                      app.exit(0). Default false.
 * @param {number}  [options.delayMs]   Delay before exiting, e.g. to let an
 *                                      HTTP response flush. Default 0.
 */
function restartApp(options = {}) {
  const { logger = null, reason = 'restart', graceful = false, delayMs = 0 } = options;
  const underLauncher = isUnderLauncher();

  if (logger) {
    logger.log('app', `[restart] ${reason} (launcher=${underLauncher ? 'yes' : 'no'})`);
  }

  const go = () => {
    // Relaunch ourselves ONLY when nothing else will bring us back. Under the
    // launcher, exiting is sufficient and relaunching would double-spawn.
    if (!underLauncher) app.relaunch();
    if (graceful) app.quit();
    else app.exit(0);
  };

  if (delayMs > 0) setTimeout(go, delayMs);
  else go();
}

module.exports = { restartApp, isUnderLauncher };
