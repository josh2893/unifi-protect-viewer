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
