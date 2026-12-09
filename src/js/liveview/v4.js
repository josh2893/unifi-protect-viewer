'use strict';

/**
 * @file v4.js
 * @description Liveview handler Protect 4.x / 5.x / 6.x / 7.x+ – REFERENCE COPY ONLY.
 *
 * All modern Protect versions (>= 4.x, including 7.x and beyond) share the
 * same UI structure introduced in 4.x and are handled identically here.
 * Future versions are supported automatically as long as the DOM selectors
 * remain stable.
 *
 * Legacy 3.x is handled by v3.js (isLegacyVersion3() guard in preload.js).
 *
 * Inlined into src/js/preload.js. Edit here for review, then sync to preload.js.
 */

/**
 * Returns the max-width the viewport wrapper may occupy while keeping every
 * grid slot at 16:9.
 *
 * Protect sizes the camera grid itself, but only *after* measuring the
 * wrapper — so capping the wrapper at single-camera width makes Protect
 * compute correspondingly small slots. The cap must therefore account for how
 * many columns and rows the current liveview layout actually uses: a 2-wide
 * grid is 32:9, not 16:9.
 *
 * @param {Element|null|undefined} viewportsEl  the liveview__Viewports grid
 * @returns {string} CSS max-width value
 */
function computeViewportMaxWidth(viewportsEl) {
  const SLOT_ASPECT = 1.7777777777777777; // 16:9
  let cols = 1;
  let rows = 1;
  try {
    if (viewportsEl) {
      const cs = getComputedStyle(viewportsEl);
      const count = (v) => (v || '').split(/\s+/).filter((t) => t && t !== 'none').length;
      cols = count(cs.gridTemplateColumns) || 1;
      rows = count(cs.gridTemplateRows) || 1;
    }
  } catch (e) {
    console.warn('[upv] v4+: grid measurement failed –', e && e.message);
  }
  return `calc(100vh * ${SLOT_ASPECT} * ${cols} / ${rows})`;
}

/**
 * Persists the max-width via a <style> tag, because the inline value is lost
 * when the user navigates away from liveview and back (React re-mount).
 * Rewrites the rule when the value changes, so a layout switch is not left
 * pinned to a stale cap.
 */
function persistViewportMaxWidth(selector, maxWidth) {
  const styleId = '__upv_viewport_maxwidth';
  let styleEl = document.getElementById(styleId);
  if (!styleEl) {
    styleEl = document.createElement('style');
    styleEl.id = styleId;
    document.head.appendChild(styleEl);
  }
  const rule = `${selector}{max-width:${maxWidth}!important;}`;
  if (styleEl.textContent !== rule) {
    styleEl.textContent = rule;
    console.log(`[upv] v4+: persisted maxWidth="${maxWidth}"`);
  }
}

/** Measures the current grid and applies the matching cap. */
function fitViewportToGrid(SEL) {
  if (!document.querySelector(SEL.viewportWrapper)) return;
  const maxWidth = computeViewportMaxWidth(document.querySelector(SEL.viewports));
  persistViewportMaxWidth(SEL.viewportWrapper, maxWidth);
}

/**
 * Re-fits when the liveview layout changes (s2 -> s4) or the window resizes.
 * Converges: an unchanged cap rewrites nothing, so the observer cannot loop.
 */
function watchGridLayout(SEL) {
  if (window.__upv_grid_watcher) return;
  window.__upv_grid_watcher = true;

  const refit = () => fitViewportToGrid(SEL);
  window.addEventListener('resize', refit);

  const viewportsEl = document.querySelector(SEL.viewports);
  if (viewportsEl) {
    // The layout is encoded in a class token (e.g. "s2"), so watch class only.
    new MutationObserver(refit).observe(viewportsEl, {
      attributes: true,
      attributeFilter: ['class'],
    });
  }
  console.log('[upv] v4+: grid layout watcher installed');
}

async function applyLiveviewV4andNewer() {
  const SEL = {
    fullscreenWrapper: '[class*="liveView__FullscreenWrapper" i]',
    liveViewWrapper: '[class*="liveView__LiveViewWrapper" i]',
    widgets: '[class*="dashboard__Widgets"]',
    expandButton: 'button[class*="dashboard__ExpandButton"]',
    expandButtonRoot: '[class*="ExpandButton__Root"]',
    dashboardContent: '[class*="dashboard__Content"]',
    commonWidget: '[class*="common__Widget"]',
    scrollable: '[class*="dashboard__Scrollable"]',
    viewportWrapper: '[class*="liveview__ViewportsWrapper" i]',
    viewports: '[class*="liveview__Viewports-" i]',
    viewportErrors: '[class*="ViewportError__Wrapper"]',
  };

  // Install the layout before waiting for the grid so late or remounted navigation is hidden.
  const layoutStyleId = '__upv_v4_layout';
  if (!document.getElementById(layoutStyleId)) {
    const navigation = 'nav, [role="navigation"], [class*="Nav__StyledNavigation"]';
    const sidebar = ':is(aside, [role="complementary"], [class*="Sidebar__" i])';
    const layoutChrome = [
      'header',
      '[role="banner"]',
      navigation,
      `${sidebar}:has(${navigation}, a[href^="/protect/"])`,
    ].join(', ');
    const viewport = SEL.viewportWrapper;
    const style = document.createElement('style');
    style.id = layoutStyleId;
    style.textContent = [
      'body{background:black!important;}',
      `:is(${layoutChrome}):not(:has(${viewport})):not(${viewport} *){display:none!important;}`,
      `${SEL.widgets}, ${SEL.expandButton}, ${SEL.expandButtonRoot}{display:none!important;}`,
      `${SEL.dashboardContent}{display:block!important;padding:0!important;}`,
      `${SEL.fullscreenWrapper}, ${SEL.viewportErrors}{background-color:black!important;}`,
      `${SEL.liveViewWrapper} ${SEL.commonWidget}{border:0!important;}`,
      `${SEL.liveViewWrapper} ${SEL.scrollable}{padding-bottom:0!important;}`,
      `${viewport}{max-height:100vh!important;overflow:hidden!important;}`,
    ].join('\n');
    document.head.appendChild(style);
  }

  await dismissAllModals();
  console.log('[upv] v4+: waiting for the camera grid');
  const gridFound = await waitUntil(
    () => document.querySelector(SEL.viewportWrapper) !== null,
    OVERLAY_FALLBACK_MS,
  );
  if (gridFound) {
    // Allow lazy slots to render before measuring the shape of the grid.
    await wait(500);
    fitViewportToGrid(SEL);
    watchGridLayout(SEL);
  } else {
    console.warn('[upv] v4+: camera grid not found before layout timeout');
  }

  // Kiosk: set the grid streaming quality BEFORE hiding the control bar, since
  // setting it requires clicking the (still-visible) quality menu.
  try {
    const qReady = await waitUntil(
      () => !!document.querySelector('[class^=QualityControls__Root]'),
      5_000,
    );
    if (qReady) {
      await setGridQuality(_desiredQuality || 'low');
    } else {
      console.warn('[upv] quality: control bar not found within 5 s; skipping quality set');
    }
  } catch (e) {
    console.warn(`[upv] quality: error setting grid quality: ${e && e.message}`);
  }

  // Kiosk hardening: hide the mouse cursor and suppress the hover-activated tile
  // controls / bottom control bar. On a no-mouse kiosk (especially under
  // Wayland/labwc, where unclutter and xdotool do not work) the pointer can sit
  // parked over a tile and keep these overlays permanently visible. Forcing them
  // off in persistent CSS solves both, and survives React re-mounts.
  const kioskStyleId = '__upv_kiosk_hide';
  if (!document.getElementById(kioskStyleId)) {
    const kioskStyle = document.createElement('style');
    kioskStyle.id = kioskStyleId;
    kioskStyle.textContent = [
      `*{cursor:none!important;}`,
      `[data-testid="option"]{display:none!important;}`,
      `[class*="PlayerTopLeftControls__ButtonGroup"]{display:none!important;}`,
      `[class*="LiveViewGridSlot__PlayerOptions"]{display:none!important;}`,
      // Bottom live controls bar: viewport tabs, quality + Protect's own
      // fullscreen button. Safe to hide: the app does its own fullscreen via
      // Electron (win.setFullScreen), it never clicks Protect's button.
      `[class*="LiveviewControls__LiveControlsContainer"]{display:none!important;}`,
    ].join('');
    document.head.appendChild(kioskStyle);
    console.log(`[upv] v4+: applied kiosk cursor/control hiding via <style id="${kioskStyleId}">`);
  }

  return gridFound;
}

// (no module.exports – this file is a reference copy, not a runtime module)
