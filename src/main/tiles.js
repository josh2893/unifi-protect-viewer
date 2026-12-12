'use strict';

/**
 * @file tiles.js
 * @description Per-tile control of the UniFi Protect liveview grid, driven
 *              from the remote web interface.
 *
 * WHAT THIS CONTROLS
 * ------------------
 * Some cameras (notably the G6 Entry doorbell) render a tile with more than
 * one stream and offer a small selector to choose which camera(s) to show,
 * plus a toolbar button to toggle how the picture fits its slot. On a kiosk
 * there is no mouse, so those hover-activated controls are unreachable. These
 * helpers drive them remotely.
 *
 * HOW CLICKING WORKS (this matters)
 * ---------------------------------
 * Protect's tile controls do NOT respond to `element.click()`. They are React
 * components wired to pointer events and they ignore a bare synthetic click.
 * What works - verified against Protect 7.2.105 - is dispatching the full
 * pointer/mouse sequence onto the element returned by
 * `document.elementFromPoint()` at the button's centre, which is the innermost
 * child (usually an <svg> <path>), NOT the <button> itself.
 *
 * SELECTOR FRAGILITY
 * ------------------
 * Protect ships styled-components and CSS-module class names containing build
 * hashes (`CameraStreamSelector__Root-sc-9f1obv-0`, `wrap__y0yQx3fC`). Only the
 * prefix before the hash is stable, so every selector here uses `[class^=...]`
 * matching, consistent with the rest of this codebase. There are no
 * data-testid or aria-label hooks on these controls.
 *
 * When Protect changes its markup, use `inspectTiles()` - surfaced in the web
 * interface as the Page Inspector - to re-derive the structure rather than
 * guessing. That is what it is for.
 */

const SEL = {
  viewport: '[class^="liveview__Viewport-"]',
  modeSelector: '[class^="CameraStreamSelector__Root"]',
  toolbarButton: '[class*="ToolbarButton"]',
  fitButton:
    'button:has(svg[data-icon="ExpandIcon"]), button:has(svg[data-icon="ContractIcon"])',
};

// ── In-page helpers (strings: these execute in the page, not here) ────────────

/**
 * Finds the tile elements.
 *
 * Protect nests several elements that all match the viewport selector, so we
 * keep the OUTERMOST of each nested group - it contains the video, the mode
 * selector and the toolbar.
 *
 * Tiles are labelled purely by position: "Tile 1", "Tile 2", ... Scraping the
 * camera name from the DOM is not viable on a kiosk. `innerText` returns '' for
 * CSS-hidden text and the kiosk stylesheet hides the name overlays, while
 * `textContent` picks up whatever stray label happens NOT to be hidden - on a
 * G6 Entry that was the talk button, so the doorbell showed up as "Talk".
 * A stable positional label beats an inconsistent scraped one; the tile with
 * camera-mode buttons is identifiable by having them.
 */
const TILE_FINDER = `
  const upvTileEls = () => {
    const all = Array.from(document.querySelectorAll(${JSON.stringify(SEL.viewport)}));
    // Outermost of each nested group: no other match contains it.
    const tops = all.filter((el) => !all.some((o) => o !== el && o.contains(el)));
    return tops.map((el, i) => ({ name: 'Tile ' + (i + 1), el }));
  };
`;

/**
 * Temporarily un-hides the per-tile controls.
 *
 * The kiosk stylesheet injected by preload.js hides them:
 *   [class^=LiveViewGridSlot__PlayerOptions]{display:none!important}
 *   [class^=PlayerTopLeftControls__ButtonGroup]{display:none!important}
 *
 * A display:none element has a zero-size rect and cannot be hit-tested, so a
 * click aimed at it does nothing.
 *
 * Two properties matter here, and the first version got both wrong:
 *  - SCOPE. The rule is applied only to the tile being driven, via a temporary
 *    data-upv-reveal attribute. Applying it globally made every tile's overlay
 *    flash on screen whenever any one tile was switched.
 *  - VISIBILITY. The controls need layout, not visibility. opacity:0 still
 *    participates in hit-testing, while display:none and visibility:hidden do
 *    not - so this makes them measurable and clickable without drawing them.
 */
const REVEAL_HELPER = `
  const upvReveal = (tileEl) => {
    const id = '__upv_tiles_reveal';
    // Scope to the one tile being driven. The first version applied the rule
    // globally, so every tile's overlay flashed on screen for 600ms whenever
    // any tile was switched.
    if (tileEl && tileEl.setAttribute) tileEl.setAttribute('data-upv-reveal', '1');
    let s = document.getElementById(id);
    if (!s) {
      s = document.createElement('style');
      s.id = id;
      // Give the controls LAYOUT without making them VISIBLE. opacity:0 still
      // participates in hit-testing, whereas display:none and
      // visibility:hidden do not - so the element can be measured and clicked
      // while nothing appears on the kiosk screen.
      s.textContent =
        '[data-upv-reveal] [class^=LiveViewGridSlot__PlayerOptions],' +
        '[data-upv-reveal] [class^=PlayerTopLeftControls__ButtonGroup],' +
        '[data-upv-reveal] [class^=CameraStreamSelector__Root],' +
        '[data-upv-reveal] [data-testid="option"]' +
        '{display:flex!important;visibility:visible!important;opacity:0!important;}';
      document.head.appendChild(s);
    }
    // Force a reflow so the rects below are real, not stale zeros.
    void document.body.offsetHeight;
    return () => {
      if (tileEl && tileEl.removeAttribute) tileEl.removeAttribute('data-upv-reveal');
      const e = document.getElementById(id);
      if (e) e.remove();
    };
  };
`;

/**
 * Dispatches the pointer sequence Protect's React controls actually listen for.
 *
 * Two details matter:
 *  - React attaches its listener at the root and relies on bubbling, so the
 *    event must be dispatched on the INNERMOST element (usually an <svg><path>),
 *    not the <button>. A bare button.click() is ignored.
 *  - elementFromPoint only works for elements that are laid out and hit-testable.
 *    When it can't help - a hidden or zero-size control - fall back to walking
 *    to the deepest descendant, which still bubbles correctly.
 */
const CLICK_HELPER = `
  const upvClick = (el) => {
    if (!el) return false;
    let r = el.getBoundingClientRect();
    // A display:none element reports 0x0 AT POSITION (0,0). Using that as the
    // event coordinates aimed the synthetic hover at the top-left of the
    // screen - which is inside tile 1 - so tile 1's overlay appeared whenever
    // ANY tile was clicked. Fall back to the nearest laid-out ancestor so the
    // coordinates land inside the tile actually being driven.
    if (!r.width || !r.height) {
      let p = el.parentElement;
      while (p) {
        const pr = p.getBoundingClientRect();
        if (pr.width && pr.height) { r = pr; break; }
        p = p.parentElement;
      }
    }
    let target = null;
    if (r.width && r.height) {
      const x = r.x + r.width / 2, y = r.y + r.height / 2;
      const hit = document.elementFromPoint(x, y);
      if (hit && (hit === el || el.contains(hit))) target = hit;
    }
    if (!target) {
      target = el;
      while (target.firstElementChild) target = target.firstElementChild;
    }
    const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
    const base = { bubbles: true, cancelable: true, composed: true, view: window,
                   clientX: cx, clientY: cy, button: 0, buttons: 1,
                   pointerId: 1, pointerType: 'mouse', isPrimary: true };
    const seq = ['pointerover','mouseover','pointermove','mousemove',
                 'pointerdown','mousedown','pointerup','mouseup','click'];
    for (const type of seq) {
      const Ctor = type.startsWith('pointer') ? PointerEvent : MouseEvent;
      const init = /up|click/.test(type) ? Object.assign({}, base, { buttons: 0 }) : base;
      target.dispatchEvent(new Ctor(type, init));
    }
    // Tell the page the pointer left again. Without this React believes the
    // cursor is still parked on the control and leaves its tooltip on screen
    // forever - on a kiosk that stranded "Actual View" over the first tile,
    // because a kiosk has no real mouse to move away and clear it.
    // out/over bubble; enter/leave do not - dispatch both kinds.
    const leave = Object.assign({}, base, { buttons: 0 });
    for (const type of ['pointerout', 'mouseout']) {
      const Ctor = type.startsWith('pointer') ? PointerEvent : MouseEvent;
      target.dispatchEvent(new Ctor(type, leave));
    }
    for (const type of ['pointerleave', 'mouseleave']) {
      const Ctor = type.startsWith('pointer') ? PointerEvent : MouseEvent;
      const init = Object.assign({}, leave, { bubbles: false });
      target.dispatchEvent(new Ctor(type, init));
      if (el !== target) el.dispatchEvent(new Ctor(type, init));
    }
    return true;
  };
`;

/** Summarises one tile element. */
const TILE_SUMMARY = `
  const upvSummarise = (t, i) => {
    const vids = Array.from(t.el.querySelectorAll('video'));
    const modes = t.el.querySelectorAll(${JSON.stringify(SEL.modeSelector)} + ' button');
    const toolbar = t.el.querySelectorAll(${JSON.stringify(SEL.toolbarButton)});
    return {
      index: i,
      name: t.name,
      streams: vids.map((v) => {
        const r = v.getBoundingClientRect();
        return {
          native: v.videoWidth + 'x' + v.videoHeight,
          box: Math.round(r.width) + 'x' + Math.round(r.height),
          hidden: r.width < 2 || r.height < 2,
          paused: v.paused,
          megapixels: +((v.videoWidth * v.videoHeight) / 1e6).toFixed(2),
        };
      }),
      modeCount: modes.length,
      toolbarCount: toolbar.length,
      fitButtonCount: t.el.querySelectorAll(${JSON.stringify(SEL.fitButton)}).length,
    };
  };
`;

// ── Main-process plumbing ─────────────────────────────────────────────────────

/** Runs a script in the live page and returns its result. */
async function run(script, logger, label) {
  const { BrowserWindow } = require('electron');
  const win = BrowserWindow.getAllWindows()[0];
  if (!win) {
    if (logger) logger.log('app', `[tiles] ${label}: no window`);
    return { ok: false, error: 'no window' };
  }
  try {
    const result = await win.webContents.executeJavaScript(script, true);
    return { ok: true, result };
  } catch (e) {
    if (logger) logger.log('app', `[tiles] ${label} failed: ${e && e.message}`);
    return { ok: false, error: (e && e.message) || 'script error' };
  }
}

/** Enumerates the tiles currently on screen. */
async function listTiles(logger) {
  const script = `(() => {
    ${TILE_FINDER}
    ${TILE_SUMMARY}
    return upvTileEls().map(upvSummarise);
  })()`;
  return run(script, logger, 'list');
}

/**
 * Selects a camera mode on one tile.
 * @param {number} tileIndex index from listTiles()
 * @param {number} modeIndex 0-based position in that tile's mode selector
 */
async function setTileMode(tileIndex, modeIndex, logger) {
  const script = `(() => {
    ${TILE_FINDER}
    ${REVEAL_HELPER}
    ${CLICK_HELPER}
    const t = upvTileEls()[${Number(tileIndex)}];
    if (!t) return { ok: false, error: 'tile not found' };
    const modes = t.el.querySelectorAll(${JSON.stringify(SEL.modeSelector)} + ' button');
    if (!modes.length) return { ok: false, error: 'this tile has no camera modes' };
    const btn = modes[${Number(modeIndex)}];
    if (!btn) return { ok: false, error: 'mode out of range (' + modes.length + ' available)' };
    const unreveal = upvReveal(t.el);
    let clicked = false;
    try { clicked = upvClick(btn); } finally { setTimeout(unreveal, 600); }
    return { ok: clicked, tile: t.name, mode: ${Number(modeIndex)}, of: modes.length };
  })()`;
  const res = await run(script, logger, 'setTileMode');
  if (logger && res.ok) {
    logger.log(
      'app',
      `[tiles] mode ${modeIndex} on tile ${tileIndex}: ${JSON.stringify(res.result)}`,
    );
  }
  return res;
}

/**
 * Toggles a tile's picture-fit button ("Fit to Window" / native).
 * @param {number} tileIndex index from listTiles()
 * @param {number} [buttonIndex] which fit control; defaults to the first
 */
async function toggleTileAspect(tileIndex, buttonIndex, logger) {
  const bi = Number.isInteger(buttonIndex) ? buttonIndex : 0;
  const script = `(() => {
    ${TILE_FINDER}
    ${REVEAL_HELPER}
    ${CLICK_HELPER}
    const t = upvTileEls()[${Number(tileIndex)}];
    if (!t) return { ok: false, error: 'tile not found' };
    const btns = t.el.querySelectorAll(${JSON.stringify(SEL.fitButton)});
    if (!btns.length) return { ok: false, error: 'this tile has no fit control' };
    const btn = btns[${bi}];
    if (!btn) return { ok: false, error: 'button out of range (' + btns.length + ' available)' };
    const v = t.el.querySelector('video');
    const before = v
      ? Math.round(v.getBoundingClientRect().width) + 'x' + Math.round(v.getBoundingClientRect().height)
      : null;
    const unreveal = upvReveal(t.el);
    let clicked = false;
    try { clicked = upvClick(btn); } finally { setTimeout(unreveal, 600); }
    return { ok: clicked, tile: t.name, boxBefore: before, of: btns.length };
  })()`;
  return run(script, logger, 'toggleTileAspect');
}

/**
 * Measures real decode work per stream over a sample window.
 *
 * Reports megapixels per SECOND, not per frame. Streams run at very different
 * frame rates - a 3fps 8MP stream and a 30fps 0.23MP stream look similar
 * per-frame but differ hugely per-second - and per-second is what costs CPU.
 *
 * @param {number} [sampleMs] sample window (1000-20000), default 5000
 */
async function measureStreams(sampleMs, logger) {
  const ms = Math.min(Math.max(Number(sampleMs) || 5000, 1000), 20000);
  const script = `(async () => {
    const vids = Array.from(document.querySelectorAll('video'));
    const frames = (v) => (v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality().totalVideoFrames : 0);
    const t0 = vids.map(frames);
    await new Promise((r) => setTimeout(r, ${ms}));
    const rows = vids.map((v, i) => {
      const fps = (frames(v) - t0[i]) / (${ms} / 1000);
      const r = v.getBoundingClientRect();
      return {
        native: v.videoWidth + 'x' + v.videoHeight,
        box: Math.round(r.width) + 'x' + Math.round(r.height),
        hidden: r.width < 2 || r.height < 2,
        paused: v.paused,
        fps: +fps.toFixed(1),
        mpPerSec: +((v.videoWidth * v.videoHeight * fps) / 1e6).toFixed(1),
      };
    });
    rows.sort((a, b) => b.mpPerSec - a.mpPerSec);
    const total = rows.reduce((s, r) => s + r.mpPerSec, 0);
    const wasted = rows.filter((r) => r.hidden && !r.paused).reduce((s, r) => s + r.mpPerSec, 0);
    return {
      sampleMs: ${ms},
      totalMpPerSec: +total.toFixed(1),
      wastedMpPerSec: +wasted.toFixed(1),
      wastedPercent: total ? Math.round((wasted / total) * 100) : 0,
      rows,
    };
  })()`;
  return run(script, logger, 'measureStreams');
}

/**
 * Dumps tile and control structure so selectors can be re-derived after a
 * Protect update. Deliberately verbose - a diagnostic, not a hot path.
 */
async function inspectTiles(logger) {
  const script = `(() => {
    ${TILE_FINDER}
    return {
      protectVersionHint: (document.body.innerText.match(/Protect\\s+\\d+\\.\\d+\\.\\d+/) || [null])[0],
      selectors: ${JSON.stringify(SEL)},
      tiles: upvTileEls().map((t, i) => ({
        index: i,
        name: t.name,
        classes: (t.el.className || '').toString().slice(0, 120),
        videos: t.el.querySelectorAll('video').length,
        buttons: [...t.el.querySelectorAll('button,[role=button]')].map((b) => {
          const r = b.getBoundingClientRect();
          const p = b.querySelector('svg path');
          return {
            cls: (b.className || '').toString().slice(0, 90),
            parent: (b.parentElement ? b.parentElement.className : '').toString().slice(0, 90),
            testid: b.dataset.testid || null,
            dataId: b.dataset.id || null,
            aria: b.getAttribute('aria-label') || b.title || null,
            text: (b.innerText || '').trim().slice(0, 24),
            iconPath: p ? (p.getAttribute('d') || '').slice(0, 40) : null,
            x: Math.round(r.x), y: Math.round(r.y),
          };
        }),
      })),
    };
  })()`;
  return run(script, logger, 'inspect');
}

// ── Idle-stream watcher (runs in the page's MAIN world) ───────────────────────
//
// WHY IT LIVES HERE AND NOT IN preload.js
// ---------------------------------------
// The first version ran in the preload's isolated world. Isolated worlds share
// the DOM but NOT JavaScript, so it could call video.pause() - which really does
// stop the media - but could not stop Protect's own player calling play() again
// a moment later. Measured on the Pi:
//
//   08:35:52  paused hidden stream (3264x2448 in 0x0)
//   08:35:56  paused hidden stream (3264x2448 in 0x0)      ... six times ...
//   08:36:16  keeps restarting while hidden - leaving it alone
//
// Injecting into the main world lets us replace `play` on that one element with
// a no-op while it is hidden, so Protect's resume attempts do nothing, and
// restore the real method the moment the element has a size again. The override
// is a per-element own property, deleted on restore - the prototype is never
// touched, and no other video is affected.

const IDLE_WATCHER_SRC = `
  const CFG = { intervalMs: 4000, graceChecks: 3, minPx: 2 };

  const upvHidden = (v) => {
    const r = v.getBoundingClientRect();
    if (r.width < CFG.minPx || r.height < CFG.minPx) return true;
    const cs = window.getComputedStyle(v);
    return cs.display === 'none' || cs.visibility === 'hidden';
  };
  const upvDesc = (v) => {
    const r = v.getBoundingClientRect();
    return v.videoWidth + 'x' + v.videoHeight + ' in ' + Math.round(r.width) + 'x' + Math.round(r.height);
  };
  // Neutralise play() for this element only. Own property, so delete restores
  // the prototype method untouched.
  const upvSuppress = (v) => {
    if (v.__upvOrigPlay) return;
    v.__upvOrigPlay = HTMLMediaElement.prototype.play.bind(v);
    v.play = function () { return Promise.resolve(); };
  };
  const upvRestore = (v) => {
    if (!v.__upvOrigPlay) return;
    const real = v.__upvOrigPlay;
    delete v.play;
    delete v.__upvOrigPlay;
    try { const p = real(); if (p && p.catch) p.catch(() => {}); } catch (_) {}
  };

  const upvMakeWatcher = () => {
    const state = new WeakMap();
    const stats = { paused: 0, resumed: 0, reasserted: 0 };
    const sweep = () => {
      for (const v of Array.from(document.querySelectorAll('video'))) {
        let e = state.get(v);
        if (!e) { e = { n: 0, ours: false }; state.set(v, e); }
        if (!upvHidden(v)) {
          e.n = 0;
          if (e.ours) {
            e.ours = false;
            upvRestore(v);
            stats.resumed++;
            console.log('[upv] idle-streams: resumed now-visible stream (' + upvDesc(v) + ')');
          }
          continue;
        }
        e.n++;
        if (e.n < CFG.graceChecks) continue;
        if (!e.ours) {
          upvSuppress(v);
          v.pause();
          e.ours = true;
          stats.paused++;
          console.log('[upv] idle-streams: paused + suppressed hidden stream (' + upvDesc(v) + ')');
        } else if (!v.paused) {
          // Something bypassed the override; stop it again, quietly.
          v.pause();
          stats.reasserted++;
        }
      }
    };
    return {
      stats: () => Object.assign({}, stats, { watching: true }),
      sweep,
      timer: setInterval(sweep, CFG.intervalMs),
      stop() {
        if (this.timer) { clearInterval(this.timer); this.timer = null; }
        for (const v of Array.from(document.querySelectorAll('video'))) upvRestore(v);
      },
    };
  };
`;

/** Starts or stops the main-world idle-stream watcher. */
async function setIdlePause(enabled, logger) {
  const script = enabled
    ? `(() => {
        ${IDLE_WATCHER_SRC}
        if (window.__upvIdle && window.__upvIdle.timer) {
          return { ok: true, already: true, stats: window.__upvIdle.stats() };
        }
        window.__upvIdle = upvMakeWatcher();
        console.log('[upv] idle-streams: main-world watcher started (every ' + CFG.intervalMs + 'ms)');
        return { ok: true, started: true, stats: window.__upvIdle.stats() };
      })()`
    : `(() => {
        if (!window.__upvIdle) return { ok: true, already: true };
        window.__upvIdle.stop();
        const s = window.__upvIdle.stats();
        window.__upvIdle = null;
        console.log('[upv] idle-streams: watcher stopped');
        return { ok: true, stopped: true, stats: s };
      })()`;
  const res = await run(script, logger, 'setIdlePause');
  if (logger && res.ok) {
    logger.log('app', `[idle] watcher ${enabled ? 'on' : 'off'}: ${JSON.stringify(res.result)}`);
  }
  return res;
}

/** Reads the watcher's counters. */
async function idlePauseStats(logger) {
  const script = `(() => (window.__upvIdle
    ? { ok: true, stats: window.__upvIdle.stats() }
    : { ok: true, stats: { paused: 0, resumed: 0, reasserted: 0, watching: false } }))()`;
  return run(script, logger, 'idlePauseStats');
}

module.exports = {
  listTiles,
  setTileMode,
  toggleTileAspect,
  measureStreams,
  inspectTiles,
  setIdlePause,
  idlePauseStats,
  SEL,
};
