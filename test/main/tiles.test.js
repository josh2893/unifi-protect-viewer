'use strict';

/**
 * @file test/main/tiles.test.js
 * @description Tests for src/main/tiles.js
 *
 * tiles.js builds JavaScript as STRINGS and hands them to
 * webContents.executeJavaScript. A typo in a template literal would not fail
 * here - it would fail silently on the Pi. So these tests do two things:
 *
 *   1. Assert every generated script parses as valid JavaScript.
 *   2. EXECUTE the generated scripts in a vm against a DOM stub modelled on the
 *      real Protect 7.2.105 markup measured from a live dashboard, including
 *      the G6 Entry doorbell tile with its hidden 0x0 package-camera stream.
 */

const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { Module } = require('node:module');

// ── Load tiles.js with electron stubbed ──────────────────────────────────────

let captured = [];
const fakeWin = {
  webContents: {
    executeJavaScript: (src) => {
      captured.push(src);
      return Promise.resolve('stubbed');
    },
  },
};
let windows = [fakeWin];

// tiles.js requires('electron') LAZILY, inside run(), so the stub has to stay
// installed for the lifetime of this file - not just across the initial
// require. Each test file runs in its own process, so leaving it is safe.
const originalLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'electron') return { BrowserWindow: { getAllWindows: () => windows } };
  return originalLoad.call(this, request, ...rest);
};
const tiles = require('../../src/main/tiles');

// ── Minimal DOM stub ─────────────────────────────────────────────────────────
// Supports exactly the selector forms tiles.js uses.

function el(opts) {
  const e = {
    classes: opts.classes || [],
    innerText: opts.innerText || '',
    // textContent mirrors innerText unless overridden. The kiosk case sets
    // innerText:'' with textContent present, because innerText is layout-aware
    // and returns '' for CSS-hidden text while textContent does not.
    textContent: opts.textContent !== undefined ? opts.textContent : opts.innerText || '',
    children: opts.children || [],
    tag: opts.tag || 'div',
    role: opts.role || null,
    dataset: opts.dataset || {},
    attrs: opts.attrs || {},
    rect: opts.rect || { x: 0, y: 0, width: 100, height: 50 },
    videoWidth: opts.videoWidth || 0,
    videoHeight: opts.videoHeight || 0,
    paused: opts.paused === true,
    parentElement: null,
  };
  e.className = e.classes.join(' ');
  e.getBoundingClientRect = () => ({
    ...e.rect,
    x: e.rect.x,
    y: e.rect.y,
    width: e.rect.width,
    height: e.rect.height,
  });
  e.getAttribute = (k) => (k === 'class' ? e.className : (e.attrs[k] ?? null));
  e.title = e.attrs.title || '';
  e.children.forEach((c) => (c.parentElement = e));
  e.descendants = function () {
    const out = [];
    for (const c of e.children) {
      out.push(c);
      out.push(...c.descendants());
    }
    return out;
  };
  e.matches = (sel) => matchOne(e, sel);
  e.contains = (other) => other === e || e.descendants().includes(other);
  e.querySelectorAll = (sel) => queryAll(e.descendants(), sel);
  e.querySelector = (sel) => e.querySelectorAll(sel)[0] || null;
  // Needed by the click helper's deepest-descendant fallback and by the
  // reveal helper, which creates and removes a <style> element.
  Object.defineProperty(e, 'firstElementChild', {
    get: () => e.children[0] || null,
  });
  e.appendChild = (child) => {
    e.children.push(child);
    child.parentElement = e;
    return child;
  };
  e.setAttribute = (k, v) => {
    e.attrs[k] = v;
    if (k === 'id') e.id = v;
  };
  e.removeAttribute = (k) => {
    delete e.attrs[k];
  };
  e.hasAttribute = (k) => Object.prototype.hasOwnProperty.call(e.attrs, k);
  e.remove = () => {
    const p = e.parentElement;
    if (p) p.children = p.children.filter((c) => c !== e);
    e.parentElement = null;
  };
  return e;
}

function matchOne(node, sel) {
  sel = sel.trim();
  let m;
  if ((m = sel.match(/^(\w+):has\((.+)\)$/))) {
    return node.tag === m[1] && node.descendants().some((child) => matchOne(child, m[2]));
  }
  if ((m = sel.match(/^(\w+)\[([\w-]+)="([^"]+)"\]$/))) {
    return node.tag === m[1] && node.getAttribute(m[2]) === m[3];
  }
  if ((m = sel.match(/^\[class\^="(.+)"\]$/))) return node.classes.some((c) => c.startsWith(m[1]));
  if ((m = sel.match(/^\[class\*="(.+)"\]$/))) return node.classes.some((c) => c.includes(m[1]));
  if (sel === '[role=button]') return node.role === 'button';
  return node.tag === sel;
}

function queryAll(pool, sel) {
  // comma-separated alternatives
  if (sel.includes(',')) {
    const seen = new Set();
    const out = [];
    for (const part of sel.split(',')) {
      for (const n of queryAll(pool, part)) {
        if (!seen.has(n)) {
          seen.add(n);
          out.push(n);
        }
      }
    }
    return out;
  }
  // descendant combinator: "A B"
  const parts = sel.trim().split(/\s+/);
  if (parts.length === 2) {
    const roots = pool.filter((n) => matchOne(n, parts[0]));
    const out = [];
    for (const r of roots) for (const d of r.descendants()) if (matchOne(d, parts[1])) out.push(d);
    return out;
  }
  return pool.filter((n) => matchOne(n, sel));
}

/** Builds a grid matching the real dashboard that was measured. */
function buildDashboard(kioskMode = false) {
  // In kiosk mode the stylesheet sets display:none on the control containers,
  // so the buttons measure 0x0 and cannot be hit-tested. That is exactly what
  // made the first version return a bare "Failed" on the Pi.
  const mkButton = (classes, extra = {}) =>
    el({
      tag: 'button',
      classes,
      rect: kioskMode
        ? { x: 0, y: 0, width: 0, height: 0 }
        : { x: 100, y: 100, width: 24, height: 24 },
      children: [
        el({
          tag: 'svg',
          attrs: { 'data-icon': extra.icon || 'PlaybackIcon' },
          children: [el({ tag: 'path', attrs: { d: 'M3 15V5h14v10H3Z' } })],
        }),
      ],
      ...extra,
    });

  const mkVideo = (w, h, boxW, boxH, paused = false) =>
    el({
      tag: 'video',
      videoWidth: w,
      videoHeight: h,
      paused,
      rect: { x: 0, y: 0, width: boxW, height: boxH },
    });

  const VP = ['liveview__Viewport-xf5wrh-0', 'eLqgNw'];

  // Protect nests TWO matching viewport elements per camera. Model that, so the
  // "outermost wins" logic is actually exercised.
  const nest = (inner, text, kiosk) =>
    el({
      classes: VP,
      innerText: kiosk ? '' : text,
      textContent: text,
      children: [
        el({ classes: VP, innerText: kiosk ? '' : text, textContent: text, children: inner }),
      ],
    });

  // Ordinary camera: one stream, no mode selector, one toolbar button.
  const plain = (name, kiosk) =>
    nest(
      [mkVideo(640, 360, 401, 225), mkButton(['ToolbarButton-pofv3w-0', 'cvKALR'])],
      name,
      kiosk,
    );

  // Doorbell: two streams (one hidden at 0x0), three modes, two toolbar buttons.
  const doorbell = (kiosk) =>
    nest(
      [
        mkVideo(352, 480, 401, 225),
        mkVideo(3264, 2448, 0, 0),
        el({
          classes: ['CameraStreamSelector__Root-sc-9f1obv-0', 'kaCCCC'],
          children: [
            mkButton(['icon', 'button__ozknAMlV']),
            mkButton(['icon', 'button__ozknAMlV']),
            mkButton(['icon', 'button__ozknAMlV']),
          ],
        }),
        mkButton(['ToolbarButton-pofv3w-0', 'cvKALR']),
        mkButton(['ToolbarButton-pofv3w-0', 'cvKALR'], { icon: 'ExpandIcon' }),
      ],
      '17B Front Gate - Entry Talk',
      kiosk,
    );

  return el({
    classes: ['liveview__Viewports-xf5wrh-3'],
    children: [
      plain('19-NIM - Side Gate', kioskMode),
      doorbell(kioskMode),
      plain('17B-NIM - Back Patio North', kioskMode),
    ],
  });
}

function makeContext(kioskMode = false) {
  const root = buildDashboard(kioskMode);
  const all = [root, ...root.descendants()];
  const head = el({ tag: 'head' });
  const document = {
    querySelectorAll: (sel) => queryAll(all, sel),
    querySelector: (sel) => queryAll(all, sel)[0] || null,
    body: { innerText: 'Protect 7.2.105 UniFi OS 5.1.31', offsetHeight: 900 },
    head,
    createElement: (tag) => el({ tag }),
    getElementById: (id) => head.children.find((c) => c.id === id) || null,
    // The kiosk hides the controls, so hit-testing finds nothing. Returning
    // null here exercises the deepest-descendant fallback in upvClick.
    elementFromPoint: () => null,
  };
  const clicks = [];
  class FakeEvent {
    constructor(type, init) {
      this.type = type;
      if (init) {
        this.clientX = init.clientX;
        this.clientY = init.clientY;
        this.bubbles = init.bubbles;
      }
    }
  }
  const ctx = {
    document,
    window: { getComputedStyle: () => ({ display: 'block', visibility: 'visible' }) },
    PointerEvent: FakeEvent,
    MouseEvent: FakeEvent,
    console,
    setTimeout,
    clicks,
  };
  // record dispatches on every node
  for (const n of all)
    n.dispatchEvent = (e) =>
      clicks.push({ node: n, type: e.type, clientX: e.clientX, clientY: e.clientY });
  ctx.window.document = document;
  return { ctx: vm.createContext(ctx), clicks };
}

async function scriptFor(fn) {
  captured = [];
  await fn();
  return captured[0];
}

// ─────────────────────────────────────────────────────────────────────────────

describe('tiles.js – generated scripts are valid JavaScript', () => {
  const cases = [
    ['listTiles', () => tiles.listTiles(null)],
    ['setTileMode', () => tiles.setTileMode(0, 1, null)],
    ['toggleTileAspect', () => tiles.toggleTileAspect(1, 0, null)],
    ['measureStreams', () => tiles.measureStreams(3000, null)],
    ['inspectTiles', () => tiles.inspectTiles(null)],
    ['setIdlePause on', () => tiles.setIdlePause(true, null)],
    ['setIdlePause off', () => tiles.setIdlePause(false, null)],
    ['idlePauseStats', () => tiles.idlePauseStats(null)],
  ];
  for (const [name, fn] of cases) {
    test(`${name} produces parseable source`, async () => {
      const src = await scriptFor(fn);
      assert.doesNotThrow(() => new vm.Script(src), `${name} generated invalid JS`);
    });
  }
});

describe('tiles.js – listTiles against a Protect-shaped DOM', () => {
  let result;
  beforeEach(async () => {
    const src = await scriptFor(() => tiles.listTiles(null));
    const { ctx } = makeContext();
    result = vm.runInContext(src, ctx);
  });

  test('finds every tile', () => {
    assert.equal(result.length, 3);
  });

  test('tiles are labelled positionally, not by scraped text', () => {
    // Scraping is unreliable on a kiosk: innerText is '' for CSS-hidden text and
    // textContent picks up whatever stray label is not hidden (on a G6 Entry
    // that was the talk button, so the doorbell showed as "Talk").
    assert.equal(Array.from(result, (t) => t.name).join(' | '), 'Tile 1 | Tile 2 | Tile 3');
  });

  test('doorbell reports two streams; plain cameras one', () => {
    assert.equal(result[1].streams.length, 2);
    assert.equal(result[0].streams.length, 1);
  });

  test('the 0x0 package stream is flagged hidden', () => {
    const hidden = result[1].streams.filter((s) => s.hidden);
    assert.equal(hidden.length, 1);
    assert.equal(hidden[0].native, '3264x2448');
    assert.equal(hidden[0].megapixels, 7.99);
  });

  test('a visible stream is not flagged hidden', () => {
    assert.equal(result[1].streams.find((s) => s.native === '352x480').hidden, false);
  });

  test('only the doorbell advertises camera modes', () => {
    assert.equal(result[1].modeCount, 3);
    assert.equal(result[0].modeCount, 0);
    assert.equal(result[2].modeCount, 0);
  });

  test('toolbar buttons are counted per tile', () => {
    assert.equal(result[1].toolbarCount, 2);
    assert.equal(result[0].toolbarCount, 1);
  });

  test('only advertises fit when the tile has its fit control', () => {
    assert.equal(result[1].fitButtonCount, 1);
    assert.equal(result[0].fitButtonCount, 0);
    assert.equal(result[2].fitButtonCount, 0);
  });
});

describe('tiles.js – kiosk DOM, where tile text is hidden by CSS', () => {
  // REGRESSION: the first version keyed tiles off innerText. innerText is
  // layout-aware and returns '' for CSS-hidden text, and the kiosk stylesheet
  // hides the tile overlays - so on the actual Pi every tile was filtered out
  // and the Tiles tab reported "No tiles found". It worked in a desktop browser
  // only because the names were visible there.
  let result;
  beforeEach(async () => {
    const src = await scriptFor(() => tiles.listTiles(null));
    const { ctx } = makeContext(true); // kiosk: innerText '' everywhere
    result = vm.runInContext(src, ctx);
  });

  test('still finds every tile when innerText is empty', () => {
    assert.equal(result.length, 3, 'tiles must not depend on visible text');
  });

  test('labels stay positional and stable on a kiosk', () => {
    assert.equal(Array.from(result, (t) => t.name).join(' | '), 'Tile 1 | Tile 2 | Tile 3');
  });

  test('controls are still discovered', () => {
    assert.equal(result[1].modeCount, 3);
    assert.equal(result[1].toolbarCount, 2);
  });

  test('the hidden 8MP stream is still flagged', () => {
    const hidden = result[1].streams.filter((s) => s.hidden);
    assert.equal(hidden.length, 1);
    assert.equal(hidden[0].native, '3264x2448');
  });

  test('mode switching works on a kiosk tile with 0x0 hidden buttons', async () => {
    // REGRESSION: the click helper used to bail out on a zero-size rect and
    // return ok:false with no error, surfacing in the UI as a bare "Failed".
    const src = await scriptFor(() => tiles.setTileMode(1, 1, null));
    const { ctx, clicks } = makeContext(true);
    const out = vm.runInContext(src, ctx);
    assert.equal(out.ok, true, 'a hidden control must still be clickable');
    assert.equal(out.of, 3);
    const types = clicks.map((c) => c.type);
    for (const needed of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      assert.ok(types.includes(needed), `missing ${needed}`);
    }
  });

  test('the reveal stylesheet is injected before clicking', async () => {
    const src = await scriptFor(() => tiles.setTileMode(1, 1, null));
    const { ctx } = makeContext(true);
    vm.runInContext(src, ctx);
    const style = ctx.document.getElementById('__upv_tiles_reveal');
    assert.ok(style, 'controls must be measurable before the click');
    assert.match(style.textContent, /LiveViewGridSlot__PlayerOptions/);
    assert.match(style.textContent, /CameraStreamSelector__Root/);
  });

  test('the reveal is invisible and scoped to one tile', async () => {
    // REGRESSION: the rule was global and used opacity:1, so every tile's
    // overlay flashed on screen for 600ms whenever any tile was switched.
    const src = await scriptFor(() => tiles.setTileMode(1, 1, null));
    const { ctx } = makeContext(true);
    vm.runInContext(src, ctx);
    const style = ctx.document.getElementById('__upv_tiles_reveal');
    assert.match(style.textContent, /opacity:0!important/, 'must not draw the controls');
    assert.ok(
      !/opacity:1/.test(style.textContent),
      'nothing in the reveal may make a control visible',
    );
    // Every selector must be scoped to the marked tile.
    for (const sel of style.textContent.split('{')[0].split(',')) {
      assert.match(sel.trim(), /^\[data-upv-reveal\]/, `unscoped selector: ${sel}`);
    }
  });

  test('synthetic coordinates never land at (0,0)', async () => {
    // REGRESSION: a display:none control reports 0x0 at position (0,0), and the
    // click helper used that rect's centre for clientX/clientY. Protect saw a
    // hover at the top-left of the screen - inside tile 1 - and showed tile 1's
    // overlay whenever ANY tile was switched.
    const src = await scriptFor(() => tiles.setTileMode(1, 1, null));
    const { ctx, clicks } = makeContext(true);
    // Give the tile a real rect; the buttons inside it stay 0x0 as on a kiosk.
    const tops = ctx.document
      .querySelectorAll('[class^="liveview__Viewport-"]')
      .filter(
        (t) =>
          !t.parentElement ||
          !t.parentElement.classes.some((c) => c.startsWith('liveview__Viewport-')),
      );
    tops.forEach((t, i) => {
      t.rect = { x: 400 * i, y: 200, width: 400, height: 225 };
    });
    vm.runInContext(src, ctx);
    const withCoords = clicks.filter((c) => c.clientX !== undefined);
    assert.ok(withCoords.length > 0, 'events should carry coordinates');
    assert.ok(
      withCoords.every((c) => c.clientX !== 0 || c.clientY !== 0),
      'no event may be dispatched at (0,0)',
    );
  });

  test('only the targeted tile is marked for reveal', async () => {
    const src = await scriptFor(() => tiles.setTileMode(1, 1, null));
    const { ctx } = makeContext(true);
    vm.runInContext(src, ctx);
    const tilesEls = ctx.document.querySelectorAll('[class^="liveview__Viewport-"]');
    const marked = tilesEls.filter((t) => t.hasAttribute && t.hasAttribute('data-upv-reveal'));
    assert.equal(marked.length, 1, 'exactly one tile may carry the reveal marker');
  });

  test('picture-fit also works with hidden controls', async () => {
    const src = await scriptFor(() => tiles.toggleTileAspect(1, 0, null));
    const { ctx, clicks } = makeContext(true);
    const out = vm.runInContext(src, ctx);
    assert.equal(out.ok, true);
    assert.ok(clicks.some((c) => c.type === 'click'));
  });
});

describe('tiles.js – nested viewports', () => {
  test('picks the outermost of each nested pair, not both', async () => {
    const src = await scriptFor(() => tiles.listTiles(null));
    const { ctx } = makeContext();
    const out = vm.runInContext(src, ctx);
    // Three cameras, each rendered as two nested matching elements.
    assert.equal(out.length, 3, 'nested duplicates must collapse to one tile each');
  });
});

describe('tiles.js – setTileMode against a Protect-shaped DOM', () => {
  test('dispatches a full pointer sequence, not a bare click', async () => {
    const src = await scriptFor(() => tiles.setTileMode(1, 1, null));
    const { ctx, clicks } = makeContext();
    const out = vm.runInContext(src, ctx);
    assert.equal(out.ok, true);
    assert.equal(out.mode, 1);
    assert.equal(out.of, 3);
    const types = clicks.map((c) => c.type);
    for (const needed of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      assert.ok(types.includes(needed), `missing ${needed} in ${types.join(',')}`);
    }
  });

  test('sends leave events so no tooltip is stranded on screen', async () => {
    // REGRESSION: the sequence entered (pointerover/mouseover) but never left,
    // so React kept the picture-fit tooltip up permanently. On a kiosk there is
    // no real mouse to move away and dismiss it - "Actual View" sat over the
    // first tile indefinitely.
    const src = await scriptFor(() => tiles.setTileMode(1, 1, null));
    const { ctx, clicks } = makeContext();
    vm.runInContext(src, ctx);
    const types = clicks.map((c) => c.type);
    for (const needed of ['pointerout', 'mouseout', 'pointerleave', 'mouseleave']) {
      assert.ok(types.includes(needed), `missing ${needed} in ${types.join(',')}`);
    }
    assert.ok(
      types.lastIndexOf('click') < types.indexOf('mouseleave'),
      'leave events must come after the click',
    );
  });

  test('rejects a mode index the tile does not have', async () => {
    const src = await scriptFor(() => tiles.setTileMode(1, 9, null));
    const { ctx } = makeContext();
    const out = vm.runInContext(src, ctx);
    assert.equal(out.ok, false);
    assert.match(out.error, /out of range/);
  });

  test('reports tiles that have no camera modes', async () => {
    const src = await scriptFor(() => tiles.setTileMode(0, 0, null));
    const { ctx } = makeContext();
    const out = vm.runInContext(src, ctx);
    assert.equal(out.ok, false);
    assert.match(out.error, /no camera modes/);
  });

  test('reports a tile index that does not exist', async () => {
    const src = await scriptFor(() => tiles.setTileMode(99, 0, null));
    const { ctx } = makeContext();
    const out = vm.runInContext(src, ctx);
    assert.equal(out.ok, false);
    assert.match(out.error, /tile not found/);
  });
});

describe('tiles.js – toggleTileAspect against a Protect-shaped DOM', () => {
  test('clicks the fit button when playback precedes it on Protect 7.4', async () => {
    const src = await scriptFor(() => tiles.toggleTileAspect(1, 0, null));
    const { ctx, clicks } = makeContext();
    const out = vm.runInContext(src, ctx);
    assert.equal(out.ok, true);
    assert.equal(out.of, 1);
    assert.equal(out.boxBefore, '401x225');
    assert.ok(clicks.some((c) => c.type === 'click'));
    const fit = ctx.document.querySelector('button:has(svg[data-icon="ExpandIcon"])');
    assert.ok(clicks.filter((c) => c.type === 'click').every((c) => fit.contains(c.node)));
  });

  test('rejects an unavailable fit-button index', async () => {
    const src = await scriptFor(() => tiles.toggleTileAspect(1, 5, null));
    const { ctx } = makeContext();
    const out = vm.runInContext(src, ctx);
    assert.equal(out.ok, false);
    assert.match(out.error, /out of range/);
  });

  test('recognises the Contract icon after the fit has been toggled', async () => {
    const src = await scriptFor(() => tiles.toggleTileAspect(1, 0, null));
    const { ctx, clicks } = makeContext();
    ctx.document.querySelector('svg[data-icon="ExpandIcon"]').setAttribute('data-icon', 'ContractIcon');
    const out = vm.runInContext(src, ctx);
    assert.equal(out.ok, true);
    assert.ok(clicks.some((c) => c.type === 'click'));
  });

  test('reports a tile without fit controls without clicking playback', async () => {
    const src = await scriptFor(() => tiles.toggleTileAspect(0, 0, null));
    const { ctx, clicks } = makeContext();
    const out = vm.runInContext(src, ctx);
    assert.equal(out.ok, false);
    assert.match(out.error, /no fit control/);
    assert.equal(clicks.length, 0);
  });
});

describe('tiles.js – inspectTiles against a Protect-shaped DOM', () => {
  test('reports the Protect version and per-tile button detail', async () => {
    const src = await scriptFor(() => tiles.inspectTiles(null));
    const { ctx } = makeContext();
    const out = vm.runInContext(src, ctx);
    assert.equal(out.protectVersionHint, 'Protect 7.2.105');
    assert.equal(out.tiles.length, 3);
    assert.ok(out.tiles[1].buttons.length >= 5);
    assert.ok(out.tiles[1].buttons.every((b) => 'iconPath' in b && 'cls' in b));
  });

  test('echoes the selectors in use so drift is visible', async () => {
    const src = await scriptFor(() => tiles.inspectTiles(null));
    const { ctx } = makeContext();
    const out = vm.runInContext(src, ctx);
    assert.equal(out.selectors.modeSelector, tiles.SEL.modeSelector);
  });
});

describe('tiles.js – idle-stream watcher runs in the main world', () => {
  // REGRESSION: the watcher first lived in preload.js, i.e. an isolated world.
  // It could pause() the media but could not stop Protect's player calling
  // play() again, because JS properties do not cross worlds. On the Pi:
  //   08:35:52 paused ... (x6) ... 08:36:16 keeps restarting - leaving it alone
  // Running in the main world lets it neutralise play() on that one element.

  // Model a media element properly: play/pause live on a prototype, so the
  // script's `delete v.play` restores the real method exactly as in a browser.
  function mediaContext() {
    const proto = {
      play() {
        this.paused = false;
        this.realPlays = (this.realPlays || 0) + 1;
        return Promise.resolve();
      },
      pause() {
        this.paused = true;
        this.pauses = (this.pauses || 0) + 1;
      },
    };
    const mkVid = (w, h, boxW, boxH) => {
      const v = Object.create(proto);
      Object.assign(v, { videoWidth: w, videoHeight: h, paused: false, box: { w: boxW, h: boxH } });
      v.getBoundingClientRect = () => ({ width: v.box.w, height: v.box.h, x: 0, y: 0 });
      return v;
    };
    const hiddenPkg = mkVid(3264, 2448, 0, 0);
    const visible = mkVid(640, 360, 401, 225);
    const timers = [];
    const ctx = {
      HTMLMediaElement: { prototype: proto },
      document: { querySelectorAll: () => [hiddenPkg, visible] },
      window: { getComputedStyle: () => ({ display: 'block', visibility: 'visible' }) },
      console: { log: () => {} },
      setInterval: (fn, ms) => {
        timers.push({ fn, ms });
        return timers.length;
      },
      clearInterval: () => {},
      WeakMap,
      Array,
      Object,
      Math,
      Promise,
    };
    ctx.window.window = ctx.window;
    return { ctx: vm.createContext(ctx), hiddenPkg, visible, timers };
  }

  test('installs the watcher and reports it running', async () => {
    const src = await scriptFor(() => tiles.setIdlePause(true, null));
    const { ctx } = mediaContext();
    const out = vm.runInContext(src, ctx);
    assert.equal(out.ok, true);
    assert.equal(out.started, true);
    assert.equal(out.stats.watching, true);
  });

  test('pauses the hidden 8MP stream after the grace period, not before', async () => {
    const src = await scriptFor(() => tiles.setIdlePause(true, null));
    const { ctx, hiddenPkg } = mediaContext();
    vm.runInContext(src, ctx);
    const w = ctx.window.__upvIdle || vm.runInContext('window.__upvIdle', ctx);
    w.sweep();
    w.sweep();
    assert.equal(hiddenPkg.paused, false, 'must tolerate transient layout');
    w.sweep();
    assert.equal(hiddenPkg.paused, true);
  });

  test('a resume attempt by the page is defeated', async () => {
    const src = await scriptFor(() => tiles.setIdlePause(true, null));
    const { ctx, hiddenPkg } = mediaContext();
    vm.runInContext(src, ctx);
    const w = vm.runInContext('window.__upvIdle', ctx);
    for (let i = 0; i < 3; i++) w.sweep();
    assert.equal(hiddenPkg.paused, true);

    // This is exactly what Protect does, and what defeated the old watcher.
    hiddenPkg.play();
    assert.equal(hiddenPkg.paused, true, 'play() must be a no-op while hidden');
    assert.equal(hiddenPkg.realPlays, undefined, 'the real play must never run');
  });

  test('the visible stream is never touched', async () => {
    const src = await scriptFor(() => tiles.setIdlePause(true, null));
    const { ctx, visible } = mediaContext();
    vm.runInContext(src, ctx);
    const w = vm.runInContext('window.__upvIdle', ctx);
    for (let i = 0; i < 6; i++) w.sweep();
    assert.equal(visible.paused, false);
    assert.equal(visible.pauses, undefined);
    assert.ok(
      !Object.prototype.hasOwnProperty.call(visible, 'play'),
      'no override on a visible video',
    );
  });

  test('regaining a size restores the real play() and resumes', async () => {
    const src = await scriptFor(() => tiles.setIdlePause(true, null));
    const { ctx, hiddenPkg } = mediaContext();
    vm.runInContext(src, ctx);
    const w = vm.runInContext('window.__upvIdle', ctx);
    for (let i = 0; i < 3; i++) w.sweep();
    assert.equal(hiddenPkg.paused, true);

    hiddenPkg.box = { w: 98, h: 74 }; // Protect shows the inset again
    w.sweep();
    assert.equal(hiddenPkg.paused, false, 'must resume when visible again');
    assert.equal(hiddenPkg.realPlays, 1, 'the real play must be restored and called');
    assert.ok(!Object.prototype.hasOwnProperty.call(hiddenPkg, 'play'), 'override removed');
  });

  test('stopping restores every suppressed stream', async () => {
    const startSrc = await scriptFor(() => tiles.setIdlePause(true, null));
    const { ctx, hiddenPkg } = mediaContext();
    vm.runInContext(startSrc, ctx);
    const w = vm.runInContext('window.__upvIdle', ctx);
    for (let i = 0; i < 3; i++) w.sweep();
    assert.equal(hiddenPkg.paused, true);

    const stopSrc = await scriptFor(() => tiles.setIdlePause(false, null));
    const out = vm.runInContext(stopSrc, ctx);
    assert.equal(out.stopped, true);
    assert.equal(hiddenPkg.paused, false, 'stopping must not leave streams dead');
  });
});

describe('tiles.js – no window', () => {
  test('every entry point fails soft when there is no window', async () => {
    windows = [];
    for (const fn of [
      () => tiles.listTiles(null),
      () => tiles.setTileMode(0, 0, null),
      () => tiles.toggleTileAspect(0, 0, null),
      () => tiles.measureStreams(1000, null),
      () => tiles.inspectTiles(null),
      () => tiles.setIdlePause(true, null),
      () => tiles.idlePauseStats(null),
    ]) {
      const r = await fn();
      assert.equal(r.ok, false);
      assert.equal(r.error, 'no window');
    }
    windows = [fakeWin];
  });
});
