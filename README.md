<p align="center">
  <img src="src/img/128.png" width="80" alt="UniFi Protect Viewer logo">
</p>

<h1 align="center">UniFi Protect Viewer</h1>

<p align="center">
  A dedicated camera display for UniFi Protect, with remote management from your browser.
</p>

<p align="center">
  <a href="https://github.com/josh2893/unifi-protect-viewer/blob/master/WEBCONFIG_VERSION"><img src="https://img.shields.io/badge/Web_interface-2.2.1-2f80ed?style=for-the-badge&labelColor=171a23" alt="Web interface version 2.2.1"></a>
  <a href="docs/wiki/Installation.md"><img src="https://img.shields.io/badge/Raspberry_Pi-Desktop-c51a4a?style=for-the-badge&logo=raspberrypi&logoColor=white&labelColor=171a23" alt="Raspberry Pi desktop"></a>
  <a href="docs/wiki/Home.md"><img src="https://img.shields.io/badge/Documentation-Guides-36b37e?style=for-the-badge&logo=github&labelColor=171a23" alt="Documentation guides"></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/josh2893/unifi-protect-viewer?style=for-the-badge&color=bd93f9&labelColor=171a23" alt="MIT licence"></a>
</p>

<p align="center">
  <a href="docs/wiki/Installation.md">Get started</a> ·
  <a href="#web-interface">Web interface</a> ·
  <a href="docs/wiki/Home.md">Documentation</a> ·
  <a href="https://github.com/josh2893/unifi-protect-viewer/issues">Report an issue</a> ·
  <a href="https://github.com/digital195/unifi-protect-viewer">Original project</a>
</p>

Turn a Raspberry Pi and monitor into an always-on UniFi Protect display. The viewer signs in, opens your saved live view, hides navigation and controls, and keeps the display focused on your cameras.

This fork is maintained by **Josh Swift ([josh2893](https://github.com/josh2893))**, building on **Sebastian Loer's ([digital195](https://github.com/digital195))** original Electron application. It adds a web interface for managing the display, monitoring performance and maintaining the device remotely.

![System Stats page showing sample device health and Chromium acceleration status](screenshots/web/system-stats.jpg)

*Web interface 2.2.1, running with demo data. The profiles, addresses, camera names, logs and system readings in these screenshots are samples.*

## What can it do?

| Feature | What you get |
| --- | --- |
| **Dedicated camera display** | Automatic sign-in, fullscreen startup, a loading overlay, hidden navigation and session renewal. |
| **Profiles and live switching** | Save multiple Protect views, choose the startup profile and display, and switch the screen remotely. |
| **Stream and tile controls** | Set Low, Automatic or High quality, change supported camera modes, and toggle picture fit without a mouse at the display. |
| **Performance visibility** | Check CPU, memory, storage, temperature, throttling and Chromium's reported hardware acceleration status. |
| **Lower idle decoding** | Pause video streams that render no pixels and resume them when they become visible. Measure stream decoding cost when troubleshooting. |
| **Remote operation** | Stop or start the live view, restart the application, reboot the Pi and temporarily reveal kiosk controls. |
| **Maintenance and diagnostics** | Read logs, schedule restarts and OS updates, and install a project ZIP through a staged build with a backup of the previous installation. |
| **Home Assistant automation** | Restart the viewer or reboot the Pi through token-authenticated webhooks. |

The Raspberry Pi installer provides the kiosk deployment workflow. The Electron application also has build targets for Windows, macOS and Linux. Device maintenance functions are intended for the installed Raspberry Pi environment.

**Protect compatibility:** version 2.2.1 includes layout and picture-fit fixes for Protect 7.4. The application also retains earlier Protect automation paths. Protect UI changes can affect automation; include your Protect and viewer versions when [reporting a problem](https://github.com/josh2893/unifi-protect-viewer/issues).

## Get started

1. Follow the [Raspberry Pi installation guide](docs/wiki/Installation.md) on a Pi running a 64-bit desktop OS.
2. Open `http://<pi-address>:8088` from a device on your management network.
3. Sign in with the initial `admin` / `admin` credentials and set a new web password when prompted.
4. Add your Protect live-view URL and credentials in **Profiles**, save it, choose the startup settings, then use **Switch now**.

Use an account that can view the required Protect cameras. The web management password is separate from your Protect account.

The management interface uses HTTP and can control the device. Keep it on a trusted management network. [Network and credential details](docs/wiki/Configuration-Reference.md#network-and-credentials) are in the technical guides.

## Web interface

Every page is available from the navigation bar at the top of the web interface.

| Page | Use it to… |
| --- | --- |
| [**Profiles**](docs/wiki/Web-Interface.md#profiles) | Add or edit saved views, choose fullscreen startup and monitor, switch the live display, and apply stream quality. |
| [**System Stats**](docs/wiki/Web-Interface.md#system-stats) | Check device health and distinguish enabled GPU flags from Chromium's actual acceleration status. |
| [**Tiles**](docs/wiki/Web-Interface.md#tiles) | Manage available camera modes and picture fit, pause invisible streams, measure decoding cost, and inspect page controls. |
| [**Control**](docs/wiki/Web-Interface.md#control) | Stop, start or restart the viewer, configure automation webhooks, reboot the Pi, and show or hide kiosk controls. |
| [**Logs**](docs/wiki/Web-Interface.md#logs) | Read application or system logs, select the line count, and enable automatic refresh. |
| [**Maintenance**](docs/wiki/Web-Interface.md#maintenance) | Run OS updates, save maintenance and restart schedules, or upload a project ZIP to update the installation. |
| [**Settings**](docs/wiki/Web-Interface.md#settings) | Change GPU launch flags, update the web password, and check the web interface version. |

| Profiles and startup | Tile and stream controls |
| :---: | :---: |
| [![Profiles page with sample saved views](screenshots/web/profiles.jpg)](docs/wiki/Web-Interface.md#profiles) | [![Tiles page with sample camera controls](screenshots/web/tiles.jpg)](docs/wiki/Web-Interface.md#tiles) |

See the [illustrated web interface guide](docs/wiki/Web-Interface.md) for instructions and screenshots of all seven pages. Select any screenshot to open the full image.

## Documentation

Setup commands, configuration options and maintenance procedures are organized in the **[technical guides](docs/wiki/Home.md)**.

| Guide | Covers |
| --- | --- |
| [Installation](docs/wiki/Installation.md) | Raspberry Pi setup, first login and autostart. |
| [Profiles and startup](docs/wiki/Profiles-and-Startup.md) | Live-view URLs, saved views, keyboard shortcuts, tray controls and CLI overrides. |
| [Maintenance and updates](docs/wiki/Maintenance-and-Updates.md) | Pausing, schedules, ZIP updates, system files and recovery. |
| [Automations and webhooks](docs/wiki/Automations-and-Webhooks.md) | Home Assistant examples, token configuration and response codes. |
| [Configuration reference](docs/wiki/Configuration-Reference.md) | Environment variables, files, network access and credential storage. |
| [Troubleshooting](docs/wiki/Troubleshooting.md) | Loading, sidebar, tile controls, performance and useful diagnostics. |
| [Building and development](docs/wiki/Building-and-Development.md) | Build targets, portable mode, version numbering and documentation maintenance. |

## Credits and licence

- **Josh Swift / [josh2893](https://github.com/josh2893)** — maintains this fork and its Raspberry Pi deployment, remote web management and maintenance features.
- **Sebastian Loer / [digital195](https://github.com/digital195)** — original developer of the [Electron application](https://github.com/digital195/unifi-protect-viewer), including the viewer, profiles and Protect automation foundation.
- Thanks to the contributors and users of both projects.

Released under the **[MIT licence](LICENSE)**. The original copyright notice is retained alongside Josh Swift's notice for his contributions.

This is an independent community project. It is not affiliated with or endorsed by Ubiquiti. UniFi and UniFi Protect are trademarks of their respective owner.
