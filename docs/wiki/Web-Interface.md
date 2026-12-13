# Web interface

Open `http://<pi-address>:8088` and sign in. The top navigation contains seven pages. The web password is separate from the credentials stored in a Protect profile.

This guide describes **web interface version 2.2.1**. Screenshots show the actual interface running against a local, read-only demo. Profiles, addresses, camera names, logs and system readings are sample data. Open an image to see it at full size.

## Profiles

![Profiles, startup and live switching with demo profiles](../../screenshots/web/profiles.jpg)

**Add or edit a view**

1. Select **+ Add profile**.
2. Enter a descriptive name, the Protect username, the complete live-view URL and the Protect password.
3. Choose **Low**, **Automatic** or **High** stream quality.
4. Select **Save profiles**.

Leave an existing profile's password field blank to keep its stored password. Passwords are not sent back to the browser. Deleting a card takes effect when you save the profile list.

**Choose startup behaviour**

Select the startup profile, display index and **Start in fullscreen**, then press **Save startup settings**. Display index `0` is the primary display. Choosing **Show profile selector** leaves profile selection interactive at launch.

**Change the screen immediately**

Under **Now showing**, select a saved profile and press **Switch now**. Use **Apply quality now** to change live stream quality and save it to the active profile. Saving profile fields and startup settings is separate from switching the current live view.

See [Profiles and startup](Profiles-and-Startup.md) for CLI overrides and monitor numbering.

## System Stats

![Sample device health and Chromium hardware acceleration status](../../screenshots/web/system-stats.jpg)

Open this page to sample CPU, memory, root storage usage, temperature, load average, core count, uptime and hostname. Readings refresh approximately every two seconds while the page is open. Raspberry Pi GPU information shows V3D clock and throttling state.

The hardware acceleration section separates three questions:

- Is the viewer's acceleration setting enabled?
- Were the relevant Chromium launch switches applied?
- What does Chromium report for compositing, video decode and rasterization?

Enabled flags do not guarantee hardware video decoding. Driver, codec and platform support still determine the actual result. An unavailable reading is shown as `n/a`.

## Tiles

![Sample tile controls, idle stream pausing and stream cost](../../screenshots/web/tiles.jpg)

1. Keep a Protect live view loaded on the display.
2. Open **Tiles** and select **Refresh** if needed.
3. Use **Mode 1**, **Mode 2**, and other available buttons to select the camera's exposed modes.
4. Use **Toggle fit** to switch the picture's fit behaviour within that tile. This control is shown only when a supported fit button is detected.

Available modes depend on the camera and Protect page. Mode labels are numbered because they follow the controls exposed by Protect.

**Pause streams that render nothing** is enabled by default. It pauses video elements with no rendered pixels and resumes them when they become visible. Its counters describe the current watcher, not a saved history.

Select **Measure for 5 seconds** to sample decoding work per stream in megapixels per second. Check for hidden streams that continue decoding.

If camera controls stop working after a Protect update, select **Inspect page** and include the relevant output in an issue after checking it for private device details.

## Control

![Application, webhook, system and kiosk controls](../../screenshots/web/control.jpg)

| Control | Effect |
| --- | --- |
| **Stop app (maintenance)** | Replaces the live view with a black page and stops camera decoding. The process and web interface remain available. |
| **Start app** | Resumes the viewer after a maintenance stop. |
| **Restart app now** | Restarts the viewer application. The browser may need to reconnect or sign in. |
| **Reboot Pi** | Reboots the whole device. Recovery depends on the installed launcher and desktop autologin. |
| **Show cursor & bottom bar** | Temporarily reveals controls on the camera display. |
| **Hide cursor & bottom bar** | Reapplies kiosk control hiding. |

The stopped state persists until you start the viewer again. Start and Stop are enabled according to the current state.

Under **Restart Webhook**, generate or save a token to enable restart and reboot automation. **Copy HA config** copies the generated Home Assistant example. An empty token disables webhooks unless an environment token is configured. See [Automations and webhooks](Automations-and-Webhooks.md).

## Logs

![Application logs containing sample diagnostic entries](../../screenshots/web/logs.jpg)

Choose **App log** or **System (journalctl)**, select a line count and press **Refresh**. Enable **Auto** for repeated refreshes while this page is open.

Application logs help diagnose profile loading, Protect version detection, grid preparation and scheduled operations. System log access depends on the permissions of the account running the viewer.

Before sharing logs, remove private addresses, usernames and any other sensitive information.

## Maintenance

![OS updates, schedules and project ZIP update controls](../../screenshots/web/maintenance.jpg)

- **Run OS update now** runs the installed device update routine and streams its output.
- **Maintenance Window** sets the daily time and whether automated OS updates should run.
- **Scheduled App Restart** enables a daily application restart.
- **Save schedules** persists both sets of schedule controls.
- **Update Web Interface (from zip)** accepts a complete project ZIP, builds it in staging and swaps the app installation only after a successful build.

After a successful ZIP update, use the offered **Restart app now** button to run the newly installed version. Read [Maintenance and updates](Maintenance-and-Updates.md) before updating system-side files or using a backup.

Times use the device's local timezone. A daily app restart is skipped when it is within 30 minutes of the enabled maintenance window.

## Settings

![Performance, web password and version settings](../../screenshots/web/settings.jpg)

**Enable GPU hardware acceleration flags** controls Chromium launch options. Select **Save & restart app** to apply the change. Compare the resulting readings on **System Stats**.

**Change web password** opens the password form. Enter the current password and the new password twice.

**About** shows the running web interface version. This is the version to include in a support request. It is separate from the inherited Electron package version.
