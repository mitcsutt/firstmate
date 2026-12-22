// The Ship and Muster styles of the dashboard's fleet: the fleet as people on one ship. The captain
// stands alone on the poop deck at the stern, Firstmate (this home) on the quarterdeck below, and
// each second mate at the foot of their own mast with their crew (the workers) around them. Muster
// shows the same characters as a card per mate. It draws the homes and workers fleet.js hands it
// (the server's `fleet` block, filtered); every character is original pixel art drawn here from
// rectangles, its colours and look derived from its name, inside a real button for focus and clicks.
(function () {
  'use strict';
  const ST = { working: '#7cc4f0', waiting: '#8b95a8', blocked: '#ff6b5e', done: '#5fd3a0', failed: '#f2c14e' };
  const GLYPH = { blocked: '!', done: '✓', failed: '×' };
  const PRI = { blocked: 0, failed: 1, working: 2, waiting: 3, done: 4 };
  const SKIN = ['#f1c9a5', '#e0ac7e', '#c68a5c', '#9a6440', '#6e4529'];
  const HAIR = ['#2b1d14', '#5a3a22', '#8a5a2b', '#c9a15a', '#d9d2c4', '#a3402a'];
  const PANTS = ['#3a3246', '#5b4a36', '#2f3c4a', '#4a3a2a'];
  const GOLD = '#e0b84a'; const BOOT = '#2a1d14'; const STEEL = '#c3c7cf'; const EYE = '#1a1414'; const WOODC = '#8a6a45'; const ROPE = '#a08560';
  // At most this many crew run their loop at once; the rest hold their key frame, as Harbour caps its
  // rowing boats. Mates and crew who need the captain always move. Loops are slow on purpose.
  const MAX_ANIM = 8;
  const TICK_MS = 100;
  const PERIOD = { working: 650, blocked: 600, waiting: 2600, hammock: 1700, climb: 800, direct: 1300, signal: 600 };
  const KEYFRAME = { working: 1 };
  const SIZE = { crew: [13, 16], mate: [20, 22] };
  // The ship scales smoothly to its room, between these pixel sizes; past the smallest it scrolls.
  const SCALE = { band: [1.5, 4], modal: [2, 5] };
  // How long a change plays: crew boarding, cheering, waving, slumping, and a mast raised or struck.
  const FX_MS = 1800;
  const MAST_MS = 700;

  /* ---------- the sky follows the browser's local time ---------- */
  const PHASES = [[5.5, 'night'], [7.5, 'dawn'], [17.5, 'day'], [20, 'dusk'], [24, 'night']];
  const PHASE_HOUR = { night: 23, dawn: 6.5, day: 13, dusk: 18.75 };
  // The sun is up from 06:00 to 19:30 and crosses the sky in that time; the moon crosses the rest.
  function timeOfDay(d) {
    const h = d.getHours() + d.getMinutes() / 60;
    const phase = PHASES.find(([end]) => h < end)[1];
    const sun = h >= 6 && h < 19.5;
    const x = sun ? (h - 6) / 13.5 : ((h + 4.5) % 24) / 10.5;
    return { phase, body: sun ? 'sun' : 'moon', x: +x.toFixed(3), y: +Math.sin(Math.PI * x).toFixed(3) };
  }
  // A page address with #tod=day (or dawn, dusk, night, or an hour such as 14.5) pins the sky.
  function skyClock() {
    const t = new URLSearchParams(location.hash.startsWith('#Q') ? '' : location.hash.slice(1)).get('tod');
    const h = t == null ? NaN : PHASE_HOUR[t] ?? Number(t);
    if (!Number.isFinite(h)) return new Date();
    const d = new Date(); d.setHours(Math.floor(h), Math.round((h % 1) * 60), 0, 0); return d;
  }

  /* ---------- name -> look ---------- */
  function fnv1a(s) { let h = 0x811c9dc5; for (const ch of String(s)) { h ^= ch.codePointAt(0); h = Math.imul(h, 0x01000193) >>> 0; } return h >>> 0; }
  function fmix(h) { h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b) >>> 0; h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35) >>> 0; h ^= h >>> 16; return h >>> 0; }
  const hsl = (h, s, l) => `hsl(${h.toFixed(1)} ${s}% ${l}%)`;
  const hueDist = (a, b) => { const d = Math.abs(a - b) % 360; return d > 180 ? 360 - d : d; };
  // A mate's whole look comes from its name: the hue from the hash, the parts from mixed bits of it.
  function baseLook(name) {
    const h = fnv1a(name); const m = fmix(h);
    return {
      name, hue: (h % 3600) / 10, baseHue: (h % 3600) / 10, shifted: 0,
      hat: m % 6, face: (m >>> 3) % 5, extra: (m >>> 6) % 5, skin: (m >>> 9) % 5, hair: (m >>> 12) % 6,
      peg: ((m >>> 15) & 1) === 1, pants: PANTS[(m >>> 16) % 4],
    };
  }
  function paint(L) {
    L.coat = hsl(L.hue, 58, 56); L.shade = hsl(L.hue, 52, 41); L.light = hsl(L.hue, 72, 74);
    L.hatC = L.hat === 2 ? L.light : L.hat === 3 ? L.shade : '#2a2230';
    L.parrot = hsl((L.hue + 150) % 360, 70, 55); L.parrot2 = hsl((L.hue + 190) % 360, 70, 45);
    L.skinC = SKIN[L.skin]; L.hairC = HAIR[L.hair];
    L.key = `m:${L.name}:${L.hue.toFixed(1)}`;
    return L;
  }
  // Sorted by name, a mate whose hue lands within 6° of an earlier mate, or within 18° of one wearing
  // the same hat, turns by the golden angle until it stands apart, so the result depends only on the
  // set of names on deck.
  function placeLooks(names) {
    const out = new Map(); const placed = [];
    for (const n of [...new Set(names)].sort()) {
      const L = baseLook(n);
      for (let i = 0; i < 14; i++) {
        if (!placed.some((p) => { const d = hueDist(p.hue, L.hue); return d < 6 || (d < 18 && p.hat === L.hat); })) break;
        L.hue = (L.hue + 137.508) % 360; L.shifted += 1;
      }
      placed.push(paint(L)); out.set(n, L);
    }
    return out;
  }
  const CAPTAIN = { key: 'captain', coat: '#2c3e6b', shade: '#1e2b4d', light: GOLD, hatC: '#1d1820', hat: 'captain', face: 1, extra: 0, skinC: SKIN[1], hairC: HAIR[1], pants: '#e7e0cc', peg: false, epaulette: true };
  const FIRST = { key: 'first', coat: '#d8d2c2', shade: '#a9a291', light: '#7cc4f0', hatC: '#2a2230', hat: 0, face: 2, extra: 3, skinC: SKIN[2], hairC: HAIR[0], pants: '#3a3246', peg: false, flag: GOLD };
  function crewLook(name, mate) {
    const m = fmix(fnv1a(name));
    return { key: `c:${name}:${mate.key}`, skinC: SKIN[m % 5], hairC: HAIR[(m >>> 3) % 6], shirt: (m >>> 6) % 3, task: (m >>> 8) % 3, seed: ((m >>> 10) % 1000) / 1000, group: mate.coat, groupD: mate.shade, pants: PANTS[(m >>> 12) % 3] };
  }

  /* ---------- pixel drawing: 1 logical pixel rectangles, then a dark outline ---------- */
  function outline(cv) {
    const ctx = cv.getContext('2d', { willReadFrequently: true }); const { width: w, height: h } = cv;
    const img = ctx.getImageData(0, 0, w, h); const d = img.data; const src = new Uint8ClampedArray(d);
    const a = (x, y) => (x < 0 || y < 0 || x >= w || y >= h ? 0 : src[(y * w + x) * 4 + 3]);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      if (a(x, y)) continue;
      if (a(x - 1, y) || a(x + 1, y) || a(x, y - 1) || a(x, y + 1)) { const i = (y * w + x) * 4; d[i] = 22; d[i + 1] = 16; d[i + 2] = 20; d[i + 3] = 235; }
    }
    ctx.putImageData(img, 0, 0);
  }
  const pen = (ctx) => (x, y, w, h, c) => { ctx.fillStyle = c; ctx.fillRect(x + 1, y + 1, w, h); };

  // Mates and the captain, on a 20 x 22 grid. pose: ease (no crew), direct (crew running), signal
  // (a crew member needs the captain).
  function drawMate(ctx, L, pose, fr) {
    const r = pen(ctx);
    r(7, 16, 3, 4, L.pants); r(10, 16, 3, L.peg ? 3 : 4, L.pants); r(9, 16, 1, 1, '#00000033');
    r(7, 20, 3, 2, BOOT); if (L.peg) r(11, 19, 1, 3, WOODC); else r(10, 20, 3, 2, BOOT);
    r(6, 9, 8, 7, L.coat); r(12, 9, 2, 7, L.shade); r(9, 9, 2, 6, '#efe8d8'); r(9, 10, 1, 1, '#d8cdb5'); r(10, 12, 1, 1, '#d8cdb5');
    r(5, 14, 1, 4, L.coat); r(14, 14, 1, 4, L.shade); r(6, 9, 1, 6, L.light + '55');
    r(6, 15, 8, 1, '#3a2a1c'); r(9, 15, 2, 1, GOLD);
    if (L.epaulette) { r(5, 9, 2, 1, GOLD); r(13, 9, 2, 1, GOLD); r(8, 11, 1, 1, GOLD); r(8, 13, 1, 1, GOLD); }
    if (pose === 'signal') { const f = fr ? 1 : 0; r(5, 7, 2, 3, L.coat); r(4, 5, 2, 2, L.coat); r(4, 4, 2, 1, L.skinC); r(3, 0, 1, 13, '#6b4a2b'); r(0, f, 3, 1, ST.blocked); r(0, 1 + f, 3, 1, ST.blocked); r(1, 2 + f, 2, 1, '#d9483c'); }
    else { r(4, 10, 2, 5, L.coat); r(4, 15, 2, 1, L.skinC); }
    const hook = L.extra === 2;
    if (pose === 'direct') {
      if (!fr) { r(14, 10, 4, 2, L.shade); if (hook) r(18, 10, 1, 1, STEEL); else r(18, 10, 1, 2, L.skinC); }
      else { r(14, 9, 2, 2, L.shade); r(16, 7, 2, 2, L.shade); if (hook) r(18, 6, 1, 1, STEEL); else r(18, 6, 1, 2, L.skinC); }
    } else {
      r(14, 10, 2, 5, L.shade);
      if (hook) { r(15, 15, 1, 2, STEEL); r(14, 17, 1, 1, STEEL); } else r(14, 15, 2, 1, L.skinC);
      if (L.extra === 3) { r(16, 11, 1, 5, '#b08a3e'); r(16, 11, 1, 1, '#e8d9a8'); }
    }
    r(7, 3, 6, 6, L.skinC); r(12, 3, 1, 6, '#00000018'); r(8, 5, 1, 1, EYE); r(11, 5, 1, 1, EYE); r(9, 7, 2, 1, '#8a4a3a');
    if (L.face === 1 || L.face === 4) { r(7, 7, 6, 2, L.hairC); r(8, 9, 4, 1, L.hairC); r(9, 7, 2, 1, '#5a2a20'); }
    if (L.face === 2) r(8, 7, 4, 1, L.hairC);
    if (L.face === 3 || L.face === 4) { r(7, 4, 6, 1, '#222'); r(10, 5, 2, 2, '#111'); }
    if (L.extra === 4) r(13, 6, 1, 1, GOLD);
    const H = L.hat;
    if (H === 'captain') { r(4, 3, 12, 1, L.hatC); r(5, 2, 10, 1, L.hatC); r(6, 1, 8, 1, L.hatC); r(8, 0, 4, 1, L.hatC); r(4, 3, 12, 1, GOLD); r(9, 1, 2, 1, GOLD); r(15, 0, 2, 1, '#f3efe6'); r(16, 1, 2, 1, '#f3efe6'); r(17, 2, 1, 1, '#f3efe6'); }
    else if (H === 0 || H === 4) { r(9, 0, 2, 1, L.hatC); r(7, 1, 6, 1, L.hatC); r(6, 2, 8, 1, L.hatC); r(5, 3, 10, 1, L.hatC); r(7, 2, 6, 1, H === 4 ? L.shade : GOLD); if (H === 4) { r(13, 0, 1, 1, L.light); r(14, 0, 2, 1, L.light); r(15, 1, 2, 1, L.light); } }
    else if (H === 1) { r(4, 2, 12, 2, L.hatC); r(7, 0, 6, 2, L.hatC); r(9, 1, 2, 1, L.coat); }
    else if (H === 2) { r(7, 2, 6, 2, L.hatC); r(8, 2, 1, 1, '#fff'); r(11, 3, 1, 1, '#fff'); r(13, 3, 2, 1, L.hatC); r(14, 4, 1, 2, L.hatC); }
    else if (H === 3) { r(7, 1, 6, 3, L.hatC); r(7, 3, 6, 1, L.light); r(9, 0, 2, 1, L.light); }
    else { r(7, 2, 6, 2, L.hairC); r(6, 3, 1, 2, L.hairC); r(13, 3, 1, 2, L.hairC); }
    if (L.extra === 1 && pose !== 'signal') { r(4, 6, 2, 1, L.parrot); r(3, 6, 1, 1, GOLD); r(4, 7, 2, 2, L.parrot); r(5, 8, 1, 2, L.parrot2); r(5, 10, 1, 1, L.parrot2); r(4, 6, 1, 1, EYE); }
  }

  // Crew, on a 13 x 16 grid; the bandana and sash take their mate's colour.
  function drawCrew(ctx, C, st, fr) {
    const r = pen(ctx);
    const shirtA = ['#efe8d8', '#e8dcc0', '#efe8d8'][C.shirt]; const shirtB = ['#2c3e6b', '#e8dcc0', '#6b4a2b'][C.shirt];
    const body = (dy) => {
      r(4, 8 + dy, 5, 4, shirtA); if (C.shirt === 0) { r(4, 8 + dy, 5, 1, shirtB); r(4, 10 + dy, 5, 1, shirtB); } if (C.shirt === 2) { r(4, 8 + dy, 1, 4, shirtB); r(8, 8 + dy, 1, 4, shirtB); }
      r(8, 8 + dy, 1, 3, '#00000014'); r(4, 11 + dy, 5, 1, C.group);
    };
    const head = (dy, down) => {
      r(4, 3 + dy, 5, 5, C.skinC);
      if (down) { r(5, 6 + dy, 1, 1, EYE); r(7, 6 + dy, 1, 1, EYE); } else { r(5, 5 + dy, 1, 1, EYE); r(7, 5 + dy, 1, 1, EYE); }
      r(4, 2 + dy, 5, 2, C.group); r(9, 3 + dy, 1, 1, C.group); r(10, 4 + dy, 1, 1, C.groupD); r(4, 4 + dy, 1, 2, C.hairC);
    };
    const legs = () => { r(4, 12, 2, 3, C.pants); r(7, 12, 2, 3, C.pants); r(4, 15, 2, 1, BOOT); r(7, 15, 2, 1, BOOT); };
    if (st === 'working') {
      legs(); body(0); head(0); r(3, 8, 1, 3, shirtA); r(3, 11, 1, 1, C.skinC);
      if (C.task === 0) { // hauling a line
        r(12, 0, 1, 16, ROPE);
        if (!fr) { r(9, 6, 2, 1, shirtA); r(11, 5, 1, 1, C.skinC); } else { r(9, 9, 2, 1, shirtA); r(11, 9, 1, 1, C.skinC); }
      } else if (C.task === 1) { // swabbing the deck
        r(9, 8, 1, 2, shirtA); r(9, 10, 1, 1, C.skinC);
        if (!fr) { r(10, 9, 1, 2, WOODC); r(11, 11, 1, 2, WOODC); r(11, 13, 1, 2, WOODC); r(10, 15, 3, 1, '#d9d2c4'); }
        else { r(10, 9, 1, 6, WOODC); r(8, 15, 4, 1, '#d9d2c4'); }
      } else { // hammering a plank
        r(8, 15, 5, 1, '#c9a36a');
        if (!fr) { r(9, 5, 1, 3, shirtA); r(9, 4, 1, 1, C.skinC); r(10, 2, 1, 3, WOODC); r(10, 1, 2, 2, '#7b8496'); }
        else { r(9, 9, 2, 1, shirtA); r(11, 9, 1, 1, C.skinC); r(11, 10, 1, 3, WOODC); r(11, 13, 2, 2, '#7b8496'); }
      }
    } else if (st === 'waiting') { // sat on a barrel
      r(3, 10, 7, 6, '#7a5433'); r(3, 11, 7, 1, '#3d2b1b'); r(3, 14, 7, 1, '#3d2b1b'); r(4, 10, 5, 1, '#9b7247'); r(8, 12, 1, 2, '#00000022');
      body(-2); head(-2, !fr); r(3, 7, 1, 3, shirtA); r(9, 7, 1, 3, shirtA); r(3, 10, 1, 1, C.skinC); r(9, 10, 1, 1, C.skinC);
      r(4, 10, 2, 1, C.pants); r(7, 10, 2, 1, C.pants); r(4, 11, 2, 3, C.pants); r(7, 11, 2, 3, C.pants); r(4, 14, 2, 1, BOOT); r(7, 14, 2, 1, BOOT);
    } else if (st === 'blocked') { // waving for the captain
      legs(); body(0); head(0); r(3, 8, 1, 3, shirtA); r(3, 11, 1, 1, C.skinC);
      if (!fr) { r(9, 4, 1, 4, shirtA); r(9, 3, 1, 1, C.skinC); } else { r(9, 6, 1, 2, shirtA); r(10, 4, 1, 2, shirtA); r(11, 3, 1, 1, C.skinC); }
    } else if (st === 'done') { // holding up the haul
      legs(); body(0); head(0);
      r(2, 8, 9, 5, '#8a5a2b'); r(2, 8, 9, 2, '#a86e35'); r(2, 10, 9, 1, '#6b4a2b'); r(6, 10, 1, 2, GOLD); r(3, 7, 2, 1, GOLD); r(7, 7, 2, 1, GOLD); r(1, 9, 1, 2, C.skinC); r(11, 9, 1, 2, C.skinC);
    } else if (st === 'hammock') { // waiting: asleep in a hammock slung in the cabin
      const d = fr ? 1 : 0;
      r(0, 1, 1, 1, ROPE); r(1, 3, 1, 1, ROPE); r(1 + d, 5, 1, 1, ROPE); r(2 + d, 7, 1, 1, ROPE);
      r(12, 1, 1, 1, ROPE); r(11, 3, 1, 1, ROPE); r(11 + d, 5, 1, 1, ROPE); r(10 + d, 7, 1, 1, ROPE);
      r(2 + d, 8, 3, 3, C.skinC); r(2 + d, 8, 3, 1, C.group); r(3 + d, 10, 1, 1, EYE);
      r(5 + d, 9, 5, 2, ['#efe8d8', '#e8dcc0', '#efe8d8'][C.shirt]); r(10 + d, 9, 1, 2, C.pants);
      r(2 + d, 10, 9, 1, '#d9c9a0'); r(3 + d, 11, 7, 1, '#c4b088'); r(4 + d, 12, 5, 1, '#d9c9a0'); r(3 + d, 11, 1, 1, C.group); r(9 + d, 11, 1, 1, C.group);
    } else if (st === 'climb') { // working the rigging, seen from behind
      const sA = ['#efe8d8', '#e8dcc0', '#efe8d8'][C.shirt];
      r(4, 2, 5, 5, C.skinC); r(4, 2, 5, 3, C.hairC); r(4, 1, 5, 2, C.group); r(9, 2, 1, 1, C.groupD);
      r(4, 7, 5, 4, sA); r(4, 10, 5, 1, C.group);
      if (!fr) { r(3, 2, 1, 5, sA); r(3, 1, 1, 1, C.skinC); r(9, 5, 1, 3, sA); r(9, 4, 1, 1, C.skinC); r(4, 11, 2, 2, C.pants); r(4, 13, 2, 1, BOOT); r(7, 11, 2, 4, C.pants); r(7, 15, 2, 1, BOOT); }
      else { r(3, 5, 1, 3, sA); r(3, 4, 1, 1, C.skinC); r(9, 2, 1, 5, sA); r(9, 1, 1, 1, C.skinC); r(4, 11, 2, 4, C.pants); r(4, 15, 2, 1, BOOT); r(7, 11, 2, 2, C.pants); r(7, 13, 2, 1, BOOT); }
    } else { // stopped: slumped, bandana dropped beside them
      r(2, 14, 4, 2, C.pants); r(7, 14, 4, 2, C.pants); r(1, 15, 1, 1, BOOT); r(11, 15, 1, 1, BOOT);
      r(4, 10, 5, 4, shirtA); r(4, 13, 5, 1, C.group);
      r(4, 6, 5, 4, C.skinC); r(4, 6, 5, 1, C.hairC); r(5, 8, 1, 1, EYE); r(7, 8, 1, 1, EYE); r(3, 11, 1, 3, shirtA); r(9, 11, 1, 3, shirtA);
      r(10, 15, 3, 1, C.group);
    }
  }

  // Each look's frames are drawn and outlined once, then copied; the outline pass never runs per tick.
  const CACHE = new Map();
  function frameOf(kind, look, pose, fr) {
    const key = `${kind}|${look.key}|${pose}|${fr}`;
    let cv = CACHE.get(key);
    if (!cv) {
      const [w, h] = SIZE[kind];
      cv = document.createElement('canvas'); cv.width = w + 2; cv.height = h + 2;
      const ctx = cv.getContext('2d', { willReadFrequently: true });
      if (kind === 'crew') drawCrew(ctx, look, pose, fr); else drawMate(ctx, look, pose, fr);
      outline(cv);
      if (CACHE.size > 1500) CACHE.clear();
      CACHE.set(key, cv);
    }
    return cv;
  }
  function wheelCanvas() {
    const cv = document.createElement('canvas'); cv.width = 15; cv.height = 15; cv.className = 'dk-wheel'; cv.setAttribute('aria-hidden', 'true');
    const ctx = cv.getContext('2d'); const r = (x, y, c) => { ctx.fillStyle = c; ctx.fillRect(x, y, 1, 1); };
    const c = 7;
    for (let a = 0; a < 8; a++) { const an = a * Math.PI / 4; for (let k = 2; k <= 7; k++) r(Math.round(c + Math.cos(an) * k), Math.round(c + Math.sin(an) * k), '#6b4a2b'); }
    for (let a = 0; a < 40; a++) { const an = a / 40 * Math.PI * 2; r(Math.round(c + Math.cos(an) * 5), Math.round(c + Math.sin(an) * 5), '#a07040'); }
    ctx.fillStyle = GOLD; ctx.fillRect(c - 1, c - 1, 2, 2);
    return cv;
  }

  const el = (tag, cls, kids) => { const e = document.createElement(tag); if (cls) e.className = cls; if (kids) e.append(...kids.filter(Boolean)); return e; };
  const txt = (tag, cls, t) => { const e = el(tag, cls); e.textContent = t; return e; };
  const counts = (ws) => { const c = { blocked: 0, working: 0, waiting: 0, done: 0, failed: 0 }; for (const w of ws) c[w.state] = (c[w.state] || 0) + 1; return c; };
  function sentence(ws) {
    if (!ws.length) return '';
    const c = counts(ws); const p = [];
    if (c.blocked) p.push(`${c.blocked} need${c.blocked === 1 ? 's' : ''} you`);
    if (c.working) p.push(`${c.working} running`);
    if (c.waiting) p.push(`${c.waiting} waiting`);
    if (c.done) p.push(`${c.done} ready`);
    if (c.failed) p.push(`${c.failed} stopped`);
    return p.join(' · ');
  }
  const byPri = (a, b) => PRI[a.state] - PRI[b.state] || String(a.title).localeCompare(String(b.title));
  const mateName = (hm) => (hm.kind === 'main' ? 'Firstmate' : hm.label);
  const live = (ws) => ws.filter((w) => !w.dim);
  // Sails set while crew run or need the captain, reefed while they only wait, furled otherwise.
  const sailState = (ws) => (ws.some((w) => w.state === 'working' || w.state === 'blocked') ? 'full' : ws.some((w) => w.state === 'waiting') ? 'reef' : 'furl');

  function create(root, opts) {
    const band = opts.mode === 'band';
    const st = {
      fleet: null, homes: [], sel: null, style: 'ship', items: [], running: false, timer: 0, visible: true, s: 2, fromRight: 0, top: 0,
      seen: null, fx: new Map(), masts: null, born: new Map(), leaving: new Map(), last: new Map(), bell: -1e9, settle: 0, built: false,
      stats: { frames: 0, ms: [], builds: [], since: performance.now() },
    };
    const motion = () => !opts.reduced();
    const lim = SCALE[band ? 'band' : 'modal'];
    const since = (t) => performance.now() - t;

    // ---- characters as buttons ----
    function charBtn(kind, look, pose, o) {
      const b = el('button', `dk-ch dk-${kind}${o.dim ? ' is-dim' : ''}${o.sel ? ' is-sel' : ''}${o.down ? ' is-down' : ''}`);
      b.type = 'button';
      const [w, h] = SIZE[kind];
      const cv = el('canvas'); cv.width = w + 2; cv.height = h + 2; cv.setAttribute('aria-hidden', 'true');
      cv.style.width = `calc(${w + 2}px * var(--s))`; cv.style.height = `calc(${h + 2}px * var(--s))`;
      b.append(cv);
      if (o.name) { const n = txt('span', 'dk-nm', o.name); if (o.word) n.dataset.word = o.word; b.append(n); }
      if (o.bubble) { const s = txt('span', `dk-bub s-${o.bubble[0]}`, o.bubble[1]); s.setAttribute('aria-hidden', 'true'); b.append(s); }
      b.title = o.say; b.setAttribute('aria-label', o.say);
      if (o.id) b.dataset.id = o.id;
      if (o.home) b.dataset.home = o.home;
      if (o.k) b.dataset.k = o.k;
      if (o.dim) b.tabIndex = -1;
      if (o.click) b.onclick = o.click;
      if (o.fx) { b.classList.add(`fx-${o.fx[0]}`); b.style.setProperty('--fx', `${-o.fx[1]}ms`); }
      const item = { cv, kind, look, pose, fr: -1, seed: look.seed != null ? look.seed : (fnv1a(o.say) % 997) / 997, anim: o.animate, prio: o.prio || 0 };
      paintItem(item, KEYFRAME[pose] || 0);
      st.items.push(item);
      return b;
    }
    function paintItem(item, fr) {
      if (item.fr === fr) return;
      item.fr = fr;
      const ctx = item.cv.getContext('2d');
      ctx.clearRect(0, 0, item.cv.width, item.cv.height);
      ctx.drawImage(frameOf(item.kind, item.look, item.pose, fr), 0, 0);
    }

    // ---- what just changed: crew boarding, finishing, needing the captain or stopping play once ----
    function trackChanges() {
      const now = performance.now(); const seen = new Map();
      for (const hm of st.fleet.homes) {
        for (const w of hm.workers) seen.set(w.id, w.state);
        if (hm.kind !== 'main') seen.set(`mate:${hm.id}`, hm.workers.length ? 'aboard' : 'resting');
      }
      if (st.seen) {
        for (const [id, s] of seen) {
          const was = st.seen.get(id);
          if (was === s) continue;
          const kind = id.startsWith('mate:') ? (s === 'resting' && was ? 'hop' : null)
            : !was || s === 'working' ? 'board' : s === 'done' ? 'done' : s === 'blocked' ? 'alarm' : s === 'failed' ? 'fail' : null;
          if (kind) st.fx.set(id, { kind, at: now });
          if (kind === 'alarm') st.bell = now;
        }
      }
      for (const [id, f] of st.fx) if (now - f.at >= FX_MS) st.fx.delete(id);
      st.seen = seen;
    }
    function fxOf(id) {
      const f = st.fx.get(id);
      return f && motion() && since(f.at) < FX_MS ? [f.kind, Math.round(since(f.at))] : null;
    }

    function crewBtn(w, hm, look, pose) {
      const where = [mateName(hm), w.project].filter(Boolean).join(', ');
      const word = opts.word(w.state, hm.reachable);
      const p = pose || w.state;
      const bubble = p === 'hammock' ? ['waiting', 'z'] : GLYPH[w.state] ? [w.state, GLYPH[w.state]] : null;
      return charBtn('crew', crewLook(w.id, look), p, {
        say: `${w.title}: ${word} (${where})`, name: band && st.style === 'muster' ? '' : w.title, word, bubble, id: w.id, dim: w.dim, sel: st.sel === w.id, down: !hm.reachable,
        animate: !w.dim && hm.reachable && (p !== 'done' && p !== 'failed'), prio: w.state === 'blocked' ? 2 : 1, fx: w.dim ? null : fxOf(w.id),
        click: () => opts.onWorker(w.id),
      });
    }
    function crate(hidden, hm, list) {
      const t = el('button', 'dk-tok'); t.type = 'button';
      const say = `${hidden.length} more crew with ${mateName(hm)}: ${sentence(hidden)}.${band ? ' Open the full fleet.' : ' Show only this mate.'}`;
      t.title = say; t.setAttribute('aria-label', say); t.dataset.k = `more:${hm.id}:${list}`;
      t.append(txt('span', 'dk-crates', `+${hidden.length}`));
      t.onclick = () => (band ? opts.onMore(hm.id) : opts.onHome(hm.id));
      return t;
    }
    // Most urgent first; past the limit the rest fold into a crate that names what it holds.
    function crewList(ws, max, hm, look, list, poseOf) {
      const sorted = [...ws].sort(byPri);
      const shown = sorted.length > max ? sorted.slice(0, max - 1) : sorted;
      const out = shown.map((w) => crewBtn(w, hm, look, poseOf ? poseOf(w) : undefined));
      if (sorted.length > shown.length) out.push(crate(sorted.slice(shown.length), hm, list));
      return out;
    }
    function mateBtn(hm, look, resting) {
      const ws = live(hm.workers); const c = counts(ws);
      const pose = resting ? 'ease' : c.blocked ? 'signal' : c.working ? 'direct' : 'ease';
      const role = hm.kind === 'main' ? 'Firstmate' : `Second mate ${hm.label}`;
      const doing = resting ? 'no crew aboard, resting in the jolly boat' : hm.filteredOut ? 'its work is filtered out' : ws.length ? sentence(ws) : 'no crew aboard, at ease';
      let say = `${role}: ${doing}`;
      if (!hm.reachable) say += `, not answering${hm.observed_at ? `, last seen ${opts.ago(hm.observed_at)} ago` : ''}`;
      return charBtn('mate', look, pose, {
        say: `${say}. Show only this mate.`, name: mateName(hm), word: resting ? 'Resting' : ws.length ? sentence(ws) : 'At ease',
        bubble: c.blocked ? ['blocked', `${c.blocked}!`] : null, home: hm.id, k: `home:${hm.id}`, down: !hm.reachable,
        animate: pose !== 'ease' && hm.reachable, prio: 3, fx: resting ? fxOf(`mate:${hm.id}`) : null, click: () => opts.onHome(hm.id),
      });
    }
    function captainBtn(homes, name) {
      const need = homes.reduce((n, hm) => n + live(hm.workers).filter((w) => w.state === 'blocked').length, 0);
      return charBtn('mate', CAPTAIN, 'ease', { say: need ? `Captain (you): ${need} waiting on you. Show the next one.` : 'Captain (you): nothing is waiting on you.', name, word: need ? `${need} waiting on you` : 'All clear', bubble: need ? ['blocked', String(need)] : null, k: 'captain', click: () => opts.onCaptain() });
    }

    /* ---------- Ship: the flagship, side-on; height means urgency ---------- */
    const caps = band ? { nest: 2, deck: 4, hold: 4, fmDeck: 3, boat: 4 } : { nest: 4, deck: 8, hold: 8, fmDeck: 6, boat: 12 };
    function zones(ws, look) {
      const nest = ws.filter((w) => w.state === 'blocked');
      const working = ws.filter((w) => w.state === 'working');
      const climb = working.filter((w) => !w.dim && crewLook(w.id, look).task === 0).slice(0, 2);
      const deck = [...working.filter((w) => !climb.includes(w)), ...ws.filter((w) => w.state === 'done')];
      const hold = ws.filter((w) => w.state === 'waiting' || w.state === 'failed');
      return { nest, climb, deck, hold };
    }
    function rig(label, z, hm, look, flag) {
      const r = el('div', 'dk-rig'); r.dataset.name = label;
      // Shrouds run from the masthead down to the rail on each side, with ratlines across each pair.
      const sv = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); sv.setAttribute('class', 'dk-shrouds'); sv.setAttribute('preserveAspectRatio', 'none'); sv.setAttribute('viewBox', '0 0 100 100'); sv.setAttribute('aria-hidden', 'true');
      const ln = (x1, y1, x2, y2, c) => { const l = document.createElementNS(sv.namespaceURI, 'line'); l.setAttribute('x1', x1); l.setAttribute('y1', y1); l.setAttribute('x2', x2); l.setAttribute('y2', y2); if (c) l.setAttribute('class', c); sv.append(l); };
      for (const x of [3, 12, 88, 97]) ln(50, 0, x, 100);
      for (let y = 22; y < 100; y += 13) { const f = y / 100; ln(50 - 47 * f, y, 50 - 38 * f, y, 'rat'); ln(50 + 38 * f, y, 50 + 47 * f, y, 'rat'); }
      const s2 = el('span', 'dk-sail dk-s2', [txt('b', null, label)]);
      r.append(sv, el('div', 'dk-mast'), el('span', 'dk-yard dk-y1'), el('span', 'dk-yard dk-y2'), el('span', 'dk-sail dk-s1'), s2);
      r.append(el('span', `dk-flag${z.nest.some((w) => !w.dim) ? ' is-alarm' : ''}${flag ? ' is-gold' : ''}`));
      const nest = el('div', 'dk-nest', z.nest.length ? crewList(z.nest, caps.nest, hm, look, 'nest') : []);
      r.append(nest);
      z.climb.forEach((w, i) => r.append(el('div', `dk-climb dk-c${i}`, [crewBtn(w, hm, look, 'climb')])));
      return r;
    }
    function hold(hm, look, list) {
      const h = el('div', `dk-hold${list.some((w) => w.state === 'failed' && !w.dim) ? ' is-stopped' : ''}`, [el('span', 'dk-lamp'), el('span', 'dk-beam')]);
      if (list.length) h.append(...crewList(list, caps.hold, hm, look, 'hold', (w) => (w.state === 'waiting' ? 'hammock' : undefined)));
      return h;
    }
    function crewColumn(hm, look, label, withMate) {
      const ws = hm.workers; const z = zones(ws, look);
      const col = el('div', `dk-col dk-${sailState(live(ws))}${hm.reachable ? '' : ' is-down'}`);
      col.style.setProperty('--hue', look.flag || look.coat);
      const deck = el('div', 'dk-deck', [withMate ? mateBtn(hm, look) : null, ...crewList(z.deck, caps.deck, hm, look, 'deck')]);
      col.append(rig(label, z, hm, look), deck, el('div', 'dk-plank'), hold(hm, look, z.hold));
      if (!hm.reachable) col.append(txt('span', 'dk-fog', `${mateName(hm)} is not answering`));
      return col;
    }
    // A mast being raised or struck plays its animation from when the change was first seen.
    function mastFx(col, cls, at) { col.classList.add(cls); col.style.setProperty('--mast', `${-Math.round(since(at))}ms`); return col; }
    // Mates with no crew rest in the jolly boat in tow, so only working masts take room on deck.
    function jollyBoat(rest, looks) {
      const shown = rest.length > caps.boat ? rest.slice(0, caps.boat - 1) : rest;
      const boat = el('div', 'dk-boat', shown.map((hm) => mateBtn(hm, looks.get(hm.label), true)));
      if (rest.length > shown.length) {
        const more = rest.slice(shown.length);
        const t = el('button', 'dk-tok'); t.type = 'button';
        const say = `${more.length} more mates resting: ${more.map((hm) => hm.label).join(', ')}.${band ? ' Open the full fleet.' : ''}`;
        t.title = say; t.setAttribute('aria-label', say); t.dataset.k = 'more:boat';
        t.append(txt('span', 'dk-crates', `+${more.length}`));
        if (band) t.onclick = () => opts.onMore();
        boat.append(t);
      }
      return el('div', 'dk-tow', [el('span', 'dk-towline'), boat]);
    }
    function ship(homes, looks) {
      const scene = el('div', 'dk-scene dk-ship-scene');
      scene.append(el('span', 'dk-stars'), el('span', 'dk-orb'), el('span', 'dk-cloud'), el('span', 'dk-cloud dk-k2'), el('span', 'dk-gull'), el('span', 'dk-gull dk-g2'), el('span', 'dk-shoot'));
      const shipEl = el('div', 'dk-ship'); const row = el('div', 'dk-row');
      const sv = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); sv.setAttribute('class', 'dk-stays'); sv.setAttribute('aria-hidden', 'true');
      const mates = homes.filter((h) => h.kind !== 'main'); const main = homes.find((h) => h.kind === 'main');
      const rest = mates.length > 1 ? mates.filter((h) => h.reachable && !h.workers.length) : [];
      const onDeck = mates.filter((h) => !rest.includes(h));
      // Firstmate's own crew take a mast of their own only when no second mate works the main deck.
      const aft = onDeck.length > 0;
      const ownMast = !aft && main && (!mates.length || main.workers.length) ? main : null;
      const masts = [...onDeck, ...(ownMast ? [ownMast] : [])];
      const now = performance.now(); const shown = new Set(masts.map((h) => h.id));
      if (st.masts && motion()) {
        for (const id of shown) if (!st.masts.has(id)) st.born.set(id, now);
        for (const id of st.masts) if (!shown.has(id) && st.last.has(id)) st.leaving.set(id, now);
      }
      for (const [id, t] of st.born) if (now - t >= MAST_MS) st.born.delete(id);
      for (const [id, t] of st.leaving) if (now - t >= MAST_MS || shown.has(id)) st.leaving.delete(id);
      st.masts = shown;
      for (const h of masts) st.last.set(h.id, h);
      st.jib = homes.some((h) => live(h.workers).some((w) => w.state === 'working' || w.state === 'blocked'));
      const bow = el('div', 'dk-col dk-bow', [el('div', 'dk-rig'), el('div', 'dk-deck'), el('div', 'dk-plank'), el('div', 'dk-hold', [el('span', `dk-wake${st.jib ? ' is-on' : ''}`)])]);
      row.append(bow);
      // The main deck, in fleet order: a mast per working mate, a mast being struck where a mate's crew
      // just left, and Firstmate's own crew's mast last.
      const lookOf = (hm) => (hm.kind === 'main' ? FIRST : looks.get(hm.label));
      const labelOf = (hm) => (hm.kind === 'main' ? "Firstmate's crew" : hm.label);
      for (const hm of [...mates, ...(main ? [main] : [])]) {
        if (shown.has(hm.id)) { const c = crewColumn(hm, lookOf(hm), labelOf(hm), hm.kind !== 'main'); row.append(st.born.has(hm.id) ? mastFx(c, 'is-new', st.born.get(hm.id)) : c); }
        else if (st.leaving.has(hm.id)) {
          const was = st.last.get(hm.id);
          const g = mastFx(crewColumn({ ...was, workers: [], reachable: true }, lookOf(was), labelOf(was), false), 'is-leaving', st.leaving.get(hm.id));
          g.inert = true; g.setAttribute('aria-hidden', 'true'); row.append(g);
        }
      }
      // The quarterdeck: Firstmate under the mizzen; its crew join it only while mates work the main deck.
      if (main) {
        const ws = aft ? main.workers : [];
        const z = zones(ws, FIRST);
        const fm = el('div', `dk-col dk-stern dk-${sailState(live(ws))}`); fm.style.setProperty('--hue', GOLD);
        fm.append(rig('Firstmate', z, main, FIRST, true), el('div', 'dk-deck', [el('span', 'dk-quarter'), mateBtn(main, FIRST), ...crewList(z.deck, caps.fmDeck, main, FIRST, 'deck')]), el('div', 'dk-plank'), hold(main, FIRST, z.hold));
        row.append(fm);
      }
      // The poop deck: the captain alone, a level above everyone, under their own ensign, with the bell
      // that rings when someone new needs them.
      const ring = motion() && since(st.bell) < FX_MS;
      const bell = el('span', `dk-bell${ring ? ' is-ringing' : ''}`); if (ring) bell.style.setProperty('--fx', `${-Math.round(since(st.bell))}ms`);
      const cap = el('div', 'dk-col dk-cap', [
        el('div', 'dk-rig', [el('div', 'dk-staff'), el('span', 'dk-ensign')]),
        el('div', 'dk-deck', [el('span', 'dk-tier1'), el('span', 'dk-tier2'), wheelCanvas(), captainBtn(homes, 'Captain'), bell, el('span', 'dk-lantern')]),
        el('div', 'dk-plank'),
        el('div', 'dk-hold', [el('span', 'dk-win', [el('i'), el('i'), el('i')])]),
      ]);
      row.append(cap);
      shipEl.append(sv, row, el('div', 'dk-keel'), el('div', 'dk-sea'));
      if (rest.length) {
        shipEl.classList.add('has-tow');
        shipEl.style.setProperty('--tow', String(Math.min(rest.length, caps.boat) * 23 + 14));
        shipEl.append(jollyBoat(rest, looks));
      }
      scene.append(shipEl);
      return scene;
    }

    /* ---------- Muster: a card per mate, the same characters ---------- */
    function muster(homes, looks) {
      const scene = el('div', 'dk-scene dk-muster');
      const all = homes.flatMap((h) => live(h.workers));
      const capCard = el('div', 'dk-card is-cap', [el('span', 'dk-stripe'), el('div', 'dk-por', [captainBtn(homes, '')]),
        el('div', 'dk-body', [el('h3', null, [document.createTextNode('Captain '), txt('small', null, 'you')]), txt('div', 'dk-cnt', all.length ? sentence(all) : 'All quiet. Nothing running.')])]);
      capCard.style.setProperty('--hue', GOLD);
      scene.append(capCard);
      for (const hm of homes) {
        const look = hm.kind === 'main' ? FIRST : looks.get(hm.label);
        const ws = hm.workers;
        const card = el('div', `dk-card${hm.reachable ? '' : ' is-down'}`); card.style.setProperty('--hue', look.flag || look.coat);
        const plank = el('div', 'dk-plankrow', ws.length ? crewList(ws, band ? 8 : 24, hm, look, 'muster') : [txt('span', 'dk-empty', hm.filteredOut ? 'Its work is filtered out' : 'No crew aboard')]);
        const cnt = !hm.reachable ? (hm.reason || 'Not answering.') : ws.length ? sentence(live(ws)) || 'Filtered out' : 'At ease';
        card.append(el('span', 'dk-stripe'), el('div', 'dk-por', [mateBtn(hm, look)]),
          el('div', 'dk-body', [el('h3', null, [document.createTextNode(mateName(hm)), txt('small', null, hm.kind === 'main' ? 'first mate' : `${ws.length} crew`)]), txt('div', 'dk-cnt', cnt), plank]));
        scene.append(card);
      }
      return scene;
    }

    // ---- the sky: phase, and where the sun or moon stands ----
    function sky(scene) {
      if (!scene || !scene.classList.contains('dk-ship-scene')) return;
      const t = timeOfDay(skyClock());
      for (const p of ['night', 'dawn', 'day', 'dusk']) scene.classList.toggle(`dk-t-${p}`, p === t.phase);
      scene.dataset.sky = t.phase; scene.dataset.orb = t.body;
      scene.style.setProperty('--sky-x', String(t.x)); scene.style.setProperty('--sky-y', String(t.y));
    }

    // ---- size: the ship scales smoothly to fill its room ----
    // Every size on the ship is a logical pixel times --s, apart from its fixed side padding, and nothing
    // in its flow is fixed-size text, so one measurement at the current size gives the exact fit. A
    // change of fleet eases to the new size; a resize applies it at once, before the frame paints.
    const SIDE = 28;
    function fit(ease) {
      const scene = root.firstElementChild; if (!scene) return false;
      if (st.style === 'muster') { scene.style.setProperty('--s', '2'); return false; }
      const shipEl = scene.querySelector('.dk-ship');
      const H = root.clientHeight; const W = root.clientWidth;
      if (H < 10 || W < 10) return false;
      scene.classList.toggle('is-compact', band);
      const moving = shipEl.querySelectorAll('.dk-col.is-new, .dk-col.is-leaving');
      if (moving.length) scene.classList.add('is-measuring');
      const from = st.s;
      scene.style.setProperty('--s', String(from));
      const perH = (shipEl.offsetHeight + parseFloat(getComputedStyle(scene).paddingTop)) / from;
      const perW = (shipEl.offsetWidth - SIDE) / from;
      for (const c of moving) c.style.setProperty('--cw', (c.offsetWidth / from).toFixed(1));
      const s = Math.floor(Math.min(lim[1], Math.max(lim[0], Math.min(H / perH, (W - 16 - SIDE) / perW))) * 100) / 100;
      const eased = ease && Math.abs(from - s) > 0.01;
      if (moving.length) { void getComputedStyle(scene).getPropertyValue('--s'); scene.classList.remove('is-measuring'); }
      scene.classList.toggle('is-easing', eased);
      scene.style.setProperty('--s', String(s));
      st.s = s; st.compact = band;
      return eased;
    }

    // The stays, bowsprit and jib join masts in different columns, so they are drawn over the whole
    // ship from where the masts stand now, in screen pixels.
    function stays() {
      const scene = root.firstElementChild; const shipEl = scene && scene.querySelector('.dk-ship'); const sv = shipEl && shipEl.querySelector('.dk-stays');
      if (!sv) return;
      const b = shipEl.getBoundingClientRect(); if (!b.width) return;
      const k = parseFloat(getComputedStyle(scene).getPropertyValue('--s')) || st.s;
      const R = (e) => { const r = e.getBoundingClientRect(); return { l: r.left - b.left, t: r.top - b.top, r: r.right - b.left, w: r.width }; };
      const f = (n) => n.toFixed(1);
      const bow = R(shipEl.querySelector('.dk-bow')); const deckY = R(shipEl.querySelector('.dk-bow .dk-plank')).t;
      const stem = [bow.l + bow.w * 0.25, deckY]; const tip = [bow.l + 2 * k, deckY - 15 * k];
      const heads = [...shipEl.querySelectorAll('.dk-col:not(.is-leaving) .dk-mast')].map(R).map((m) => [m.l + m.w / 2, m.t + 6 * k]);
      const out = [`<line class="sprit" x1="${f(stem[0])}" y1="${f(stem[1])}" x2="${f(tip[0])}" y2="${f(tip[1])}" stroke-width="${f(2 * k)}"/>`];
      const rope = (a, c) => `<line x1="${f(a[0])}" y1="${f(a[1])}" x2="${f(c[0])}" y2="${f(c[1])}" stroke-width="${f(Math.max(1, k / 2))}"/>`;
      if (heads.length) {
        const fore = heads[0];
        if (st.jib) {
          const up = [tip[0] + (fore[0] - tip[0]) * 0.62, tip[1] + (fore[1] - tip[1]) * 0.62];
          out.push(`<polygon class="jib" points="${f(tip[0] + k)},${f(tip[1] + k)} ${f(up[0])},${f(up[1])} ${f(stem[0] + 6 * k)},${f(deckY - k)}"/>`);
        } else out.push(`<line class="furled" x1="${f(tip[0])}" y1="${f(tip[1])}" x2="${f(stem[0])}" y2="${f(stem[1] - k)}" stroke-width="${f(2 * k)}"/>`);
        out.push(rope(tip, fore));
        for (let i = 0; i + 1 < heads.length; i++) out.push(rope(heads[i], [heads[i + 1][0], heads[i + 1][1] + 8 * k]));
        const tier = shipEl.querySelector('.dk-tier2');
        if (tier) { const T = R(tier); out.push(rope(heads[heads.length - 1], [T.r - 2 * k, T.t])); }
      }
      sv.setAttribute('viewBox', `0 0 ${f(b.width)} ${f(b.height)}`);
      sv.innerHTML = out.join('');
    }

    // The ship opens at its stern, so the captain is in view on a narrow screen, and keeps where the
    // captain scrolled it to, counted from the stern, across updates and resizes.
    function edges(scene) {
      root.classList.toggle('dk-more-l', st.style !== 'muster' && scene.scrollLeft > 2);
      root.classList.toggle('dk-more-r', st.style !== 'muster' && scene.scrollWidth - scene.clientWidth - scene.scrollLeft > 2);
    }
    function place(scene) { if (!scene) return; scene.scrollLeft = scene.scrollWidth - scene.clientWidth - st.fromRight; scene.scrollTop = st.top; edges(scene); }
    // While masts are raised or struck, or the size eases, the stays follow the masts every frame.
    function settle(ms) {
      st.settle = performance.now() + ms;
      if (st.settling) return;
      st.settling = true;
      const step = () => { stays(); place(root.firstElementChild); if (performance.now() < st.settle) requestAnimationFrame(step); else st.settling = false; };
      requestAnimationFrame(step);
    }
    function build() {
      const focus = root.contains(document.activeElement) ? (document.activeElement.dataset.id ? `[data-id="${CSS.escape(document.activeElement.dataset.id)}"]` : document.activeElement.dataset.k ? `[data-k="${CSS.escape(document.activeElement.dataset.k)}"]` : null) : null;
      trackChanges();
      st.items = [];
      const looks = placeLooks(st.fleet.homes.filter((h) => h.kind !== 'main').map((h) => h.label));
      const scene = st.style === 'muster' ? muster(st.homes, looks) : ship(st.homes, looks);
      scene.classList.toggle('is-live', st.running);
      // A rebuild keeps every loop in phase with the page clock rather than restarting it.
      scene.style.setProperty('--clock', String(Math.round(performance.now())));
      root.replaceChildren(scene);
      sky(scene);
      if (st.style !== 'muster' && !st.fleet.counts.workers) root.append(txt('div', 'dk-quiet', 'All quiet. Sails furled, crew resting; new work comes aboard as soon as it starts.'));
      const eased = fit(motion() && st.built);
      st.built = true;
      place(scene);
      stays();
      if (st.style !== 'muster' && motion() && (eased || st.born.size || st.leaving.size)) settle(MAST_MS + 100);
      if (st.style !== 'muster' && (st.born.size || st.leaving.size)) {
        setTimeout(() => {
          for (const c of scene.querySelectorAll('.dk-col.is-new')) c.classList.remove('is-new');
          for (const c of scene.querySelectorAll('.dk-col.is-leaving')) c.remove();
          stays();
        }, MAST_MS + 50);
      }
      // Only the captain's own scrolling moves the anchor; a resize or rescale clamps scrollLeft too.
      const mine = () => { st.touched = performance.now(); };
      for (const ev of ['wheel', 'pointerdown', 'keydown', 'touchstart']) scene.addEventListener(ev, mine, { passive: true });
      scene.addEventListener('scroll', () => { if (performance.now() - (st.touched || -1e9) < 1500) { st.fromRight = scene.scrollWidth - scene.scrollLeft - scene.clientWidth; st.top = scene.scrollTop; } edges(scene); }, { passive: true });
      chooseAnimated();
      if (focus) root.querySelector(focus)?.focus({ preventScroll: true });
    }
    function chooseAnimated() {
      let n = 0;
      for (const it of [...st.items].sort((a, b) => b.prio - a.prio)) it.live = !!it.anim && (it.prio >= 2 || n++ < MAX_ANIM);
    }

    function tick() {
      const t0 = performance.now();
      for (const it of st.items) {
        if (!it.live) continue;
        const p = PERIOD[it.pose]; if (!p) continue;
        const fr = it.pose === 'waiting' ? ((t0 / p + it.seed * 3) % 1 < 0.06 ? 1 : 0) : Math.floor(t0 / p + it.seed * 4) % 2;
        paintItem(it, fr);
      }
      const ms = performance.now() - t0;
      st.stats.frames += 1; st.stats.ms.push(ms); if (st.stats.ms.length > 900) st.stats.ms.shift();
    }
    function still() { for (const it of st.items) paintItem(it, KEYFRAME[it.pose] || 0); }
    function setLive(on) { const sc = root.firstElementChild; if (sc) sc.classList.toggle('is-live', on); }

    function start() {
      if (opts.active && !opts.active()) return;
      if (st.running || !motion() || !st.visible || document.hidden) { if (!motion()) still(); return; }
      st.running = true; setLive(true);
      st.timer = setInterval(tick, TICK_MS);
    }
    function stop() { st.running = false; clearInterval(st.timer); setLive(false); }

    function setData(fleet, homes, sel, style) {
      st.fleet = fleet; st.homes = homes; st.sel = sel;
      if (style !== st.style) { st.style = style; st.fromRight = 0; st.top = 0; }
      const t0 = performance.now();
      build();
      st.stats.builds.push(performance.now() - t0);
      if (!motion()) { stop(); still(); }
    }

    const io = new IntersectionObserver((es) => { st.visible = es[0].isIntersecting; if (st.visible) start(); else stop(); });
    io.observe(root);
    document.addEventListener('visibilitychange', () => (document.hidden ? stop() : start()));
    // A resize refits in the observer callback itself, which runs after layout and before paint, so no
    // frame is ever drawn at the old size or scroll.
    new ResizeObserver(() => { const sc = root.firstElementChild; if (st.fleet && sc) { fit(false); place(sc); stays(); } }).observe(root);
    setInterval(() => sky(root.firstElementChild), 60000);

    return {
      st, setData, start, stop,
      stats() {
        const a = [...st.stats.ms].sort((x, y) => x - y);
        const secs = (performance.now() - st.stats.since) / 1000;
        return { frames: st.stats.frames, seconds: +secs.toFixed(1), fps: +(st.stats.frames / secs).toFixed(1), drawAvgMs: +(a.reduce((x, y) => x + y, 0) / (a.length || 1)).toFixed(3), drawP95Ms: +(a[Math.floor(a.length * 0.95)] || 0).toFixed(3), drawMaxMs: +(a[a.length - 1] || 0).toFixed(3), builds: st.stats.builds.length, buildAvgMs: +(st.stats.builds.reduce((x, y) => x + y, 0) / (st.stats.builds.length || 1)).toFixed(2), running: st.running, animated: st.running ? st.items.filter((i) => i.live).length : 0, characters: st.items.length, scale: st.s, compact: !!st.compact, style: st.style };
      },
      resetStats() { st.stats = { frames: 0, ms: [], builds: [], since: performance.now() }; },
    };
  }

  // The key: each state's pose, drawn still from the same sprites.
  function key(box, style) {
    const look = crewLook('key', { key: 'key', coat: hsl(200, 58, 56), shade: hsl(200, 52, 41) });
    const ship = style !== 'muster';
    const items = [
      ['working', 'working', 'Hauling, swabbing or hammering: running'],
      ['blocked', 'blocked', ship ? "Waving from the crow's nest: needs you" : 'Waving: needs you'],
      [ship ? 'hammock' : 'waiting', 'waiting', ship ? 'Asleep in a hammock below: waiting on someone else' : 'Sat on a barrel: waiting on someone else'],
      ['done', 'done', 'Holding up a chest: ready for review'],
      ['failed', 'failed', ship ? 'Slumped under an amber lantern: stopped' : 'Slumped: stopped'],
    ];
    for (const [pose, , label] of items) {
      const cv = document.createElement('canvas'); cv.width = 20; cv.height = 20; cv.setAttribute('aria-hidden', 'true');
      cv.getContext('2d').drawImage(frameOf('crew', look, pose, KEYFRAME[pose] || 0), 3, 1);
      const i = document.createElement('span'); i.className = 'fl-key__i'; i.append(cv, label); box.append(i);
    }
    const m = document.createElement('span'); m.className = 'fl-meta';
    m.textContent = ship
      ? "Each second mate with crew has a mast in their colour and stands at its foot; mates with no crew rest in the jolly boat in tow. Firstmate is on the quarterdeck, you are on the poop deck, and the bell rings when someone new needs you. Sails are set and the flag flies while crew run, reefed when they only wait, furled otherwise. Hover anyone to see who they are. The sky follows your local time. Fog: mate not answering."
      : 'Each card is a mate and their crew, in the mate\'s colour. Grey: mate not answering.';
    box.append(m);
  }

  window.Deck = { create, key, baseLook, placeLooks, crewLook, hueDist, timeOfDay, sailState };
})();
