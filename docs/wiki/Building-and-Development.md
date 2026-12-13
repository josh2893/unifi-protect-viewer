# Building and development

The application uses Electron, CommonJS main-process modules, a Protect preload script and a small built-in HTTP management server. The web UI's HTML, CSS and client JavaScript are embedded in `src/main/webserver.js`.

## Local development

Use Node.js 22 or newer.

~~~bash
npm install
npm start
~~~

For development with the management interface enabled:

~~~bash
UPV_WEB_ENABLED=true UPV_WEB_HOST=127.0.0.1 npm start
~~~

The example above uses a POSIX shell. In PowerShell, set each variable with `$env:UPV_WEB_ENABLED = 'true'` and `$env:UPV_WEB_HOST = '127.0.0.1'` before running `npm start`.

Restart the app after source changes. Do not assume automatic hot reloading.

## Build targets

~~~bash
npm run build:linux:arm64
~~~

| Platform | Script |
| --- | --- |
| Linux ARM64 / Pi | `build:linux:arm64` |
| Linux x64 | `build:linux:x64` |
| Windows x64 | `build:win:x64` |
| Windows ia32 | `build:win:ia32` |
| macOS Intel | `build:mac:x64` |
| macOS Apple silicon | `build:mac:arm64` |

Run any target as `npm run <script>`. Each also has a `:portable` variant. These are packaging targets; they do not establish that every platform-specific maintenance function is supported.

`npm run build` builds for the current host. The script uses Electron Packager and writes to `builds/` by default.

| Build variable | Meaning |
| --- | --- |
| `UPV_PLATFORM` | `win32`, `darwin` or `linux` |
| `UPV_ARCH` | Target architecture |
| `UPV_OUT_DIR` | Output directory, default `builds` |
| `UPV_PORTABLE` | `true` for a portable store |
| `UPV_ENCRYPTION_KEY` | Stable key for compatible portable stores |

## Portable builds

Portable mode stores data beneath the packaged resources directory in `store/storage.db`. The build script embeds portable mode and its encryption key in `src/build-config.json` during packaging and removes the temporary file afterward.

If no key is supplied, the build generates a random key. A later build with a different key cannot read the old portable store. For portable upgrades, securely preserve the same key between builds. The application must be able to write its store directory.

This encryption does not replace device access controls: the key is distributed with the application.

## Version numbers

| Value | Purpose |
| --- | --- |
| `WEBCONFIG_VERSION` | Fork's web interface version, currently **2.2.1**; shown in the web header and Settings |
| `package.json` version | Inherited Electron package version, currently **1.1.3**; used in packaged metadata and build folder names |

Use the displayed web interface version when reporting this fork's behaviour. Documentation-only changes do not increment either value.

## Source map

| Path | Role |
| --- | --- |
| `src/main.js` | Application lifecycle and startup |
| `src/main/window.js` | Viewer window and profile loading |
| `src/js/preload.js` | Protect automation and kiosk layout handling |
| `src/main/store.js` | Profiles, startup configuration and web settings |
| `src/main/webserver.js` | HTTP endpoints and embedded management UI |
| `src/main/sysmanage.js` | Device statistics, updates, pause/resume and maintenance helpers |
| `src/main/tiles.js` | Remote tile controls and stream diagnostics |
| `src/main/webhook.js` | Restart/reboot authorization logic |
| `setup.sh` | Pi build, install, launcher and system integration |
| `scripts/build.js` | Desktop packaging |
| `test/` | Existing regression tests |

## Validation

~~~bash
npm test
~~~

Use `npm run test:coverage` for the supported coverage run. Test relevant UI behaviour against the intended Protect version when changing DOM automation; passing unit tests cannot establish compatibility with an unseen Protect layout.

## Documentation maintenance

The repository keeps reviewable wiki sources in [docs/wiki](Home.md). The GitHub Wiki must be enabled in repository settings before these pages can be published. Publish the Markdown files using their filenames as page titles. When publishing, remove the `.md` suffix from internal page links so they use GitHub Wiki routes. `Home.md` is the landing page; `_Sidebar.md` and `_Footer.md` provide navigation.

Web interface screenshots are stored under `screenshots/web/`. They were captured from the shipping HTML using a local, read-only demo with sample API responses. The demo contains no live Protect connection or device commands.

When refreshing images, capture the actual interface, check that all controls render correctly, and identify sample readings in the caption. The older desktop screenshots are inherited from the original project.

The guide sources use repository-relative image paths. When publishing to the GitHub Wiki, replace `../../screenshots/` with `https://raw.githubusercontent.com/josh2893/unifi-protect-viewer/master/screenshots/` so the images load from the main repository.

## Attribution and development history

This fork is maintained by Josh Swift and is based on Sebastian Loer / digital195's Electron viewer. Keep both notices in the [MIT licence](https://github.com/josh2893/unifi-protect-viewer/blob/master/LICENSE).

The project has used AI-assisted development and documentation, including Claude and OpenAI tooling. Changes still require source review and appropriate validation.
