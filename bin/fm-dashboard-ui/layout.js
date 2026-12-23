// The Now view's widgets: Your move, the fleet, pull requests and crew, tiled by a split tree so
// they always cover the page and never overlap. The pure half (tree checks, moves, resizes, the
// rectangles, the progress-line parser) also loads under Node for tests; the page half places the
// existing sections, draws the gutters and handles dragging, keys and the saved layout.
//
// A tree node is a widget id or { d: 'row' | 'col', k: [{ f, n }, ...] }, where f is the child's
// share of its split. The saved value is { v: 1, tree }.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.FmLayout = api;
}(typeof globalThis === 'undefined' ? this : globalThis, () => {
  'use strict';

  const V = 1;
  const WIDGETS = ['move', 'fleet', 'prs', 'crew'];
  const NAMES = { move: 'Your move', fleet: 'Fleet', prs: 'Pull requests', crew: 'Crew' };
  const MIN = { move: { w: 360, h: 480 }, fleet: { w: 480, h: 160 }, prs: { w: 320, h: 200 }, crew: { w: 320, h: 200 } };
  const MAX_DEPTH = 4;
  const GAP = 12;
  const DEFAULT = { d: 'row', k: [
    { f: 0.36, n: 'move' },
    { f: 0.64, n: { d: 'col', k: [{ f: 0.36, n: 'fleet' }, { f: 0.64, n: { d: 'row', k: [{ f: 0.5, n: 'prs' }, { f: 0.5, n: 'crew' }] } }] } },
  ] };
  // Saved layouts older than V are brought up to date here, one version at a time.
  const MIGRATIONS = {};

  const isLeaf = (n) => typeof n === 'string';
  const clone = (n) => (isLeaf(n) ? n : { d: n.d, k: n.k.map((c) => ({ f: c.f, n: clone(c.n) })) });
  const leaves = (n) => (isLeaf(n) ? [n] : n.k.flatMap((c) => leaves(c.n)));
  const axisOf = (d) => (d === 'row' ? 'w' : 'h');

  // Collapses one-child splits, inlines a child split running the same way, and makes shares sum to 1.
  function tidy(n) {
    if (isLeaf(n)) return n;
    let k = [];
    for (const c of n.k) {
      const t = tidy(c.n);
      if (!isLeaf(t) && t.d === n.d) for (const g of t.k) k.push({ f: c.f * g.f, n: g.n });
      else k.push({ f: c.f, n: t });
    }
    if (k.length === 1) return k[0].n;
    const sum = k.reduce((s, c) => s + c.f, 0);
    k = k.map((c) => ({ f: c.f / sum, n: c.n }));
    return { d: n.d, k };
  }

  // Shape check: returns a clean copy with unknown ids dropped, or null for anything malformed.
  function shape(n, depth) {
    if (isLeaf(n)) return WIDGETS.includes(n) ? n : undefined;
    if (depth >= MAX_DEPTH || !n || typeof n !== 'object' || Array.isArray(n) || (n.d !== 'row' && n.d !== 'col') || !Array.isArray(n.k) || !n.k.length) return null;
    const k = [];
    for (const c of n.k) {
      if (!c || typeof c !== 'object' || typeof c.f !== 'number' || !Number.isFinite(c.f) || c.f <= 0) return null;
      const s = shape(c.n, depth + 1);
      if (s === null) return null;
      if (s !== undefined) k.push({ f: c.f, n: s });
    }
    return k.length ? { d: n.d, k } : undefined;
  }

  function find(n, id, path = []) {
    if (isLeaf(n)) return n === id ? path : null;
    for (let i = 0; i < n.k.length; i++) { const p = find(n.k[i].n, id, [...path, i]); if (p) return p; }
    return null;
  }
  const at = (n, path) => path.reduce((x, i) => x.k[i].n, n);

  function remove(tree, id) {
    if (tree === id) return null;
    const go = (n) => (isLeaf(n) ? (n === id ? null : n) : { d: n.d, k: n.k.map((c) => ({ f: c.f, n: go(c.n) })).filter((c) => c.n !== null) });
    const t = go(clone(tree));
    return t && (isLeaf(t) || t.k.length) ? tidy(t) : null;
  }

  // Puts id beside the leaf target: before or after it, in a split running d, taking share f.
  function placeBeside(tree, target, id, d, before, f = 0.5) {
    const split = { d, k: before ? [{ f, n: id }, { f: 1 - f, n: target }] : [{ f: 1 - f, n: target }, { f, n: id }] };
    const go = (n) => (isLeaf(n) ? (n === target ? split : n) : { d: n.d, k: n.k.map((c) => ({ f: c.f, n: go(c.n) })) });
    return tidy(go(clone(tree)));
  }

  // Where a widget sits in the default: the first widget of its neighbouring branch, which side of
  // it, and its share there.
  function defaultSpot(id) {
    const path = find(DEFAULT, id);
    const parent = at(DEFAULT, path.slice(0, -1));
    const i = path[path.length - 1];
    const j = i + 1 < parent.k.length ? i + 1 : i - 1;
    return { near: leaves(parent.k[j].n), d: parent.d, before: j > i, f: parent.k[i].f };
  }

  // Merges a known widget missing from a saved tree back in at its default place.
  function mergeMissing(tree) {
    let t = tree;
    for (const id of WIDGETS) {
      if (t && leaves(t).includes(id)) continue;
      if (!t) { t = id; continue; }
      const spot = defaultSpot(id);
      const near = spot.near.find((x) => leaves(t).includes(x)) || leaves(t)[0];
      t = placeBeside(t, near, id, spot.d, spot.before, spot.f);
    }
    return t;
  }

  // A saved value, already parsed, to a usable tree. saved is false whenever the default is used.
  function load(raw) {
    const fallback = { tree: clone(DEFAULT), saved: false };
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || typeof raw.v !== 'number' || !Number.isFinite(raw.v)) return fallback;
    let v = raw.v, tree = raw.tree;
    if (v > V) return fallback;
    while (v < V) {
      if (!MIGRATIONS[v]) return fallback;
      tree = MIGRATIONS[v](tree);
      v += 1;
    }
    const s = shape(tree, 0);
    if (!s) return fallback;
    const ids = leaves(s);
    if (new Set(ids).size !== ids.length) return fallback;
    const merged = mergeMissing(tidy(s));
    if (!merged || leaves(merged).length !== WIDGETS.length) return fallback;
    return { tree: merged, saved: true };
  }

  const save = (tree) => ({ v: V, tree: clone(tree) });

  function same(a, b, eps = 0.005) {
    if (isLeaf(a) || isLeaf(b)) return a === b;
    return a.d === b.d && a.k.length === b.k.length && a.k.every((c, i) => Math.abs(c.f - b.k[i].f) <= eps && same(c.n, b.k[i].n, eps));
  }

  function swap(tree, a, b) {
    const go = (n) => (isLeaf(n) ? (n === a ? b : n === b ? a : n) : { d: n.d, k: n.k.map((c) => ({ f: c.f, n: go(c.n) })) });
    return go(clone(tree));
  }

  // Drops id onto target: 'center' swaps them, an edge puts id on that side of target.
  function moveTo(tree, id, target, side) {
    if (id === target) return clone(tree);
    if (side === 'center') return swap(tree, id, target);
    const rest = remove(tree, id);
    if (!rest) return clone(tree);
    return placeBeside(rest, target, id, side === 'left' || side === 'right' ? 'row' : 'col', side === 'left' || side === 'top');
  }

  // The least size a subtree needs along w or h.
  function minOf(n, axis, gap = GAP) {
    if (isLeaf(n)) return MIN[n][axis];
    const m = n.k.map((c) => minOf(c.n, axis, gap));
    return axisOf(n.d) === axis ? m.reduce((s, x) => s + x, 0) + gap * (n.k.length - 1) : Math.max(...m);
  }

  // Raises any child below its minimum to that minimum, taking the room from its siblings' spare, wherever
  // the box has room for every minimum; a move or swap then never leaves a widget smaller than it may be.
  function fitMins(tree, box, gap = GAP) {
    const t = clone(tree);
    const walk = (n, b) => {
      if (isLeaf(n)) return;
      const row = n.d === 'row', axis = axisOf(n.d);
      const span = (row ? b.w : b.h) - gap * (n.k.length - 1);
      const mins = n.k.map((c) => minOf(c.n, axis, gap));
      let len = n.k.map((c) => c.f * span);
      const short = len.reduce((s, l, i) => s + Math.max(0, mins[i] - l), 0);
      if (span > 0 && short > 0 && mins.reduce((s, x) => s + x, 0) <= span) {
        const spare = len.reduce((s, l, i) => s + Math.max(0, l - mins[i]), 0);
        len = len.map((l, i) => (l < mins[i] ? mins[i] : l - ((l - mins[i]) * short) / spare));
        n.k.forEach((c, i) => { c.f = len[i] / span; });
      }
      let pos = row ? b.x : b.y;
      n.k.forEach((c) => {
        const l = c.f * span;
        walk(c.n, row ? { x: pos, y: b.y, w: l, h: b.h } : { x: b.x, y: pos, w: b.w, h: l });
        pos += l + gap;
      });
    };
    walk(t, box);
    return t;
  }

  // Whether tree, once fitted, gives every shown widget at least its minimum size in box.
  function fits(tree, box, { hidden = [], gap = GAP } = {}) {
    let t = clone(tree);
    for (const id of hidden) t = t && remove(t, id);
    if (!t) return true;
    const out = rects(fitMins(tidy(t), box, gap), box, { gap }).rects;
    return Object.entries(out).every(([id, r]) => r.w >= MIN[id].w - 0.5 && r.h >= MIN[id].h - 0.5);
  }

  // Rectangles for every shown widget in box, and the gutters between neighbours. Hidden widgets give
  // up their room to their neighbours.
  function rects(tree, box, { hidden = [], gap = GAP } = {}) {
    let t = clone(tree);
    for (const id of hidden) t = t && remove(t, id);
    const out = { rects: {}, gutters: [], tree: t };
    if (!t) return out;
    const walk = (n, b, path) => {
      if (isLeaf(n)) { out.rects[n] = b; return; }
      const row = n.d === 'row';
      const span = (row ? b.w : b.h) - gap * (n.k.length - 1);
      let pos = row ? b.x : b.y;
      n.k.forEach((c, i) => {
        const len = Math.max(0, span * c.f);
        const cb = row ? { x: pos, y: b.y, w: len, h: b.h } : { x: b.x, y: pos, w: b.w, h: len };
        walk(c.n, cb, [...path, i]);
        pos += len;
        if (i < n.k.length - 1) {
          out.gutters.push({ path, i, d: n.d, x: row ? pos : b.x, y: row ? b.y : pos, w: row ? gap : b.w, h: row ? b.h : gap,
            share: c.f, a: leaves(c.n), b: leaves(n.k[i + 1].n), span });
          pos += gap;
        }
      });
    };
    walk(t, box, []);
    return out;
  }

  // Moves the boundary between children i and i+1 of the split at path by px, keeping both above
  // their minimums. span is that split's length less its gaps.
  function resize(tree, path, i, px, span, gap = GAP) {
    const t = clone(tree);
    const n = at(t, path);
    if (isLeaf(n) || !n.k[i + 1] || !(span > 0)) return t;
    const axis = axisOf(n.d);
    const a = n.k[i], b = n.k[i + 1];
    const pair = (a.f + b.f) * span;
    const lo = Math.min(minOf(a.n, axis, gap), pair / 2);
    const hi = pair - Math.min(minOf(b.n, axis, gap), pair / 2);
    const want = Math.max(lo, Math.min(hi, a.f * span + px));
    const total = a.f + b.f;
    a.f = (want / pair) * total;
    b.f = total - a.f;
    return t;
  }

  // Shares the two children either side of a gutter evenly.
  function even(tree, path, i) {
    const t = clone(tree);
    const n = at(t, path);
    if (isLeaf(n) || !n.k[i + 1]) return t;
    const total = n.k[i].f + n.k[i + 1].f;
    n.k[i].f = total / 2; n.k[i + 1].f = total / 2;
    return t;
  }

  const DIRS = { left: [-1, 0], right: [1, 0], up: [0, -1], down: [0, 1] };
  // The widget nearest id in a direction, among those that share some of its span across it.
  function neighbour(rs, id, dir) {
    const me = rs[id]; const [dx, dy] = DIRS[dir];
    if (!me) return null;
    let best = null, bestD = Infinity;
    for (const [k, r] of Object.entries(rs)) {
      if (k === id) continue;
      const overlap = dx ? Math.min(me.y + me.h, r.y + r.h) - Math.max(me.y, r.y) : Math.min(me.x + me.w, r.x + r.w) - Math.max(me.x, r.x);
      if (overlap <= 1) continue;
      const d = dx > 0 ? r.x - (me.x + me.w) : dx < 0 ? me.x - (r.x + r.w) : dy > 0 ? r.y - (me.y + me.h) : me.y - (r.y + r.h);
      if (d < -1) continue;
      if (d < bestD) { bestD = d; best = k; }
    }
    return best;
  }

  // Grows id toward dir by px at the nearest split that has a neighbour on that side.
  function grow(tree, id, dir, px, box, gap = GAP) {
    const d = dir === 'left' || dir === 'right' ? 'row' : 'col';
    const toward = dir === 'right' || dir === 'down' ? 1 : -1;
    const path = find(tree, id);
    if (!path) return clone(tree);
    for (let depth = path.length - 1; depth >= 0; depth--) {
      const sp = path.slice(0, depth);
      const n = at(tree, sp);
      const i = path[depth];
      if (n.d !== d || !n.k[i + toward]) continue;
      const g = rects(tree, box, { gap }).gutters.find((x) => x.path.join() === sp.join() && x.i === (toward > 0 ? i : i - 1));
      if (!g) return clone(tree);
      return resize(tree, sp, g.i, toward > 0 ? px : -px, g.span, gap);
    }
    return clone(tree);
  }

  // A worker's progress line in parts: plain text, links and files. [pr=URL] and [report=path]
  // markers come out of the text. A link the row already shows (skip) is marked dup: a marker for it
  // is dropped, and a bare one reads as its short label with no second chip.
  const URL_RE = /\bhttps?:\/\/[^\s<>"'\])]+[^\s<>"'\]).,;:!?]/g;
  function linkLabel(url) {
    let m;
    if ((m = /^https?:\/\/github\.com\/([^/]+\/[^/]+)\/(?:pull|issues)\/(\d+)/.exec(url))) return `${m[1]}#${m[2]}`;
    try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return 'link'; }
  }
  function parseLine(text, { skip = [] } = {}) {
    const parts = [];
    const drop = new Set(skip.filter(Boolean));
    let s = String(text || '');
    const marks = [];
    s = s.replace(/\[(pr|report)=([^\]\s]+)\]\s*/g, (_m, k, v) => { marks.push([k, v]); return ''; });
    let last = 0, m;
    URL_RE.lastIndex = 0;
    const pushText = (t) => { if (t) { const p = parts[parts.length - 1]; if (p && p.t === 'text') p.v += t; else parts.push({ t: 'text', v: t }); } };
    while ((m = URL_RE.exec(s))) {
      pushText(s.slice(last, m.index));
      parts.push({ t: 'link', url: m[0], label: linkLabel(m[0]), dup: drop.has(m[0]) });
      drop.add(m[0]);
      last = URL_RE.lastIndex;
    }
    pushText(s.slice(last));
    for (const [k, v] of marks) {
      if (k === 'pr' && /^https?:\/\//.test(v) && !drop.has(v)) { parts.push({ t: 'text', v: ' ' }); parts.push({ t: 'link', url: v, label: linkLabel(v) }); drop.add(v); }
      if (k === 'report') { parts.push({ t: 'text', v: ' ' }); parts.push({ t: 'file', path: v, label: v.split('/').filter(Boolean).pop() || v }); }
    }
    const out = parts.map((p) => (p.t === 'text' ? { t: 'text', v: p.v.replace(/\s{2,}/g, ' ') } : p));
    if (out.length && out[0].t === 'text') out[0].v = out[0].v.replace(/^\s+/, '');
    if (out.length && out[out.length - 1].t === 'text') out[out.length - 1].v = out[out.length - 1].v.replace(/\s+$/, '');
    return out.filter((p) => p.t !== 'text' || p.v);
  }

  const api = { V, WIDGETS, NAMES, MIN, GAP, DEFAULT, load, save, same, swap, moveTo, remove, rects, resize, even, grow, neighbour, minOf, fitMins, leaves, tidy, parseLine, linkLabel, fits };

  /* ---------------- the page ---------------- */
  if (typeof document === 'undefined') return api;

  const KEY = 'layout';
  const SECTIONS = { move: '#paneMove', fleet: '#flBand', prs: '#panePrs', crew: '#paneCrew' };
  const HEADS = { move: '#paneMove > .pane__h', fleet: '#flBand > .fl-band__bar', prs: '#panePrs > .pane__h', crew: '#paneCrew > .pane__h' };
  const L = { tree: clone(DEFAULT), on: false, deps: null, gutters: [], drag: null, gesture: null, gutCancel: null, resizing: false, last: {}, ro: null };
  const $ = (q) => document.querySelector(q);
  const sec = (id) => $(SECTIONS[id]);
  const hiddenIds = () => WIDGETS.filter((id) => !sec(id) || sec(id).hidden);
  const say = (msg) => L.deps && L.deps.announce(msg);

  function box() {
    const v = $('#view-now');
    const cs = getComputedStyle(v);
    const pl = parseFloat(cs.paddingLeft) || 0, pt = parseFloat(cs.paddingTop) || 0;
    return { x: pl, y: pt, w: v.clientWidth - pl - (parseFloat(cs.paddingRight) || 0), h: v.clientHeight - pt - (parseFloat(cs.paddingBottom) || 0) };
  }
  function layout() { return rects(L.tree, box(), { hidden: hiddenIds() }); }
  // A move may not leave a widget below its minimum; a layout already short of room (after the window
  // narrowed) still takes moves, so it is never stuck.
  function roomFor(tree) {
    const b = box(), hidden = hiddenIds();
    return fits(tree, b, { hidden }) || !fits(L.tree, b, { hidden });
  }

  function place() {
    if (!L.on) return;
    const out = layout();
    for (const id of WIDGETS) {
      const s = sec(id), r = out.rects[id];
      if (!s || !r) continue;
      s.style.setProperty('--wx', `${Math.round(r.x)}px`); s.style.setProperty('--wy', `${Math.round(r.y)}px`);
      s.style.setProperty('--ww', `${Math.round(r.w)}px`); s.style.setProperty('--wh', `${Math.round(r.h)}px`);
    }
    drawGutters(out.gutters);
    const reset = $('#layoutReset');
    if (reset) reset.hidden = same(L.tree, DEFAULT);
  }

  function drawGutters(gs) {
    const host = $('#view-now');
    while (L.gutters.length > gs.length) L.gutters.pop().remove();
    gs.forEach((g, n) => {
      let el = L.gutters[n];
      if (!el) {
        el = document.createElement('div');
        el.className = 'w-gut';
        el.tabIndex = 0;
        el.setAttribute('role', 'separator');
        el.addEventListener('pointerdown', gutDown);
        el.addEventListener('dblclick', () => { const g2 = el.g; commit(even(L.tree, g2.path, g2.i), `${names(g2.a)} and ${names(g2.b)} evened out`); });
        el.addEventListener('keydown', gutKey);
        host.append(el);
        L.gutters[n] = el;
      }
      el.g = g;
      el.dataset.d = g.d;
      el.style.setProperty('--wx', `${Math.round(g.x)}px`); el.style.setProperty('--wy', `${Math.round(g.y)}px`);
      el.style.setProperty('--ww', `${Math.round(g.w)}px`); el.style.setProperty('--wh', `${Math.round(g.h)}px`);
      el.setAttribute('aria-orientation', g.d === 'row' ? 'vertical' : 'horizontal');
      el.setAttribute('aria-valuenow', String(Math.round((g.share / (g.share + nextShare(g))) * 100)));
      el.setAttribute('aria-valuemin', '0'); el.setAttribute('aria-valuemax', '100');
      el.setAttribute('aria-controls', [...g.a, ...g.b].map((id) => sec(id).id).join(' '));
      el.setAttribute('aria-label', `Resize ${names(g.a)} and ${names(g.b)}`);
    });
  }
  function nextShare(g) { const n = at(layout().tree, g.path); return n.k[g.i + 1].f; }
  const names = (ids) => ids.map((id) => NAMES[id]).join(' and ');

  function commit(tree, msg) {
    L.tree = fitMins(tidy(tree), box());
    L.deps.store.set(KEY, save(L.tree));
    place();
    if (msg) say(msg);
  }

  /* gutters */
  function gutDown(e) {
    if (e.button !== 0) return;
    const el = e.currentTarget, g = el.g;
    e.preventDefault();
    el.setPointerCapture(e.pointerId);
    const start = g.d === 'row' ? e.clientX : e.clientY;
    const base = L.tree;
    let raf = 0, latest = base;
    L.resizing = true;
    el.classList.add('is-on');
    let cancelled = false;
    const move = (ev) => {
      if (cancelled) return;
      latest = resize(base, g.path, g.i, (g.d === 'row' ? ev.clientX : ev.clientY) - start, g.span);
      if (!raf) raf = requestAnimationFrame(() => { raf = 0; L.tree = latest; place(); });
    };
    // Esc puts the gap back where the drag started; the rest of the drag does nothing.
    L.gutCancel = () => { cancelled = true; cancelAnimationFrame(raf); raf = 0; latest = base; L.tree = base; place(); say('Resize cancelled'); };
    const up = () => {
      el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); el.removeEventListener('pointercancel', up);
      cancelAnimationFrame(raf);
      el.classList.remove('is-on');
      L.resizing = false;
      L.gutCancel = null;
      if (same(latest, base, 0.0005)) { L.tree = base; place(); return; }
      commit(latest);
      settle(WIDGETS);
    };
    el.addEventListener('pointermove', move); el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up);
  }
  function gutKey(e) {
    const g = e.currentTarget.g;
    const back = g.d === 'row' ? 'ArrowLeft' : 'ArrowUp', fwd = g.d === 'row' ? 'ArrowRight' : 'ArrowDown';
    if (e.key !== back && e.key !== fwd) return;
    e.preventDefault();
    const step = Math.max(8, g.span * 0.05) * (e.key === fwd ? 1 : -1);
    const t = resize(L.tree, g.path, g.i, step, g.span);
    commit(t);
    const ng = layout().gutters.find((x) => x.path.join() === g.path.join() && x.i === g.i);
    say(`${names(g.a)} now ${Math.round(((ng || g).share / ((ng || g).share + nextShare(ng || g))) * 100)}% of the split`);
    settle(WIDGETS);
  }

  /* moving a widget: the header drags, the grip also takes keys */
  const KEYDIR = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' };
  const SIDEWORD = { left: 'left of', right: 'right of', top: 'above', bottom: 'below' };
  function gripKey(id, e) {
    const dir = KEYDIR[e.key];
    if (!dir || !L.on) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.shiftKey) {
      const b = box();
      const t = grow(L.tree, id, dir, (dir === 'left' || dir === 'right' ? b.w : b.h) * 0.05, b);
      if (same(t, L.tree, 0.0005)) { say(`${NAMES[id]} cannot grow that way`); return; }
      commit(t, `${NAMES[id]} grown ${dir}`);
    } else {
      const other = neighbour(layout().rects, id, dir);
      if (!other) { say(`Nothing ${dir === 'up' ? 'above' : dir === 'down' ? 'below' : 'to the ' + dir + ' of'} ${NAMES[id]}`); return; }
      const t = swap(L.tree, id, other);
      if (!roomFor(t)) { say(`No room to swap ${NAMES[id]} with ${NAMES[other]}`); return; }
      commit(t, `${NAMES[id]} swapped with ${NAMES[other]}`);
      sec(id).querySelector('.w-grip')?.focus({ preventScroll: true });
    }
    settle(WIDGETS);
  }
  const CONTROLS = 'button:not(.w-grip), a, input, select, textarea, label, summary, [role="tab"], .pseg, .fl-seg, .seg';
  function headDown(id, e) {
    if (!L.on || e.button !== 0 || (e.target.closest(CONTROLS) && !e.target.closest('.w-grip'))) return;
    const sx = e.clientX, sy = e.clientY, pid = e.pointerId;
    // The gesture listens on the window, so a release anywhere ends it; once Esc has cancelled it,
    // later moves do nothing until that release.
    let cancelled = false;
    const stop = () => {
      removeEventListener('pointermove', move, true); removeEventListener('pointerup', end, true); removeEventListener('pointercancel', end, true);
      if (L.gesture === gesture) L.gesture = null;
    };
    const move = (ev) => {
      if (ev.pointerId !== pid) return;
      if (!ev.buttons) { end(ev); return; }
      if (cancelled) return;
      if (!L.drag) {
        if (Math.hypot(ev.clientX - sx, ev.clientY - sy) < 4) return;
        startDrag(id);
      }
      dragOver(ev.clientX, ev.clientY);
    };
    const end = (ev) => {
      if (ev.pointerId !== pid) return;
      stop();
      if (L.drag) finishDrag(ev.type === 'pointerup' && !cancelled);
    };
    const gesture = { cancel() { cancelled = true; if (L.drag) finishDrag(false); } };
    if (L.gesture) L.gesture.cancel();
    L.gesture = gesture;
    addEventListener('pointermove', move, true); addEventListener('pointerup', end, true); addEventListener('pointercancel', end, true);
  }
  function startDrag(id) {
    const ghost = document.createElement('div');
    ghost.className = 'w-drop';
    ghost.hidden = true;
    ghost.append(document.createElement('span'));
    $('#view-now').append(ghost);
    L.drag = { id, ghost, drop: null, label: '' };
    sec(id).classList.add('is-dragging');
    document.documentElement.classList.add('is-wdrag');
  }
  // Where a drop would land: the middle half of a widget swaps, its outer quarter on a side splits it.
  function dropAt(x, y) {
    const v = $('#view-now').getBoundingClientRect();
    const out = layout();
    const px = x - v.left, py = y - v.top;
    for (const [id, r] of Object.entries(out.rects)) {
      if (px < r.x || px > r.x + r.w || py < r.y || py > r.y + r.h) continue;
      if (id === L.drag.id) return { id, side: 'self', r };
      const fx = (px - r.x) / r.w, fy = (py - r.y) / r.h;
      const edges = [['left', fx], ['right', 1 - fx], ['top', fy], ['bottom', 1 - fy]].filter(([, f]) => f < 0.25).sort((a, b) => a[1] - b[1]);
      return { id, side: edges.length ? edges[0][0] : 'center', r };
    }
    return null;
  }
  function dragOver(x, y) {
    const d = L.drag;
    const drop = dropAt(x, y);
    d.drop = drop && drop.side !== 'self' ? drop : null;
    if (d.drop) d.drop.blocked = !roomFor(moveTo(L.tree, d.id, d.drop.id, d.drop.side));
    const g = d.ghost;
    if (!d.drop) { g.hidden = true; if (d.label) { d.label = ''; } return; }
    const r = d.drop.r, s = d.drop.side;
    const q = s === 'left' ? { x: r.x, y: r.y, w: r.w / 2, h: r.h } : s === 'right' ? { x: r.x + r.w / 2, y: r.y, w: r.w / 2, h: r.h }
      : s === 'top' ? { x: r.x, y: r.y, w: r.w, h: r.h / 2 } : s === 'bottom' ? { x: r.x, y: r.y + r.h / 2, w: r.w, h: r.h / 2 } : r;
    g.hidden = false;
    g.style.setProperty('--wx', `${Math.round(q.x)}px`); g.style.setProperty('--wy', `${Math.round(q.y)}px`);
    g.style.setProperty('--ww', `${Math.round(q.w)}px`); g.style.setProperty('--wh', `${Math.round(q.h)}px`);
    g.classList.toggle('is-no', d.drop.blocked);
    const label = d.drop.blocked ? `No room for ${NAMES[d.id]} there`
      : s === 'center' ? `Swap with ${NAMES[d.drop.id]}` : `Put ${NAMES[d.id]} ${SIDEWORD[s]} ${NAMES[d.drop.id]}`;
    if (label !== d.label) { d.label = label; g.firstChild.textContent = label; say(label); }
  }
  function finishDrag(apply) {
    const d = L.drag;
    L.drag = null;
    d.ghost.remove();
    sec(d.id).classList.remove('is-dragging');
    document.documentElement.classList.remove('is-wdrag');
    if (!apply || !d.drop || d.drop.blocked) { say('Move cancelled'); return; }
    const s = d.drop.side;
    commit(moveTo(L.tree, d.id, d.drop.id, s), s === 'center' ? `${NAMES[d.id]} swapped with ${NAMES[d.drop.id]}` : `${NAMES[d.id]} moved ${SIDEWORD[s]} ${NAMES[d.drop.id]}`);
    settle(WIDGETS);
    // The release that ends a drag is not also a click on whatever is under it.
    const eat = (ev) => { ev.stopPropagation(); ev.preventDefault(); };
    addEventListener('click', eat, true);
    setTimeout(() => removeEventListener('click', eat, true), 0);
  }
  function onKeyCapture(e) {
    if (e.key !== 'Escape' || !(L.drag || L.resizing)) return;
    e.preventDefault(); e.stopPropagation();
    if (L.gesture) L.gesture.cancel(); else if (L.drag) finishDrag(false);
    if (L.gutCancel) L.gutCancel();
  }

  /* resize hooks: the sign-off fit and truncation follow each widget's own size */
  function settle(ids) {
    if (!L.deps) return;
    requestAnimationFrame(() => { for (const id of ids) L.deps.onResize(id); });
  }
  function observe() {
    L.ro = new ResizeObserver((es) => {
      if (L.resizing) return;
      const ids = [];
      for (const e of es) {
        const id = WIDGETS.find((w) => sec(w) === e.target);
        const sz = `${Math.round(e.contentRect.width)}x${Math.round(e.contentRect.height)}`;
        if (id && L.last[id] !== sz) { L.last[id] = sz; ids.push(id); }
      }
      if (ids.length) settle(ids);
    });
    for (const id of WIDGETS) if (sec(id)) L.ro.observe(sec(id));
    new ResizeObserver(() => place()).observe($('#view-now'));
    new MutationObserver(() => place()).observe($('#flBand'), { attributes: true, attributeFilter: ['hidden'] });
    for (const id of ['move', 'prs', 'crew']) new MutationObserver(() => place()).observe(sec(id), { attributes: true, attributeFilter: ['hidden'] });
  }

  function grips() {
    for (const id of WIDGETS) {
      const head = $(HEADS[id]);
      if (!head || head.querySelector('.w-grip')) continue;
      const g = document.createElement('button');
      g.type = 'button';
      g.className = 'w-grip';
      g.setAttribute('aria-label', `Move ${NAMES[id]}`);
      g.title = `Drag the header to move ${NAMES[id]}. Arrow keys swap it with a neighbour; Shift with an arrow grows it.`;
      g.setAttribute('aria-keyshortcuts', 'ArrowLeft ArrowRight ArrowUp ArrowDown Shift+ArrowLeft Shift+ArrowRight Shift+ArrowUp Shift+ArrowDown');
      g.addEventListener('keydown', (e) => gripKey(id, e));
      head.prepend(g);
      head.classList.add('w-head');
      head.addEventListener('pointerdown', (e) => headDown(id, e));
    }
  }

  function enable(on) {
    on = Boolean(on);
    if (on === L.on) { if (on) place(); return; }
    L.on = on;
    $('#view-now').classList.toggle('is-widgets', on);
    if (!on) {
      while (L.gutters.length) L.gutters.pop().remove();
      for (const id of WIDGETS) if (sec(id)) for (const p of ['--wx', '--wy', '--ww', '--wh']) sec(id).style.removeProperty(p);
      const reset = $('#layoutReset'); if (reset) reset.hidden = true;
      if (L.gesture) L.gesture.cancel(); else if (L.drag) finishDrag(false);
      return;
    }
    place();
    settle(WIDGETS);
  }

  function reset() {
    const was = L.tree;
    L.tree = clone(DEFAULT);
    try { localStorage.removeItem('fm-dash-' + KEY); } catch { /* private mode */ }
    L.deps.onReset();
    place();
    settle(WIDGETS);
    L.deps.toast('Layout reset', { label: 'Undo', fn: () => commit(was, 'Layout restored'), ms: 6000 });
    // Reset hides itself, so focus goes to Your move's grip rather than falling to the page.
    sec('move').querySelector('.w-grip')?.focus({ preventScroll: true });
  }

  function init(deps) {
    L.deps = deps;
    L.tree = load(deps.store.get(KEY, null)).tree;
    grips();
    observe();
    document.addEventListener('keydown', onKeyCapture, true);
    const r = $('#layoutReset');
    if (r) r.addEventListener('click', reset);
  }

  Object.assign(api, {
    init, enable, place, reset,
    apply(tree) { const t = load({ v: V, tree }); L.tree = t.tree; place(); settle(WIDGETS); return t.saved; },
  });
  return Object.defineProperty(api, 'state', {
    enumerable: true,
    get: () => ({ on: L.on, tree: clone(L.tree), rects: L.on ? layout().rects : {}, isDefault: same(L.tree, DEFAULT), dragging: !!L.drag }),
  });
}));
