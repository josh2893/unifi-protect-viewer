# Troubleshooting

Start with the running **web interface version** in **Settings → About**, the Protect version, device model, OS and the exact symptom. Web interface 2.2.1 is separate from the inherited Electron package version.

## The web page will not open

- Confirm the viewer process is running in the desktop user's graphical session.
- Check the Pi's address and port, normally `8088`.
- Check `/etc/unifi-protect-viewer.env` for the enabled flag and listening address.
- Check network filtering between your management device and the Pi.
- Inspect the application log for the listening message or a port conflict.

The management server runs inside the app process. It remains available during **Stop app (maintenance)**, but it cannot respond if that process has exited or the Pi is rebooting.

## Sign-in or password change

The web login is independent of your Protect credentials. First initialization requires changing the seeded password before the main pages can be used. Changing the environment's initial password after setup does not overwrite an existing auth record.

After an app restart, sign in again unless a valid remember-me token restores the session. If a newly installed page behaves unexpectedly, reload it and check the version.

## Loading overlay, blank screen or wrong view

1. Verify the same complete live-view URL and account work in a normal browser.
2. Check that the profile points to the intended saved view.
3. Look for the **App paused** badge. Use **Control → Start app** to leave maintenance mode.
4. Check **Profiles → Now showing** and use **Switch now**.
5. Read the App log for authentication, version detection and grid setup errors.

The loading overlay has a fallback timeout so a failed readiness check cannot cover the page indefinitely. Its disappearance alone does not prove that the camera grid loaded correctly.

## Sidebar visible after a Protect update

Version 2.2.1 includes fixes for the Protect 7.4 layout. Confirm the **running** version after updating and restarting the app.

If the problem persists, record the Protect version, URL shape, relevant App log and a screenshot with private details removed. UI class names and layout structure can change between Protect releases.

## Toggle fit opens a single camera

In version 2.2.1 the viewer targets Protect's picture-fit control by its Expand/Contract icon and only offers the remote button when it detects that control.

If an older build opens a camera, update and restart. If it still occurs in 2.2.1, use **Tiles → Inspect page**, identify the affected camera type and Protect version, and attach sanitized output to an issue. A camera's fullscreen action and its picture-fit action are separate controls.

## High CPU, dropped frames or stuttering

1. Set the active profile to **Low** and select **Apply quality now**.
2. Inspect CPU, temperature and throttling under **System Stats**.
3. Compare acceleration flags with Chromium's reported feature status.
4. Open **Tiles**, leave idle stream pausing enabled, and run **Measure for 5 seconds**.
5. Reduce the number or resolution of streams and compare again.

GPU flags can be enabled while video decoding still falls back to software. The clock reading is not a GPU utilization percentage. Check power and cooling when throttling or undervoltage is reported.

## Startup, duplicate instances or display blanking

Confirm desktop automatic login and the generated autostart entry. Check for duplicate launchers if you have also added a cron job, service or manual autostart entry.

If the launcher was installed before its restart handling changed, refresh it using that version's `./setup.sh --system-only`. Preserve custom environment values first.

The installer includes an X11 blanking helper. Wayland sessions may need their compositor's idle settings adjusted separately.

## Schedules or ZIP updates fail

Use [Maintenance and updates](Maintenance-and-Updates.md) to check the systemd timer, installed helpers and streamed build output. An app-only update does not refresh installer-generated system files.

## Useful information for an issue

Include the viewer web version, Protect version, OS/session type, camera model where relevant, steps to reproduce and the smallest useful App log excerpt. Remove credentials, tokens, private addresses and camera identifiers before posting.

[Return to the project](https://github.com/josh2893/unifi-protect-viewer).
