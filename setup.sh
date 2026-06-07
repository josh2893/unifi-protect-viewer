#!/usr/bin/env bash
#
# setup.sh - Build, install, and auto-start UniFi Protect Viewer (with the
#            remote web-config interface) on Raspberry Pi OS (Desktop, X11).
#
# Run this ON THE PI, as your normal desktop user (the one that auto-logs in).
# Do NOT run it with sudo - it will call sudo itself only where needed.
#
#   chmod +x setup.sh
#   ./setup.sh
#
# What it does:
#   1. Installs Node.js 20 (if a suitable version isn't already present).
#   2. Installs build prerequisites.
#   3. Runs `npm install` and builds the linux-arm64 app from this folder.
#   4. Installs the built app to /opt/unifi-protect-viewer.
#   5. Writes an environment file enabling the web interface (admin/admin,
#      forced password change on first web login), bound to 0.0.0.0:8088.
#   6. Creates an X11 desktop autostart entry so it launches on login,
#      fullscreen, and relaunches if it exits.
#
set -euo pipefail

# -- Configuration (override by exporting before running) ------------------------
WEB_PORT="${UPV_WEB_PORT:-8088}"
WEB_HOST="${UPV_WEB_HOST:-0.0.0.0}"
WEB_DEFAULT_USER="${UPV_WEB_DEFAULT_USER:-admin}"
WEB_DEFAULT_PASS="${UPV_WEB_DEFAULT_PASS:-admin}"
INSTALL_DIR="/opt/unifi-protect-viewer"
ENV_FILE="/etc/unifi-protect-viewer.env"
APP_ARCH="arm64"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUN_USER="$(id -un)"
RUN_UID="$(id -u)"

c_info()  { printf '\033[1;34m[setup]\033[0m %s\n' "$*"; }
c_ok()    { printf '\033[1;32m[ ok ]\033[0m %s\n' "$*"; }
c_warn()  { printf '\033[1;33m[warn]\033[0m %s\n' "$*"; }
c_err()   { printf '\033[1;31m[err ]\033[0m %s\n' "$*" >&2; }

if [[ "$RUN_UID" -eq 0 ]]; then
  c_err "Run this as your normal desktop user, not root/sudo."
  c_err "It will use sudo only for the steps that need it."
  exit 1
fi

# -- 1. Node.js ------------------------------------------------------------------
need_node=1
if command -v node >/dev/null 2>&1; then
  major="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  if [[ "$major" -ge 20 ]]; then
    need_node=0
    c_ok "Node.js $(node -v) already present."
  else
    c_warn "Node.js $(node -v) is too old (need >= 20)."
  fi
fi

if [[ "$need_node" -eq 1 ]]; then
  c_info "Installing Node.js 20 via NodeSource..."
  curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
  sudo apt-get install -y nodejs
  c_ok "Installed Node.js $(node -v)."
fi

# -- 2. Build prerequisites ------------------------------------------------------
c_info "Installing build prerequisites..."
sudo apt-get update -y
# build-essential + the libs Electron needs at runtime on Pi OS desktop.
sudo apt-get install -y build-essential git ca-certificates \
  libnss3 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 libgbm1 \
  libgtk-3-0 libasound2 libxshmfence1 libxcomposite1 libxdamage1 \
  libxrandr2 libxkbcommon0 xdotool >/dev/null
c_ok "Prerequisites installed."

# -- 3. npm install + build ------------------------------------------------------
cd "$SCRIPT_DIR"
c_info "Running npm install (this can take a while on a Pi)..."
npm install --no-audit --no-fund

c_info "Building linux-${APP_ARCH} app..."
npm run "build:linux:${APP_ARCH}"

BUILD_GLOB="builds/unifi-protect-viewer-linux-${APP_ARCH}-"*
# shellcheck disable=SC2086
BUILD_PATH="$(ls -d $BUILD_GLOB 2>/dev/null | head -n1 || true)"
if [[ -z "${BUILD_PATH:-}" || ! -d "$BUILD_PATH" ]]; then
  c_err "Build output not found under builds/. Check the npm build log above."
  exit 1
fi
c_ok "Built: $BUILD_PATH"

# Locate the executable inside the build (named after the app).
EXE_NAME="unifi-protect-viewer"
if [[ ! -x "$BUILD_PATH/$EXE_NAME" ]]; then
  # Fall back to the first executable file in the dir.
  EXE_NAME="$(find "$BUILD_PATH" -maxdepth 1 -type f -executable -printf '%f\n' | head -n1)"
fi
if [[ -z "${EXE_NAME:-}" ]]; then
  c_err "Could not find the app executable in $BUILD_PATH."
  exit 1
fi
c_ok "Executable: $EXE_NAME"

# -- 4. Install to /opt ----------------------------------------------------------
c_info "Installing to $INSTALL_DIR..."
sudo rm -rf "$INSTALL_DIR"
sudo mkdir -p "$INSTALL_DIR"
sudo cp -a "$BUILD_PATH"/. "$INSTALL_DIR"/
sudo chmod +x "$INSTALL_DIR/$EXE_NAME"
c_ok "Installed."

# -- 5. Environment file ---------------------------------------------------------
c_info "Writing environment file $ENV_FILE..."
sudo tee "$ENV_FILE" >/dev/null <<EOF
# UniFi Protect Viewer - web remote-config settings.
# Edit then restart the app (log out/in, reboot, or use the web "Restart" button).
UPV_WEB_ENABLED=true
UPV_WEB_HOST=${WEB_HOST}
UPV_WEB_PORT=${WEB_PORT}
UPV_WEB_DEFAULT_USER=${WEB_DEFAULT_USER}
UPV_WEB_DEFAULT_PASS=${WEB_DEFAULT_PASS}
EOF
sudo chmod 600 "$ENV_FILE"
sudo chown "$RUN_USER":"$RUN_USER" "$ENV_FILE"
c_ok "Wrote $ENV_FILE (mode 600)."

# -- 6. Launcher + X11 autostart -------------------------------------------------
LAUNCHER="$INSTALL_DIR/upv-launch.sh"
c_info "Creating launcher $LAUNCHER..."
sudo tee "$LAUNCHER" >/dev/null <<EOF
#!/usr/bin/env bash
# Launches the viewer with web-config env, fullscreen, and auto-restart on exit.
set -a
[ -f "${ENV_FILE}" ] && . "${ENV_FILE}"
set +a
cd "${INSTALL_DIR}"
# Give the desktop/network a moment to settle after login.
sleep 5
while true; do
  "${INSTALL_DIR}/${EXE_NAME}" --fullscreen
  # If the app exits (crash, restart button - exit(0)), relaunch after a beat.
  sleep 3
done
EOF
sudo chmod +x "$LAUNCHER"
c_ok "Launcher created."

AUTOSTART_DIR="$HOME/.config/autostart"
DESKTOP_FILE="$AUTOSTART_DIR/unifi-protect-viewer.desktop"
c_info "Creating desktop autostart entry $DESKTOP_FILE..."
mkdir -p "$AUTOSTART_DIR"
cat > "$DESKTOP_FILE" <<EOF
[Desktop Entry]
Type=Application
Name=UniFi Protect Viewer
Comment=Fullscreen UniFi Protect live view with remote web config
Exec=${LAUNCHER}
X-GNOME-Autostart-enabled=true
NoDisplay=false
Terminal=false
EOF
c_ok "Autostart entry created."

# Optional: stop the screen blanking on a kiosk display.
c_info "Disabling screen blanking for kiosk use (xset, best-effort)..."
XSET_AUTOSTART="$AUTOSTART_DIR/upv-noblank.desktop"
cat > "$XSET_AUTOSTART" <<'EOF'
[Desktop Entry]
Type=Application
Name=Disable screen blanking
Exec=bash -c "sleep 8; xset s off; xset -dpms; xset s noblank"
X-GNOME-Autostart-enabled=true
Terminal=false
EOF
c_ok "Screen-blanking disabled on next login."

echo
c_ok "Setup complete."
echo
echo "  Web config:   http://<this-pi-ip>:${WEB_PORT}/"
echo "  Login:        ${WEB_DEFAULT_USER} / ${WEB_DEFAULT_PASS}  (you must change the password on first login)"
echo "  Env file:     ${ENV_FILE}"
echo "  Installed to: ${INSTALL_DIR}"
echo
echo "  The app starts automatically when you log in to the desktop."
echo "  To start it now without rebooting, run:"
echo "      ${LAUNCHER} &"
echo
echo "  Find this Pi's IP with:  hostname -I"
echo
c_warn "The web interface holds your NVR credentials. Keep it on a trusted"
c_warn "management VLAN; do not expose port ${WEB_PORT} to the internet."
