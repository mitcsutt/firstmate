// The Harbour scene of the dashboard's fleet: one low-resolution canvas scaled up with crisp
// pixels, plus one DOM layer of buttons for labels, focus and clicks. It draws the homes and
// workers fleet.js hands it (the server's `fleet` block, filtered); all art is drawn from
// rectangles here. Lights along the ropes come from the difference between two snapshots: a
// changed state travels up to Firstmate, a new worker's dispatch travels down.
(function () {
  'use strict';
  const C = {
    sky: '#0a111d', sky2: '#0d1626', star: '#8fa3c7', moon: '#e9e3c9',
    sea: '#0f1c2e', sea2: '#12233a', sea3: '#16294390', glint: '#4a6b94', foam: '#9fb6d6',
    wood: '#7a5433', wood2: '#53371f', deck: '#9b7247', mast: '#3d2b1b', sail: '#ddd7c4', sail2: '#b7af98',
    skin: '#e8c39e', rope: '#a08560', gold: '#e0b84a', lantern: '#ffd27a', crate: '#c9a36a', smoke: '#7b8496',
    s: { working: '#7cc4f0', waiting: '#8b95a8', blocked: '#ff6b5e', done: '#5fd3a0', failed: '#f2c14e' },
    mate: ['#e8e2c8', '#c9b8f0', '#f0c9a0', '#a8e0d0', '#f0a8c0', '#b8d0f0'],
  };
  const PRI = { blocked: 0, failed: 1, working: 2, waiting: 3, done: 4 };
  // At most this many running boats row and bob at once, and a flare fires only for the first minute
  // after work starts needing the captain (timed from the worker's last event, so a reload does not
  // restart it); after that the flag and badge carry it.
  const MAX_ANIM = 8;
  const FLARE_MS = 60000;
  const r = (ctx, x, y, w, h, c) => { ctx.fillStyle = c; ctx.fillRect(Math.round(x), Math.round(y), w, h); };

  function rope(ax, ay, bx, by, sag) { const mx = (ax + bx) / 2; const my = (ay + by) / 2 + sag; return (t) => [(1 - t) * (1 - t) * ax + 2 * (1 - t) * t * mx + t * t * bx, (1 - t) * (1 - t) * ay + 2 * (1 - t) * t * my + t * t * by]; }
  function drawRope(ctx, f, c, gap) {
    ctx.fillStyle = c;
    const [ax, ay] = f(0); const [bx, by] = f(1);
    const n = Math.max(6, Math.round(Math.hypot(bx - ax, by - ay) / 1.5));
    for (let i = 0; i <= n; i++) { if (gap && i % 4 >= 2) continue; const [x, y] = f(i / n); ctx.fillRect(Math.round(x), Math.round(y), 1, 1); }
  }

  // ---- Sprites: drawn from rectangles at 1 logical pixel, so the canvas scale makes them pixel art. ----
  function boat(ctx, x, y, st, t, o) {
    const fr = Math.floor(t / 280) % 2;
    const tilt = st === 'failed';
    const col = C.s[st];
    if (st === 'working' && o.motion) { for (let i = 0; i < 3; i++) r(ctx, x - 9 - i * 3, y + (i % 2), 2, 1, C.foam + (i ? '66' : 'aa')); }
    // hull
    if (tilt) { r(ctx, x - 6, y - 2, 6, 2, C.wood); r(ctx, x, y - 3, 6, 2, C.wood); r(ctx, x - 5, y, 10, 1, C.wood2); r(ctx, x - 7, y - 1, 2, 1, C.sea2); }
    else { r(ctx, x - 6, y - 3, 12, 2, C.wood); r(ctx, x - 5, y - 1, 10, 1, C.wood2); r(ctx, x + 6, y - 4, 1, 2, C.wood); r(ctx, x - 7, y - 4, 1, 1, C.wood); }
    r(ctx, x - 6, y - 3, 12, 1, C.deck);
    // mast and canvas
    if (st === 'failed') { r(ctx, x + 2, y - 8, 1, 5, C.mast); r(ctx, x + 3, y - 9, 2, 1, C.mast); r(ctx, x + 4, y - 10, 1, 1, C.mast); }
    else { r(ctx, x + 2, y - 13, 1, 10, C.mast); }
    if (st === 'working') { for (let i = 0; i < 5; i++) r(ctx, x + 3, y - 12 + i, Math.min(i + 1, 4), 1, i % 2 ? C.sail2 : C.sail); r(ctx, x + 3, y - 7, 4, 1, col); }
    if (st === 'waiting') { r(ctx, x + 1, y - 10, 3, 2, C.sail2); r(ctx, x + 6, y - 2, 1, 3, C.rope + '99'); r(ctx, x + 5, y + 1, 3, 1, C.rope + '99'); }
    if (st === 'done') { r(ctx, x + 3, y - 13, 4, 1, col); r(ctx, x + 3, y - 12, 2, 1, col); r(ctx, x - 5, y - 6, 3, 3, C.crate); r(ctx, x - 5, y - 6, 3, 1, '#e2c28a'); }
    if (st === 'blocked') { const w = fr && o.motion ? 1 : 0; r(ctx, x + 3, y - 13, 4, 1, col); r(ctx, x + 3, y - 12, 3 + w, 1, col); r(ctx, x + 3, y - 11, 2, 1, col); }
    // crew: one small sailor whose pose says what the work is doing
    const cx = st === 'done' ? x - 1 : x - 2;
    if (st === 'working') {
      r(ctx, cx, y - 7, 1, 1, C.skin); r(ctx, cx - 1, y - 6, 2, 2, col);
      if (fr || !o.motion) { r(ctx, cx - 2, y - 5, 1, 1, C.wood2); r(ctx, cx - 3, y - 4, 1, 1, C.wood2); r(ctx, cx - 4, y - 3, 1, 1, C.wood2); r(ctx, cx - 5, y - 2, 1, 2, C.wood2); }
      else { r(ctx, cx - 2, y - 6, 1, 1, C.wood2); r(ctx, cx - 3, y - 5, 1, 1, C.wood2); r(ctx, cx - 4, y - 4, 1, 1, C.wood2); r(ctx, cx - 5, y - 3, 1, 1, C.wood2); r(ctx, cx - 6, y - 2, 1, 1, C.wood2); }
    } else if (st === 'blocked') {
      r(ctx, cx, y - 8, 1, 1, C.skin); r(ctx, cx - 1, y - 7, 2, 3, col); r(ctx, cx - 2, y - 9 + (fr && o.motion ? 1 : 0), 1, 2, C.skin); r(ctx, cx + 1, y - 9, 1, 2, C.skin);
    } else if (st === 'failed') {
      r(ctx, cx - 1, y - 5, 1, 1, C.skin); r(ctx, cx, y - 5, 3, 1, col);
    } else {
      r(ctx, cx, y - 6, 1, 1, C.skin); r(ctx, cx - 1, y - 5, 2, 2, col);
    }
    // effects that carry the state even in a still frame
    if (st === 'waiting') { const p = o.motion ? (t / 1600 + o.seed) % 1 : 0.35; const a = Math.round(255 * (1 - p)).toString(16).padStart(2, '0'); r(ctx, cx + 1 + p * 3, y - 10 - p * 6, 2, 1, C.foam + a); r(ctx, cx + 2 + p * 3, y - 9 - p * 6, 1, 1, C.foam + a); r(ctx, cx + 1 + p * 3, y - 8 - p * 6, 2, 1, C.foam + a); }
    if (st === 'failed') { for (let i = 0; i < 3; i++) { const p = o.motion ? ((t / 2400 + i / 3 + o.seed) % 1) : i / 3; r(ctx, x + 3 + p * 2, y - 11 - p * 9, 2, 2, C.smoke + Math.round(200 * (1 - p)).toString(16).padStart(2, '0')); } }
    if (st === 'blocked' && (o.flare || !o.motion)) {
      const p = o.motion ? ((t / 3800 + o.seed) % 1) : 0.3;
      if (p < 0.45) { const q = p / 0.45; r(ctx, x - 2, y - 12 - q * 14, 1, 2, col); r(ctx, x - 2, y - 10 - q * 14, 1, 1, '#ffb0a0'); }
      else if (p < 0.8) { const q = (p - 0.45) / 0.35; const R = 2 + q * 4; const a = Math.round(255 * (1 - q)).toString(16).padStart(2, '0'); for (let k = 0; k < 8; k++) { const an = k * Math.PI / 4; r(ctx, x - 2 + Math.cos(an) * R, y - 26 + Math.sin(an) * R, 1, 1, col + a); } }
    }
  }

  function ship(ctx, x, y, o, t) {
    const big = o.flag; const L = big ? 17 : 12;
    const grey = o.down; const sail = grey ? '#6c7484' : o.sail; const wood = grey ? '#4a4f5a' : C.wood; const wood2 = grey ? '#33373f' : C.wood2;
    r(ctx, x - L, y - 5, L * 2, 3, wood); r(ctx, x - L + 2, y - 2, L * 2 - 4, 2, wood2); r(ctx, x + L, y - 7, 2, 3, wood); r(ctx, x - L - 1, y - 6, 2, 2, wood);
    r(ctx, x - L, y - 5, L * 2, 1, grey ? '#5a606b' : C.deck);
    for (let i = 0; i < L * 2 - 4; i += 3) r(ctx, x - L + 2 + i, y - 4, 1, 1, wood2);
    if (big) r(ctx, x - L, y - 6, L * 2, 1, C.gold);
    const masts = big ? [-8, 1, 9] : [-4, 4];
    const hgt = big ? 24 : 17;
    for (const [i, m] of masts.entries()) {
      const hh = hgt - (i === masts.length - 1 ? 4 : i === 0 ? 3 : 0);
      r(ctx, x + m, y - 5 - hh, 1, hh, C.mast);
      for (let k = 0; k < 3; k++) { const yy = y - 5 - hh + 2 + k * Math.floor(hh / 3.4); const w = big ? 9 - k : 7 - k; r(ctx, x + m - Math.floor(w / 2), yy, w, Math.floor(hh / 3.4) - 1, k % 2 ? (grey ? '#5a606b' : C.sail2) : sail); }
    }
    const top = y - 5 - hgt;
    const fr = Math.floor(t / 300) % 2;
    if (o.alert) { r(ctx, x + masts[1] + 1, top - 1, 5 + (fr && o.motion ? 1 : 0), 2, C.s.blocked); r(ctx, x + masts[1] + 1, top + 1, 3, 1, C.s.blocked); }
    else r(ctx, x + masts[1] + 1, top - 1, 4, 2, grey ? '#6c7484' : o.sail);
    if (big) {
      const lit = o.blink > 0 ? 1 : 0;
      r(ctx, x - L - 2, y - 10, 2, 3, lit ? '#fff3c8' : C.lantern); if (lit) { r(ctx, x - L - 4, y - 9, 1, 1, '#fff3c870'); r(ctx, x - L + 1, y - 9, 1, 1, '#fff3c870'); }
      if (o.alert) { const a = masts[0]; const b = masts[2]; for (let i = 0; i <= b - a; i += 2) r(ctx, x + a + i, top + 6 + Math.round(Math.sin(i / 3) * 1), 1, 2, i % 4 ? '#ffffff' : C.s.blocked); }
    }
    return { top, L };
  }

  function buoy(ctx, x, y) { r(ctx, x - 2, y - 4, 4, 3, '#c0504a'); r(ctx, x - 2, y - 3, 4, 1, '#f1efe6'); r(ctx, x - 1, y - 6, 1, 2, C.mast); r(ctx, x - 3, y - 1, 6, 1, C.foam + '55'); }

  // ---- Layout: one column per home, the flagship first; boats in rows under their ship, most urgent first. ----
  function layout(homes, VW, VH, mode, px) {
    const band = mode === 'band';
    const sky = Math.round(Math.max(8, VH * (band ? 0.1 : 0.12)));
    const cw = band ? 17 : Math.max(26, Math.ceil(128 / px)); const ch = band ? 16 : Math.max(22, Math.ceil(68 / px));
    const minCol = band ? 40 : cw * 2;
    const weights = homes.map((h) => (h.kind === 'main' ? 1.25 : 1) + Math.min(1.2, h.workers.length / 14));
    const sumW = weights.reduce((a, b) => a + b, 0) || 1;
    const W = band ? VW : Math.max(VW, Math.ceil(homes.length * minCol * 1.1));
    const cols = []; let x0 = 0;
    for (const [i, h] of homes.entries()) {
      const w = (weights[i] / sumW) * W;
      const shipY = sky + (band ? 30 : 42);
      const gridTop = shipY + Math.ceil(32 / px) + (band ? 2 : 6);
      const per = Math.max(1, Math.floor((w - 6) / cw));
      const ws = [...h.workers].sort((a, b) => PRI[a.state] - PRI[b.state] || String(a.title).localeCompare(String(b.title)));
      const rowsFit = Math.max(1, Math.floor((VH - gridTop - 3) / ch));
      const cap = band ? per * rowsFit : Infinity;
      const shown = ws.length > cap ? ws.slice(0, cap - 1) : ws;
      const extra = ws.length - shown.length;
      const slots = shown.map((w2, k) => {
        const row = Math.floor(k / per); const inRow = Math.min(per, shown.length - row * per);
        const col = k % per; const rowW = inRow * cw;
        return { w: w2, x: x0 + w / 2 - rowW / 2 + col * cw + cw / 2 + (row % 2 ? (band ? 2 : 4) : 0), y: gridTop + row * ch + (band ? 12 : 16) };
      });
      const over = extra > 0 ? { x: x0 + w / 2 - (Math.min(per, shown.length + 1) * cw) / 2 + ((shown.length) % per) * cw + cw / 2, y: gridTop + Math.floor(shown.length / per) * ch + (band ? 12 : 16), n: extra } : null;
      const rows = Math.ceil((shown.length + (over ? 1 : 0)) / per);
      cols.push({ h, i, x0, w, cx: Math.round(x0 + w / 2), shipY, gridTop, slots, over, bottom: gridTop + rows * ch + 8 });
      x0 += w;
    }
    const H = Math.max(VH, ...cols.map((c) => c.bottom));
    return { cols, W, H, sky, cw, ch, band };
  }

  function create(canvas, overlay, opts) {
    const ctx = canvas.getContext('2d', { alpha: false });
    const st = {
      mode: opts.mode, px: opts.px || 3, cam: { x: 0, y: 0 }, homes: [], fleet: null, L: null, view: [0, 0],
      pos: new Map(), blockedSince: new Map(), leaving: [], packets: [], changed: new Map(), blink: 0, hover: null, selected: null,
      running: false, raf: 0, last: 0, bg: null, glints: [], visible: true,
      stats: { frames: 0, ms: [], since: performance.now(), long: 0 },
    };
    const motion = () => !opts.reduced();

    function makeBg() {
      const [VW, VH] = st.view; const L = st.L;
      const bg = document.createElement('canvas'); bg.width = L.W; bg.height = L.H;
      const b = bg.getContext('2d');
      r(b, 0, 0, L.W, L.sky, C.sky);
      for (let y = 0; y < L.sky; y += 2) r(b, 0, y, L.W, 1, C.sky2);
      for (let i = 0; i < L.W / 9; i++) { const sx = (i * 73) % L.W; const sy = (i * 37) % Math.max(1, L.sky - 2); r(b, sx, sy, 1, 1, C.star + (i % 3 ? '66' : 'cc')); }
      r(b, L.W - 22, 2, 5, 5, C.moon); r(b, L.W - 21, 3, 1, 1, '#cfc7a8'); r(b, L.W - 19, 5, 1, 1, '#cfc7a8');
      r(b, 0, L.sky, L.W, L.H - L.sky, C.sea);
      for (let y = L.sky; y < L.H; y++) for (let x = (y % 4) * 2; x < L.W; x += 9 + ((y * 7) % 5)) if ((x * 31 + y * 17) % 7 === 0) r(b, x, y, 2, 1, C.sea2);
      r(b, 0, L.sky, L.W, 1, C.glint);
      for (let x = L.W - 26; x < L.W - 12; x += 2) r(b, x, L.sky + 2 + ((x / 2) % 3), 2, 1, '#e9e3c955');
      st.bg = bg; void VW; void VH;
    }

    // The band picks the largest pixel size at which every boat still fits; the full fleet starts at the
    // largest size that fits the window and then lets the captain zoom and pan.
    function fits(rect, px) { const VW = Math.floor(rect.width / px); const VH = Math.floor(rect.height / px); const L = layout(st.homes, VW, VH, st.mode, px); return L.W <= VW && L.H <= VH && !L.cols.some((c) => c.over); }
    function bandPx(rect) { const top = Math.max(2, Math.min(4, Math.floor(rect.height / 60), Math.floor(rect.width / 110))); for (let px = top; px > 2; px--) if (fits(rect, px)) return px; return 2; }
    function fitPx() { const rect = canvas.parentElement.getBoundingClientRect(); for (let px = 6; px > 2; px--) if (fits(rect, px)) return px; return 2; }

    function resize() {
      const rect = canvas.parentElement.getBoundingClientRect();
      if (rect.width < 1 || rect.height < 1) return;
      const px = st.mode === 'band' ? bandPx(rect) : st.px;
      st.curPx = px;
      const VW = Math.max(40, Math.floor(rect.width / px)); const VH = Math.max(40, Math.floor(rect.height / px));
      st.view = [VW, VH];
      canvas.width = VW; canvas.height = VH;
      canvas.style.width = `${VW * px}px`; canvas.style.height = `${VH * px}px`;
      relayout();
    }

    function relayout() {
      if (!st.view[0]) { resize(); if (!st.view[0]) return; }
      st.L = layout(st.homes, st.view[0], st.view[1], st.mode, st.curPx);
      clampCam();
      makeBg();
      const glintN = Math.min(46, 8 + 3 * (st.fleet ? st.fleet.counts.working : 0));
      st.glints = Array.from({ length: glintN }, (_, i) => ({ x: (i * 97) % st.L.W, y: st.L.sky + 3 + ((i * 53) % Math.max(4, st.L.H - st.L.sky - 6)), v: 2 + (i % 3), w: 2 + (i % 3) }));
      for (const c of st.L.cols) for (const s of c.slots) if (!st.pos.has(s.w.id)) st.pos.set(s.w.id, { x: motion() && st.primed ? c.cx : s.x, y: motion() && st.primed ? c.shipY : s.y, a: 1 });
      placeOverlay();
      if (!st.running) draw(performance.now());
    }

    function clampCam() {
      const L = st.L; const [VW, VH] = st.view;
      st.cam.x = Math.max(0, Math.min(st.cam.x, L.W - VW)); st.cam.y = Math.max(0, Math.min(st.cam.y, L.H - VH));
    }

    function placeOverlay() {
      const L = st.L; const px = st.curPx; const band = st.mode === 'band';
      const ox = -st.cam.x * px; const oy = -st.cam.y * px;
      overlay.style.transform = `translate(${ox}px, ${oy}px)`;
      const frag = document.createDocumentFragment();
      for (const c of L.cols) {
        const h = c.h; const n = h.workers.length;
        const busy = h.workers.filter((w) => w.state === 'working').length; const need = h.workers.filter((w) => w.state === 'blocked').length;
        const tag = document.createElement('button');
        tag.className = `hb-ship${h.reachable ? '' : ' is-down'}${h.kind === 'main' ? ' is-flag' : ''}${c.w * px < 112 ? ' is-tight' : ''}`;
        tag.style.maxWidth = `${Math.max(56, c.w * px - 6)}px`;
        tag.style.left = `${c.cx * px}px`; tag.style.top = `${(c.shipY + 3) * px}px`;
        tag.dataset.home = h.id;
        const name = document.createElement('b');
        name.textContent = h.kind === 'main' ? 'Firstmate' : h.label;
        const line = document.createElement('span');
        if (!h.reachable) line.textContent = `not answering${h.observed_at ? ` · ${opts.ago(h.observed_at)}` : ''}`;
        else if (h.filteredOut) line.textContent = 'its work is filtered out';
        else if (!n) line.textContent = 'anchored, idle';
        else {
          line.textContent = `${busy} rowing`;
          if (need) { const em = document.createElement('em'); em.textContent = `${need} flag${need > 1 ? 's' : ''}`; line.append(' · ', em); }
        }
        tag.append(name, line);
        tag.setAttribute('aria-label', `${h.kind === 'main' ? 'Firstmate' : `Second mate ${h.label}`}: ${n} worker${n === 1 ? '' : 's'}${need ? `, ${need} need you` : ''}${h.reachable ? '' : `, not answering${h.observed_at ? `, last seen ${opts.ago(h.observed_at)} ago` : ''}`}. Show only this mate.`);
        tag.onclick = () => opts.onHome(h.id);
        frag.append(tag);
        for (const s of c.slots) {
          const w = s.w;
          const b = document.createElement('button');
          b.className = `hb-boat s-${w.state}${h.reachable ? '' : ' is-down'}${st.selected === w.id ? ' is-sel' : ''}${w.dim ? ' is-dim' : ''}`;
          b.dataset.id = w.id;
          b.style.left = `${(s.x - L.cw / 2) * px}px`; b.style.top = `${(s.y - L.ch + 3) * px}px`;
          b.style.width = `${L.cw * px}px`; b.style.height = `${L.ch * px}px`;
          const where = [h.kind === 'main' ? 'Firstmate' : h.label, w.project].filter(Boolean).join(', ');
          b.title = `${w.title}: ${opts.word(w.state, h.reachable)} (${where})`;
          b.setAttribute('aria-label', `${w.title}. ${opts.word(w.state, h.reachable)}. ${where}.${w.state === 'blocked' && w.detail ? ` ${w.detail}` : ''}`);
          if (w.dim) b.tabIndex = -1;
          const showLbl = !band || w.state === 'blocked';
          if (showLbl) {
            const l = document.createElement('span');
            l.className = band ? 'badge' : 'lbl';
            l.textContent = band ? '!' : w.title;
            if (band) l.setAttribute('aria-hidden', 'true');
            b.append(l);
            if (!band) { const s2 = document.createElement('span'); s2.className = 'sw'; s2.textContent = opts.word(w.state, h.reachable); b.append(s2); }
          }
          b.onclick = () => opts.onWorker(w.id);
          b.onmouseenter = b.onfocus = () => { st.hover = w.id; if (!st.running) draw(performance.now()); };
          b.onmouseleave = b.onblur = () => { st.hover = null; if (!st.running) draw(performance.now()); };
          frag.append(b);
        }
        if (c.over) {
          const o = document.createElement('button');
          o.className = 'hb-more';
          o.style.left = `${(c.over.x - L.cw / 2) * px}px`; o.style.top = `${(c.over.y - L.ch + 3) * px}px`;
          o.style.width = `${L.cw * px}px`; o.style.height = `${L.ch * px}px`;
          const chip = document.createElement('span');
          chip.className = 'chip';
          chip.textContent = `+${c.over.n}`;
          o.append(chip);
          o.setAttribute('aria-label', `${c.over.n} more in ${h.kind === 'main' ? 'Firstmate' : h.label}. Open the full fleet.`);
          o.onclick = () => opts.onMore(h.id);
          frag.append(o);
        }
      }
      overlay.style.width = `${L.W * px}px`; overlay.style.height = `${L.H * px}px`;
      overlay.replaceChildren(frag);
    }

    function pathTo(colIdx, slot, dir) {
      const L = st.L; const c = L.cols[colIdx]; const f = L.cols[0];
      const pts = [];
      const boatPt = slot ? [slot.x, slot.y - 6] : null;
      const shipPt = [c.cx, c.shipY - 14];
      const flagPt = [f.cx, f.shipY - 18];
      if (c.i === 0) { pts.push(flagPt); if (boatPt) pts.push(boatPt); }
      else { pts.push(flagPt, shipPt); if (boatPt) pts.push(boatPt); }
      return dir === 'up' ? pts.reverse() : pts;
    }

    // Without an event list, news is what changed since the last snapshot: a state change sends
    // its colour up the ropes to Firstmate, a new worker's dispatch comes down in gold.
    function signal(events) {
      if (!st.primed || !motion() || !st.L) return;
      for (const e of events) {
        const ci = st.L.cols.findIndex((c) => c.h.id === e.home); if (ci < 0) continue;
        const slot = st.L.cols[ci].slots.find((s) => s.w.id === e.worker);
        const up = e.kind === 'status';
        st.packets.push({ pts: pathTo(ci, slot, up ? 'up' : 'down'), t0: performance.now() + (up ? 150 : 0), col: up ? C.s[e.state] || C.foam : C.gold, kind: e.kind, id: e.worker });
      }
      if (st.packets.length > 24) st.packets.splice(0, st.packets.length - 24);
    }

    function setData(fleet, homes, sel) {
      const prev = new Map(st.homes.flatMap((h) => h.workers.map((w) => [w.id, w.state])));
      const prevPos = new Map(st.pos);
      st.fleet = fleet; st.homes = homes; st.selected = sel;
      const now = performance.now();
      const events = [];
      for (const h of homes) for (const w of h.workers) {
        if (prev.has(w.id) && prev.get(w.id) !== w.state) { st.changed.set(w.id, now); events.push({ kind: 'status', home: h.id, worker: w.id, state: w.state }); }
        if (!prev.has(w.id) && st.homes.length) events.push({ kind: 'dispatch', home: h.id, worker: w.id });
        if (w.state === 'blocked') { const at = Date.parse(w.last_event_at); st.blockedSince.set(w.id, Number.isFinite(at) ? at : st.blockedSince.get(w.id) ?? Date.now()); } else st.blockedSince.delete(w.id);
      }
      const live = new Set(homes.flatMap((h) => h.workers.map((w) => w.id)));
      if (st.primed && motion()) for (const [id, p] of prevPos) if (!live.has(id) && prev.has(id)) st.leaving.push({ ...p, st: prev.get(id), t0: now, id });
      for (const id of [...st.pos.keys()]) if (!live.has(id)) st.pos.delete(id);
      relayout();
      signal(events);
      st.primed = true;
      if (!motion()) { draw(now); setTimeout(() => !st.running && draw(performance.now()), 10500); }
    }

    function draw(t) {
      const t0 = performance.now();
      const L = st.L; if (!L || !st.bg) return;
      const mo = motion();
      const [VW, VH] = st.view;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.drawImage(st.bg, st.cam.x, st.cam.y, VW, VH, 0, 0, VW, VH);
      ctx.setTransform(1, 0, 0, 1, -st.cam.x, -st.cam.y);
      if (mo) for (const g of st.glints) { const gx = ((g.x + t / 1000 * g.v) % (L.W + 10)) - 5; r(ctx, gx, g.y, g.w, 1, C.glint + '88'); }
      else for (const g of st.glints.slice(0, 12)) r(ctx, g.x, g.y, g.w, 1, C.glint + '66');
      const flag = L.cols[0];
      const anyAlert = st.homes.some((h) => h.workers.some((w) => w.state === 'blocked' && !w.dim));
      // ropes: flagship to each mate, each ship to its boats
      for (const c of L.cols.slice(1)) {
        const f = rope(flag.cx + 14, flag.shipY - 18, c.cx - 10, c.shipY - 14, 5 + (c.cx - flag.cx) * 0.03);
        drawRope(ctx, f, c.h.reachable ? C.gold + '99' : '#6c748477', !c.h.reachable);
      }
      for (const c of L.cols) {
        for (const s of c.slots) {
          const p = st.pos.get(s.w.id) || s;
          const f = rope(c.cx + (s.x < c.cx ? -6 : 6), c.shipY - 3, p.x + (p.x < c.cx ? 5 : -6), p.y - 3, 3);
          const tint = s.w.state === 'blocked' ? C.s.blocked + 'aa' : C.rope + (s.w.dim ? '22' : '55');
          drawRope(ctx, f, c.h.reachable ? tint : '#6c748440', !c.h.reachable);
        }
      }
      // ships
      for (const c of L.cols) {
        const alert = c.h.kind === 'main' ? anyAlert : c.h.workers.some((w) => w.state === 'blocked' && !w.dim);
        const bob = mo ? Math.round(Math.sin(t / 900 + c.i) * 0.6) : 0;
        ship(ctx, c.cx, c.shipY + bob, { flag: c.h.kind === 'main', sail: C.mate[c.i % C.mate.length], down: !c.h.reachable, alert, motion: mo, blink: c.i === 0 ? st.blink : 0 }, t);
      }
      // boats, easing to their slot when the order changes
      const ease = mo ? 0.12 : 1;
      let animated = 0;
      for (const c of L.cols) {
        for (const s of c.slots) {
          const p = st.pos.get(s.w.id) || { x: s.x, y: s.y };
          p.x += (s.x - p.x) * ease; p.y += (s.y - p.y) * ease; st.pos.set(s.w.id, p);
          const seed = (s.w.id.length * 0.137) % 1;
          const live = mo && c.h.reachable && !s.w.dim && (s.w.state !== 'working' || animated++ < MAX_ANIM);
          const bob = live && s.w.state === 'working' ? Math.round(Math.sin(t / 700 + seed * 6) * 0.7) : 0;
          const bs = st.blockedSince.get(s.w.id);
          ctx.globalAlpha = s.w.dim ? 0.22 : c.h.reachable ? 1 : 0.55;
          boat(ctx, Math.round(p.x), Math.round(p.y) + bob, c.h.reachable ? s.w.state : 'waiting', t, { motion: live, seed, flare: bs != null && Date.now() - bs < FLARE_MS });
          ctx.globalAlpha = 1;
          const ch = st.changed.get(s.w.id);
          if (ch && t - ch < 10000 && !s.w.dim) { const a = mo ? Math.max(0, 1 - (t - ch) / 2000) : 0.8; if (a > 0) { ctx.globalAlpha = a; marks(ctx, p.x, p.y, '#ffffff'); ctx.globalAlpha = 1; } }
          if (st.hover === s.w.id || st.selected === s.w.id) marks(ctx, p.x, p.y, st.selected === s.w.id ? '#ffffff' : '#c9d6ea');
        }
        if (c.over) buoy(ctx, c.over.x, c.over.y);
      }
      // boats rowing off after their work is cleaned up
      st.leaving = st.leaving.filter((b) => t - b.t0 < 1800);
      for (const b of st.leaving) { const q = (t - b.t0) / 1800; ctx.globalAlpha = 1 - q; boat(ctx, b.x + q * 40, b.y, 'working', t, { motion: true, seed: 0 }); ctx.globalAlpha = 1; }
      // fog over a mate that is not answering
      for (const c of L.cols) if (!c.h.reachable) {
        const off = mo ? Math.floor(t / 400) % 6 : 0;
        ctx.fillStyle = '#9aa4b51c'; ctx.fillRect(Math.round(c.x0), L.sky, Math.round(c.w), L.H - L.sky);
        for (let y = L.sky; y < L.H; y += 3) for (let x = Math.round(c.x0) + ((y + off) % 6); x < c.x0 + c.w; x += 6) r(ctx, x, y, 2, 1, '#aab3c22a');
      }
      // signals travelling along the ropes
      st.packets = st.packets.filter((pk) => {
        const segs = pk.pts.length - 1; if (segs < 1) return false;
        const dur = 650; const e = (t - pk.t0) / dur; if (e < 0) return true; if (e >= segs) { if (pk.kind === 'status') st.blink = 6; return false; }
        const si = Math.floor(e); const [ax, ay] = pk.pts[si]; const [bx, by] = pk.pts[si + 1];
        const f = rope(ax, ay, bx, by, 4); const q = e - si;
        for (let k = 4; k >= 1; k--) { const [x, y] = f(Math.max(0, q - k * 0.045)); r(ctx, x, y, 2, 2, pk.col + ['', '99', '66', '44', '22'][k]); }
        { const [x, y] = f(q); r(ctx, x - 2, y - 2, 5, 5, pk.col + '40'); r(ctx, x - 1, y - 1, 3, 3, pk.col); r(ctx, x, y, 1, 1, '#ffffff'); }
        return true;
      });
      if (st.blink > 0) st.blink -= 1;
      const ms = performance.now() - t0;
      st.stats.frames += 1; st.stats.ms.push(ms); if (st.stats.ms.length > 900) st.stats.ms.shift();
    }

    function marks(ctx2, x, y, c) {
      x = Math.round(x); y = Math.round(y);
      for (const [dx, dy, sx, sy] of [[-9, -15, 1, 1], [8, -15, -1, 1], [-9, 2, 1, -1], [8, 2, -1, -1]]) { r(ctx2, x + dx, y + dy, 1, 1, c); r(ctx2, x + dx + sx, y + dy, 1, 1, c); r(ctx2, x + dx, y + dy + sy, 1, 1, c); }
    }

    function loop(t) {
      if (!st.running) return;
      st.raf = requestAnimationFrame(loop);
      if (t - st.last < 1000 / (opts.fps || 30) - 2) return;
      st.last = t;
      draw(t);
    }
    function start() { if (opts.active && !opts.active()) return; if (st.running || !motion() || !st.visible || document.hidden) { if (!motion()) draw(performance.now()); return; } st.running = true; st.raf = requestAnimationFrame(loop); }
    function stop() { st.running = false; cancelAnimationFrame(st.raf); }

    const io = new IntersectionObserver((es) => { st.visible = es[0].isIntersecting; st.visible ? start() : stop(); });
    io.observe(canvas);
    document.addEventListener('visibilitychange', () => (document.hidden ? stop() : start()));
    new ResizeObserver(() => resize()).observe(canvas.parentElement);

    return {
      st, setData, start, stop, resize,
      zoom(d) { st.px = Math.max(2, Math.min(6, st.px + d)); resize(); },
      fit() { st.px = fitPx(); st.cam = { x: 0, y: 0 }; resize(); },
      pan(dx, dy) { st.cam.x += dx / st.curPx; st.cam.y += dy / st.curPx; clampCam(); placeOverlay(); if (!st.running) draw(performance.now()); },
      camera() { return { px: st.px, x: st.cam.x, y: st.cam.y }; },
      setCamera(c) { if (c) { st.px = c.px; st.cam = { x: c.x, y: c.y }; resize(); } else { st.cam = { x: 0, y: 0 }; st.px = fitPx(); resize(); } },
      stats() {
        const a = [...st.stats.ms].sort((x, y) => x - y);
        const el = (performance.now() - st.stats.since) / 1000;
        return { frames: st.stats.frames, seconds: +el.toFixed(1), fps: +(st.stats.frames / el).toFixed(1), drawAvgMs: +(a.reduce((x, y) => x + y, 0) / (a.length || 1)).toFixed(3), drawP95Ms: +(a[Math.floor(a.length * 0.95)] || 0).toFixed(3), drawMaxMs: +(a[a.length - 1] || 0).toFixed(3), running: st.running, canvas: `${canvas.width}x${canvas.height}@${st.curPx}` };
      },
      resetStats() { st.stats = { frames: 0, ms: [], since: performance.now() }; },
    };
  }

  function sprite(cv, state, t, motionOn) {
    const c = cv.getContext('2d'); c.fillStyle = C.sea; c.fillRect(0, 0, cv.width, cv.height);
    if (state === 'fog') { boat(c, 10, 16, 'waiting', t, { motion: false, seed: 0 }); for (let y = 0; y < cv.height; y += 3) for (let x = y % 6; x < cv.width; x += 6) r(c, x, y, 2, 1, '#aab3c255'); return; }
    boat(c, 10, 16, state, t, { motion: motionOn, seed: 0.4 });
  }

  window.Harbour = { create, sprite };
})();
