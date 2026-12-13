# UniFi Protect Viewer

UniFi Protect Viewer turns a desktop device into a dedicated Protect camera display. This fork, maintained by [Josh Swift](https://github.com/josh2893), extends [Sebastian Loer's original application](https://github.com/digital195/unifi-protect-viewer) with Raspberry Pi installation, remote web management, diagnostics and maintenance.

These guides describe the **2.2.1 web interface**. Check **Settings → About** on your device for its running version.

## Start here

1. [Install the viewer](Installation.md) on a Raspberry Pi with a 64-bit desktop OS.
2. [Add a Protect profile](Profiles-and-Startup.md) and choose the startup view.
3. Read the [web interface guide](Web-Interface.md) to manage the display remotely.

## Guides

| Guide | What it covers |
| --- | --- |
| [Installation](Installation.md) | Prerequisites, installer, first login and autostart |
| [Web interface](Web-Interface.md) | Screenshots and operating instructions for all seven pages |
| [Profiles and startup](Profiles-and-Startup.md) | Profile fields, saved views, keyboard, tray and CLI |
| [Maintenance and updates](Maintenance-and-Updates.md) | Stop/start, schedules, OS updates, application updates and recovery |
| [Automations and webhooks](Automations-and-Webhooks.md) | Home Assistant examples and token-authenticated restart/reboot |
| [Configuration reference](Configuration-Reference.md) | Environment variables, storage, credentials and network access |
| [Troubleshooting](Troubleshooting.md) | Loading, layout changes, performance and diagnostics |
| [Building and development](Building-and-Development.md) | Source layout, build targets, portable mode and versioning |

## About the screenshots

The screenshots show the actual 2.2.1 web interface against a local, read-only documentation demo. Profiles, addresses, camera names, logs and system readings are sample data. They illustrate the controls and are not a performance benchmark.

## Credits and licence

Maintained by **Josh Swift / josh2893**, based on **Sebastian Loer / digital195's** Electron viewer. Both copyright notices are retained in the repository's [MIT licence](https://github.com/josh2893/unifi-protect-viewer/blob/master/LICENSE).

This is an independent community project and is not affiliated with Ubiquiti.
