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
#   1. Installs Node.js 22 (if a suitable version isn't already present).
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
  if [[ "$major" -ge 22 ]]; then
    need_node=0
    c_ok "Node.js $(node -v) already present."
  else
    c_warn "Node.js $(node -v) is too old (need >= 22)."
  fi
fi

if [[ "$need_node" -eq 1 ]]; then
  c_info "Installing Node.js 22 via NodeSource..."
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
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
# Honours a pause flag so the web "Stop app (maintenance)" button can keep the
# app stopped without it auto-relaunching.
PAUSE_FLAG="/tmp/upv-paused"
APP_BIN="${INSTALL_DIR}/${EXE_NAME}"
# Marker so the app knows it's under the auto-restart loop and should just exit
# (not call app.relaunch()) on a requested restart, avoiding double-spawn.
export UPV_UNDER_LAUNCHER=1
set -a
[ -f "${ENV_FILE}" ] && . "${ENV_FILE}"
set +a
cd "${INSTALL_DIR}"

# Reap any viewer instance this loop does not own. Between iterations the
# launcher has no live child, so anything matching here is a stray - e.g. a
# detached copy left behind by an older build whose app.relaunch() raced this
# loop. A stray doubles CPU load (every camera stream decoded twice) and holds
# the web-config port, so clear it before every spawn.
reap_strays() {
  if pgrep -f "^\${APP_BIN} --fullscreen" >/dev/null 2>&1; then
    echo "[upv-launch] stray viewer instance found - terminating" >&2
    pkill -f "^\${APP_BIN} --fullscreen" 2>/dev/null || true
    sleep 2
    pkill -9 -f "^\${APP_BIN} --fullscreen" 2>/dev/null || true
    sleep 1
  fi
}

# Give the desktop/network a moment to settle after login.
sleep 5
fail_streak=0
while true; do
  if [ -f "\$PAUSE_FLAG" ]; then
    # Paused for maintenance: do not (re)launch. Poll until the flag is removed.
    sleep 5
    continue
  fi

  reap_strays

  start_ts=\$(date +%s)
  "\$APP_BIN" --fullscreen
  rc=\$?
  run_secs=\$(( \$(date +%s) - start_ts ))

  # Track consecutive fast exits so a persistent failure (bad config, lost
  # single-instance lock) backs off instead of spinning the CPU.
  if [ "\$run_secs" -lt 15 ]; then
    fail_streak=\$(( fail_streak + 1 ))
  else
    fail_streak=0
  fi

  delay=3
  if [ "\$fail_streak" -ge 3 ]; then
    delay=\$(( fail_streak * 10 ))
    [ "\$delay" -gt 300 ] && delay=300
    echo "[upv-launch] exited after \${run_secs}s (rc=\${rc}), streak=\${fail_streak} - backing off \${delay}s" >&2
  fi
  sleep "\$delay"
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

# -- Narrow passwordless sudo for the web interface's privileged actions ----------
# Scoped to exactly two things: OS updates (apt-get), and a single dedicated
# install-swap helper script (used by the staged self-update). This avoids
# fragile wildcard matching on cp commands. NOT blanket sudo.
c_info "Creating install-swap helper..."
SWAP_HELPER="$INSTALL_DIR/upv-swap-install.sh"
sudo tee "$SWAP_HELPER" >/dev/null <<EOF
#!/usr/bin/env bash
# Privileged install swap for staged self-update. Args:
#   backup            -> copy current install to /opt/upv-backup
#   install <srcdir>  -> copy <srcdir>/. over the install dir
#   rollback          -> restore /opt/upv-backup over the install dir
# Only operates on the fixed INSTALL_DIR and backup paths.
set -euo pipefail
INSTALL_DIR="${INSTALL_DIR}"
BACKUP_DIR="/opt/upv-backup"
case "\$1" in
  backup)   rm -rf "\$BACKUP_DIR"; cp -a "\$INSTALL_DIR" "\$BACKUP_DIR" ;;
  install)  [ -d "\$2" ] || { echo "src missing"; exit 2; }; cp -a "\$2/." "\$INSTALL_DIR/" ;;
  rollback) [ -d "\$BACKUP_DIR" ] || { echo "no backup"; exit 2; }; cp -a "\$BACKUP_DIR/." "\$INSTALL_DIR/" ;;
  *) echo "usage: backup|install <src>|rollback"; exit 1 ;;
esac
EOF
sudo chmod 0755 "$SWAP_HELPER"
# root must own it so a non-root user can't edit what runs as root.
sudo chown root:root "$SWAP_HELPER"

c_info "Installing narrow sudoers rule for web-managed maintenance..."
SUDOERS_FILE="/etc/sudoers.d/unifi-protect-viewer"
sudo tee "$SUDOERS_FILE" >/dev/null <<EOF
# Allow ${RUN_USER} to run only these specific maintenance commands without a
# password, for the UniFi Protect Viewer web interface. Reviewed & narrow.
${RUN_USER} ALL=(root) NOPASSWD: /usr/bin/apt-get update*
${RUN_USER} ALL=(root) NOPASSWD: /usr/bin/apt-get upgrade*
${RUN_USER} ALL=(root) NOPASSWD: /sbin/reboot
${RUN_USER} ALL=(root) NOPASSWD: ${SWAP_HELPER} *
${RUN_USER} ALL=(root) NOPASSWD: ${INSTALL_DIR}/upv-set-maintenance.sh *
EOF
sudo chmod 0440 "$SUDOERS_FILE"
# Validate; remove if invalid so we never break sudo.
if sudo visudo -c -f "$SUDOERS_FILE" >/dev/null 2>&1; then
  c_ok "Sudoers rule installed and validated."
else
  c_err "Sudoers rule failed validation; removing it to be safe."
  sudo rm -f "$SUDOERS_FILE"
fi

# -- Maintenance update script (run by the systemd timer or on demand) ------------
MAINT_SCRIPT="$INSTALL_DIR/upv-maintenance.sh"
c_info "Creating maintenance script $MAINT_SCRIPT..."
sudo tee "$MAINT_SCRIPT" >/dev/null <<'EOF'
#!/usr/bin/env bash
# Runs OS updates non-interactively, but ONLY when the web UI says to.
#
# The systemd timer is reconciled with the stored settings whenever they are
# saved, but the timer is system state and the settings are app state, so they
# can drift (a restored image, a manual systemctl enable, an upgrade from a
# build that never reconciled). This script therefore re-checks the stored
# settings itself and no-ops if maintenance or auto-update is switched off.
# Without this check a disabled maintenance window still patched the box every
# night - including Chromium, on a kiosk, unattended.
set -u
export DEBIAN_FRONTEND=noninteractive
LOG="/tmp/upv-maintenance.log"
CONFIG="${UPV_CONFIG_FILE:-$HOME/.config/unifi-protect-viewer/config.json}"

log() { echo "$(date -Is) $*" >>"$LOG"; }

# Read maintenanceWindow.{enabled,autoUpdate} from the app's config.
# Fails closed: if the config can't be read, we do NOT patch.
read_flag() {
  python3 - "$CONFIG" "$1" <<'PY' 2>/dev/null || echo "false"
import json, sys
try:
    with open(sys.argv[1]) as fh:
        cfg = json.load(fh)
    mw = (cfg.get("webSettings") or {}).get("maintenanceWindow") or {}
    print("true" if mw.get(sys.argv[2]) else "false")
except Exception:
    print("false")
PY
}

log "=== maintenance run requested ==="

if [ ! -r "$CONFIG" ]; then
  log "config not readable at $CONFIG - skipping (fail closed)"
  exit 0
fi

if [ "$(read_flag enabled)" != "true" ]; then
  log "maintenance window disabled in settings - skipping"
  exit 0
fi

if [ "$(read_flag autoUpdate)" != "true" ]; then
  log "auto-update disabled in settings - skipping"
  exit 0
fi

log "maintenance enabled and auto-update on - starting OS update"
sudo -n apt-get update -y >>"$LOG" 2>&1 || log "apt update failed"
sudo -n apt-get upgrade -y >>"$LOG" 2>&1 || log "apt upgrade failed"
log "=== done ==="
EOF
sudo chmod +x "$MAINT_SCRIPT"
c_ok "Maintenance script created."

# -- Privileged helper that reconciles the systemd timer with the UI settings -----
# The web UI runs as the desktop user and cannot write /etc/systemd/system, so
# this narrow helper is the only privileged path. It validates its own input and
# touches nothing but the maintenance timer.
MAINT_HELPER="$INSTALL_DIR/upv-set-maintenance.sh"
c_info "Creating maintenance reconcile helper $MAINT_HELPER..."
sudo tee "$MAINT_HELPER" >/dev/null <<'EOF'
#!/usr/bin/env bash
# Reconcile the maintenance timer with the app's stored settings.
#   upv-set-maintenance.sh apply <enabled:true|false> <HH:MM>
# Rewrites OnCalendar and enables/disables the timer accordingly.
set -euo pipefail

TIMER=/etc/systemd/system/upv-maintenance.timer
ACTION="${1:-}"
ENABLED="${2:-false}"
TIME="${3:-03:00}"

[ "$ACTION" = "apply" ] || { echo "usage: $0 apply <true|false> <HH:MM>" >&2; exit 2; }

# Strict validation - this string is written into a unit file.
if ! printf '%s' "$TIME" | grep -Eq '^([01][0-9]|2[0-3]):[0-5][0-9]$'; then
  echo "invalid time: $TIME" >&2
  exit 2
fi
case "$ENABLED" in
  true|false) ;;
  *) echo "invalid enabled flag: $ENABLED" >&2; exit 2 ;;
esac

cat >"$TIMER" <<UNIT
[Unit]
Description=Run UniFi Protect Viewer maintenance at the configured window

[Timer]
OnCalendar=*-*-* ${TIME}:00
Persistent=true

[Install]
WantedBy=timers.target
UNIT

systemctl daemon-reload
if [ "$ENABLED" = "true" ]; then
  systemctl enable --now upv-maintenance.timer >/dev/null 2>&1 || true
  echo "maintenance timer enabled at ${TIME}"
else
  systemctl disable --now upv-maintenance.timer >/dev/null 2>&1 || true
  echo "maintenance timer disabled"
fi
EOF
sudo chmod 0755 "$MAINT_HELPER"
sudo chown root:root "$MAINT_HELPER"
c_ok "Maintenance reconcile helper created."

# -- systemd timer for the maintenance window --------------------------------------
# Installed DISABLED, matching the shipped default (maintenanceWindow.enabled =
# false). The app reconciles this timer - OnCalendar and enabled state - via
# upv-set-maintenance.sh whenever the settings are saved and once at startup, so
# the web UI is the single source of truth. The maintenance script also re-checks
# the settings at run time, so a drifted timer still cannot patch the box.
c_info "Installing systemd timer for maintenance window (disabled by default)..."
sudo tee /etc/systemd/system/upv-maintenance.service >/dev/null <<EOF
[Unit]
Description=UniFi Protect Viewer scheduled maintenance (OS updates)

[Service]
Type=oneshot
ExecStart=${MAINT_SCRIPT}
User=${RUN_USER}
EOF
sudo tee /etc/systemd/system/upv-maintenance.timer >/dev/null <<EOF
[Unit]
Description=Run UniFi Protect Viewer maintenance at the configured window

[Timer]
OnCalendar=*-*-* 03:00:00
Persistent=true

[Install]
WantedBy=timers.target
EOF
sudo systemctl daemon-reload
# Do NOT enable here. Enabling is the app's job, driven by the stored setting.
sudo systemctl disable --now upv-maintenance.timer >/dev/null 2>&1 || true
c_ok "Maintenance timer installed (disabled; enable it in the web Maintenance tab)."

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
