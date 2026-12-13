# Installation

The supplied installer targets **Raspberry Pi OS with a 64-bit desktop environment** and builds the Linux ARM64 application. A graphical login session is required to display cameras. The web interface is part of the viewer process.

The Electron application has additional desktop build targets. See [Building and development](Building-and-Development.md) for those platforms. Pi reboot, OS update and installer management features depend on the Pi installation.

## Before you start

- Use a Pi and power supply suitable for the number and resolution of camera streams you intend to display. Begin with Low quality and check System Stats.
- Connect the display and configure desktop automatic login for the account that will run the viewer.
- Ensure the Pi can reach Protect and download Node.js, npm dependencies and OS packages.
- Have a Protect account that can open the required live view.
- Use a trusted management network for the HTTP web interface.

## Install from source

Open a terminal **as the normal desktop user**. Run the installer without prefixing it with sudo; it requests elevated access for the steps that need it.

~~~bash
git clone https://github.com/josh2893/unifi-protect-viewer.git
cd unifi-protect-viewer
chmod +x setup.sh
./setup.sh
~~~

For a project ZIP, extract the complete project first and run the same commands from the directory containing `setup.sh` and `package.json`.

The installer installs prerequisites and a suitable Node.js version, builds the ARM64 app, installs it under `/opt/unifi-protect-viewer`, creates the launcher and desktop autostart entries, and installs maintenance helpers and a systemd timer. Allow the build to finish before rebooting.

~~~bash
sudo reboot
~~~

The viewer starts after the desktop user logs in. For a display that should recover after power loss, desktop automatic login must be configured.

## First web login

1. Find the Pi's IP address.
2. Open `http://<pi-address>:8088` from your management device.
3. Sign in with the initial username `admin` and password `admin`, unless you supplied different installer defaults.
4. Set a new web password when prompted. The minimum length is eight characters.
5. Open **Profiles**, add the live-view URL and Protect credentials, then select **Save profiles**.
6. Choose the startup profile, display index and fullscreen setting, then select **Save startup settings**.
7. Select the profile under **Now showing** and press **Switch now**.

See [Profiles and startup](Profiles-and-Startup.md) for the correct URL and password handling.

## What gets installed

| Location | Purpose |
| --- | --- |
| `/opt/unifi-protect-viewer` | Packaged app, launcher and installed helpers |
| `/etc/unifi-protect-viewer.env` | Web interface environment settings |
| `~/.config/autostart/unifi-protect-viewer.desktop` | Start the launcher with the desktop session |
| `~/.config/autostart/upv-noblank.desktop` | X11 display blanking helper |
| `~/.config/unifi-protect-viewer/` | Normal Linux user configuration and app log |
| `/etc/systemd/system/upv-maintenance.*` | Maintenance service and timer |

The installer contains X11-specific display blanking configuration. On a Wayland desktop, also check the compositor's idle/blanking settings if the screen sleeps.

## Updating an existing installation

Use the web ZIP updater for app files. If the new version also changes the installer, run `./setup.sh --system-only` from that version's source directory to refresh system-side files without rebuilding the app.

The installer rewrites the environment file. Preserve any custom settings before rerunning it. See [Maintenance and updates](Maintenance-and-Updates.md) for the complete procedure.
