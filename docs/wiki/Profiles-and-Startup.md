# Profiles and startup

A profile stores the Protect live-view URL, username, password and preferred stream quality. Multiple profiles can point to different views on the same recorder or to different Protect systems.

## Get the live-view URL

1. Open Protect in a normal browser.
2. Select the saved multi-camera view you want the viewer to display.
3. Copy the complete address, including its view identifier.
4. Paste it into the profile's **Liveview URL**.

A typical address has this shape:

~~~text
https://192.0.2.10/protect/dashboard/<view-id>
~~~

Use the actual address from your Protect installation. A general dashboard address may open a different view from the one you intended. The sample address above is reserved documentation data.

## Profile fields

| Field | Meaning |
| --- | --- |
| Profile name | A useful label, also used by the CLI profile override |
| Username | Protect account used for automatic sign-in |
| Liveview URL | Complete URL of the desired saved view |
| Password | Protect password; leave blank when editing to retain the existing value |
| Stream quality | Low, Automatic or High; Low is the default |

The web editor receives a password-present indicator, not the stored Protect password. A profile save requires at least one profile.

Saving profiles changes the configuration. To display one immediately, choose it under **Now showing** and press **Switch now**.

## Startup settings

Choose a startup profile, enable fullscreen if required, and choose the display index. The web interface uses **zero-based** display indexes: `0` is the primary display, `1` is the next.

**Show profile selector** opens the profile chooser at startup, unless a CLI profile override selects a profile.

The Pi installer launches the app with `--fullscreen`. That runtime argument takes precedence over the saved fullscreen setting.

## On-device keyboard and tray

| Key | Action |
| --- | --- |
| F9 | Restart the viewer |
| F10 | Open profile/configuration controls |
| F11 | Toggle the Electron window's fullscreen mode |

The tray menu provides profile switching, configuration and app controls where the desktop supports a system tray. F11 controls the application window; a camera's **Toggle fit** changes the image inside its tile.

A loading overlay covers startup automation, and the viewer schedules a reload before the Protect session expires. If configuration or authentication fails, check [Troubleshooting](Troubleshooting.md).

## Command-line overrides

~~~text
unifi-protect-viewer --monitor 2 --fullscreen --profile "Entrances"
~~~

| Argument | Behaviour |
| --- | --- |
| `--monitor <n>` | One-based monitor number: `1` is primary, `2` is the second display |
| `--fullscreen` | Start the application window in fullscreen |
| `--profile "<name>"` | Select a saved profile by case-insensitive name |

CLI settings apply to that launch and do not rewrite the saved startup settings. If an override is absent, the saved value is used. In particular, the CLI monitor number is one greater than the corresponding web display index.

On Windows, add arguments after the quoted executable path in a shortcut's **Target**. In a desktop autostart entry, add them after the executable in **Exec**. Use a graphical user session for unattended startup.

## Portable configuration

Portable builds use a store under the packaged application's resources directory. They require a stable build encryption key to read the same store across builds. See [Building and development](Building-and-Development.md#portable-builds) before replacing a portable installation.
