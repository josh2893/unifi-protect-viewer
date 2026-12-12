'use strict';

/**
 * @file store.js
 * @description Persistent configuration storage.
 *
 * Supports two modes:
 *  - Standard: config is stored in the OS user-data directory (default)
 *  - Portable: config is stored next to the executable (store/ directory).
 *
 * The portable flag is baked into src/build-config.json at build time by
 * scripts/build.js. This file is packaged into the asar and read at runtime,
 * so the flag is reliably available without relying on environment variables.
 *
 * Fallback: if build-config.json is absent (e.g. during development with
 * `npm start`), the UPV_PORTABLE env var is used instead.
 */

const path = require('node:path');
const fs = require('node:fs');
const Store = require('electron-store');

// ── Portable detection ────────────────────────────────────────────────────────

function loadBuildConfig() {
  // __dirname is src/main/ inside the asar, so build-config.json is one level up
  const configPath = path.join(__dirname, '..', 'build-config.json');
  if (fs.existsSync(configPath)) {
    try {
      return JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch (_) {
      // malformed file – fall through to env var fallback
    }
  }
  return null;
}

const buildConfig = loadBuildConfig();
const isPortable = buildConfig
  ? buildConfig.portable === true
  : process.env.UPV_PORTABLE === 'true';
const encryptionKey = buildConfig
  ? buildConfig.encryptionKey
  : process.env.UPV_ENCRYPTION_KEY || '****';

// process.resourcesPath is only available inside Electron; fall back for safety
const resourcesPath = process.resourcesPath ?? path.join(__dirname, '..', '..');
const portableDataDir = path.join(resourcesPath, 'store');

if (isPortable && !fs.existsSync(portableDataDir)) {
  fs.mkdirSync(portableDataDir, { recursive: true });
}

// ── Store instance ────────────────────────────────────────────────────────────
const store = isPortable
  ? new Store({
      name: 'storage',
      fileExtension: 'db',
      cwd: portableDataDir,
      encryptionKey,
    })
  : new Store();

// ── File permissions ──────────────────────────────────────────────────────────
// In non-portable mode the store is a plain JSON file that contains the NVR
// username and password in clear text, plus the web-UI password hash. It was
// being created world-readable (0666 observed in the field), so any local
// account could read the camera credentials.
//
// electron-store writes atomically - temp file plus rename - which resets the
// mode on every save, so a single chmod at startup is not enough. Re-assert it
// after every write by wrapping the mutating methods.

/** Best-effort: restrict the store file to the owner only. */
function hardenStoreFile() {
  try {
    if (store.path && fs.existsSync(store.path)) {
      fs.chmodSync(store.path, 0o600);
    }
  } catch (_) {
    /* non-POSIX filesystem or permission quirk - not fatal */
  }
}

for (const method of ['set', 'delete', 'clear', 'reset']) {
  const original = store[method];
  if (typeof original !== 'function') continue;
  store[method] = function hardenedWrite(...args) {
    const result = original.apply(this, args);
    hardenStoreFile();
    return result;
  };
}

hardenStoreFile();

// ── API ───────────────────────────────────────────────────────────────────────

// ── Migration ─────────────────────────────────────────────────────────────────
// If an old single-config entry exists and no profiles array yet, migrate it.
function migrateIfNeeded() {
  if (!store.has('profiles') && store.has('config')) {
    const old = store.get('config');
    const profile = {
      id: crypto.randomUUID(),
      name: 'Profile 1',
      url: old.url || '',
      username: old.username || '',
      password: old.password || '',
    };
    store.set('profiles', [profile]);
    store.set('activeProfileId', profile.id);
    store.delete('config');
  }
}

// ── Profiles ──────────────────────────────────────────────────────────────────

/** Returns all saved profiles (array). */
function getProfiles() {
  migrateIfNeeded();
  return store.get('profiles', []);
}

/** Persists the profiles array. */
function saveProfiles(profiles) {
  store.set('profiles', profiles);
}

/** Returns the active profile ID or undefined. */
function getActiveProfileId() {
  migrateIfNeeded();
  return store.get('activeProfileId');
}

/** Sets the active profile ID. */
function setActiveProfileId(id) {
  store.set('activeProfileId', id);
}

/** Returns the startup profile ID (auto-select on launch) or undefined.
 * @deprecated Prefer getStartupSettings().profileId
 */
function getStartupProfileId() {
  return getStartupSettings().profileId ?? store.get('startupProfileId');
}

/** Sets the startup profile ID. Pass null/undefined to clear.
 * @deprecated Prefer setStartupSettings({ profileId })
 */
function setStartupProfileId(id) {
  const current = getStartupSettings();
  setStartupSettings({ ...current, profileId: id || null });
}

// ── Global startup settings ────────────────────────────────────────────────────

/**
 * Returns the global startup settings object.
 * @returns {{ profileId: string|null, fullscreen: boolean, displayIndex: number }}
 */
function getStartupSettings() {
  return store.get('startupSettings', {
    profileId: null,
    fullscreen: false,
    displayIndex: 0,
  });
}

/**
 * Persists the global startup settings object.
 * Merges the provided partial object with the current settings.
 * @param {{ profileId?: string|null, fullscreen?: boolean, displayIndex?: number }} settings
 */
function setStartupSettings(settings) {
  const current = store.get('startupSettings', {
    profileId: null,
    fullscreen: false,
    displayIndex: 0,
  });
  const merged = { ...current, ...settings };
  store.set('startupSettings', merged);
  // Keep legacy key in sync for any code that still reads 'startupProfileId' directly
  if (merged.profileId) {
    store.set('startupProfileId', merged.profileId);
  } else {
    store.delete('startupProfileId');
  }
}

/** Returns the active profile object, or undefined. */
function getActiveProfile() {
  const profiles = getProfiles();
  const id = getActiveProfileId();
  return profiles.find((p) => p.id === id) || profiles[0];
}

/** Returns whether at least one profile has been saved. */
function hasConfig() {
  migrateIfNeeded();
  return getProfiles().length > 0;
}

/**
 * Compatibility shim – returns the active profile as a "config" object.
 * @deprecated Use getActiveProfile() instead.
 */
function getConfig() {
  return getActiveProfile();
}

/**
 * Compatibility shim – saves config as the active profile (or creates a new one).
 * @deprecated Use saveProfiles() instead.
 */
function saveConfig(config) {
  const profiles = getProfiles();
  const id = getActiveProfileId();
  const idx = profiles.findIndex((p) => p.id === id);
  if (idx >= 0) {
    profiles[idx] = { ...profiles[idx], ...config };
    saveProfiles(profiles);
  } else {
    const newProfile = {
      id: crypto.randomUUID(),
      name: 'Profile 1',
      url: config.url || '',
      username: config.username || '',
      password: config.password || '',
    };
    saveProfiles([newProfile]);
    setActiveProfileId(newProfile.id);
  }
}

/** Returns the saved window bounds, or undefined. */
function getWindowBounds() {
  return store.get('bounds');
}

/** Persists window bounds. Only called in non-portable mode. */
function saveWindowBounds(bounds) {
  if (!isPortable) {
    store.set('bounds', bounds);
  }
}

/** Returns whether the app has been initialised (first-run flag). */
function isInitialised() {
  return store.has('init');
}

/** Marks the app as initialised. */
function markInitialised() {
  store.set('init', true);
}

/** Clears the entire store (full reset). */
function clearAll() {
  store.clear();
}

// ── Web remote-config auth ──────────────────────────────────────────────────────
// Stores the credentials for the optional web configuration interface.
// Password is stored as a salted scrypt hash (never plaintext). The whole
// object also sits inside the encrypted store when in portable mode.

/**
 * Returns the web auth record, or null if never initialised.
 * @returns {{ user: string, salt: string, hash: string, mustChange: boolean }|null}
 */
function getWebAuth() {
  return store.get('webAuth', null);
}

/** Persists the web auth record. */
function setWebAuth(record) {
  store.set('webAuth', record);
}

// ── Web settings (GPU, schedules, maintenance window, remember-me tokens) ───────
// A single object bag for all web-interface-managed settings, kept in the
// encrypted store alongside everything else.

const WEB_SETTINGS_DEFAULTS = {
  gpuEnabled: true, // hardware acceleration flags on/off
  scheduledRestart: { enabled: false, time: '04:00' }, // daily app restart HH:MM
  maintenanceWindow: { enabled: false, time: '03:00', autoUpdate: false }, // OS update window
  // Pause <video> elements that are decoded but rendered into a zero-size box.
  // Protect 7.2.105 keeps a G6 Entry's package camera decoding at 3264x2448
  // inside a 0x0 element - 28% of a dashboard's decode load, showing nothing.
  // On by default: it only ever stops streams that render no pixels.
  pauseIdleStreams: true,
  rememberTokens: [], // array of {token, created} for "remember me" login
  // Shared secret for POST /api/webhook/restart, so Home Assistant (or a wall
  // button driving it) can restart the viewer without a login session. Empty
  // means the webhook is disabled and the route returns 503.
  webhookToken: '',
};

/** Returns the web settings object, merged over defaults. */
function getWebSettings() {
  const stored = store.get('webSettings', {});
  return {
    ...WEB_SETTINGS_DEFAULTS,
    ...stored,
    scheduledRestart: {
      ...WEB_SETTINGS_DEFAULTS.scheduledRestart,
      ...(stored.scheduledRestart || {}),
    },
    maintenanceWindow: {
      ...WEB_SETTINGS_DEFAULTS.maintenanceWindow,
      ...(stored.maintenanceWindow || {}),
    },
    rememberTokens: Array.isArray(stored.rememberTokens) ? stored.rememberTokens : [],
  };
}

/** Persists a partial patch to the web settings object. */
function setWebSettings(patch) {
  const current = getWebSettings();
  const next = { ...current, ...patch };
  store.set('webSettings', next);
  return next;
}

module.exports = {
  isPortable,
  getConfig,
  saveConfig,
  hasConfig,
  getProfiles,
  saveProfiles,
  getActiveProfileId,
  setActiveProfileId,
  getStartupProfileId,
  setStartupProfileId,
  getStartupSettings,
  setStartupSettings,
  getActiveProfile,
  getWindowBounds,
  saveWindowBounds,
  isInitialised,
  markInitialised,
  clearAll,
  getWebAuth,
  setWebAuth,
  getWebSettings,
  setWebSettings,
};
