# Change Control — Duplicate Instance / Scheduled Restart Defect

**Release:** unifiprotectviewerwebconfig **2.1.7** (`WEBCONFIG_VERSION` 2.1.7, `package.json` 1.1.3 — upstream app version, unchanged)
**Base build:** unifiprotectviewerwebconfig 2.1.0
**Raised:** 2026-08-29
**Affected systems:** viewport1, viewport2 (Raspberry Pi kiosks), plus any install with **Schedule app restart** enabled
**Severity:** High — sustained CPU saturation, degraded live view, silent loss of the web config UI
**Version bumped** each build so it is identifiable. The web interface reads `WEBCONFIG_VERSION` for its version badge, so the running build is visible in the UI without checking file hashes.

---

## 1. Problem statement

viewport2 ran at 100% CPU with a load average of 17.03 / 16.50 / 16.43 on 4 cores. viewport1, an
identical unit, ran normally at 70% with a load of 6.32.

Root cause: **two complete instances of the application were running simultaneously**, each decoding
every camera stream in software. The two hot renderer processes alone accounted for 325% of the
available 400% CPU.

### Evidence chain

| Observation | Source |
|---|---|
| Two `NetworkService` and two `AudioService` processes with different `--field-trial-handle` values | `ps -eo pid,ppid,etimes,rss,args --forest` |
| PID 2178 parented to init (PPID 1); PID 2260 parented to the launcher (PPID 1186) | same |
| Both started 3 seconds apart — the launcher's `sleep 3` | `ELAPSED` 32947 vs 32944 |
| Two app scopes started at 04:00:17 and 04:00:21 | `journalctl -b --since 03:58 --until 04:03` |
| No systemd timer or cron job at 04:00 | `systemctl list-timers --all`, `crontab -l` |
| `scheduledRestart.enabled: true` on viewport2, `false` on viewport1 | `~/.config/unifi-protect-viewer/config.json` |
| CPU was compute-bound, not I/O — `wa` 0%, `us` 71–86% | `vmstat 1 5` |
| SD card healthy, no throttling | `dmesg`, `vcgencmd get_throttled` |

### Mechanism

1. At the configured time, `reconcileScheduledRestart()` fires in `webserver.js`.
2. It calls `app.relaunch()`, which spawns a **detached** copy of the app, then `app.exit(0)`.
3. `upv-launch.sh`'s `while true` loop sees its child exit and, after `sleep 3`, spawns its own copy.
4. Two instances now run. The first to start binds port 8088; the second fails with `EADDRINUSE`,
   logs one line, and continues **without a web UI**.
5. Because nothing reaps the orphan, **one extra instance accumulates per scheduled restart**.

The guard for exactly this condition already existed — `UPV_UNDER_LAUNCHER`, exported by the launcher
and checked at `webserver.js:651` — but it was only applied to the `/api/restart` endpoint. Four of
the five `app.relaunch()` call sites, including the scheduled restart, did not check it.

---

## 2. Defects addressed

| # | Defect | Severity | Fix |
|---|---|---|---|
| 1 | Scheduled restart double-spawns under the launcher | High | Centralised guarded restart path |
| 2 | Tray restart, config-page restart and reset also double-spawn | High | Same |
| 3 | No single-instance protection anywhere in the app | High | `requestSingleInstanceLock()` |
| 4 | `upv-maintenance.timer` ignores `maintenanceWindow.enabled` and `.time`; ran `apt-get upgrade -y` nightly on a kiosk despite the UI showing maintenance disabled | High | Timer reconciled from config; script re-checks at run time |
| 5 | `config.json` written mode 0666 with the NVR password in plaintext | Medium | `chmod 0600`, re-asserted after every write |
| 6 | `EADDRINUSE` on the web port logged once and ignored, leaving the app running with no web UI | Medium | Retry with backoff, explicit fatal log |
| 7 | Self-update swap copied over the running executable, so it always failed with `ETXTBSY` and left a mixed install | High | Rename-based swap |
| 8 | `sysmanage.js` looked for the app log at `.../logs/app.log` while `logger.js` writes `<userData>/upv.log` — the Logs tab could never find it | Low | Path derived from `logger.LOG_FILE_NAME` and `app.getPath('userData')` |
| 9 | Tile detection keyed off `innerText`, which returns `''` for CSS-hidden text — so on the kiosk (whose stylesheet hides tile overlays) the Tiles tab found nothing | High | Structural detection: outermost nested match, `textContent` then positional fallback for the label |
| 10 | Tile controls are `display:none` under the kiosk stylesheet, so clicks on them measured 0x0 and silently no-opped — the UI showed a bare "Failed" | High | Reveal the controls around the click; drop the zero-size bail-out; fall back to the deepest descendant when hit-testing is impossible |
| 11 | The idle-stream watcher ran in the preload's isolated world, so it could `pause()` a hidden stream but not stop Protect calling `play()` again — it paused six times in 24s, then gave up | High | Watcher moved to the page's main world, where `play()` is neutralised per-element while hidden and restored on resize |
| 12 | Tile labels scraped from the DOM were inconsistent — the doorbell showed as "Talk" (the one label the kiosk CSS leaves visible) | Low | Positional labels: Tile 1…N |
| 13 | The synthetic click entered a control (`pointerover`/`mouseover`) but never left, so React kept its tooltip on screen permanently — "Actual View" was stranded over tile 1, with no real mouse to clear it | Low | Dispatch `pointerout`/`mouseout` and `pointerleave`/`mouseleave` after the click |
| 14 | Tile 1's overlay flashed on screen whenever ANY tile was switched: a `display:none` control reports 0x0 **at position (0,0)**, and those coordinates were used for the synthetic hover — (0,0) is inside tile 1 | Low | Fall back to the nearest laid-out ancestor's rect, so coordinates land inside the tile being driven |
| 15 | The reveal stylesheet was global and used `opacity:1`, so it un-hid every tile's controls visibly for 600ms | Low | Scoped to the target tile via `data-upv-reveal`, and `opacity:0` — layout and hit-testing without drawing |

---

## 3. Changes made

### 3.1 New file — `src/main/restart.js`

Single guarded entry point. The **only** place in the codebase permitted to call `app.relaunch()`.

```js
if (!underLauncher) app.relaunch();
if (graceful) app.quit();
else app.exit(0);
```

Options: `logger`, `reason` (logged for post-incident diagnosis), `graceful` (uses `quit()` so window
bounds persist), `delayMs` (lets an HTTP response flush before exit).

### 3.2 All five call sites routed through it

| File | Site | Call |
|---|---|---|
| `webserver.js:399` | scheduled restart | `restartApp({ logger, reason: 'scheduled restart' })` |
| `webserver.js:664` | `POST /api/restart` | `restartApp({ logger, reason: 'web restart requested', delayMs: 300 })` |
| `ipc.js:18` | `onReset` | `restartApp({ reason: 'config reset', graceful: true })` |
| `ipc.js:28` | `onRestart` | `restartApp({ reason: 'restart requested from config page' })` |
| `tray.js:44` | tray menu | `restartApp({ reason: 'tray restart', graceful: true })` |

### 3.3 `src/main/app.js` — single-instance lock

`app.requestSingleInstanceLock()` evaluated before the window, web server or logger start. A duplicate
writes to stderr, calls `app.exit(0)` and returns. A `second-instance` handler surfaces the existing
window.

> **Ordering note.** The lock is only safe *because* 3.2 landed first. Adding it while the relaunch
> paths were still broken would have converted 100% CPU into a respawn loop every 3 seconds: the
> orphan holds the lock, the launcher's child exits immediately, the loop retries. The backoff in 3.4
> is the second line of defence against that.

### 3.4 `setup.sh` — launcher hardening

- `reap_strays()` kills any viewer process matching `^$APP_BIN --fullscreen` before every spawn.
  Between iterations the launcher owns no child, so anything matching is by definition a stray. This
  is what makes the fix **self-healing on existing units** carrying orphans from the old build.
- Crash-loop backoff: consecutive exits under 15 seconds escalate the retry delay (`streak × 10s`,
  capped at 300s) instead of spinning.

### 3.5 Maintenance window reconciliation

- **New** `upv-set-maintenance.sh` — narrow root helper, the only privileged path. Rewrites
  `OnCalendar` and enables/disables the timer. Strictly validates `HH:MM` against
  `^([01][0-9]|2[0-3]):[0-5][0-9]$` and the enabled flag against `true|false` before writing a unit file.
- **New** sudoers entry scoped to that one script.
- `upv-maintenance.sh` now reads `webSettings.maintenanceWindow` from `config.json` and **fails
  closed**: unreadable, missing or corrupt config means no patching.
- `sysmanage.reconcileMaintenanceWindow()` pushes the setting into systemd on settings save *and* at
  app startup, so a drifted or externally-enabled timer is corrected.
- `setup.sh` now installs the timer **disabled**, matching the shipped default.

Defence in depth: even a stale timer cannot patch the box, because the script re-checks.

### 3.6 `src/main/store.js` — credential file permissions

`chmodSync(store.path, 0o600)` at load and after every `set`/`delete`/`clear`/`reset`. electron-store
writes atomically (temp file + rename), which resets the mode on each save, so a one-time chmod is
insufficient. Best-effort — wrapped in try/catch for non-POSIX hosts.

### 3.7 `src/main/webserver.js` — bind failure handling

`EADDRINUSE` now retries with exponential backoff (1s → 30s, 10 attempts). Exhaustion logs a `FATAL`
line naming the likely cause. Other socket errors keep the previous behaviour.

### 3.8 Node version consistency (unrelated to the defect, included here)

The move to Node 22 was applied to the code but not everywhere else. `setup.sh` already installed
Node 22 (`setup_22.x`, `>= 22` check) and `package.json` already declared `engines.node >= 22`, but
three references still said 20:

| File | Was | Now |
|---|---|---|
| `setup.sh` header comment | "Installs Node.js 20" | 22 |
| `INSTALL-REMOTE-CONFIG.md` step 1 | "Installs Node.js 20" | 22 |
| `.gitea/workflows/repository.yaml` | `node-version: 20` | 22 |

The first two were stale prose. The third was live config: the Gitea *verify* job ran `npm ci` and
`npm audit` on Node 20 while `engines` declares `>= 22` and the Gitea *build* job already used 22.
All four workflow pins (GitHub build + repository, Gitea build + repository) are now 22.

### 3.8c Web interface quality-of-life

Two small usability fixes requested after live use.

**Restart offered where the update finishes.** A successful build ends with
"Update complete. Restart the app to run the new version." — but the restart
button lived on a different tab, so the obvious next step meant going to find
it. A restart button now appears inline beneath the build log, and only on
success (`code === 0`); a failed build shows nothing to click.

**Start / Stop reflect what the app is actually doing.** "Start app" was drawn
in accent blue whether or not the app was already running, inviting a click
that could do nothing. Start, Stop and Restart are now enabled only when they
are meaningful — Start solely when the app is stopped, Stop and Restart solely
when it is running — with a tooltip explaining any disabled state. Disabled
buttons are properly greyed rather than faded, and do not respond to hover.

The Control tab re-reads `/api/app-state` each time it is opened, so a stop or
start performed elsewhere (tray, SSH, another browser) is reflected rather than
trusting stale state from page load.

### 3.9 Self-update swap could never succeed (`ETXTBSY`)

Found while deploying this change through the web interface's own updater. The
build completed, then the swap failed:

```
cp: cannot create regular file '/opt/unifi-protect-viewer/./unifi-protect-viewer':
    Text file busy
```

`upv-swap-install.sh` did `cp -a <built>/. $INSTALL_DIR/`, copying **over** the
running application. Linux refuses to open a running executable for writing, so
this could never work — and the web interface driving the update is served by
that very process, so it is running by definition.

Two consequences made it worse than a clean failure:

- GNU `cp` continues past the error, so the install was left **mixed**: new
  resources beside the old binary.
- The automatic rollback ran `cp -a $BACKUP_DIR/. $INSTALL_DIR/` — hitting the
  identical error on the identical file, so recovery was equally partial.

**Fix:** the swap now uses `rename()`, which has no such restriction. The new
tree is built alongside as `$INSTALL_DIR.new`, then two atomic renames put it in
place, keeping the previous version at `$INSTALL_DIR.old`. The running process
holds its open inode and continues from the renamed-away directory until it is
restarted.

A fresh directory would have lost the files that live in the install dir but are
not produced by the build, so `upv-launch.sh`, `upv-maintenance.sh`,
`upv-set-maintenance.sh` and `upv-swap-install.sh` are explicitly carried across.

Rollback likewise moves the failed install aside (to `$INSTALL_DIR.failed`, kept
for diagnosis) and restores the backup by copy into the now-free path.

Verified end to end against a real ELF binary held open by a running process:
the swap replaces the payload, preserves the launcher, and rollback restores the
previous version — all with exit code 0.

### 3.10 Idle stream pausing and per-tile controls

Added after live measurement of the dashboard on Protect 7.2.105 revealed a
separate, larger CPU problem than the duplicate instance.

**What was measured.** On a nine-camera dashboard, a G6 Entry doorbell tile:

| Stream | Rendered box | fps | MP/sec |
|---|---|---|---|
| **package camera** | **0 × 0** | 3 | **24.0** |
| front camera | 401 × 225 | 30 | 5.1 |
| 7× standard cameras | 401 × 225 | 30 | 6.9 each |
| | | **Total** | **85.1** |

The package camera renders into a **zero-pixel box** — invisible by any
definition — while decoding 3264×2448 at 3fps. It cost **28% of the entire
dashboard's decode workload while displaying nothing**, more than three times
any visible camera.

Three Protect defects compound here, all verified live:

1. The inset requests the **full-resolution** stream (3264×2448) for a 98×74
   element — a 1102:1 over-fetch.
2. The **Low/Auto/High quality control has no effect** on that stream. Setting
   Low dropped every other camera (1280×720 → 640×360) and left this one
   untouched, so its share of the workload *rose*.
3. Selecting a camera mode that hides it **collapses the element to 0×0 but does
   not stop the decode**.

Only deleting the tile from the dashboard stops it — which is what the user had
found empirically, without knowing why.

**`src/js/liveview/idle-streams.js`** (new, reference copy) and the matching
section in `preload.js`: a watcher pauses any `<video>` rendering into a
zero-size box and resumes it the instant it has a size again. Nothing visible
changes, because a zero-size element renders no pixels. Deliberately
conservative — several consecutive hidden checks before acting, immediate
resume on becoming visible, and a bounded number of re-pauses before it logs
and stops fighting the page. On by default (`webSettings.pauseIdleStreams`),
re-applied after every page load in `window.js`.

**`src/main/tiles.js`** (new): per-tile camera-mode and picture-fit control,
stream cost measurement, and a Page Inspector, exposed via `/api/tiles*` and a
new **Tiles** tab. These controls are hover-activated in Protect and therefore
unreachable on a mouseless kiosk.

> **Clicking note.** Protect's tile controls ignore `element.click()`. They are
> React components wired to pointer events. What works — verified against
> 7.2.105 — is the full `pointerdown/mousedown/pointerup/mouseup/click` sequence
> dispatched on `document.elementFromPoint()` at the button's centre, i.e. the
> innermost `<svg><path>`, **not** the `<button>`. This is why the existing
> `setLiveQuality` pattern could not simply be reused.

Stream cost is reported in **megapixels per second, not per frame**. Frame rates
differ hugely (3fps at 8MP vs 30fps at 0.23MP); per-second is what costs CPU.
An earlier per-frame reading overstated the package camera's share as 79%; the
correct figure is 28%.

**Selector fragility is acknowledged, not hidden.** Protect's class names carry
build hashes (`CameraStreamSelector__Root-sc-9f1obv-0`, `wrap__y0yQx3fC`) and
there are no `data-testid` or `aria-label` hooks. All selectors use `[class^=]`
prefix matching, and the Page Inspector exists so the structure can be
re-derived after a Protect update rather than guessed at.

---

## 4. Testing

**Automated: 756 tests, 756 passing, 0 failing.** 54 new tests added.

- `test/main/restart.test.js` (12 tests) — asserts `relaunch()` is never called under the launcher;
  is called exactly once standalone; ordering; `graceful`; `delayMs`; and that a value other than
  `"1"` is not treated as being under the launcher.
- `test/main/single-instance.test.js` (6 tests) — lock requested on startup; duplicate exits and
  creates **no** window and **no** web server; `second-instance` surfaces the existing window.
- `test/js/liveview/idle-streams.test.js` (14 tests) — loads the reference copy via `vm` with a
  simulated DOM. Asserts a 0×0 stream is paused only after the grace period, that a visible stream
  is never touched however many sweeps run, that a paused stream resumes the moment it regains a
  size, that a stream the app itself paused is left alone, and that the watcher stops fighting the
  page after `maxRepauses`. One test models the real dashboard shape and asserts only the invisible
  8MP stream is stopped.
- `test/main/tiles.test.js` (24 tests) — `tiles.js` builds JavaScript as **strings**, so a typo
  would fail silently on the Pi rather than in CI. These tests assert every generated script parses,
  then **execute** them in a `vm` against a DOM stub modelled on the real Protect 7.2.105 markup —
  including the doorbell tile with its hidden 0×0 stream. They verify the full pointer sequence is
  dispatched (not a bare click), that the hidden stream is flagged, that only the doorbell advertises
  camera modes, and that every out-of-range and missing-tile path fails soft.
- `test/helpers/mock-electron.js` — added `requestSingleInstanceLock`, `minimize`, `restore`,
  `isMinimized`. The pre-existing suite failed against the new code purely because the mock lacked
  `requestSingleInstanceLock`; that was a mock gap, not a regression.

**Manual verification performed:**

| Check | Result |
|---|---|
| `bash -n` on `setup.sh` and all three generated scripts | pass |
| `node --check` on every modified module | pass |
| `reap_strays()` against a real process tree — kills `--fullscreen`, leaves `--type=zygote` siblings, no-ops when clean | pass |
| `upv-maintenance.sh` gating: both-enabled patches; window disabled skips; autoUpdate off skips; missing key skips; corrupt JSON fails closed; missing config fails closed | 6/6 pass |
| `upv-set-maintenance.sh` validation: rejects `24:00`, `03:61`, `03:00; rm -rf /`, bad enabled flag, wrong action; accepts valid input; emits correct unit | 7/7 pass |
| `npx prettier --check` | clean |
| Static audit: zero `app.relaunch()` outside `restart.js` | pass |
| Every generated in-page script in `tiles.js` parses as valid JS | 8/8 pass |
| Embedded web UI's inline `<script>` extracted and parsed | pass |
| Tile controls driven against the live Protect 7.2.105 dashboard | mode switch and picture-fit both confirmed working; dashboard restored to its original state afterwards |

**Not covered — requires the target hardware:**

- End-to-end scheduled restart on a Pi producing exactly one instance (see §6).
- `sudo -n upv-set-maintenance.sh` against real systemd.
- Actual `chmod` result on the Pi's filesystem.

---

## 5. Risk assessment

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Sudoers rule rejected by `visudo -c` | Low | Maintenance UI can't reconcile the timer | `setup.sh` already validates and removes on failure; `reconcileMaintenanceWindow` fails soft and logs; maintenance script still fails closed |
| `reap_strays` kills a legitimate process | Very low | App restart | Pattern anchored to the absolute install path plus `--fullscreen`; verified not to match child/zygote processes |
| Single-instance lock lost spuriously | Low | App won't start | Launcher reaps before spawn; backoff prevents a spin loop; stderr line names the cause |
| `chmod 0600` breaks a multi-user setup | Very low | Another account can't read config | Intended. The file holds NVR credentials |
| Prettier reformatting inflates the diff | Certain | Review noise | The 2.1.0 tree was not prettier-clean; `sysmanage.js`, `store.js` and `webserver.js` carry unrelated reformatting. Review with `git diff -w` |

**Rollback:** restore the 2.1.0 tree and re-run `setup.sh`. The only persistent system-side artifacts
are `/etc/systemd/system/upv-maintenance.timer` (rewritten, restored by the old `setup.sh`) and the
sudoers file (overwritten by the old `setup.sh`). No data migration, no config schema change — old
and new builds read the same `config.json`.

---

## 6. Deployment

### 6.1 Immediate mitigation — applies now, no deployment

On viewport2, switch **Schedule app restart** off in the web UI. This alone stops the nightly
duplication on the current 2.0.x build. Leave it off on both units until the fix is deployed.

### 6.2 Hotfix for units still on 2.0.x

The launcher change is independent of the app build and stops orphans accumulating even on the old
binary. On each Pi:

```bash
sudo cp /opt/unifi-protect-viewer/upv-launch.sh /opt/unifi-protect-viewer/upv-launch.sh.bak
# apply the reap_strays() + backoff changes from setup.sh §3.4
sudo systemctl disable --now upv-maintenance.timer     # until §3.5 is deployed
```

The launcher is re-read on next spawn; a reboot or a single app restart picks it up.

### 6.3 Deploying via the web interface (recommended)

The web interface's **Update Web Interface (from zip)** function handles most of
this, and has a better safety story than a manual copy: it builds first and only
swaps on success, backs up to `/opt/upv-backup`, and rolls back automatically if
the swap fails.

**But it does not refresh the system-side files.** The swap is
`cp -a <built>/. /opt/unifi-protect-viewer/`, and the build output contains only
the Electron app — so `upv-launch.sh`, `upv-maintenance.sh`,
`upv-set-maintenance.sh`, the sudoers rule and the systemd timer are all left at
their previous versions. That would leave §3.4 (launcher hardening) and §3.5
(maintenance reconciliation) unapplied — including the defect where a disabled
maintenance window still runs `apt-get upgrade` nightly.

So the deployment is two steps:

1. Upload the zip through **Update Web Interface (from zip)**, wait for the build,
   then restart the app from the web interface.
2. SSH in once and run the system-side refresh — seconds, nothing is compiled:

```bash
cd ~/upv-new/unifi-protect-viewer   # wherever the source is
./setup.sh --system-only
```

`--system-only` (added in this change) skips Node, prerequisites, `npm install`,
the build and the `/opt` app install, and refreshes only the launcher,
maintenance script, reconcile helper, sudoers rule, autostart entry and systemd
timer. It aborts if `/opt/unifi-protect-viewer` does not already exist.

Note that step 1's restart is safe even on the old build: `POST /api/restart` was
the one relaunch path that already honoured `UPV_UNDER_LAUNCHER`, so it will not
double-spawn.

### 6.4 Full deployment (manual)

1. Apply the patch to the 2.1.0 tree, or use the supplied patched tree.
2. Build for `linux:arm64`.
3. Deploy to **viewport2 first** — it is the unit that reproduces the fault.
4. Re-run `setup.sh` so the launcher, maintenance script, helper and sudoers rule are refreshed.
   Re-running is required; deploying only the app binary leaves the old launcher in place.
5. Soak for 48 hours across two scheduled-restart windows before deploying to viewport1.

### 6.5 Post-deployment verification

```bash
# exactly one instance
pgrep -f 'utility-sub-type=network.mojom.NetworkService' | wc -l     # expect 1

# after a scheduled restart fires - still exactly one
journalctl -b | grep -E 'app-org.chromium.Chromium-[0-9]+\.scope'    # expect one per restart
grep '\[restart\]' ~/.config/unifi-protect-viewer/logs/app.log       # expect 'launcher=yes'

# maintenance timer follows the UI
systemctl is-enabled upv-maintenance.timer                            # disabled when UI says off
systemctl list-timers upv-maintenance.timer --no-pager                # OnCalendar matches the UI

# credentials no longer world-readable
stat -c '%a %n' ~/.config/unifi-protect-viewer/config.json            # expect 600

# web UI holds the port
ss -lntp | grep 8088
```

Load average should settle to viewport1's baseline (~6) within 15 minutes.

---

## 7. Follow-up items (not in this change)

1. **Rotate the `viewport` Protect account password.** It was stored in plaintext in a world-readable
   file and was exposed during this investigation. Changing the file mode does not undo prior exposure.
2. **Review `UPV_WEB_DEFAULT_USER=admin` / `UPV_WEB_DEFAULT_PASS=admin` on `0.0.0.0:8088`.** Confirm
   `mustChange` was honoured on both units and the port is on a trusted VLAN.
3. ~~**Hardware video decode is not engaging.**~~ **Resolved in 2.1.0.** viewport2 on the new build
   reports `Chromium: video decode: enabled`, where 2.0.1 reported `disabled software`. The likely
   cause is that 2.0.1 launched with `--render-node-override=/dev/dri/card1` — a *card* node, not a
   *render* node (`/dev/dri/renderD128`) — which fails GPU-process device initialisation and forces
   the software fallback. That flag does not exist anywhere in 2.1.0, so Chromium auto-detects the
   correct node. The Electron bump to 42.9.3 is a secondary candidate. Confirm by running
   `ps -ef | grep -o 'render-node-override=[^ ]*'` on a 2.0.1 unit.

4. **Report the package-camera defects to Ubiquiti** (§3.9): full-resolution stream for a 98×74
   inset; quality control not applied to that stream; hiding it via camera mode does not stop the
   decode. Reproducible on any G6 Entry tile in a dashboard, and it affects any client on constrained
   hardware or metered bandwidth, not only kiosks.
4. **Reconcile the two version numbers** — `package.json` 1.1.3 vs `WEBCONFIG_VERSION` 2.1.0.
5. **Consider a systemd user service** with `Restart=always` and `KillMode=control-group` in place of
   the autostart `.desktop` plus bash loop. Every spawned process would land in the service cgroup, so
   a detached relaunch could not survive a restart — structural rather than defensive. Larger change;
   the current fix does not depend on it.
