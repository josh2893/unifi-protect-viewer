# <img src="src/img/128.png" width="40" height="40" valign="middle"> Unifi Protect Viewer

A clean Electron app that auto-logs into your Unifi Protect instance and presents the camera liveview in a distraction-free fullscreen layout — no headers, no navigation, no clutter.

> Tested with Unifi Protect **v2.x – v6.x** running on UDM-Pro / UDM-SE / CloudKey Gen2+.

![Preview](screenshots/preview.png)

---
# UniFi Protect Viewer + Remote Web Config — Raspberry Pi install

This is the full `unifi-protect-viewer` source with a **remote web
configuration interface** added, plus a one-shot `setup.sh` that builds,
installs, and auto-starts everything on Raspberry Pi OS (Desktop / X11).

## TL;DR

Copy this whole folder to your Pi, then:

```bash
cd unifi-protect-viewer
chmod +x setup.sh
./setup.sh
```

Run it as your **normal desktop user** (the one that auto-logs in), **not**
with sudo. It calls sudo itself only where needed.

When it finishes it prints the web URL. From your desktop browser:

```
http://<pi-ip>:8088/
```

Log in with **admin / admin** — you'll be forced to set a new password before
anything else is reachable.

Find the Pi's IP with `hostname -I`.

## What setup.sh does

1. Installs Node.js 20 (only if a suitable version isn't already present).
2. Installs build tools and the runtime libraries Electron needs on Pi OS.
3. Runs `npm install` and `npm run build:linux:arm64` from this folder.
4. Installs the built app to `/opt/unifi-protect-viewer`.
5. Writes `/etc/unifi-protect-viewer.env` enabling the web interface on
   `0.0.0.0:8088` with default creds admin/admin (forced change on first login).
6. Creates a desktop **autostart** entry so the app launches fullscreen on login
   and relaunches itself if it exits. Also disables screen blanking.

## The web interface

Once logged in (and past the forced password change) you can:

- **Profiles** — add/edit/delete NVR profiles (name, liveview URL, username,
  password). Passwords are write-only: leave the field blank to keep the
  existing one. The active profile is badged.
- **Startup** — choose the startup profile, fullscreen, and display index.
  These apply on the next launch (use *Restart app* to apply now).
- **Now showing** — live-switch what the screen displays immediately, no
  restart. Or restart the app.
- **Security** — change the web password any time.

It reads/writes the **same config store** the on-device F10 editor uses, so the
two never diverge.

## Auth & security model

- Session-based login (cookie), seeded to **admin/admin** with a forced change
  on first login. Password stored as a salted scrypt hash, never plaintext.
- Until the password is changed, every data endpoint returns HTTP 423 and the
  UI shows only the change-password screen.
- Stored NVR passwords are **never sent to the browser**.

**This is plain HTTP with no TLS, and it holds your NVR credentials.** Keep it
on a trusted management VLAN. Do **not** port-forward 8088 to the internet. If
you need remote access across an untrusted network, use an SSH tunnel:

```bash
ssh -L 8088:localhost:8088 pi@<pi-ip>
# then browse to http://localhost:8088/
```

(For that, set `UPV_WEB_HOST=127.0.0.1` in the env file instead of 0.0.0.0.)

## Changing settings later

Edit `/etc/unifi-protect-viewer.env`, then restart the app (log out/in, reboot,
or click *Restart app* in the web UI).

| Variable               | Default   | Meaning                                  |
|------------------------|-----------|------------------------------------------|
| `UPV_WEB_ENABLED`      | `true`    | Start the web server                     |
| `UPV_WEB_HOST`         | `0.0.0.0` | Bind address (use 127.0.0.1 for tunnel)  |
| `UPV_WEB_PORT`         | `8088`    | Listen port                              |
| `UPV_WEB_DEFAULT_USER` | `admin`   | Seed username (first run only)           |
| `UPV_WEB_DEFAULT_PASS` | `admin`   | Seed password (first run only)           |

The seed user/pass only matter on first run — after the forced change, the
stored credentials win and changing these env vars has no effect unless you
reset the store.

## Reset the web password

If you forget the web password, clear the app's stored config (this also wipes
profiles) by deleting the store, or use the app's own *Reset & Restart* tray
item on the Pi. The default admin/admin (forced-change) seed is then recreated.

## Starting now without a reboot

```bash
/opt/unifi-protect-viewer/upv-launch.sh &
```

## Logs

The app logs through its normal logger; web activity is prefixed `[web]`.
Watch the app's log file (path shown in the on-device config/log menu), e.g.
filter for `[web]` to see the server start line and config actions.

## What changed vs upstream

Three files, no new npm dependencies (web server uses Node built-ins only):

- `src/main/webserver.js` — **new**: the HTTP server + embedded UI + auth.
- `src/main/app.js` — starts the web server after the window is created.
- `src/main/store.js` — adds `getWebAuth`/`setWebAuth` for the web credentials.

Plus `setup.sh` (build/install/autostart) and this README.

## Notes / limitations

- Build runs on the Pi, so it produces the correct arm64 binary. On a Pi 3 the
  `npm install` + build is slow but works; Pi 4/5 are comfortable.
- Sessions are in-memory: an app restart logs everyone out (expected).
- The launcher relaunches the app if it exits, which is what makes the web UI's
  *Restart app* button behave like a true restart in a kiosk session.
- Autostart uses the desktop session's `~/.config/autostart` (correct for X11
  desktop autologin) rather than systemd, because the app needs your logged-in
  display.

---

## v2.0.0 — System management features

This version adds a tabbed web interface with substantial new capability. A
version number is shown in the header (read from the `WEBCONFIG_VERSION` file).

### Tabs

- **Profiles** — as before, plus per-profile stream quality (Low/Auto/High)
  applied on load, live "Switch now", and "Apply quality now".
- **System Stats** — live bars for CPU, memory, storage and temperature, plus
  load average, GPU (V3D) clock and throttling state, uptime and hostname.
  Updates every 2 seconds while the tab is open. (Raspberry Pi GPUs don't expose
  a simple "percent busy", so GPU is shown as clock + throttling, not a %.)
- **Control** — Stop the app for maintenance (hides the camera window and stops
  decoding; the web interface stays up so you can Start it again), Start, and
  Restart. Also: temporarily show the mouse cursor and bottom bar, then hide
  them again.
- **Logs** — view the app log or system journal, choose line count, auto-refresh.
- **Maintenance** — run OS updates (apt) with live streamed output; set a
  maintenance window; set a scheduled daily app restart (with automatic
  collision-avoidance against the maintenance window); and update the web
  interface itself by uploading a new project zip (staged build with rollback).
- **Settings** — toggle GPU hardware-acceleration flags on/off (to compare
  GPU vs CPU rendering), change the web password, and view the version.

### Stop/Start design note

"Stop app" does NOT kill the process (that would also kill the web server you're
using). It hides the camera window and stops decoding, then "Start" reloads and
shows it. A pause flag also stops the desktop launcher from spawning a second
instance.

### GPU toggle

The toggle writes `~/.config/unifi-protect-viewer/gpu-enabled` (`1`/`0`), which
`app.js` reads at startup; it survives reboots. Takes effect after an app
restart (the Settings save offers to restart).

### Privileged actions (OS updates / self-update)

`setup.sh` installs a narrow sudoers rule allowing the run user to run only:
`apt-get update*`, `apt-get upgrade*`, and a dedicated `upv-swap-install.sh`
helper (used by the staged self-update to back up / install / rollback). It is
validated with `visudo -c` and removed automatically if invalid. No blanket
sudo is granted.

### Maintenance window timer

A systemd timer (`upv-maintenance.timer`, default 03:00) runs OS updates via
`upv-maintenance.sh`. The web UI stores the desired time; to change WHEN the
timer fires, edit `OnCalendar` in `/etc/systemd/system/upv-maintenance.timer`
and run `sudo systemctl daemon-reload`.

### Self-update from zip

Upload a new project zip in the Maintenance tab. It extracts to a staging area,
runs `npm install` + the arm64 build there, and only swaps it into the live
install if the build succeeds — backing up the current version first for
rollback. The build takes several minutes. Restart the app afterwards to run the
new version. Because this rebuilds on the device, deploy a new version to ONE Pi
and verify before rolling out widely.

### "Remember me"

The login screen has a "Remember me on this device" checkbox. It stores a
long-lived (30-day), hashed token so you don't have to retype the password each
visit. Logging out revokes it. Not offered while still on the default password.

---
## Features

- 🔐 **Auto-login** — credentials are stored securely and used on every start
- 🖥️ **Fullscreen liveview** — all Unifi UI chrome is hidden automatically
- 📋 **Multiple profiles** — save any number of NVRs or dashboards and switch between them instantly
- ⚙️ **In-app configuration** — edit settings at any time without restarting (`F10` or tray menu)
- 🔗 **URL-only mode** — quickly switch liveviews without re-entering credentials
- 🔑 **Smart credential handling** — password is only overwritten when explicitly changed
- ⏳ **Loading overlay** — animated screen while cameras initialise, with 20 s auto-fallback
- 🔄 **Session auto-renewal** — re-logs in before the session token expires
- 🪟 **System tray** — minimize to tray, show/hide, switch profiles, open settings, quit
- 🔒 **Self-signed certificates** — accepted automatically
- 💾 **Portable mode** — config stored next to the executable (USB-stick friendly)
- 📐 **Persistent window geometry** — size and position remembered between sessions
- 🚀 **Startup arguments** — set monitor, fullscreen and profile via command-line for kiosk/shortcut setups

---

## Screenshots

### Liveview
![Liveview](screenshots/liveview.png)

### Profile selection
![Profile selection](screenshots/profile-selection.png)

### Configuration – Connection / Profiles
![Configuration – Connection / Profiles](screenshots/configuration-connection.png)

### Configuration – Startup
![Configuration – Startup](screenshots/configuration-startup.png)

### Loading overlay
![Loading overlay](screenshots/loading.png)

### Error page
![Error page](screenshots/wrong_configuration.png)

---

## Profiles

Unifi Protect Viewer supports saving **multiple profiles**. Each profile stores an independent set of:

| Field            | Description                                                                     |
|------------------|---------------------------------------------------------------------------------|
| **Profile name** | A label shown in the sidebar and tray menu (e.g. "Front Entrance", "Warehouse") |
| **Liveview URL** | Full URL to your liveview (copy from the browser address bar)                   |
| **Username**     | Unifi Protect / UnifiOS login                                                   |
| **Password**     | Your password                                                                   |

Profiles can point to **different NVRs**, **different dashboards on the same NVR**, or anything else — there are no restrictions.

### Profile selection on startup

When **more than one profile** is saved and no startup profile has been set, the **profile selection screen** is shown on launch. Click any profile to start it immediately.

Check **"Always start with this profile"** to skip the selection screen in the future and go straight to that profile's liveview. You can clear this preference at any time in the configuration editor.


### Managing profiles

Open the configuration editor (`F10` or tray → **Edit Configuration**).

- **Add** a new profile with the **+** button in the sidebar
- **Switch** between profiles by clicking them in the sidebar
- **Delete** the active profile with the **Delete** button (at least one profile must remain)
- **Set a startup profile** by enabling the **"Always start with this profile"** checkbox (only shown when more than one profile exists)

![Configuration – profile editor with sidebar](screenshots/configuration-connection.png)

---

## Configuration

Start the application — the setup screen appears automatically on first launch.

| Field            | Description                                                   |
|------------------|---------------------------------------------------------------|
| **Profile name** | Optional display label for this profile                       |
| **Liveview URL** | Full URL to your liveview (copy from the browser address bar) |
| **Username**     | Unifi Protect / UnifiOS login                                 |
| **Password**     | Your password                                                 |

### Edit Modes

| Mode          | What changes                                               |
|---------------|------------------------------------------------------------|
| **URL only**  | Updates only the liveview URL – credentials stay unchanged |
| **Full edit** | Allows updating username and/or password                   |

The password field shows `unchanged` until you actually type something. The badge turns orange when a field has been modified.

### Example URLs

```
# Protect 3.x / 4.x / 5.x
https://192.168.1.1/protect/dashboard/635e65bd000c1c0387005a5f

# Protect 2.x
https://192.168.1.1/protect/liveview/635e65bd000c1c0387005a5f
```

---

## Keyboard Shortcuts

| Key | Action |
|---|---|
| `F9` | Restart the application |
| `F10` | Open profile selection (2+ profiles) or configuration editor (1 profile) |
| `F11` | Toggle fullscreen |

### F10 behaviour in detail

| Context                                        | Result                             |
|------------------------------------------------|------------------------------------|
| Liveview, 1 profile saved                      | Opens the configuration editor     |
| Liveview, 2+ profiles saved                    | Opens the profile selection screen |
| Configuration / profile selection / error page | Opens the configuration editor     |

---

## Command-line Arguments

Startup arguments let you control **monitor**, **fullscreen mode** and the **profile** to load — directly from a shortcut, script or task scheduler. They are **runtime-only overrides** and do not modify saved settings.

### Available arguments

| Argument              | Description                                                                 |
|-----------------------|-----------------------------------------------------------------------------|
| `--monitor <n>`       | Launch on monitor **n** (1 = primary, 2 = second monitor, …)               |
| `--fullscreen`        | Start in fullscreen mode                                                    |
| `--profile <name>`    | Load the named profile on startup (case-insensitive, exact name match)      |

**Behaviour:**
- CLI arguments take **priority over saved startup settings** (they do not overwrite them).
- If `--profile` is given but no profile with that name exists, the app falls back to the stored startup profile or the profile-selection screen as usual.
- If `--monitor` exceeds the number of connected displays, it is clamped to the last available display.
- `--fullscreen` and `--monitor` can be used independently — you can move to a different monitor without enabling fullscreen.

### Examples

**Windows – portable executable (PowerShell / Command Prompt):**

```powershell
# Start fullscreen on the second monitor with the "Warehouse" profile
.\unifi-protect-viewer.exe --monitor 2 --fullscreen --profile "Warehouse"

# Start on monitor 2 without fullscreen
.\unifi-protect-viewer.exe --monitor 2 --profile "Front Door"

# Start fullscreen on the primary monitor
.\unifi-protect-viewer.exe --fullscreen

# Start a specific profile without any display override
.\unifi-protect-viewer.exe --profile "Office NVR"
```

**Development (`npm start`):**

```bash
# npm run start will not forward extra args directly, use node/electron instead:
npx electron . --monitor 2 --fullscreen --profile "Warehouse"
```

**Windows Shortcut:**  
Right-click your desktop shortcut → *Properties* → append the arguments to the **Target** field:

```
"C:\...\unifi-protect-viewer.exe" --monitor 2 --fullscreen --profile "Warehouse"
```

**Windows Task Scheduler:**  
Set the **Program/script** to the `.exe` path and put the arguments in the **Add arguments** field:

```
--monitor 2 --fullscreen --profile "Warehouse"
```

> 💡 **Tip:** Create one shortcut per camera location and pin them to your taskbar — each shortcut can target a different monitor, profile and fullscreen setting.

---

## Tray Menu

Right-click the system-tray icon for:

**Show / Hide** · **Edit Configuration** · **Switch Profile** *(list of all saved profiles with the active one checked)* · **Restart** · **Reset & Restart** · **Quit**

Clicking a profile in the **Switch Profile** submenu loads it immediately without restarting.

![Tray menu with profile switcher](screenshots/tray-menu.png)

---

## Installation

Download a pre-built release from the Releases page, or build it yourself (see below).

---

## Building

### Prerequisites

```bash
npm install
```

### Local builds

```bash
# Current platform / arch (reads env vars or falls back to host)
npm run build

# Explicit targets
npm run build:win:x64
npm run build:win:ia32
npm run build:mac:x64
npm run build:mac:arm64
npm run build:linux:x64
npm run build:linux:arm64

# Portable variants (append :portable to any target above)
npm run build:win:x64:portable
npm run build:linux:arm64:portable
```

All output lands in `builds/` and is automatically renamed to include the version:
```
builds/unifi-protect-viewer-win32-x64-1.0.0/
builds/unifi-protect-viewer-win32-x64-1.0.0-portable/
builds/unifi-protect-viewer-linux-arm64-1.0.0-portable/
```

### Build environment variables

All build options are controlled via environment variables — no source files need to be changed.

| Variable | Default | Description |
|---|---|---|
| `UPV_PLATFORM` | host platform | `win32` · `darwin` · `linux` |
| `UPV_ARCH` | host arch | `x64` · `ia32` · `arm64` |
| `UPV_PORTABLE` | `false` | `true` → portable build |
| `UPV_OUT_DIR` | `builds` | output directory |
| `UPV_ENCRYPTION_KEY` | `****` | encryption key for portable config store |

**PowerShell example:**
```powershell
$env:UPV_PLATFORM="linux"; $env:UPV_ARCH="arm64"; $env:UPV_PORTABLE="true"
node scripts/build.js
```

---

## Portable Mode

When `UPV_PORTABLE=true`, the config is stored in a `store/` directory next to the executable instead of the OS user-data folder. All profiles are included. Ideal for USB sticks or kiosk setups.

> ⚠️ Set a strong `UPV_ENCRYPTION_KEY` before distributing portable builds.

Window size/position is **not** persisted in portable mode.

---

## Project Structure

```
src/
├── main.js                  # Electron entry point
├── main/
│   ├── app.js               # App bootstrap & lifecycle
│   ├── cli.js               # CLI startup argument parser (--monitor, --fullscreen, --profile)
│   ├── ipc.js               # IPC handler registration
│   ├── store.js             # Persistent config storage – profiles, startup pref, window bounds
│   ├── tray.js              # System-tray icon & context menu (incl. profile switcher)
│   └── window.js            # Main window factory & load-failure handler
├── html/
│   ├── config.html          # Configuration / profile editor
│   ├── profile-select.html  # Profile selection screen (shown on startup with 2+ profiles)
│   ├── index.html           # Error / connection-failure page
│   └── shared.css           # Shared design system (dark theme variables, components)
├── js/
│   ├── preload.js           # Electron preload – IPC bridge + all liveview automation
│   └── liveview/            # Reference copies (not loaded at runtime)
│       ├── utils.js         # Shared DOM utilities
│       ├── overlay.js       # Loading overlay
│       ├── login.js         # Auto-login handler
│       ├── v2.js            # Liveview handler – Protect 2.x
│       ├── v3.js            # Liveview handler – Protect 3.x
│       └── v4.js            # Liveview handler – Protect 4.x / 5.x / 6.x / 7.x
└── img/
    └── 128.png / 128.ico / 128.icns / 512.png

scripts/
└── build.js                 # Universal build script (env-var driven)
```

> **Note on `src/js/liveview/`:** The Electron preload sandbox (`contextIsolation=true`) does not
> allow loading local files via `require()`. All liveview logic is inlined directly into
> `preload.js`. The files in `liveview/` are readable reference copies — edit them there and sync
> changes into the matching section of `preload.js`.

### Data model

Each profile is stored as a JSON object in the encrypted config store:

```jsonc
{
  "profiles": [
    {
      "id": "uuid-v4",
      "name": "Living Room NVR",
      "url": "https://192.168.1.1/protect/dashboard/635e…",
      "username": "admin",
      "password": "<encrypted>"
    }
  ],
  "activeProfileId": "uuid-v4",   // currently loaded profile
  "startupProfileId": "uuid-v4"   // auto-selected on launch (null = show selector)
}
```

Existing single-profile installations are **migrated automatically** on first launch — no data is lost.

---

## Development

```bash
npm start
```

Hot-reload via `electron-reloader`. Open DevTools via right-click inside the window.  
All automation steps emit `[upv]`-prefixed log messages so you can follow every step in the console.

---

## License

[MIT](LICENSE) © 2026 Sebastian Loer — use it however you like, commercially or otherwise. Attribution appreciated.

---

## AI Disclosure

The refactoring, feature additions and documentation of this project were developed with the assistance of **Claude Sonnet 4.6** (Anthropic) via GitHub Copilot.

---

## History

Originally inspired by the [Unifi Protect Chrome App](https://github.com/digital195/unifi-protect-viewer/tree/caaec3523361f5494338b333426cc1af5a48707a) by remcotjeerdsma / digital195, which first had the idea of stripping the Unifi Protect UI chrome to show a clean camera liveview.
