# CLAUDE.md

Guidance for Claude Code when working in this repository.

## What this project is

An Electron app that displays a UniFi Protect liveview fullscreen on Raspberry Pi
kiosks, with a **remote web management interface** bolted on so the kiosks can be
configured from a desktop browser without physical access.

Upstream base: [`digital195/unifi-protect-viewer`](https://github.com/digital195/unifi-protect-viewer)
**v1.1.5**. This repo is that project plus a custom management layer (see
"Custom additions" below). Upstream files and our additions are kept separate
where possible.

**Toolchain (from upstream 1.1.5 - do not downgrade):**
Node **>= 22**, Electron **42.9.3**, `@electron/packager` 20.3.0.
`electron-reloader` was removed upstream; do not reintroduce it.

Deployment target: **Raspberry Pi 4, Raspberry Pi OS Bookworm/Trixie, labwc
(Wayland) with desktop autologin**, running as user `viewport`.

## Commands

```bash
npm install                  # install deps (Node >= 22 required)
npm start                    # run from source (Electron dev)
npm test                     # run all unit tests (node --test)
npm run test:coverage        # tests with coverage
npm run format               # prettier over src/
npm run build:linux:arm64    # build the Pi kiosk binary -> builds/
```

Build output lands in `builds/unifi-protect-viewer-linux-arm64-<version>/`.

Other targets exist (`build:win:x64`, `build:mac:arm64`, `:portable` variants).
Only `linux:arm64` is used in production here.

### Verifying changes without a Pi

There is no Electron/GPU in most dev environments. Before shipping:

```bash
node --check src/main/webserver.js    # syntax check any file you touched
bash -n setup.sh                      # syntax check the installer
npm test                              # unit tests
```

For main-process modules, tests mock `electron` and `electron-store` via
`test/helpers/mock-electron.js` and `test/helpers/mock-store.js`. Follow that
pattern rather than trying to run real Electron.

**Module boundary contract tests.** Several suites assert the *exact* set of
exports a module has (e.g. `store.js – module boundary contract`). Adding an
export therefore **fails the test until you update the expected list**. This is
deliberate — it forces a conscious decision about the public API. CI runs
`npm run test:coverage` on every tagged build, so a stale contract test will
break the release pipeline, not just local runs.

Similarly, if you add a module require to `app.js`, add a mock for it in
`test/main/app.test.js` — otherwise the real module (and its transitive
`electron-store` dependency) gets pulled into a test with no Electron runtime.

## Architecture

### Entry / main process

`src/main.js` is a one-line entry that requires `src/main/app.js`. All logic is
in `src/main/`:

| File | Responsibility |
|------|----------------|
| `app.js` | Bootstrap, lifecycle, Chromium command-line switches, starts the web server |
| `window.js` | `createMainWindow()` — the only export; display/fullscreen resolution, loads the active profile URL |
| `ipc.js` | IPC handler registration (`configLoad`, `profilesLoad`, `activeProfileGet`, ...) |
| `store.js` | Persistent config via `electron-store` (profiles, startup settings, web auth, web settings) |
| `tray.js` | System tray menu |
| `logger.js` | File + console logging; renderer logs forwarded over IPC |
| `cli.js` | CLI arg parsing (`--fullscreen`, `--monitor`, `--profile`) |
| `webserver.js` | **Custom.** Remote web config server + embedded single-page UI |
| `sysmanage.js` | **Custom.** System stats, logs, pause/resume, OS updates, staged self-update |

### Renderer / preload

`src/js/preload.js` runs in the Protect page. It is large and does the real
work: detects the Protect version, strips UI chrome, handles auto-login, injects
kiosk CSS, and drives the stream-quality control. Version-specific liveview
handlers live in `src/js/liveview/` (`v2.js`, `v3.js`, `v4.js`). Protect 6.x uses
the **v4+** path — that is the one that matters in production.

`src/html/` holds the app's own pages (`config.html`, `index.html`,
`profile-select.html`, `shared.css`). The web interface's UI is **not** here — it
is an embedded template string in `webserver.js` (`PAGE_HTML`).

## Custom additions (what differs from upstream)

1. **`src/main/webserver.js`** — HTTP server (Node built-ins only, zero new deps)
   exposing a JSON API plus a dark-themed tabbed SPA. Session auth with scrypt
   password hashing, forced password change on first login, "remember me" tokens.
2. **`src/main/sysmanage.js`** — system stats (CPU/mem/storage/temp, GPU clock +
   throttling + Chromium GPU feature status), log reading, pause/resume, apt
   updates, staged self-update with rollback.
3. **`src/main/store.js`** — added `getWebAuth`/`setWebAuth` and
   `getWebSettings`/`setWebSettings`.
4. **`src/main/app.js`** — GPU acceleration switches (flag-file controlled) and
   `startWebServer()` call.
5. **`src/js/preload.js`** — kiosk CSS injection (hides cursor + Protect control
   bar) and `setGridQuality()` stream-quality automation.
6. **`setup.sh`** — Pi installer: build, install to `/opt`, env file, autostart,
   sudoers rule, maintenance systemd timer.

### Web API surface

All under `/api/`, all session-authenticated except `/api/login` and `GET /`:

```
login logout change-password        state version settings
profiles startup switch quality     stats logs app-state
pause resume restart reboot         kiosk-ui
os-update-stream                    update-upload update-stream
```

`*-stream` endpoints are Server-Sent Events (streamed command output).

### Versioning

Two separate version numbers, deliberately:

- `package.json` `version` — the upstream app version (1.1.1). Leave alone.
- `WEBCONFIG_VERSION` — **our** web interface version (currently 2.0.1), read by
  `webserver.js` and shown in the UI header. **Bump this on every release of the
  management layer**, and name release zips to match.

### Environment variables

| Variable | Purpose |
|----------|---------|
| `UPV_WEB_ENABLED` | `true` starts the web server (off by default) |
| `UPV_WEB_HOST` / `UPV_WEB_PORT` | Bind address / port (default `127.0.0.1:8088`) |
| `UPV_WEB_DEFAULT_USER` / `UPV_WEB_DEFAULT_PASS` | First-run seed credentials (default `admin`/`admin`, change forced) |
| `UPV_GRID_QUALITY` | Fallback stream quality `low`\|`auto`\|`high` when a profile has none |
| `UPV_DISABLE_GPU_FLAGS` | `true` disables the GPU switches (flag file wins over this) |
| `UPV_GPU_FLAG_FILE` | Override path of the GPU on/off flag file |
| `UPV_UNDER_LAUNCHER` | Set to `1` by the launcher; makes restart exit-only (no `app.relaunch()`) |
| `UPV_INSTALL_DIR` / `UPV_LOG_FILE` | Path overrides for `sysmanage.js` |
| `UPV_PORTABLE` / `UPV_ENCRYPTION_KEY` | Upstream build-time options |

Runtime env lives in `/etc/unifi-protect-viewer.env` on the Pi, sourced by the
launcher.

## Deployment (Raspberry Pi)

```bash
# on the Pi, as the desktop user (NOT sudo)
unzip <release>.zip && cd unifi-protect-viewer
chmod +x setup.sh && ./setup.sh
sudo reboot
```

`setup.sh` installs Node if needed, builds arm64, installs to
`/opt/unifi-protect-viewer`, writes `/etc/unifi-protect-viewer.env`, creates
`~/.config/autostart/unifi-protect-viewer.desktop` (autostart on desktop login),
a launcher (`upv-launch.sh`) with an auto-restart loop, a narrow sudoers rule,
and a systemd maintenance timer.

Autostart requires **desktop autologin** to be enabled in `raspi-config`
(System Options → Boot / Auto Login → Desktop Autologin). `setup.sh` does not
configure it.

## Rebasing onto a new upstream release

Our layer touches upstream files, so an upstream bump is a real merge:

1. **Standalone, always safe to copy:** `src/main/webserver.js`,
   `src/main/sysmanage.js`, `setup.sh`, `CLAUDE.md`, `WEBCONFIG_VERSION`,
   `.gitattributes`, `INSTALL-REMOTE-CONFIG.md`.
2. **Small, well-defined patches to re-apply:**
   - `src/main/store.js` - four exports (`get/setWebAuth`, `get/setWebSettings`)
     plus their functions, inserted before `module.exports`.
   - `src/main/app.js` - `require('./webserver')`, the `gpuFlagsEnabled()` block
     after the certificate switch, and `startWebServer({ getLogger })` after
     `createMainWindow`.
3. **The fiddly one:** `src/js/preload.js` - the module-level `_desiredQuality`,
   the `setGridQuality()` helper, the quality resolution in
   `startLiveviewAutomation()`, and the quality-set + kiosk-CSS block at the end
   of `applyLiveviewV4andNewer()`. **Upstream moves these anchors between
   releases** (1.1.1 -> 1.1.5 removed `persistStyle`, renamed to
   `persistViewportMaxWidth`), so locate the end of the v4 handler rather than
   pattern-matching on old names.
4. **Tests that will fail and must be updated:**
   - `test/main/store.test.js` - the exact-exports contract.
   - `test/main/app.test.js` - needs a `./webserver` mock, and its
     `appendSwitch` count assertion conflicts with the GPU flags.
5. **Check `package.json` engines/devDeps** and update `setup.sh`'s Node version
   to match. 1.1.5 moved to Node 22; installing Node 20 will break the build.

## Critical gotchas

These were all learned by breaking production. Respect them.

### Shell scripts must be pure ASCII

`setup.sh` uses `set -u`. Unicode characters (em-dashes, ellipses, box-drawing)
placed after a `$VAR` reference are parsed as part of the variable name and abort
the script with `VARNAME<garbage>: unbound variable`. Before shipping any shell
script:

```bash
grep -nP '[^\x00-\x7F]' setup.sh   # must return nothing
bash -n setup.sh
```

Also: files edited on Windows get CRLF line endings, which break the shebang
(`env: 'bash\r': No such file or directory`). Fix with `sed -i 's/\r$//' file.sh`.

### Restart services explicitly after writing new code

Writing a new file does **not** update a running service. A stale process will
happily keep serving the old code and produce baffling errors. After any install
that rewrites a service's source, `systemctl restart` it and verify.

### The web server lives inside the Electron process

`app.exit()` kills the web interface too. "Stop app (maintenance)" therefore must
**not** exit the process — it navigates the window to a black data-URL page
(which stops camera decoding and blanks the screen) and keeps the process alive
so "Start" is still reachable. `win.hide()` alone is unreliable under
labwc/Wayland fullscreen; do not depend on it.

### Restart must not race the launcher loop

The launcher runs `while true; do app; done`. Calling `app.relaunch()` **and**
exiting spawns two instances. The launcher exports `UPV_UNDER_LAUNCHER=1`; when
set, restart should only `app.exit(0)` and let the loop respawn.

### `contextIsolation: true`

`win.webContents.executeJavaScript()` from the main process runs in the page's
**main world**, isolated from the preload's world. It cannot call preload
functions. Injected scripts (e.g. the live quality setter in `webserver.js`) must
be **self-contained**. The DOM is shared, so DOM manipulation works fine.

### Wayland/labwc, not X11

The Pis run labwc. `unclutter` and `xdotool` are X11 tools and silently do
nothing. Cursor hiding is done with CSS (`cursor: none`) injected into the page —
that works on any compositor.

### Protect DOM selectors are fragile

The kiosk CSS and quality automation target Protect's React class-name prefixes
(`LiveviewControls__LiveControlsContainer`, `QualityControls__Root`,
`PlayerTopLeftControls__`) and the quality radios' `data-id`
(`2`=Low, `1`=Automatic, `0`=High). `data-id` is the most stable hook — prefer it.
Expect these to need updating after major Protect releases.

Protect's quality menu radios are **only in the DOM while the menu is open**, and
they are React-controlled: setting `.checked` directly does nothing. You must
click the label so React's handler fires and the change reaches the backend.

### Hardware video decode does not work (confirmed, do not re-litigate)

Pi 4 has an H.264 hardware decoder (`/dev/video10`, H264 + MJPEG only, no HEVC)
and the cameras are H.264 — but Electron's bundled Chromium does not wire up the
V4L2 M2M decode path. `app.getGPUFeatureStatus()` reports
`video_decode: disabled_software` while compositing and rasterization are
enabled. The flags in `app.js` are accepted but the runtime capability check
falls back to software.

Reaching hardware decode would require a custom Electron build or switching to
bare system Chromium (losing this entire management layer). **The practical
levers are stream quality (Low), fewer tiles per grid view, and adequate
cooling** — not more GPU flags.

### Self-update cannot change infrastructure

The in-app zip self-update swaps `/opt` app files only. It does **not** re-run
`setup.sh`, so changes to sudoers, the launcher, systemd units, or autostart are
**not** applied by self-update. Releases touching those must be deployed by
re-running `setup.sh`. State this clearly in release notes.

## Conventions

- CommonJS (`require`), `'use strict'` at the top of every module.
- Prettier enforced via husky + lint-staged on commit; run `npm run format`.
- JSDoc block comments on exported functions; explain **why**, not just what.
- New main-process features go in their own module under `src/main/` rather than
  growing `webserver.js` further.
- No new runtime dependencies without good reason — the web server deliberately
  uses only Node built-ins, since it handles NVR credentials.

## Security notes

The web interface reads and writes NVR credentials and controls what the screens
display. It is plain HTTP with no TLS. Keep it on a trusted management VLAN and
never expose the port to the internet. Stored profile passwords are never sent to
the browser (write-only fields; `hasPassword` boolean instead). Web login
passwords are salted scrypt hashes. The sudoers rule installed by `setup.sh` is
deliberately narrow (`apt-get update/upgrade`, `/sbin/reboot`, and one dedicated
swap-helper script) and is validated with `visudo -c`.
