// The Ship and Muster styles of the dashboard's fleet: the fleet as people on one ship. The captain
// stands alone on the poop deck at the stern, Firstmate (this home) on the quarterdeck below, and
// each second mate with crew at the foot of their own mast with their crew (the workers) around them;
// second mates with no crew sleep in hammocks in the wardroom under the poop deck. Muster shows the
// same characters as a card per mate. It draws the homes and workers fleet.js hands it (the server's
// `fleet` block, filtered); every character is original pixel art drawn here from rectangles, its
// colours and look derived from its name.
//
// The Ship is one low-resolution canvas scaled up by a whole number of device pixels, drawn from one
// layout in ship coordinates (`layout` below, exported as Deck.layout), with a layer of real buttons
// over it for focus, clicks and labels, as harbour.js draws the Harbour. Every part that touches
// another (a mast and its deck, a flag and its masthead, the wheel and its post) is placed from the
// same coordinate, so the parts cannot drift apart. Muster is DOM: a card per mate.
(function () {
  'use strict';
  const ST = { working: '#7cc4f0', waiting: '#8b95a8', blocked: '#ff6b5e', done: '#5fd3a0', failed: '#f2c14e' };
  const GLYPH = { blocked: '!', done: '✓', failed: '×' };
  const PRI = { blocked: 0, failed: 1, working: 2, waiting: 3, done: 4 };
  const SKIN = ['#f1c9a5', '#e0ac7e', '#c68a5c', '#9a6440', '#6e4529'];
  const HAIR = ['#2b1d14', '#5a3a22', '#8a5a2b', '#c9a15a', '#d9d2c4', '#a3402a'];
  const PANTS = ['#3a3246', '#5b4a36', '#2f3c4a', '#4a3a2a'];
  const GOLD = '#e0b84a'; const BOOT = '#2a1d14'; const STEEL = '#c3c7cf'; const EYE = '#1a1414'; const SHUT = '#7a4a34'; const WOODC = '#8a6a45'; const ROPE = '#a08560';
  const SIZE = { crew: [13, 16], mate: [20, 22], berth: [20, 11] };
  // Muster: at most this many crew run their loop at once; the rest hold their key frame.
  const MAX_ANIM = 8;
  const TICK_MS = 100;
  const PERIOD = { working: 650, blocked: 600, waiting: 2600, hammock: 1700, climb: 800, direct: 1300, signal: 600 };
  const KEYFRAME = { working: 2 };
  // How long a change plays: crew boarding, cheering, waving, slumping; a mast raised or struck; a mate
  // walking between the wardroom and the deck.
  const FX_MS = 1800;
  const MAST_MS = 900;
  const GHOST_MS = 600;
  const EASE_MS = 450;
  const ZOOM_MAX = 4;
  // A mate walks the decks at WALK and climbs ladders at CLIMB art pixels a second.
  const WALK = 70; const CLIMB = 40;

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
  const FIRST = { key: 'first', name: 'Firstmate', coat: '#d8d2c2', shade: '#a9a291', light: '#7cc4f0', hatC: '#2a2230', hat: 0, face: 2, extra: 3, skinC: SKIN[2], hairC: HAIR[0], pants: '#3a3246', peg: false, flag: GOLD };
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
  // (a crew member needs the captain), walk and climb (between the wardroom and the deck). fr picks
  // the frame; blink shuts the eyes.
  function drawMate(ctx, L, pose, fr, blink) {
    const r = pen(ctx);
    const up = fr % 2;
    if (pose === 'walk' && !up) {
      r(7, 16, 3, 2, L.pants); r(6, 18, 3, 2, L.pants); r(5, 20, 3, 2, BOOT);
      r(10, 16, 3, 2, L.pants); if (L.peg) { r(11, 18, 2, 1, L.pants); r(13, 19, 1, 3, WOODC); } else { r(11, 18, 3, 2, L.pants); r(12, 20, 3, 2, BOOT); }
    } else if (pose === 'climb') {
      r(7, 16, 3, up ? 2 : 4, L.pants); r(7, up ? 18 : 20, 3, 2, BOOT);
      r(10, 16, 3, up ? 3 : 1, L.pants); if (L.peg) r(11, up ? 19 : 17, 1, 3, WOODC); else r(10, up ? 19 : 17, 3, 2, BOOT);
    } else {
      r(7, 16, 3, 4, L.pants); r(10, 16, 3, L.peg ? 3 : 4, L.pants);
      r(7, 20, 3, 2, BOOT); if (L.peg) r(11, 19, 1, 3, WOODC); else r(10, 20, 3, 2, BOOT);
    }
    r(9, 16, 1, 1, '#00000033');
    r(6, 9, 8, 7, L.coat); r(12, 9, 2, 7, L.shade); r(9, 9, 2, 6, '#efe8d8'); r(9, 10, 1, 1, '#d8cdb5'); r(10, 12, 1, 1, '#d8cdb5');
    r(5, 14, 1, 4, L.coat); r(14, 14, 1, 4, L.shade); r(6, 9, 1, 6, L.light + '55');
    r(6, 15, 8, 1, '#3a2a1c'); r(9, 15, 2, 1, GOLD);
    if (L.epaulette) { r(5, 9, 2, 1, GOLD); r(13, 9, 2, 1, GOLD); r(8, 11, 1, 1, GOLD); r(8, 13, 1, 1, GOLD); }
    if (pose === 'signal') { const f = fr % 2; r(5, 7, 2, 3, L.coat); r(4, 5, 2, 2, L.coat); r(4, 4, 2, 1, L.skinC); r(3, 0, 1, 13, '#6b4a2b'); r(0, f, 3, 1, ST.blocked); r(0, 1 + f, 3, 1, ST.blocked); r(1, 2 + f, 2, 1, '#d9483c'); }
    else if (pose === 'climb' && !up) { r(4, 5, 2, 6, L.coat); r(4, 4, 2, 1, L.skinC); }
    else if (pose === 'walk' && !up) { r(4, 10, 2, 4, L.coat); r(3, 13, 2, 1, L.coat); r(3, 14, 2, 1, L.skinC); }
    else { r(4, 10, 2, 5, L.coat); r(4, 15, 2, 1, L.skinC); }
    const hook = L.extra === 2;
    if (pose === 'direct') {
      if (!(fr % 2)) { r(14, 10, 4, 2, L.shade); if (hook) r(18, 10, 1, 1, STEEL); else r(18, 10, 1, 2, L.skinC); }
      else { r(14, 9, 2, 2, L.shade); r(16, 7, 2, 2, L.shade); if (hook) r(18, 6, 1, 1, STEEL); else r(18, 6, 1, 2, L.skinC); }
    } else if (pose === 'climb' && up) {
      r(14, 5, 2, 6, L.shade); if (hook) r(14, 3, 1, 2, STEEL); else r(14, 4, 2, 1, L.skinC);
    } else if (pose === 'walk' && !up) {
      r(14, 10, 2, 4, L.shade); r(15, 13, 2, 1, L.shade); if (hook) r(16, 14, 1, 2, STEEL); else r(15, 14, 2, 1, L.skinC);
    } else {
      r(14, 10, 2, 5, L.shade);
      if (hook) { r(15, 15, 1, 2, STEEL); r(14, 17, 1, 1, STEEL); } else r(14, 15, 2, 1, L.skinC);
      if (L.extra === 3) { r(16, 11, 1, 5, '#b08a3e'); r(16, 11, 1, 1, '#e8d9a8'); }
    }
    const eye = blink ? SHUT : EYE;
    r(7, 3, 6, 6, L.skinC); r(12, 3, 1, 6, '#00000018'); r(8, 5, 1, 1, eye); r(11, 5, 1, 1, eye); r(9, 7, 2, 1, '#8a4a3a');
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

  // A resting mate asleep in the wardroom, on a 20 x 11 grid: a hammock in their own colour trimmed
  // with gold, a nightcap in their colour, eyes shut. The crew's hammocks are plain canvas.
  function drawBerth(ctx, L, fr) {
    const r = pen(ctx); const d = fr ? 0 : 1;
    // rope fans from the two hooks to the hammock's ends
    r(0, 0, 1, 1, GOLD); r(19, 0, 1, 1, GOLD);
    r(0, 1, 1, 1, ROPE); r(1, 2, 1, 1, ROPE); r(1, 3, 1, 1, ROPE); r(2, 1, 1, 1, ROPE); r(2, 3, 1, 1, ROPE);
    r(19, 1, 1, 1, ROPE); r(18, 2, 1, 1, ROPE); r(18, 3, 1, 1, ROPE); r(17, 1, 1, 1, ROPE); r(17, 3, 1, 1, ROPE);
    // the sling: the mate's own colour, edged in gold
    r(1, 4, 18, 1, GOLD); r(1, 5, 18, 2, L.coat); r(2, 7, 16, 1, L.shade); r(4, 8, 12, 1, L.shade); r(6, 9, 8, 1, GOLD);
    r(1, 5, 1, 1, L.shade); r(18, 5, 1, 1, L.shade);
    // asleep under a blanket that rises and falls, a nightcap in their colour
    r(7, 2 + d, 10, 3 - d, L.light); r(7, 4, 10, 1, L.coat); r(15, 3, 2, 1, BOOT);
    r(2, 3, 5, 2, '#efe8d8');
    r(3, 1, 4, 3, L.skinC); r(4, 2, 1, 1, SHUT); r(6, 3, 1, 1, '#b8735e');
    r(3, 0, 4, 1, L.coat); r(2, 1, 1, 1, L.coat); r(1, 2, 1, 1, L.light);
  }

  // Crew, on a 13 x 16 grid; the bandana and sash take their mate's colour. Working loops have four
  // frames (two held key poses and the moves between them); waving has three.
  function drawCrew(ctx, C, st, fr, blink) {
    const r = pen(ctx);
    const shirtA = ['#efe8d8', '#e8dcc0', '#efe8d8'][C.shirt]; const shirtB = ['#2c3e6b', '#e8dcc0', '#6b4a2b'][C.shirt];
    const eye = blink ? SHUT : EYE;
    const body = (dy) => {
      r(4, 8 + dy, 5, 4, shirtA); if (C.shirt === 0) { r(4, 8 + dy, 5, 1, shirtB); r(4, 10 + dy, 5, 1, shirtB); } if (C.shirt === 2) { r(4, 8 + dy, 1, 4, shirtB); r(8, 8 + dy, 1, 4, shirtB); }
      r(8, 8 + dy, 1, 3, '#00000014'); r(4, 11 + dy, 5, 1, C.group);
    };
    const head = (dy, down) => {
      r(4, 3 + dy, 5, 5, C.skinC);
      if (down) { r(5, 6 + dy, 1, 1, eye); r(7, 6 + dy, 1, 1, eye); } else { r(5, 5 + dy, 1, 1, eye); r(7, 5 + dy, 1, 1, eye); }
      r(4, 2 + dy, 5, 2, C.group); r(9, 3 + dy, 1, 1, C.group); r(10, 4 + dy, 1, 1, C.groupD); r(4, 4 + dy, 1, 2, C.hairC);
    };
    const legs = () => { r(4, 12, 2, 3, C.pants); r(7, 12, 2, 3, C.pants); r(4, 15, 2, 1, BOOT); r(7, 15, 2, 1, BOOT); };
    const f4 = fr % 4;
    if (st === 'working') {
      legs(); body(0); head(0); r(3, 8, 1, 3, shirtA); r(3, 11, 1, 1, C.skinC);
      if (C.task === 0) { // hauling a line: hands high, halfway, low, halfway
        r(12, 0, 1, 16, ROPE);
        const hy = [5, 7, 9, 7][f4];
        r(9, hy + (hy < 7 ? 1 : 0), 2, 1, shirtA); r(11, hy, 1, 1, C.skinC);
      } else if (C.task === 1) { // swabbing the deck: the mop sweeps out and back
        r(9, 8, 1, 2, shirtA); r(9, 10, 1, 1, C.skinC);
        if (f4 === 0) { r(10, 9, 1, 2, WOODC); r(11, 11, 1, 2, WOODC); r(11, 13, 1, 2, WOODC); r(10, 15, 3, 1, '#d9d2c4'); }
        else if (f4 === 2) { r(10, 9, 1, 6, WOODC); r(8, 15, 4, 1, '#d9d2c4'); }
        else { r(10, 9, 1, 3, WOODC); r(11, 12, 1, 3, WOODC); r(9, 15, 4, 1, '#d9d2c4'); }
      } else { // hammering a plank: raised, coming down, struck, lifting
        r(8, 15, 5, 1, '#c9a36a');
        if (f4 === 0) { r(9, 5, 1, 3, shirtA); r(9, 4, 1, 1, C.skinC); r(10, 2, 1, 3, WOODC); r(10, 1, 2, 2, '#7b8496'); }
        else if (f4 === 2) { r(9, 9, 2, 1, shirtA); r(11, 9, 1, 1, C.skinC); r(11, 10, 1, 3, WOODC); r(11, 13, 2, 2, '#7b8496'); }
        else { r(9, 7, 2, 1, shirtA); r(11, 7, 1, 1, C.skinC); r(12, 5, 1, 3, WOODC); r(11, 4, 2, 2, '#7b8496'); }
      }
    } else if (st === 'waiting') { // sat on a barrel (Muster)
      r(3, 10, 7, 6, '#7a5433'); r(3, 11, 7, 1, '#3d2b1b'); r(3, 14, 7, 1, '#3d2b1b'); r(4, 10, 5, 1, '#9b7247'); r(8, 12, 1, 2, '#00000022');
      body(-2); head(-2, !fr); r(3, 7, 1, 3, shirtA); r(9, 7, 1, 3, shirtA); r(3, 10, 1, 1, C.skinC); r(9, 10, 1, 1, C.skinC);
      r(4, 10, 2, 1, C.pants); r(7, 10, 2, 1, C.pants); r(4, 11, 2, 3, C.pants); r(7, 11, 2, 3, C.pants); r(4, 14, 2, 1, BOOT); r(7, 14, 2, 1, BOOT);
    } else if (st === 'blocked') { // waving for the captain: up, out, back over the head
      legs(); body(0); head(0); r(3, 8, 1, 3, shirtA); r(3, 11, 1, 1, C.skinC);
      const f3 = fr % 3;
      if (f3 === 0) { r(9, 4, 1, 4, shirtA); r(9, 3, 1, 1, C.skinC); }
      else if (f3 === 1) { r(9, 6, 1, 2, shirtA); r(10, 4, 1, 2, shirtA); r(11, 3, 1, 1, C.skinC); }
      else { r(9, 5, 1, 3, shirtA); r(8, 2, 1, 3, shirtA); r(8, 1, 1, 1, C.skinC); }
    } else if (st === 'done') { // holding up the haul
      legs(); body(0); head(0);
      const up = fr % 2;
      r(2, 8 - up, 9, 5, '#8a5a2b'); r(2, 8 - up, 9, 2, '#a86e35'); r(2, 10 - up, 9, 1, '#6b4a2b'); r(6, 10 - up, 1, 2, GOLD); r(3, 7 - up, 2, 1, GOLD); r(7, 7 - up, 2, 1, GOLD); r(1, 9 - up, 1, 2, C.skinC); r(11, 9 - up, 1, 2, C.skinC);
    } else if (st === 'hammock') { // waiting: asleep in a plain canvas hammock slung in the hold
      const d = fr % 2 ? 1 : 0;
      r(0, 1, 1, 1, ROPE); r(1, 3, 1, 1, ROPE); r(1 + d, 5, 1, 1, ROPE); r(2 + d, 7, 1, 1, ROPE);
      r(12, 1, 1, 1, ROPE); r(11, 3, 1, 1, ROPE); r(11 + d, 5, 1, 1, ROPE); r(10 + d, 7, 1, 1, ROPE);
      r(2 + d, 8, 3, 3, C.skinC); r(2 + d, 8, 3, 1, C.group); r(3 + d, 10, 1, 1, SHUT);
      r(5 + d, 9, 5, 2, ['#efe8d8', '#e8dcc0', '#efe8d8'][C.shirt]); r(10 + d, 9, 1, 2, C.pants);
      r(2 + d, 10, 9, 1, '#d9c9a0'); r(3 + d, 11, 7, 1, '#c4b088'); r(4 + d, 12, 5, 1, '#d9c9a0'); r(3 + d, 11, 1, 1, C.group); r(9 + d, 11, 1, 1, C.group);
    } else if (st === 'climb') { // working the rigging, seen from behind
      const sA = ['#efe8d8', '#e8dcc0', '#efe8d8'][C.shirt];
      r(4, 2, 5, 5, C.skinC); r(4, 2, 5, 3, C.hairC); r(4, 1, 5, 2, C.group); r(9, 2, 1, 1, C.groupD);
      r(4, 7, 5, 4, sA); r(4, 10, 5, 1, C.group);
      if (!(fr % 2)) { r(3, 2, 1, 5, sA); r(3, 1, 1, 1, C.skinC); r(9, 5, 1, 3, sA); r(9, 4, 1, 1, C.skinC); r(4, 11, 2, 2, C.pants); r(4, 13, 2, 1, BOOT); r(7, 11, 2, 4, C.pants); r(7, 15, 2, 1, BOOT); }
      else { r(3, 5, 1, 3, sA); r(3, 4, 1, 1, C.skinC); r(9, 2, 1, 5, sA); r(9, 1, 1, 1, C.skinC); r(4, 11, 2, 4, C.pants); r(4, 15, 2, 1, BOOT); r(7, 11, 2, 2, C.pants); r(7, 13, 2, 1, BOOT); }
    } else { // stopped: slumped, bandana dropped beside them
      r(2, 14, 4, 2, C.pants); r(7, 14, 4, 2, C.pants); r(1, 15, 1, 1, BOOT); r(11, 15, 1, 1, BOOT);
      r(4, 10, 5, 4, shirtA); r(4, 13, 5, 1, C.group);
      r(4, 6, 5, 4, C.skinC); r(4, 6, 5, 1, C.hairC); r(5, 8, 1, 1, eye); r(7, 8, 1, 1, eye); r(3, 11, 1, 3, shirtA); r(9, 11, 1, 3, shirtA);
      r(10, 15, 3, 1, C.group);
    }
  }

  // Each look's frames are drawn and outlined once, then copied; the outline pass never runs per
  // frame. v is a bit set: 1 breathes in (the head and shoulders settle one pixel), 2 blinks.
  const CACHE = new Map();
  const BREATH_ROW = { crew: 9, mate: 10 };
  function frameOf(kind, look, pose, fr, v = 0) {
    const key = `${kind}|${look.key}|${pose}|${fr}|${v}`;
    let cv = CACHE.get(key);
    if (!cv) {
      const [w, h] = SIZE[kind];
      cv = document.createElement('canvas'); cv.width = w + 2; cv.height = h + 2;
      const ctx = cv.getContext('2d', { willReadFrequently: true });
      if (kind === 'crew') drawCrew(ctx, look, pose, fr, v & 2); else if (kind === 'berth') drawBerth(ctx, look, fr); else drawMate(ctx, look, pose, fr, v & 2);
      if (v & 1 && BREATH_ROW[kind]) {
        const n = BREATH_ROW[kind]; const top = document.createElement('canvas'); top.width = cv.width; top.height = n;
        top.getContext('2d').drawImage(cv, 0, 0, cv.width, n, 0, 0, cv.width, n);
        ctx.clearRect(0, 0, cv.width, n); ctx.drawImage(top, 0, 1);
      }
      outline(cv);
      if (CACHE.size > 4000) CACHE.clear();
      CACHE.set(key, cv);
    }
    return cv;
  }

  const el = (tag, cls, kids) => { const e = document.createElement(tag); if (cls) e.className = cls; if (kids) e.append(...kids.filter(Boolean)); return e; };
  const txt = (tag, cls, t) => { const e = el(tag, cls); e.textContent = t; return e; };
  const counts = (ws) => { const c = { blocked: 0, working: 0, waiting: 0, done: 0, failed: 0, running: 0 }; for (const w of ws) { c[w.state] = (c[w.state] || 0) + 1; if (FmOrder.isRunning(w)) c.running += 1; } return c; };
  function sentence(ws) {
    if (!ws.length) return '';
    const c = counts(ws); const p = [];
    if (c.blocked) p.push(`${c.blocked} need${c.blocked === 1 ? 's' : ''} you`);
    if (c.running) p.push(`${c.running} running`);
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
  const easeInOut = (p) => (p < 0.5 ? 2 * p * p : 1 - (-2 * p + 2) ** 2 / 2);
  const easeOut = (p) => 1 - (1 - p) ** 3;
  const clamp01 = (p) => Math.max(0, Math.min(1, p));

  // What just changed since the last snapshot: crew boarding, finishing, needing the captain or
  // stopping, and mates waking or going to rest, each played once.
  function changeTracker() {
    const T = { seen: null, fx: new Map(), bell: -1e9 };
    T.update = (homes) => {
      const now = performance.now(); const seen = new Map();
      for (const hm of homes) {
        for (const w of hm.workers) seen.set(w.id, w.state);
        if (hm.kind !== 'main') seen.set(`mate:${hm.id}`, hm.workers.length || !hm.reachable ? 'aboard' : 'resting');
      }
      const woke = []; const slept = [];
      if (T.seen) {
        for (const [id, s] of seen) {
          const was = T.seen.get(id);
          if (was === s) continue;
          if (id.startsWith('mate:')) { if (was) (s === 'aboard' ? woke : slept).push(id.slice(5)); continue; }
          const kind = !was || s === 'working' ? 'board' : s === 'done' ? 'done' : s === 'blocked' ? 'alarm' : s === 'failed' ? 'fail' : null;
          if (kind) T.fx.set(id, { kind, at: now });
          if (kind === 'alarm') T.bell = now;
        }
      }
      for (const [id, f] of T.fx) if (now - f.at >= FX_MS) T.fx.delete(id);
      T.primed = !!T.seen;
      T.seen = seen;
      return { woke, slept };
    };
    return T;
  }

  /* ---------- the mate pop-up: who the mate is and what each crew member is doing ---------- */
  function popup(root, opts, anchorKey, hm, more) {
    root.querySelector('.dk-pop')?.closePop(false);
    const pop = el('div', 'dk-pop'); pop.setAttribute('role', 'dialog'); pop.setAttribute('aria-modal', 'false');
    const id = `dkPop${Math.random().toString(36).slice(2, 8)}`;
    pop.setAttribute('aria-labelledby', id); pop.dataset.for = anchorKey;
    const close = (back = true) => {
      pop.remove(); document.removeEventListener('pointerdown', outside, true);
      if (back) root.querySelector(`[data-k="${CSS.escape(anchorKey)}"]`)?.focus({ preventScroll: true });
    };
    const outside = (e) => { if (!pop.contains(e.target)) close(!e.target.closest('button, a, input, select, textarea')); };
    const x = el('button', 'dk-pop__x'); x.type = 'button'; x.setAttribute('aria-label', 'Close'); x.textContent = '×'; x.onclick = () => close();
    pop.append(x);
    const wordOf = (w, reachable) => (opts.crewWord ? opts.crewWord(w, reachable) : opts.word(w.state, reachable));
    const pickWorker = (id) => (opts.mode === 'band' && opts.onCrewRow ? opts.onCrewRow(id) : opts.onWorker(id));
    if (more && more.workers) {
      pop.append(el('h3', null, [txt('span', null, more.title), txt('small', null, mateName(hm))]));
      pop.lastChild.id = id;
      const ul = el('ul', 'dk-pop__l');
      for (const w of more.workers) {
        const b = el('button', `dk-pop__w s-${w.state}`); b.type = 'button'; b.dataset.id = w.id;
        b.append(el('span', `fl-dot s-${w.state}`), txt('b', null, w.title), txt('span', null, wordOf(w, hm.reachable)));
        b.onclick = () => { close(false); pickWorker(w.id); };
        ul.append(el('li', null, [b]));
      }
      pop.append(ul);
    } else if (more) {
      pop.append(el('h3', null, [txt('span', null, more.title)]));
      pop.lastChild.id = id;
      const ul = el('ul', 'dk-pop__l');
      for (const m of more.homes) {
        const b = el('button', 'dk-pop__w'); b.type = 'button';
        b.append(txt('b', null, mateName(m)), txt('span', null, m.workers.length ? sentence(live(m.workers)) : 'resting'));
        b.onclick = () => { close(false); popup(root, opts, anchorKey, m); };
        ul.append(el('li', null, [b]));
      }
      pop.append(ul);
    } else {
      const ws = [...hm.workers].sort(byPri); const lv = live(ws);
      const role = hm.kind === 'main' ? 'first mate' : 'second mate';
      const h3 = el('h3', null, [txt('span', null, mateName(hm)), txt('small', null, role)]); h3.id = id;
      pop.append(h3);
      if (hm.scope) pop.append(txt('p', 'dk-pop__m', hm.scope));
      const status = !hm.reachable ? `Not answering${hm.observed_at ? `, last seen ${opts.ago(hm.observed_at)} ago` : ''}. ${hm.reason && !/not answering/i.test(hm.reason) ? hm.reason : ''}`.trim()
        : hm.filteredOut ? 'Its work is filtered out.' : !ws.length ? (hm.kind === 'main' ? 'No crew aboard, at ease on the quarterdeck.' : 'No crew aboard, asleep in the wardroom.') : `${sentence(lv) || 'All filtered out'}.`;
      pop.append(txt('p', `dk-pop__s${hm.reachable ? '' : ' is-down'}`, status));
      if (ws.length) {
        const ul = el('ul', 'dk-pop__l');
        for (const w of ws) {
          const b = el('button', `dk-pop__w s-${w.state}`); b.type = 'button'; b.dataset.id = w.id;
          b.append(el('span', `fl-dot s-${w.state}`), txt('b', null, w.title), txt('span', null, wordOf(w, hm.reachable)));
          b.onclick = () => { close(false); pickWorker(w.id); };
          ul.append(el('li', null, [b]));
        }
        pop.append(ul);
      }
      if (opts.mode !== 'band') {
        const acts = el('div', 'dk-pop__a');
        const only = el('button', 'btn btn--sm'); only.type = 'button'; only.textContent = 'Show only this mate';
        only.onclick = () => { close(false); opts.onHome(hm.id); };
        acts.append(only); pop.append(acts);
      }
    }
    pop.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } });
    pop.closePop = close;
    root.append(pop);
    // The band is short and a mate can have many crew: the list scrolls inside a pop-up that fits.
    pop.style.maxHeight = `${Math.max(80, root.getBoundingClientRect().height - 12)}px`;
    // Beside the character it is about, inside the scene, above it when there is room.
    const a = root.querySelector(`[data-k="${CSS.escape(anchorKey)}"]`);
    const R = root.getBoundingClientRect(); const A = a ? a.getBoundingClientRect() : { left: R.left + R.width / 2, top: R.top + R.height / 2, width: 0, height: 0, bottom: R.top + R.height / 2 };
    const pw = pop.offsetWidth; const ph = pop.offsetHeight;
    const ax = A.left - R.left; const above = A.top - R.top - ph - 8; const below = A.bottom - R.top + 8;
    let left; let top;
    if (above >= 6 || below + ph <= R.height - 6) {
      left = ax + A.width / 2 - pw / 2; top = above >= 6 ? above : below;
    } else {
      // No room above or below: beside the character, on whichever side has more room.
      left = ax + A.width + 10 + pw <= R.width - 6 || ax < R.width / 2 ? ax + A.width + 10 : ax - pw - 10;
      top = A.top - R.top + A.height / 2 - ph / 2;
    }
    pop.style.left = `${Math.round(Math.max(6, Math.min(R.width - pw - 6, left)))}px`;
    pop.style.top = `${Math.round(Math.max(6, Math.min(R.height - ph - 6, top)))}px`;
    setTimeout(() => { if (pop.isConnected) document.addEventListener('pointerdown', outside, true); }, 0);
    x.focus({ preventScroll: true });
    return pop;
  }
  function closePopup(root) { const p = root.querySelector('.dk-pop'); if (!p) return false; p.closePop(); return true; }

  /* ================= Ship: the layout, in ship coordinates ================= */
  // x runs from the bowsprit's tip (0) to the stern; y is up from the waterline (0), so every deck is
  // negative. A deck's number is its top plank row: whatever stands on it has its lowest pixel row on
  // that line (a sprite's outline row overlaps the plank's top edge, as boots on planks).
  const SPR = { crew: [15, 18], mate: [22, 24], berth: [22, 13], crate: [13, 12] };
  const DIMS = {
    band: { deck: -22, qd: 7, pd: 14, rise: 5, mast: 56, miz: 40, staff: 24, nest: 20, yards: [[24, 32, 15]], mizYard: [17, 24, 12], nestCap: 1, climbCap: 1, deckCap: 3, fmCap: 2, holdCap: 3, minCol: 48, minQW: 50, minPW: 56, bow: 24, sprit: 16, spread: 9, below: 7, berthRows: 1, berthCap: 3 },
    modal: { deck: -26, qd: 9, pd: 18, rise: 7, mast: 82, miz: 58, staff: 32, nest: 20, yards: [[24, 32, 15], [44, 40, 15]], mizYard: [22, 28, 15], nestCap: 2, climbCap: 2, deckCap: 6, fmCap: 4, holdCap: 4, minCol: 56, minQW: 58, minPW: 62, bow: 30, sprit: 20, spread: 12, below: 10, berthRows: 2, berthCap: 4 },
  };
  const FLOOR = -4;
  const SIDE = 6;
  const TOP_PAD = 5;

  function zones(ws, look, D) {
    const blocked = ws.filter((w) => w.state === 'blocked');
    const nest = blocked.slice(0, D.nestCap);
    const working = ws.filter((w) => w.state === 'working');
    const climb = working.filter((w) => !w.dim && crewLook(w.id, look).task === 0).slice(0, D.climbCap);
    const deck = [...blocked.slice(D.nestCap), ...working.filter((w) => !climb.includes(w)), ...ws.filter((w) => w.state === 'done')].sort(byPri);
    const hold = ws.filter((w) => w.state === 'waiting' || w.state === 'failed').sort(byPri);
    return { nest, climb, deck, hold };
  }

  // homes: the fleet.js homes (filtered). o.mode: 'band' or 'modal'. o.grow: mast id -> 0..1 while a
  // mast is raised or struck. o.leaving: homes whose mast is being struck. o.maxMasts: past this
  // many working mates the rest fold into one "+N mates" crate. o.looks: names -> looks.
  function layout(homes, o = {}) {
    const mode = o.mode === 'band' ? 'band' : 'modal'; const D = DIMS[mode];
    const grow = o.grow || new Map(); const leaving = o.leaving || new Map();
    const looks = o.looks || placeLooks(homes.filter((h) => h.kind !== 'main').map((h) => h.label));
    const main = homes.find((h) => h.kind === 'main');
    const mates = homes.filter((h) => h.kind !== 'main');
    const resting = mates.filter((h) => h.reachable && !h.workers.length);
    let aboard = mates.filter((h) => !resting.includes(h));
    let moreMates = [];
    if (o.maxMasts != null && aboard.length > o.maxMasts) {
      const keep = new Set([...aboard].sort((a, b) => (a.workers.some((w) => w.state === 'blocked') ? 0 : 1) - (b.workers.some((w) => w.state === 'blocked') ? 0 : 1) || live(b.workers).length - live(a.workers).length).slice(0, Math.max(0, o.maxMasts)).map((h) => h.id));
      moreMates = aboard.filter((h) => !keep.has(h.id)); aboard = aboard.filter((h) => keep.has(h.id));
    }
    const aft = aboard.length > 0 || moreMates.length > 0;
    const ownMast = !aft && main && (!mates.length || main.workers.length) ? main : null;
    const L = { mode, band: mode === 'band', deck: D.deck, qd: D.deck - D.qd, pd: D.deck - D.pd, floor: FLOOR, holdTop: D.deck + 3, rise: D.rise, below: D.below, masts: [], chars: [], holds: [], stays: [], lights: [], moreMates, resting };
    const lookOf = (hm) => (hm.kind === 'main' ? FIRST : looks.get(hm.label) || paint(baseLook(hm.label)));
    const crewChar = (w, hm, look, x, line, zone, pose, mast) => {
      const [cw, ch] = SPR.crew;
      return { key: `w:${w.id}`, kind: 'crew', sprite: 'crew', id: w.id, home: hm.id, hm, worker: w, look: crewLook(w.id, look), pose: pose || w.state, x, y: line - ch + 1, w: cw, h: ch, line, zone, mast, dim: !!w.dim, down: !hm.reachable };
    };
    const mateChar = (hm, look, x, line, zone, mast) => {
      const [mw, mh] = SPR.mate; const lv = live(hm.workers); const c = counts(lv);
      const pose = c.blocked ? 'signal' : c.working ? 'direct' : 'ease';
      return { key: `home:${hm.id}`, kind: 'mate', sprite: 'mate', home: hm.id, hm, look, pose, x, y: line - mh + 1, w: mw, h: mh, line, zone, mast, down: !hm.reachable };
    };
    const crateChar = (hidden, hm, x, line, mast) => ({ key: `more:${hm.id}`, kind: 'crate', sprite: 'crate', home: hm.id, hm, hidden, x, y: line - SPR.crate[1] + 1, w: SPR.crate[0], h: SPR.crate[1], line, zone: 'deck', mast });

    const stemX = D.sprit; const mainX0 = stemX + D.bow;
    L.stemX = stemX; L.mainX0 = mainX0;
    // A mast is placed in its column; its column is as wide as its crew need, eased by g while the
    // mast is raised or struck.
    function mastAt(id, hm, look, x0, g, workers, kind) {
      const z = zones(workers, look, D);
      const deckShown = z.deck.length > D.deckCap ? z.deck.slice(0, D.deckCap - 1) : z.deck;
      const holdCap = D.holdCap;
      const holdShown = z.hold.length > holdCap ? z.hold.slice(0, holdCap - 1) : z.hold;
      const hidden = [...z.deck.slice(deckShown.length), ...z.hold.slice(holdShown.length)];
      const natural = Math.max(D.minCol, 30 + (deckShown.length + (hidden.length ? 1 : 0)) * 13 + 4, 6 + holdShown.length * 15);
      const w = Math.round(natural * g);
      const mx = x0 + Math.round(26 * g);
      // While a mast is raised or struck its whole rig scales with it, so every part stays above the deck.
      const truck = L.deck - Math.round(D.mast * g);
      const nestY = truck + Math.round(D.nest * g);
      const even = (v) => 2 * Math.max(1, Math.round((v * g) / 2));
      const nestW = (v) => Math.max(1, Math.round(v * g));
      const lv = live(workers);
      const m = {
        id, home: hm.id, hm, look, kind, label: kind === 'own' ? "Firstmate's crew" : hm.label, x: mx, x0, x1: x0 + w, w, g, deck: L.deck, foot: FLOOR, truck,
        sail: g < 1 ? 'furl' : sailState(lv), alarm: z.nest.some((w2) => !w2.dim), down: !hm.reachable, nestY,
        flag: { x: mx + 2, y: truck, w: 9, h: 5 },
        yards: D.yards.map(([off, yw, sh]) => ({ y: truck + Math.round(off * g), w: even(yw), h: Math.round(sh * g) })),
        nest: { y: nestY, x0: mx - nestW(6 + (z.nest.length > 1 ? 6 : 0)), x1: mx + nestW(8 + (z.nest.length > 1 ? 6 : 0)) },
        shrouds: [-1, 1].map((sd) => ({ sd, top: [sd < 0 ? mx - 1 : mx + 2, nestY + 1], foot: [sd < 0 ? mx - Math.round(D.spread * g) : mx + 1 + Math.round(D.spread * g), L.deck] })),
      };
      if (!hm.reachable) m.fog = { x0: x0 - 3, x1: x0 + w + 3, y0: truck - 3, y1: L.deck - SPR.mate[1] - 3 };
      L.masts.push(m);
      if (g < 1) return m;
      if (kind !== 'own') L.chars.push(mateChar(hm, look, x0 + 3, L.deck, 'deck', m));
      deckShown.forEach((w2, i) => L.chars.push(crewChar(w2, hm, look, x0 + 29 + i * 13, L.deck, 'deck', null, m)));
      if (hidden.length) L.chars.push(crateChar(hidden, hm, x0 + 30 + deckShown.length * 13, L.deck, m));
      z.nest.forEach((w2, i) => L.chars.push(crewChar(w2, hm, look, z.nest.length > 1 ? (i ? mx + 2 : mx - 13) : mx - 6, nestY, 'nest', null, m)));
      // Climbers stand on the ratlines of the right-hand shroud, at a ratline row.
      const sh = m.shrouds[1];
      z.climb.forEach((w2, i) => {
        const span = sh.foot[1] - sh.top[1];
        const rat = Math.round(((i ? 0.42 : 0.72) * span) / 4) * 4;
        const line = sh.top[1] + rat;
        const sx = Math.round(sh.top[0] + ((sh.foot[0] - sh.top[0]) * rat) / span);
        const c = crewChar(w2, hm, look, sx - 7, line, 'climb', 'climb', m); c.shroud = sh; c.rat = rat; L.chars.push(c);
      });
      const hold = { x0: x0 + 1, x1: x0 + w - 1, y0: L.holdTop, y1: FLOOR, home: hm.id, stopped: holdShown.some((w2) => w2.state === 'failed' && !w2.dim), down: !hm.reachable, lamp: [x0 + 4, L.holdTop + 2] };
      L.holds.push(hold);
      holdShown.forEach((w2, i) => {
        const x = x0 + 4 + i * 15;
        if (w2.state === 'waiting') { const c = crewChar(w2, hm, look, x, 0, 'hold', 'hammock', m); c.y = L.holdTop - 1; c.line = null; c.beam = L.holdTop - 1; L.chars.push(c); }
        else L.chars.push(crewChar(w2, hm, look, x, FLOOR, 'hold', w2.state, m));
      });
      return m;
    }

    // The main deck, in fleet order: a mast per working mate (and one being raised or struck), then
    // Firstmate's own crew's mast when no second mate works the main deck.
    let x = mainX0;
    for (const hm of mates) {
      const lv = leaving.get(hm.id);
      if (aboard.includes(hm)) { const g = grow.has(hm.id) ? grow.get(hm.id) : 1; const m = mastAt(hm.id, hm, lookOf(hm), x, g, hm.workers, 'mate'); x = m.x1; }
      else if (lv) { const m = mastAt(hm.id, lv, lookOf(lv), x, grow.get(hm.id) ?? 0, [], 'mate'); x = m.x1; }
    }
    for (const [id, lv] of leaving) if (!mates.some((h) => h.id === id)) { const m = mastAt(id, lv, lookOf(lv), x, grow.get(id) ?? 0, [], 'mate'); x = m.x1; }
    if (ownMast) { const m = mastAt('main', ownMast, FIRST, x, 1, ownMast.workers, 'own'); x = m.x1; }
    if (moreMates.length) {
      const line = L.deck; const c = { key: 'more:mates', kind: 'crate', sprite: 'crate', more: 'mates', homes: moreMates, x: x + 2, y: line - SPR.crate[1] + 1, w: SPR.crate[0], h: SPR.crate[1], line, zone: 'deck' };
      L.chars.push(c); x += 18;
    }
    if (x === mainX0) x += 20;
    L.mainX1 = x;

    // The quarterdeck: Firstmate by the mizzen; its own crew join it only while mates work the main deck.
    const qx = x; L.quarterX = qx;
    const fws = main && aft ? main.workers : [];
    const fz = zones(fws, FIRST, { ...D, nestCap: D.nestCap, climbCap: 0 });
    const fDeck = fz.deck.length > D.fmCap ? fz.deck.slice(0, D.fmCap - 1) : fz.deck;
    const fHoldCap = Math.max(1, Math.floor((Math.max(D.minQW, 34 + fDeck.length * 13) - 6) / 15));
    const fHold = fz.hold.length > fHoldCap ? fz.hold.slice(0, fHoldCap - 1) : fz.hold;
    const fHidden = [...fz.deck.slice(fDeck.length), ...fz.hold.slice(fHold.length)];
    const QW = Math.max(D.minQW, 34 + (fDeck.length + (fHidden.length ? 1 : 0)) * 13 + 4, 6 + fHold.length * 15);
    const mzx = qx + 28; const mzTruck = L.qd - D.miz;
    const miz = {
      id: 'mizzen', home: main ? main.id : 'main', hm: main, look: FIRST, kind: 'mizzen', label: 'Firstmate', x: mzx, x0: qx, x1: qx + QW, w: QW, g: 1, deck: L.qd, foot: FLOOR, truck: mzTruck,
      sail: sailState(live(main ? main.workers : [])), alarm: fz.nest.some((w) => !w.dim), down: main ? !main.reachable : false, nestY: mzTruck + 14, gold: true,
      flag: { x: mzx + 2, y: mzTruck, w: 9, h: 5 }, yards: [{ y: mzTruck + D.mizYard[0], w: D.mizYard[1], h: D.mizYard[2] }],
      nest: { y: mzTruck + 14, x0: mzx - 6 - (fz.nest.length > 1 ? 6 : 0), x1: mzx + 8 + (fz.nest.length > 1 ? 6 : 0) },
      shrouds: [-1, 1].map((sd) => ({ sd, top: [sd < 0 ? mzx - 1 : mzx + 2, mzTruck + 15], foot: [sd < 0 ? mzx - D.spread + 2 : mzx + D.spread - 1, L.qd] })),
    };
    L.mizzen = miz;
    if (main) {
      L.chars.push(mateChar(main, FIRST, qx + 4, L.qd, 'quarter', miz));
      fDeck.forEach((w, i) => L.chars.push(crewChar(w, main, FIRST, mzx + 4 + i * 13, L.qd, 'quarter', null, miz)));
      if (fHidden.length) L.chars.push(crateChar(fHidden, main, mzx + 5 + fDeck.length * 13, L.qd, miz));
      fz.nest.forEach((w, i) => L.chars.push(crewChar(w, main, FIRST, fz.nest.length > 1 ? (i ? mzx + 2 : mzx - 13) : mzx - 6, miz.nestY, 'nest', null, miz)));
      const hold = { x0: qx + 1, x1: qx + QW - 1, y0: L.holdTop, y1: FLOOR, home: main.id, stopped: fHold.some((w) => w.state === 'failed' && !w.dim), down: !main.reachable, lamp: [qx + 4, L.holdTop + 2] };
      L.holds.push(hold);
      fHold.forEach((w, i) => {
        const hx = qx + 4 + i * 15;
        if (w.state === 'waiting') { const c = crewChar(w, main, FIRST, hx, 0, 'hold', 'hammock', miz); c.y = L.holdTop - 1; c.line = null; c.beam = L.holdTop - 1; L.chars.push(c); }
        else L.chars.push(crewChar(w, main, FIRST, hx, FLOOR, 'hold', w.state, miz));
      });
    }

    // The poop deck: the captain alone, a level above everyone, by the wheel and the bell, under their
    // own ensign. Under it the wardroom, where second mates with no crew sleep in their own hammocks.
    const px = qx + QW; L.poopX = px;
    const perRow = Math.max(2, Math.min(D.berthCap, Math.ceil(resting.length / D.berthRows)));
    const PW = Math.max(D.minPW + 22, 25 + perRow * 24);
    const sx = px + PW; L.sternX = sx;
    // The hatch is at the forward end of the poop, so a mate coming up from the wardroom steps straight
    // to the poop ladder; the wheel, the captain and the bell stand aft of it.
    const hatchX = px + 14;
    const wheelX = hatchX + 19;
    L.wheel = { x: wheelX, hub: [wheelX, L.pd - 14], r: 5, post: { x: wheelX, top: L.pd - 13, foot: L.pd - 6 }, binnacle: { x0: wheelX - 2, x1: wheelX + 2, top: L.pd - 6, foot: L.pd } };
    L.chars.push({ key: 'captain', kind: 'captain', sprite: 'mate', look: CAPTAIN, pose: 'ease', x: wheelX + 7, y: L.pd - SPR.mate[1] + 1, w: SPR.mate[0], h: SPR.mate[1], line: L.pd, zone: 'poop' });
    L.bell = { x: wheelX + 34, post: { x: wheelX + 37, top: L.pd - 13, foot: L.pd }, y: L.pd - 12 };
    const staffX = sx - 4;
    L.staff = { x: staffX, top: L.pd - D.staff, foot: L.pd + 3, deck: L.pd };
    L.ensign = { x: staffX + 1, y: L.pd - D.staff, w: 11, h: 7 };
    L.lantern = { x: sx - 1, y: L.pd - 7, bracket: L.pd - 3 };
    // The wardroom: a lamp, a chart and a sea chest forward by the ladder up through the hatch, and
    // hammocks in columns slung from the deckhead (and, in a second row, from a batten below the first).
    const wr = { x0: px + 3, x1: sx - 4, y0: L.pd + 3, y1: FLOOR, perRow, lamp: [px + 6, L.pd + 6], berthX: px + 17 };
    const by0 = wr.y0 + (L.band ? 5 : 3);
    wr.batten = D.berthRows > 1 ? by0 + SPR.berth[1] + 1 : null;
    L.wardroom = wr;
    L.ladders = [
      { at: 'wardroom', x: hatchX, top: L.pd, foot: FLOOR },
      { at: 'poop', x: px - 3, top: L.pd, foot: L.qd },
      { at: 'quarter', x: qx - 3, top: L.qd, foot: L.deck },
    ];
    const slots = perRow * D.berthRows;
    const shownRest = resting.length > slots ? resting.slice(0, slots - 1) : resting;
    shownRest.forEach((hm, i) => {
      const col = i % perRow; const row = Math.floor(i / perRow);
      const bx = wr.berthX + col * 24; const by = row ? wr.batten + 2 : by0; const hang = row ? wr.batten : wr.y0;
      L.chars.push({ key: `home:${hm.id}`, kind: 'mate', sprite: 'berth', home: hm.id, hm, look: lookOf(hm), pose: 'rest', x: bx, y: by, w: SPR.berth[0], h: SPR.berth[1], line: null, zone: 'wardroom', hang, zTop: row ? wr.batten + 1 : wr.y0 + 1, ropes: [[bx + 1, hang, by + 1], [bx + SPR.berth[0] - 2, hang, by + 1]] });
    });
    if (resting.length > shownRest.length) {
      const col = shownRest.length % perRow;
      L.chars.push({ key: 'more:wardroom', kind: 'crate', sprite: 'crate', more: 'wardroom', homes: resting.slice(shownRest.length), x: wr.berthX + 4 + col * 24, y: FLOOR - SPR.crate[1] + 1, w: SPR.crate[0], h: SPR.crate[1], line: FLOOR, zone: 'wardroom' });
    }

    // Bowsprit and stays: the bowsprit leaves the stem; each stay runs from a masthead to a real point.
    L.sprit = { stem: [stemX + 3, L.deck - D.rise + 1], tip: [1, L.deck - D.rise - 12] };
    const heads = L.masts.filter((m) => m.g > 0.05);
    let prev = L.sprit.tip;
    for (const m of heads) { L.stays.push([prev[0], prev[1], m.x, m.truck + Math.round(3 * m.g)]); prev = [m.x + 1, m.nestY]; }
    L.stays.push([prev[0], prev[1], miz.x, miz.truck + 3]);
    L.jib = homes.some((h) => live(h.workers).some((w) => w.state === 'working' || w.state === 'blocked'));
    L.w = sx + L.ensign.w + 2;
    L.chars.sort((a, b) => a.x - b.x);

    // The highest part of the ship: mast caps, flags, nest crew, the ensign.
    let top = Math.min(L.ensign.y, miz.truck - 1);
    for (const m of L.masts) top = Math.min(top, m.truck - 1);
    for (const c of L.chars) top = Math.min(top, c.y);
    L.top = top;
    L.bottom = 4;
    return L;
  }

  // How the layout fits a room of cssW x cssH CSS pixels: the largest whole number k of device pixels
  // per art pixel that fits the whole ship with room above its highest part and sea below it. inset is
  // CSS pixels at the top that something (the full view's key) covers: the sky runs on under it, the
  // ship stays below it.
  function frame(L, cssW, cssH, dpr, pin, inset = 0) {
    const backW = Math.max(1, Math.round(cssW * dpr)); const backH = Math.max(1, Math.round(cssH * dpr));
    const coverH = Math.max(0, Math.min(backH - 1, Math.round(inset * dpr)));
    const needW = L.w + 2 * SIDE; const needH = -L.top + TOP_PAD + L.below;
    const kMax = Math.max(1, Math.floor((L.band ? 5 : 6) * dpr));
    const k = pin && pin.k ? pin.k : Math.max(1, Math.min(kMax, Math.floor(Math.min(backW / needW, (backH - coverH) / needH))));
    const visW = Math.floor(backW / k); const visH = Math.floor(backH / k);
    const bw = Math.ceil(backW / k); const bh = Math.ceil(backH / k);
    const cover = Math.ceil(coverH / k);
    const ox = Math.round((visW - L.w) / 2);
    const spare = visH - cover - needH;
    const wl = pin && pin.wl != null ? pin.wl : Math.round(visH - L.below - Math.max(0, spare) * 0.4);
    return { k, bw, bh, ox, wl, backW, backH, dpr, visW, visH, cover, fits: needW <= visW && wl + L.top - TOP_PAD >= cover && wl + L.below <= visH, css: k / dpr };
  }

  // Every attachment the ship relies on, as numbers a test can assert: an empty list means sound.
  function check(L, F) {
    const bad = [];
    const masts = [...L.masts.filter((m) => m.g >= 1), L.mizzen];
    for (const m of masts) {
      if (!(m.foot > m.deck)) bad.push(`${m.label}: mast foot ${m.foot} does not reach below its deck ${m.deck}`);
      if (m.flag.x !== m.x + 2 || m.flag.y !== m.truck) bad.push(`${m.label}: flag at ${m.flag.x},${m.flag.y} is not on the truck ${m.x + 2},${m.truck}`);
      for (const y of m.yards) if (y.y <= m.truck || y.y >= m.deck) bad.push(`${m.label}: yard ${y.y} is off the mast`);
      if (m.nestY <= m.truck || m.nestY >= m.deck) bad.push(`${m.label}: nest ${m.nestY} is off the mast`);
      for (const s of m.shrouds) if (s.foot[1] !== m.deck) bad.push(`${m.label}: shroud ends at ${s.foot[1]}, not its deck ${m.deck}`);
    }
    if (!(L.staff.foot > L.staff.deck)) bad.push(`ensign staff foot ${L.staff.foot} is not stepped into the poop deck ${L.staff.deck}`);
    if (L.ensign.x !== L.staff.x + 1 || L.ensign.y !== L.staff.top) bad.push('the ensign is not at the head of its staff');
    const wh = L.wheel;
    if (wh.binnacle.foot !== L.pd || wh.post.foot !== wh.binnacle.top || wh.post.top > wh.hub[1] + 1 || wh.post.x !== wh.hub[0]) bad.push('the wheel hub is not on a post standing on the poop deck');
    if (wh.binnacle.top - (wh.hub[1] + wh.r) < 3 || wh.binnacle.top >= L.pd - 4) bad.push('the wheel hides its post, or its binnacle sits below the rail');
    for (const m of L.masts) {
      if (m.g <= 0.05) continue;
      if (m.truck >= m.deck) bad.push(`${m.label}: masthead ${m.truck} is not above its deck`);
      for (const y of m.yards) if (y.y <= m.truck || y.y + y.h >= m.deck) bad.push(`${m.label}: yard or sail at ${y.y} leaves its mast at g ${m.g}`);
      if (m.nestY <= m.truck || m.nestY >= m.deck) bad.push(`${m.label}: nest leaves its mast at g ${m.g}`);
      if (m.fog && m.fog.y1 >= m.deck - SPR.mate[1]) bad.push(`${m.label}: fog reaches down over the crew`);
    }
    for (const [x0, y0, x1, y1] of L.stays) if (y0 >= L.deck || y1 >= L.deck) bad.push(`a stay from ${x0},${y0} to ${x1},${y1} runs below the deck`);
    const berths = L.chars.filter((c) => c.sprite === 'berth');
    const wr = L.wardroom; const lamp = { x0: wr.lamp[0] - 1, x1: wr.lamp[0] + 1, y0: wr.lamp[1], y1: wr.lamp[1] + 3 };
    const meets = (a, b) => a.x0 <= b.x1 && b.x0 <= a.x1 && a.y0 <= b.y1 && b.y0 <= a.y1;
    const box = (c) => ({ x0: c.x, x1: c.x + c.w - 1, y0: c.y, y1: c.y + c.h - 1 });
    for (const [i, a] of berths.entries()) {
      if (meets(box(a), lamp)) bad.push(`${a.key}: hammock covers the wardroom lamp`);
      if (a.x < wr.x0 || a.x + a.w > wr.x1 || a.y + a.h > FLOOR) bad.push(`${a.key}: hammock outside the wardroom`);
      for (const b of berths.slice(i + 1)) if (meets(box(a), box(b))) bad.push(`${a.key} and ${b.key}: hammocks touch`);
      for (const b of berths) if (b !== a) for (const [rx, ry, rb] of a.ropes) if (meets({ x0: rx, x1: rx, y0: ry, y1: rb }, box(b))) bad.push(`${a.key}: a rope passes through ${b.key}`);
    }
    for (const ld of L.ladders) {
      if (ld.foot <= ld.top) bad.push(`the ${ld.at} ladder does not run down from its top`);
      for (const b of berths) if (meets({ x0: ld.x - 1, x1: ld.x + 1, y0: ld.top, y1: ld.foot }, box(b))) bad.push(`the ${ld.at} ladder runs through ${b.key}`);
    }
    if (L.bell.post.foot !== L.pd) bad.push('the bell post does not stand on the poop deck');
    for (const c of L.chars) {
      if (c.zone === 'climb') { if ((c.line - c.shroud.top[1]) % 4) bad.push(`${c.key}: climber not on a ratline`); continue; }
      if (c.line != null && c.y + c.h - 1 !== c.line) bad.push(`${c.key}: feet at ${c.y + c.h - 1}, deck at ${c.line}`);
      if (c.beam != null && c.y !== c.beam) bad.push(`${c.key}: hammock not slung from the beam`);
      if (c.ropes) for (const [, ry] of c.ropes) if (ry !== c.hang || (ry !== L.wardroom.y0 && ry !== L.wardroom.batten)) bad.push(`${c.key}: berth ropes do not reach the deckhead or the batten`);
      if (c.x < 0 || c.x + c.w > L.w) bad.push(`${c.key}: outside the ship at x ${c.x}`);
    }
    if (F) {
      if (F.wl + L.top < 4 + (F.cover || 0)) bad.push(`the top of the ship is ${F.wl + L.top - (F.cover || 0)} art pixels below the frame's top or what covers it`);
      if (F.ox < 0 || F.ox + L.w > F.visW) bad.push('the ship is wider than the frame');
      if (F.wl + L.below > F.visH + 1) bad.push('the sea below the ship is cut off');
    }
    return bad;
  }

  /* ================= Ship: palette and art ================= */
  const W = ['#2e1d12', '#4a2f1b', '#6b4529', '#8a5c36', '#a8743f', '#c9935a'];
  const CANV = ['#a89c80', '#cfc5aa', '#e9e1ca', '#f8f2df'];
  const MASTC = '#3d2a1a'; const MAST2 = '#2a1c10'; const ROPEC = '#5e4a33'; const LAMP = '#ffd27a'; const LAMP2 = '#fff3cf';
  const TOD = {
    day: { sky: [[79, 155, 224], [120, 182, 236], [168, 211, 244], [207, 232, 247]], sea: [[47, 120, 184], [37, 99, 158], [27, 76, 126]], foam: '#e8f6ff', tint: null, light: 0.12, stars: 0, cloud: '#ffffff', cloud2: '#dfeefa' },
    dawn: { sky: [[46, 66, 122], [124, 110, 170], [226, 150, 168], [250, 214, 182]], sea: [[72, 98, 148], [54, 76, 120], [38, 56, 92]], foam: '#f6dce6', tint: ['#4c3a72', 0.15], light: 0.6, stars: 0.25, cloud: '#f7d3c4', cloud2: '#d9a3a0' },
    dusk: { sky: [[30, 33, 80], [107, 58, 114], [217, 122, 90], [240, 168, 112]], sea: [[48, 66, 110], [33, 47, 84], [22, 32, 60]], foam: '#ffc8a8', tint: ['#2c1a40', 0.26], light: 0.8, stars: 0.4, cloud: '#f4b9a2', cloud2: '#b8788a' },
    night: { sky: [[6, 10, 20], [10, 17, 32], [15, 26, 46], [22, 36, 60]], sea: [[20, 38, 62], [14, 28, 47], [9, 19, 34]], foam: '#9fb6d6', tint: ['#08112a', 0.48], light: 1, stars: 1, cloud: '#2a3550', cloud2: '#202a42' },
  };
  const rgb = (c) => `rgb(${c[0]},${c[1]},${c[2]})`;
  const mixc = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));
  const R = (g, x, y, w, h, c) => { g.fillStyle = c; g.fillRect(x, y, w, h); };
  function line(g, x0, y0, x1, y1, c, skip) {
    g.fillStyle = c;
    const dx = Math.abs(x1 - x0); const dy = -Math.abs(y1 - y0); const sx = x0 < x1 ? 1 : -1; const sy = y0 < y1 ? 1 : -1;
    let err = dx + dy; let x = x0; let y = y0; let n = 0;
    for (;;) {
      if (!skip || n % skip) g.fillRect(x, y, 1, 1);
      n++;
      if (x === x1 && y === y1) break;
      const e2 = 2 * err;
      if (e2 >= dy) { err += dy; x += sx; }
      if (e2 <= dx) { err += dx; y += sy; }
    }
  }
  const atX = (s, y) => Math.round(s.top[0] + ((s.foot[0] - s.top[0]) * (y - s.top[1])) / (s.foot[1] - s.top[1]));
  function shroud(g2, sh) {
    line(g2, sh.top[0], sh.top[1], sh.foot[0], sh.foot[1], ROPEC);
    const inner = { top: sh.top, foot: [sh.foot[0] - sh.sd * 3, sh.foot[1]] };
    line(g2, sh.top[0], sh.top[1], inner.foot[0], inner.foot[1], ROPEC);
    for (let y = sh.top[1] + 4; y < sh.foot[1] - 1; y += 4) { const a = atX(sh, y); const b = atX(inner, y); if (Math.abs(a - b) > 1) R(g2, Math.min(a, b) + 1, y, Math.abs(a - b) - 1, 1, '#4a3a28'); }
    R(g2, sh.foot[0] - 1, sh.foot[1] - 1, 3, 1, W[1]);
  }

  function hullTop(L, x) {
    if (x < L.mainX0) return L.deck - Math.round(((L.mainX0 - x) / (L.mainX0 - L.stemX)) ** 1.4 * L.rise);
    if (x < L.quarterX) return L.deck;
    if (x < L.poopX) return L.qd;
    return L.pd;
  }
  function hullBot(L, x) {
    if (x < L.mainX0) { const f = (L.mainX0 - x) / (L.mainX0 - L.stemX); return Math.round(4 - f * f * (4 - (L.deck + 11))); }
    if (x >= L.sternX - 9) return 4 - Math.round((x - (L.sternX - 9)) * 1.1);
    return 4;
  }
  // The pre-drawn wheel at one of 16 angles: spokes plotted pixel by pixel, never rotated.
  const WHEEL = new Map();
  function wheelFrame(i) {
    let cv = WHEEL.get(i);
    if (cv) return cv;
    cv = document.createElement('canvas'); cv.width = 15; cv.height = 15;
    const g = cv.getContext('2d'); const c = 7; const a0 = (i * Math.PI) / 16;
    for (let s = 0; s < 8; s++) { const a = a0 + (s * Math.PI) / 4; for (let k = 1; k <= 7; k++) R(g, c + Math.round(Math.cos(a) * k), c + Math.round(Math.sin(a) * k), 1, 1, k > 5 ? W[4] : W[1]); }
    for (let s = 0; s < 32; s++) { const a = (s / 32) * Math.PI * 2; R(g, c + Math.round(Math.cos(a) * 5), c + Math.round(Math.sin(a) * 5), 1, 1, W[3]); }
    R(g, c - 1, c, 3, 1, W[1]); R(g, c, c - 1, 1, 3, W[1]); R(g, c, c, 1, 1, GOLD);
    WHEEL.set(i, cv);
    return cv;
  }
  function crateSprite() {
    let cv = CACHE.get('crate');
    if (cv) return cv;
    cv = document.createElement('canvas'); cv.width = SPR.crate[0]; cv.height = SPR.crate[1];
    const g = cv.getContext('2d');
    R(g, 1, 3, 11, 8, '#c9a36a'); R(g, 1, 3, 11, 1, '#e2c28a'); R(g, 6, 3, 1, 8, '#8a6a45'); R(g, 1, 7, 11, 1, '#8a6a45');
    R(g, 3, 1, 7, 2, '#a8873a'); R(g, 3, 1, 7, 1, '#d6b46a');
    outline(cv); CACHE.set('crate', cv);
    return cv;
  }
  function disc(g, x, y, r, col) {
    g.fillStyle = col;
    for (let dy = -r; dy <= r; dy++) { const hw = Math.round(Math.sqrt(r * r - dy * dy)); g.fillRect(x - hw, y + dy, 2 * hw + 1, 1); }
  }
  // Light falls off in three hard rings, as pixel art lights do, rather than a smooth gradient.
  function glow(g, x, y, rad, col, a) {
    if (a <= 0.01) return;
    for (const [f, k] of [[1, 0.13], [0.68, 0.16], [0.38, 0.2]]) { g.globalAlpha = a * k; disc(g, x, y, Math.max(1, Math.round(rad * f)), col); }
    g.globalAlpha = 1;
  }

  /* ================= Ship: the scene ================= */
  function shipScene(root, opts) {
    const band = opts.mode === 'band';
    const scene = el('div', 'dk-scene dk-ship-scene');
    const cv = el('canvas', 'dk-cv'); cv.setAttribute('aria-hidden', 'true');
    const ov = el('div', 'dk-ov');
    const tip = el('div', 'dk-tip'); tip.hidden = true; tip.setAttribute('aria-hidden', 'true');
    const under = el('canvas', 'dk-under'); under.hidden = true; under.setAttribute('aria-hidden', 'true');
    const clip = el('div', 'dk-clip', [under, cv]);
    // Zoom scales the drawn frame by a whole number on top of the fitted scale; the spacer gives the
    // scene that much room to scroll, so panning is the scene's own scrolling.
    const zoomBox = el('div', 'dk-zoom', [clip, ov]);
    const space = el('div', 'dk-space'); space.hidden = true;
    scene.append(zoomBox, space, tip);
    const ctx = cv.getContext('2d', { alpha: false });
    const buf = document.createElement('canvas'); const g = buf.getContext('2d');
    const sb = document.createElement('canvas'); const s = sb.getContext('2d');
    const hullC = document.createElement('canvas'); const hc = hullC.getContext('2d');
    const backC = document.createElement('canvas'); const bc = backC.getContext('2d');
    const fogC = document.createElement('canvas'); const fc = fogC.getContext('2d');
    const uc = under.getContext('2d', { alpha: false });
    const T = changeTracker();
    const st = {
      fleet: null, homes: [], sel: null, looks: new Map(), L: null, F: null, back: [0, 0], dpr: 1, running: false, raf: 0, last: 0, visible: true,
      grow: new Map(), leaving: new Map(), trav: new Map(), mastAt: new Map(), open: new Map(), ghosts: [], seen: new Map(), walkBad: 0, walkHit: 0, fade: null, hullDirty: true, backDirty: true, sky: null, hover: null, hold: null, fold: null, room: null,
      stats: { frames: 0, ms: [], builds: [], since: performance.now() },
    };
    const motion = () => !opts.reduced();

    // ---- the frame: measure the scene in device pixels and fit the ship at a whole-number scale ----
    function measure() {
      const r = scene.getBoundingClientRect();
      st.dpr = window.devicePixelRatio || 1;
      if (!st.deviceBox) st.back = [Math.round(r.width * st.dpr), Math.round(r.height * st.dpr)];
      st.css = [r.width, r.height];
    }
    // How far a moving mast stands at time T: raised from its start, or struck from its own.
    function mastG(id, T) {
      const e = easeInOut(clamp01((T - (st.mastAt.get(id) ?? 0)) / MAST_MS));
      return st.leaving.has(id) ? Math.min(0.999, 1 - e) : Math.max(0.001, e);
    }
    // The layouts a change of fleet passes through from now, at every quarter of each moving mast's own
    // rise or fall, and where it ends; with no change, just the fleet as it is.
    function course(n) {
      const base = { mode: opts.mode, looks: st.looks, maxMasts: n };
      const end = layout(st.homes, base);
      if (!st.grow.size) return [end];
      const now = performance.now(); const ts = new Set([now]);
      for (const id of st.grow.keys()) for (const q of [0, 0.25, 0.5, 0.75, 1]) ts.add(Math.max(now, (st.mastAt.get(id) ?? 0) + q * MAST_MS));
      return [...[...ts].map((T) => layout(st.homes, { ...base, leaving: st.leaving, grow: new Map([...st.grow.keys()].map((id) => [id, mastG(id, T)])) })), end];
    }
    // The scale and waterline the ship is drawn at. A new room size picks them afresh: the largest whole
    // scale at which every step of any change in progress fits. A change of fleet keeps them while the
    // ship still fits, so the ship never jumps in size or place as masts come and go; only when it no
    // longer fits does it take a smaller scale. Past the smallest readable scale, the least busy mates
    // fold into a "+N mates" crate.
    function reframe(fresh) {
      const [cw, ch] = st.css || [0, 0];
      if (!st.fleet || cw < 10 || ch < 10) return;
      const dpr = st.back[0] / cw || st.dpr; const inset = opts.inset ? opts.inset() : 0;
      const fit = (Ls, k) => {
        const kk = k || Math.min(...Ls.map((L) => frame(L, cw, ch, dpr, null, inset).k));
        const wl = Math.max(...Ls.map((L) => frame(L, cw, ch, dpr, { k: kk }, inset).wl));
        return { k: kk, wl, fits: Ls.every((L) => frame(L, cw, ch, dpr, { k: kk, wl }, inset).fits) };
      };
      const kMin = Math.max(1, Math.round(dpr * (cw < 600 ? 1 : 1.5)));
      let n = st.grow.size ? st.fold : null;
      let f = fit(course(n));
      if (!st.grow.size) {
        let m = course(null)[0].masts.length;
        while ((f.k < kMin || !f.fits) && m > 1) { m -= 1; n = m; f = fit(course(n)); }
      }
      const was = st.hold;
      let next = { k: f.k, wl: f.wl };
      if (!fresh && was && was.k <= f.k) {
        const Ls = course(n);
        if (Ls.every((L) => frame(L, cw, ch, dpr, was, inset).fits)) next = was;
        else { const g = fit(Ls, was.k); if (g.fits) next = { k: was.k, wl: g.wl }; }
      }
      st.hold = next; st.fold = n;
    }
    // When a change of fleet or of what covers the scene moves the ship, the canvas and its buttons
    // ease from where the ship was drawn to where it is now rather than jumping.
    function easeFrom(Fo, Lo) {
      const F = st.F; const L = st.L; if (!F || !Fo || !motion()) return;
      if (Fo.k === F.k && Fo.wl === F.wl && Fo.ox === F.ox) return;
      if (st.backDirty) buildBack();
      const dpr = F.backW / (st.css[0] || 1); const px = F.k / dpr;
      const c0 = [((Fo.ox + Lo.w / 2) * Fo.k) / dpr, (Fo.wl * Fo.k) / dpr]; const c1 = [((F.ox + L.w / 2) * F.k) / dpr, (F.wl * F.k) / dpr];
      const s0 = Fo.k / F.k; const d = [c0[0] - c1[0], c0[1] - c1[1]];
      // How far past each edge of the canvas the scene shows at any moment of the ease, in art pixels.
      const [cw, ch] = st.css; const edge = [[0, cw, F.bw * px], [0, ch, F.bh * px]]; const m = [0, 0, 0, 0];
      for (let e = 0; e <= 1; e += 0.05) {
        const sc = s0 + (1 - s0) * e;
        for (const a of [0, 1]) {
          const lo = c1[a] + (edge[a][0] - c1[a] - (1 - e) * d[a]) / sc; const hi = c1[a] + (edge[a][1] - c1[a] - (1 - e) * d[a]) / sc;
          m[a] = Math.max(m[a], -lo); m[a + 2] = Math.max(m[a + 2], hi - edge[a][2]);
        }
      }
      const [ml, mt, mr, mb] = m.map((v) => (v > 0 ? Math.ceil(v / px) + 1 : 0));
      const moves = [cv, ov];
      if (ml + mt + mr + mb) {
        st.underM = [ml, mt, mr, mb];
        Object.assign(under.style, { left: `${-ml * px}px`, top: `${-mt * px}px`, width: `${(F.bw + ml + mr) * px}px`, height: `${(F.bh + mt + mb) * px}px` });
        under.hidden = false; drawUnder(performance.now(), true);
        moves.push(under);
      } else under.hidden = true;
      const tf = `translate(${d[0].toFixed(2)}px, ${d[1].toFixed(2)}px) scale(${s0})`;
      const glide = moves.map((e) => {
        const o = e === under ? [c1[0] + ml * px, c1[1] + mt * px] : c1;
        const origin = `${o[0].toFixed(2)}px ${o[1].toFixed(2)}px`;
        return e.animate([{ transformOrigin: origin, transform: tf }, { transformOrigin: origin, transform: 'none' }], { duration: EASE_MS, easing: 'ease-in-out' });
      })[0];
      st.glide = glide;
      glide.finished.then(() => { if (st.glide === glide) under.hidden = true; }, () => {});
    }
    function relayout() {
      if (!st.fleet || !st.hold) return;
      const [cw, ch] = st.css || [0, 0];
      if (cw < 10 || ch < 10) return;
      const dpr = st.back[0] / cw || st.dpr;
      const L = layout(st.homes, { mode: opts.mode, grow: st.grow, leaving: st.leaving, looks: st.looks, maxMasts: st.fold });
      const F = frame(L, cw, ch, dpr, st.hold, opts.inset ? opts.inset() : 0);
      st.L = L; st.F = F; st.hullDirty = true;
      // One canvas pixel per art pixel, scaled k whole device pixels by the compositor, so a frame uploads the art, not a device-size image.
      if (cv.width !== F.bw || cv.height !== F.bh) { cv.width = F.bw; cv.height = F.bh; }
      cv.style.width = `${(F.bw * F.k) / dpr}px`; cv.style.height = `${(F.bh * F.k) / dpr}px`;
      if (buf.width !== F.bw || buf.height !== F.bh) { buf.width = F.bw; buf.height = F.bh; sb.width = F.bw; sb.height = F.bh; st.backDirty = true; }
      if (st.backKey !== `${F.bw}x${F.bh}:${F.wl}:${F.cover}`) st.backDirty = true;
    }

    // ---- the sky and sea behind everything, cached until the size, hour or phase changes ----
    // The painters take a span of art columns, and the sea a last row, so the same sky and sea can run on
    // past the frame.
    const skyStop = (P, t) => { const k = t * (P.sky.length - 1); const i = Math.min(P.sky.length - 2, Math.floor(k)); return mixc(P.sky[i], P.sky[i + 1], k - i); };
    // Bands of the sky's ramp, each edge broken into a two-row dither so the steps read as a gradient
    // rather than stripes: pixel art has no smooth gradients.
    function paintSky(c, F, P, x0, x1) {
      const wl = F.wl; const n = 10;
      const bandH = Math.max(2, Math.ceil(wl / n));
      for (let b = 0; b < n; b++) {
        const y0 = b * bandH; if (y0 > wl) break;
        const col = rgb(skyStop(P, b / (n - 1)));
        R(c, x0, y0, x1 - x0, Math.min(bandH, wl + 1 - y0), col);
        if (b && bandH > 3) for (const [dy, step] of [[1, 2], [2, 4]]) for (let x = x0 + ((((dy & 1) - x0) % step) + step) % step; x < x1; x += step) R(c, x, y0 - dy, 1, 1, col);
      }
    }
    function paintStars(c, F, P, dx) {
      if (P.stars) for (let i = 0; i < F.bw / 6; i++) { const x = (i * 97 + 13) % F.bw; const y = (i * 53 + 7) % Math.max(1, F.wl - 14); c.globalAlpha = P.stars * (i % 3 ? 0.55 : 1); R(c, x + dx, y, 1, 1, i % 4 ? '#c9d6f0' : '#fff6d8'); }
      c.globalAlpha = 1;
    }
    // The sea: three depths in bands, to the very bottom of the frame.
    function paintSea(c, F, P, x0, x1, y1) {
      const wl = F.wl; const depth = F.bh - wl;
      for (let y = wl; y < y1; y++) { const t = (y - wl) / Math.max(1, depth); R(c, x0, y, x1 - x0, 1, rgb(t < 0.3 ? P.sea[0] : t < 0.65 ? P.sea[1] : P.sea[2])); }
      for (const [t0, a] of [[0.3, 0], [0.65, 1]]) { const y = wl + Math.round(t0 * depth); c.fillStyle = rgb(P.sea[a]); for (let x = x0 - (((x0 % 2) + 2) % 2); x < x1; x += 2) c.fillRect(x + (y & 1), y, 1, 1); }
    }
    function buildBack() {
      const F = st.F; const P = TOD[st.sky.phase];
      backC.width = F.bw; backC.height = F.bh;
      const wl = F.wl;
      paintSky(bc, F, P, 0, F.bw);
      paintStars(bc, F, P, 0);
      // The sun or moon, where the hour puts it.
      const sx = Math.round(F.bw * (0.06 + st.sky.x * 0.88)); const sy = Math.round(F.cover + 8 + (1 - st.sky.y) * Math.max(8, (wl - F.cover) * 0.45));
      st.orb = [sx, sy];
      if (st.sky.body === 'moon') { glow(bc, sx, sy, 7, '#e9e3c9', 0.5); R(bc, sx - 3, sy - 4, 7, 9, '#e9e3c9'); R(bc, sx - 4, sy - 3, 9, 7, '#e9e3c9'); R(bc, sx + 1, sy - 3, 2, 5, '#cfc7a6'); R(bc, sx - 2, sy + 1, 2, 2, '#d8d0b2'); }
      else { const c = st.sky.phase === 'day' ? '#ffe28a' : '#ffb36b'; glow(bc, sx, sy, 9, c, 0.7); R(bc, sx - 4, sy - 5, 9, 11, c); R(bc, sx - 5, sy - 4, 11, 9, c); R(bc, sx - 3, sy - 4, 3, 2, '#fff3c8'); }
      paintSea(bc, F, P, 0, F.bw, F.bh);
      st.backKey = `${F.bw}x${F.bh}:${wl}:${F.cover}`; st.backDirty = false;
    }

    // ---- the ship's still parts, cached until the layout changes ----
    function buildHull() {
      const L = st.L; const H = -L.top + 8;
      hullC.width = L.w + 4; hullC.height = H + 8;
      hc.setTransform(1, 0, 0, 1, 2, H);
      st.HY = H;
      const g2 = hc;
      // bowsprit, under the hull so it leaves the stem
      line(g2, L.sprit.stem[0], L.sprit.stem[1], L.sprit.tip[0], L.sprit.tip[1], W[1]);
      line(g2, L.sprit.stem[0], L.sprit.stem[1] + 1, L.sprit.tip[0] + 1, L.sprit.tip[1] + 1, W[2]);
      // masts, from the truck down through the deck to the hold floor
      const masts = [...L.masts, L.mizzen];
      for (const m of masts) {
        if (m.g <= 0.02) continue;
        R(g2, m.x, m.truck, 1, m.foot - m.truck, MASTC); R(g2, m.x + 1, m.truck, 1, m.foot - m.truck, MAST2);
        R(g2, m.x, m.truck - 1, 2, 1, W[4]);
      }
      // hull, column by column, as runs of colour
      for (let x = L.stemX; x < L.sternX; x++) {
        const top = hullTop(L, x); const bot = hullBot(L, x);
        if (bot <= top) continue;
        const inHold = x > L.mainX0 && x < L.poopX - 1; const inWard = x >= L.wardroom.x0 && x < L.wardroom.x1;
        R(g2, x, top, 1, 1, W[5]); R(g2, x, top + 1, 1, 1, W[4]); R(g2, x, top + 2, 1, 1, W[1]);
        let y = top + 3;
        const solid = (to) => { if (to > y) { R(g2, x, y, 1, to - y, W[3]); y = to; } };
        if (inWard) {
          solid(L.wardroom.y0);
          for (let yy = y; yy < FLOOR; yy++) R(g2, x, yy, 1, 1, (yy - L.wardroom.y0) % 4 === 3 ? '#4f321b' : yy < L.wardroom.y0 + 2 ? '#3e2716' : '#5e3c22');
          y = FLOOR;
        } else if (inHold) {
          solid(L.holdTop);
          for (let yy = y; yy < FLOOR; yy++) R(g2, x, yy, 1, 1, (yy - L.holdTop) % 4 === 3 ? '#21150c' : yy < L.holdTop + 2 ? '#1c120a' : '#2b1c11');
          y = FLOOR;
        }
        if (y < bot) {
          R(g2, x, y, 1, bot - y, W[3]);
          for (const wy of [-2, L.deck + 7]) if (wy >= y && wy < bot && !(inHold && wy < FLOOR) && !(inWard && wy < FLOOR)) R(g2, x, wy, 1, 1, W[1]);
          if (FLOOR >= y && FLOOR < bot && (inHold || inWard)) R(g2, x, FLOOR, 1, 1, W[4]);
          if (bot - 1 >= y) R(g2, x, bot - 1, 1, 1, W[0]);
        }
      }
      // the deck planks run over the masts, so each mast passes through its deck
      for (const m of masts) if (m.g > 0.02) { R(g2, m.x - 1, m.deck, 4, 1, W[5]); R(g2, m.x - 1, m.deck + 1, 4, 1, W[4]); R(g2, m.x, m.deck + 2, 2, 1, W[1]); }
      // and on down through the cutaway hold to its step on the floor
      for (const m of masts) if (m.g > 0.02) { R(g2, m.x, L.holdTop, 1, FLOOR - L.holdTop, '#3a2717'); R(g2, m.x + 1, L.holdTop, 1, FLOOR - L.holdTop, '#24170d'); R(g2, m.x - 1, FLOOR - 2, 4, 2, W[1]); R(g2, m.x - 1, FLOOR - 2, 4, 1, W[2]); }
      // stanchions between holds, the quarterdeck's face, the wardroom's bulkheads
      for (const h of L.holds) { R(g2, h.x1, L.holdTop, 2, FLOOR - L.holdTop, W[1]); R(g2, h.x1, L.holdTop, 1, FLOOR - L.holdTop, W[2]); }
      R(g2, L.quarterX - 1, L.qd, 2, L.deck - L.qd + 3, W[1]); R(g2, L.poopX - 1, L.pd, 2, L.qd - L.pd + 3, W[1]);
      R(g2, L.wardroom.x0 - 2, L.wardroom.y0, 2, FLOOR - L.wardroom.y0, W[1]); R(g2, L.wardroom.x1, L.wardroom.y0, 2, FLOOR - L.wardroom.y0, W[1]);
      // gun ports along the bow and quarterdeck, lit windows under the quarterdeck and in the stern
      for (let x = L.stemX + 10; x < L.mainX0 - 2; x += 8) R(g2, x, L.deck + 5, 3, 2, W[0]);
      R(g2, L.stemX + 6, L.deck + 1, 2, 2, W[0]);
      for (let x = L.quarterX + 5; x < L.poopX - 5; x += 9) R(g2, x, L.qd + 4, 4, 3, W[0]);
      // the wardroom: a rug, a chart on the forward bulkhead under the lamp, a sea chest, a batten
      const wr = L.wardroom;
      R(g2, wr.x0 + 2, FLOOR - 1, wr.x1 - wr.x0 - 4, 1, '#8a3a2e'); for (let x = wr.x0 + 3; x < wr.x1 - 2; x += 3) R(g2, x, FLOOR - 1, 1, 1, '#c9a04a');
      const cy = wr.lamp[1] + 7;
      if (cy + 6 < FLOOR - 6) { R(g2, wr.x0, cy, 7, 6, '#c9a04a'); R(g2, wr.x0 + 1, cy + 1, 5, 4, '#d9c9a0'); R(g2, wr.x0 + 2, cy + 2, 2, 1, '#7a6a4a'); R(g2, wr.x0 + 3, cy + 3, 2, 1, '#a8402e'); }
      R(g2, wr.x0 + 1, FLOOR - 5, 7, 4, '#6b4529'); R(g2, wr.x0 + 1, FLOOR - 5, 7, 1, '#a8743f'); R(g2, wr.x0 + 4, FLOOR - 4, 1, 1, GOLD);
      if (wr.batten != null) { R(g2, wr.berthX - 2, wr.batten, wr.perRow * 24 + 2, 1, W[2]); R(g2, wr.berthX - 2, wr.batten + 1, wr.perRow * 24 + 2, 1, W[0]); }
      // stern windows in a gold frame, a carved taffrail, a gilded figurehead at the stem
      for (let y = L.pd + 6; y < L.pd + 14; y += 4) { R(g2, L.sternX - 4, y - 1, 4, 5, GOLD); R(g2, L.sternX - 3, y, 2, 3, W[0]); }
      R(g2, L.sternX - 6, L.pd, 6, 1, GOLD); R(g2, L.sternX - 2, L.pd - 2, 2, 2, GOLD); R(g2, L.sternX - 1, L.pd - 3, 1, 1, GOLD);
      const fy = L.deck - L.rise + 2; R(g2, L.stemX - 1, fy, 2, 3, GOLD); R(g2, L.stemX - 2, fy + 1, 1, 1, GOLD); R(g2, L.stemX, fy + 3, 2, 2, '#b8902e');
      // a painted strake and a gold wale the length of the hull, above the waterline
      for (let x = L.stemX; x < L.sternX; x++) {
        const top = hullTop(L, x); const bot = hullBot(L, x);
        for (const [y, c] of [[-3, GOLD], [-2, '#24324d'], [-1, '#2e4166']]) if (y > top + 2 && y < bot - 1) R(g2, x, y, 1, 1, c);
      }
      // rails with turned posts round the bow, the quarterdeck and the poop
      const rail = (x0, x1, top) => {
        for (let x = x0; x < x1; x++) { const y = top(x) - 4; R(g2, x, y, 1, 1, W[4]); if ((x - x0) % 3 === 0) R(g2, x, y + 1, 1, 3, W[2]); }
      };
      rail(L.stemX + 4, L.mainX0 - 2, (x) => hullTop(L, x));
      rail(L.quarterX + 1, L.poopX - 1, () => L.qd);
      rail(L.poopX + 1, L.sternX - 2, () => L.pd);
      // shrouds and ratlines, from below each top to the deck
      // the far shrouds, behind the sails; the near ones are drawn over the sails each frame
      for (const m of masts) if (m.g > 0.05) shroud(g2, m.shrouds[0]);
      // stays
      for (const [x0, y0, x1, y1] of L.stays) line(g2, x0, y0, x1, y1, ROPEC);
      // yards
      for (const m of masts) { if (m.g <= 0.05) continue; for (const y of m.yards) { R(g2, m.x + 1 - y.w / 2, y.y, y.w, 1, MASTC); R(g2, m.x + 1 - y.w / 2, y.y, 1, 1, W[3]); R(g2, m.x + y.w / 2, y.y, 1, 1, W[3]); } }
      // the ensign staff steps into the taffrail; the binnacle and wheel post, the bell post
      R(g2, L.staff.x, L.staff.top, 1, L.staff.foot - L.staff.top, MASTC); R(g2, L.staff.x, L.staff.top - 1, 1, 1, GOLD);
      const wh = L.wheel;
      const bn = wh.binnacle; const bw2 = bn.x1 - bn.x0 + 1;
      R(g2, wh.post.x, wh.post.top, 1, wh.post.foot - wh.post.top, W[1]); R(g2, wh.post.x + 1, wh.post.top + 1, 1, wh.post.foot - wh.post.top - 1, W[0]);
      R(g2, bn.x0, bn.top + 2, bw2, bn.foot - bn.top - 2, W[2]); R(g2, bn.x0, bn.top + 2, 1, bn.foot - bn.top - 2, W[3]); R(g2, bn.x0 - 1, bn.foot - 1, bw2 + 2, 1, W[1]);
      R(g2, bn.x0, bn.top, bw2, 2, '#c9902e'); R(g2, bn.x0 + 1, bn.top, 2, 1, '#f6e08a');
      // ladders down from the poop and the quarterdeck, and from the poop through a hatch into the wardroom
      for (const ld of L.ladders) {
        R(g2, ld.x - 1, ld.top, 1, ld.foot - ld.top, W[2]); R(g2, ld.x + 1, ld.top, 1, ld.foot - ld.top, W[1]);
        for (let y = ld.top + 2; y < ld.foot; y += 3) R(g2, ld.x, y, 1, 1, W[4]);
      }
      const hatch = L.ladders[0]; R(g2, hatch.x - 2, L.pd - 1, 5, 1, W[1]); R(g2, hatch.x - 2, L.pd - 2, 5, 1, W[3]);
      const bp = L.bell.post; R(g2, bp.x, bp.top, 1, bp.foot - bp.top, W[1]); R(g2, bp.x - 4, bp.top, 5, 1, W[1]);
      // the stern lantern's bracket
      R(g2, L.lantern.x - 2, L.lantern.bracket, 3, 1, MAST2); R(g2, L.lantern.x, L.lantern.bracket - 2, 1, 2, MAST2);
      st.hullDirty = false;
    }

    // ---- per frame ----
    const seedOf = (k) => (fnv1a(k) % 997) / 997;
    function sail(g2, cx, y, w, h, open, belly, stripe) {
      const hh = Math.round(h * open);
      const x0 = cx - w / 2 + 1;
      if (hh < 3) {
        R(g2, x0, y + 1, w - 2, 2, CANV[1]); R(g2, x0, y + 2, w - 2, 1, CANV[0]);
        for (let x = x0 + 3; x < x0 + w - 3; x += 6) R(g2, x, y + 1, 1, 2, ROPEC);
        return;
      }
      for (let r = 0; r < hh; r++) {
        const b = Math.round(Math.sin(((r + 0.5) / hh) * Math.PI) * belly);
        const sx = x0 - b; const sw = w - 2 + 2 * b;
        R(g2, sx, y + 1 + r, sw, 1, r >= hh - 2 ? CANV[0] : r === 0 ? CANV[3] : CANV[2]);
        R(g2, sx, y + 1 + r, 1, 1, CANV[3]); R(g2, sx + sw - 1, y + 1 + r, 1, 1, CANV[1]);
        R(g2, cx - 3, y + 1 + r, 6, 1, stripe);
        if (r >= hh - 2) { g2.globalAlpha = 0.35; R(g2, cx - 3, y + 1 + r, 6, 1, '#000'); g2.globalAlpha = 1; }
      }
      for (let x = x0 + 4; x < x0 + w - 4; x += 7) if (Math.abs(x - cx) > 4) { g2.globalAlpha = 0.18; R(g2, x, y + 2, 1, hh - 3, '#5a4a30'); g2.globalAlpha = 1; }
    }
    function flag(g2, f, col, busy, t, mo, gold) {
      if (busy) {
        for (let c = 0; c < f.w; c++) {
          const dy = mo ? Math.round(Math.sin(t / 170 - c * 0.75) * (c / (f.w - 1)) * 1.6) : (c > f.w - 3 ? 1 : 0);
          const hgt = c === f.w - 1 && !gold ? f.h - 2 : f.h;
          const top = f.y + dy + (c === f.w - 1 && !gold ? 1 : 0);
          R(g2, f.x + c, top, 1, hgt, col);
          g2.globalAlpha = 0.3; R(g2, f.x + c, top + hgt - 1, 1, 1, '#000'); R(g2, f.x + c, top, 1, 1, '#fff'); g2.globalAlpha = 1;
          if (gold && c === f.w - 1) R(g2, f.x + c, top + 2, 1, 1, MAST2);
        }
      } else {
        for (let c = 0; c < 3; c++) R(g2, f.x + c, f.y + c, 1, 6 - c, col);
        g2.globalAlpha = 0.25; R(g2, f.x + 2, f.y + 2, 1, 4, '#000'); g2.globalAlpha = 1;
      }
    }
    function ensign(g2, e, t, mo) {
      for (let c = 0; c < e.w; c++) {
        const dy = mo ? Math.round(Math.sin(t / 220 - c * 0.6) * (c / (e.w - 1)) * 1.5) : 0;
        R(g2, e.x + c, e.y + dy, 1, e.h, c === e.w - 1 ? GOLD : '#2d3778');
        R(g2, e.x + c, e.y + dy, 1, 1, GOLD); R(g2, e.x + c, e.y + dy + e.h - 1, 1, 1, GOLD);
        if (c === 5) { R(g2, e.x + c, e.y + dy + 2, 1, 3, GOLD); R(g2, e.x + c, e.y + dy + 3, 1, 1, '#fff3c8'); }
        if (c === 4 || c === 6) R(g2, e.x + c, e.y + dy + 3, 1, 1, GOLD);
      }
    }
    function frameFor(c, t, mo) {
      const seed = c.look && c.look.seed != null ? c.look.seed : seedOf(c.key);
      if (!mo) return { fr: KEYFRAME[c.pose] || 0, v: 0, dy: 0 };
      const breath = Math.floor(t / 1300 + seed * 7) % 2 === 1 ? 1 : 0;
      const blink = ((t / 3700 + seed * 11) % 1) < 0.04 ? 2 : 0;
      const p = c.pose;
      if (p === 'working') { const cyc = (t / 1100 + seed * 3) % 1; const fr = cyc < 0.38 ? 0 : cyc < 0.5 ? 1 : cyc < 0.88 ? 2 : 3; return { fr, v: blink, dy: 0 }; }
      if (p === 'blocked') { const fr = Math.floor(t / 210 + seed * 6) % 3; return { fr, v: 0, dy: fr === 0 ? -1 : 0 }; }
      if (p === 'hammock') return { fr: Math.floor(t / 1700 + seed * 4) % 2, v: 0, dy: 0 };
      if (p === 'climb') return { fr: Math.floor(t / 520 + seed * 4) % 2, v: 0, dy: 0 };
      if (p === 'direct') return { fr: ((t / 1500 + seed * 3) % 1) < 0.55 ? 0 : 1, v: breath | blink, dy: 0 };
      if (p === 'signal') return { fr: Math.floor(t / 260 + seed * 3) % 2, v: 0, dy: 0 };
      if (p === 'rest') return { fr: Math.floor(t / 2100 + seed * 5) % 2, v: 0, dy: 0 };
      return { fr: 0, v: breath | blink, dy: 0 };
    }
    // One-shot changes, eased: boarding drops in, finishing cheers with a crouch first, a slump settles.
    function fxFor(c, t) {
      if (!c.id) return null;
      const f = T.fx.get(c.id); if (!f) return null;
      const p = (t - f.at) / FX_MS; if (p < 0 || p >= 1) return null;
      if (f.kind === 'board') { const q = clamp01((t - Math.max(f.at, st.seen.get(c.key) ?? f.at)) / (FX_MS * 0.35)); return { dy: -Math.round((1 - easeOut(q)) * 8), a: q }; }
      if (f.kind === 'done') {
        const q = (p * 3) % 1; const n = Math.floor(p * 3);
        const dy = q < 0.15 ? 1 : q < 0.5 ? -Math.round(easeOut((q - 0.15) / 0.35) * 4) : q < 0.8 ? -Math.round((1 - (q - 0.5) / 0.3) ** 2 * 4) : 0;
        return { dy, cheer: n < 3, sparkle: p };
      }
      if (f.kind === 'alarm') return { dy: 0, ring: p };
      if (f.kind === 'fail') { const q = clamp01(p / 0.5); return { dy: -Math.round((1 - easeOut(q)) * 5) }; }
      return null;
    }
    function spriteOf(c, fr, v) {
      if (c.sprite === 'crate') return crateSprite();
      if (c.sprite === 'berth') return frameOf('berth', c.look, 'rest', fr, 0);
      return frameOf(c.sprite === 'crew' ? 'crew' : 'mate', c.look, c.pose === 'rest' ? 'ease' : c.pose, fr, v);
    }
    function pxGlyph(g2, x, y, kind, a) {
      g2.globalAlpha = a;
      if (kind === 'z') { R(g2, x, y, 4, 1, '#dfe7f5'); R(g2, x + 2, y + 1, 1, 1, '#dfe7f5'); R(g2, x + 1, y + 2, 1, 1, '#dfe7f5'); R(g2, x, y + 3, 4, 1, '#dfe7f5'); }
      g2.globalAlpha = 1;
    }
    function marks(g2, c, col) {
      const x0 = c.x - 1; const y0 = c.y - 1; const x1 = c.x + c.w; const y1 = c.y + c.h;
      for (const [x, y, sx, sy] of [[x0, y0, 1, 1], [x1, y0, -1, 1], [x0, y1, 1, -1], [x1, y1, -1, -1]]) { R(g2, x, y, 1, 1, col); R(g2, x + sx, y, 1, 1, col); R(g2, x, y + sy, 1, 1, col); }
    }

    // ---- a mate walking between the wardroom and their mast ----
    // The route runs over the decks and up or down the ladders, never through the hull: from the
    // hammock to the wardroom floor, forward to its ladder, up through the hatch at the forward end of
    // the poop, down the poop ladder, along the quarterdeck, down its ladder, then forward to the mast;
    // going to rest is the same route the other way. Walkers pass behind anyone standing on the way.
    const stand = (line) => line - SPR.mate[1] + 1;
    function route(L, tr) {
      const ld = Object.fromEntries(L.ladders.map((l) => [l.at, l]));
      const on = (l) => l.x - 10;
      const wr = L.wardroom;
      const mast = L.masts.find((m) => m.id === tr.id);
      const here = L.chars.find((c) => c.key === tr.key);
      const aft = [
        { x: on(ld.quarter), y: stand(L.deck), pose: 'walk' }, { x: on(ld.quarter), y: stand(L.qd), pose: 'climb' },
        { x: on(ld.poop), y: stand(L.qd), pose: 'walk' }, { x: on(ld.poop), y: stand(L.pd), pose: 'climb' },
        { x: on(ld.wardroom), y: stand(L.pd), pose: 'walk' }, { x: on(ld.wardroom), y: stand(FLOOR), pose: 'climb' },
      ];
      const lift = Math.max(wr.y0 + 1, stand(FLOOR) - 6);
      if (tr.dir === 'wake') {
        const to = here || (mast && { x: mast.x0 + 3 }); if (!to) return null;
        const bx = Math.min(wr.berthX + tr.rel, wr.x1 - SPR.mate[0]);
        return [
          { x: bx, y: lift }, { x: bx, y: stand(FLOOR), pose: 'climb' },
          { x: on(ld.wardroom), y: stand(FLOOR), pose: 'walk' }, { x: on(ld.wardroom), y: stand(L.pd), pose: 'climb' },
          { x: on(ld.poop), y: stand(L.pd), pose: 'walk' }, { x: on(ld.poop), y: stand(L.qd), pose: 'climb' },
          { x: on(ld.quarter), y: stand(L.qd), pose: 'walk' }, { x: on(ld.quarter), y: stand(L.deck), pose: 'climb' },
          { x: to.x, y: stand(L.deck), pose: 'walk' },
        ];
      }
      if (!here) return null;
      const from = mast ? (tr.x = Math.min(mast.x0 + 3, on(ld.quarter))) : tr.x;
      const ax = Math.min(wr.berthX + (tr.aside ?? 0), wr.x1 - SPR.mate[0]);
      const aside = tr.aside == null ? [] : [{ x: ax, y: stand(FLOOR), pose: 'walk' }, { x: ax, y: stand(FLOOR), wait: tr.pause }];
      return [{ x: from, y: stand(L.deck) }, ...aft, ...aside, { x: here.x, y: stand(FLOOR), pose: 'walk' }, { x: here.x, y: lift, pose: 'climb' }];
    }
    const legMs = (a, b) => b.wait ?? (1000 * (Math.abs(b.x - a.x) + Math.abs(b.y - a.y))) / (b.pose === 'walk' ? WALK : CLIMB);
    const routeMs = (pts) => pts.slice(1).reduce((n, b, i) => n + legMs(pts[i], b), 0);
    // Where a walker is e ms after setting off, or null once they have arrived.
    function along(pts, e) {
      for (let i = 1; i < pts.length; i++) {
        const a = pts[i - 1]; const b = pts[i]; const dt = legMs(a, b);
        if (e > dt) { e -= dt; continue; }
        if (b.wait != null) return { x: b.x, y: b.y, pose: 'ease', fr: 0 };
        const q = dt ? e / dt : 1; const d = q * (Math.abs(b.x - a.x) + Math.abs(b.y - a.y));
        return { x: Math.round(a.x + (b.x - a.x) * q), y: Math.round(a.y + (b.y - a.y) * q), pose: b.pose, fr: Math.floor(d / (b.pose === 'walk' ? 5 : 4)) % 2 };
      }
      return null;
    }
    // A mate who has not set off yet is still in their place: asleep in the hammock, or at their post.
    // A waking mate who reaches their mast before it is fully up stands by it until it is.
    function walkerAt(L, tr, t) {
      const pts = route(L, tr); if (!pts) return null;
      if (t < tr.t0) return { x: pts[0].x, y: pts[0].y, pose: 'wait', fr: 0, stray: false, hit: false };
      let w = along(pts, t - tr.t0);
      if (!w) { if (tr.dir !== 'wake' || L.chars.some((c) => c.key === tr.key)) return null; const b = pts[pts.length - 1]; w = { x: b.x, y: b.y, pose: 'ease', fr: 0 }; }
      return { ...w, stray: stray(L, w.x, w.y), hit: hits(L, w.x, w.y) };
    }
    // Mates on the way never meet: those going to rest set off first, aftmost first, so their masts come
    // down before any new one goes up; then waking mates, forward berth first. Each sets off at the first
    // moment their whole walk stays clear of everyone walking or still at their post. One going to rest
    // whose berth is still a waking mate's hammock waits aft on the wardroom floor until that mate is out
    // and away; when the wardroom has no room aft, the waking mate goes first.
    function schedule(L, fresh) {
      const now = performance.now(); const wr = L.wardroom; const MW = SPR.mate[0];
      const plan = (tr) => { const pts = route(L, tr) || []; return { tr, pts, ms: routeMs(pts) }; };
      const near = (u, v) => u && v && Math.abs(u.x - v.x) < 20 && Math.abs(u.y - v.y) < SPR.mate[1];
      const meet = (p, t0, q) => {
        const end = Math.min(t0 + p.ms, q.tr.t0 + q.ms);
        for (let t = t0; t <= end; t += 40) {
          const v = t < q.tr.t0 ? (q.tr.dir === 'rest' ? q.pts[0] : null) : along(q.pts, t - q.tr.t0);
          if (near(along(p.pts, t - t0), v)) return true;
        }
        return false;
      };
      const bedX = (tr) => Math.min(wr.berthX + tr.rel, wr.x1 - MW);
      const asleep = [...st.trav.values()].filter((tr) => tr.dir === 'wake' && (tr.fresh || tr.t0 > now));
      const ax = asleep.length ? Math.max(...asleep.map(bedX)) + 22 : 0;
      const rest = fresh.filter((tr) => tr.dir === 'rest').sort((a, b) => b.x - a.x);
      const wake = fresh.filter((tr) => tr.dir === 'wake').sort((a, b) => a.rel - b.rel);
      const late = [];
      for (const tr of rest) {
        const here = L.chars.find((c) => c.key === tr.key);
        if (!here || !asleep.some((w) => Math.abs(bedX(w) - here.x) < 20 && Math.abs(w.bed - here.y) < SPR.berth[1])) continue;
        if (ax <= wr.x1 - MW) { tr.aside = ax - wr.berthX; tr.pause = 20000; } else late.push(tr);
      }
      const placed = [...st.trav.values()].filter((tr) => !fresh.includes(tr)).map(plan);
      for (const tr of [...rest.filter((r) => !late.includes(r)), ...wake, ...late]) {
        const p = plan(tr); let t0 = tr.t0;
        while (t0 < tr.t0 + 20000 && placed.some((q) => meet(p, t0, q))) t0 += 100;
        tr.t0 = t0; tr.ms = p.ms; placed.push(p);
        if (tr.dir === 'wake') tr.up = routeMs(p.pts.slice(0, -1));
      }
      for (const p of placed) {
        if (p.tr.pause == null || !fresh.includes(p.tr)) continue;
        const others = placed.filter((q) => q !== p);
        for (let w = 0; w <= 20000; w += 100) {
          p.tr.pause = w; Object.assign(p, plan(p.tr), { tr: p.tr });
          if (!others.some((q) => meet(p, p.tr.t0, q))) break;
        }
        p.tr.ms = p.ms;
      }
    }
    // Where a walker may be: standing on a deck or the wardroom floor, on a ladder, or in the wardroom,
    // and never reaching past the stern windows or the stem.
    function stray(L, x, y) {
      const cx = x + 10; const feet = y + SPR.mate[1] - 1; const wr = L.wardroom;
      if (x + 2 < L.stemX || x + SPR.mate[0] - 2 > L.sternX - 5) return true;
      const decks = [[L.deck, L.mainX0, L.quarterX], [L.qd, L.quarterX, L.poopX], [L.pd, L.poopX, L.sternX], [FLOOR, wr.x0, wr.x1]];
      if (decks.some(([ly, a, b]) => feet === ly && cx >= a - 4 && cx <= b + 4)) return false;
      if (L.ladders.some((ld) => Math.abs(cx - ld.x) <= 1 && feet >= ld.top - 1 && feet <= ld.foot + 1)) return false;
      return !(cx > wr.x0 && cx < wr.x1 && feet > wr.y0 && feet <= FLOOR);
    }
    // Whether a walker touches the captain, the wheel or the bell, which stand clear of the way.
    function hits(L, x, y) {
      const a = { x0: x + 2, x1: x + SPR.mate[0] - 3, y0: y, y1: y + SPR.mate[1] - 1 };
      const cap = L.chars.find((c) => c.kind === 'captain'); const wh = L.wheel; const b = L.bell;
      const boxes = [{ x0: cap.x + 2, x1: cap.x + cap.w - 3, y0: cap.y, y1: cap.y + cap.h - 1 }, { x0: wh.hub[0] - 7, x1: wh.hub[0] + 7, y0: wh.hub[1] - 7, y1: L.pd }, { x0: b.x - 4, x1: b.post.x, y0: b.post.top, y1: L.pd }];
      return boxes.some((o) => a.x0 <= o.x1 && o.x0 <= a.x1 && a.y0 <= o.y1 && o.y0 <= a.y1);
    }

    function drawShip(t, mo) {
      const L = st.L; const F = st.F; const P = TOD[st.sky.phase];
      s.setTransform(1, 0, 0, 1, 0, 0); s.clearRect(0, 0, F.bw, F.bh);
      s.setTransform(1, 0, 0, 1, F.ox, F.wl);
      if (st.hullDirty) buildHull();
      s.drawImage(hullC, -2, -st.HY);
      const masts = [...L.masts, L.mizzen];
      // sails, eased toward full, reefed or furled; flags at each truck
      for (const m of masts) {
        if (m.g <= 0.05) continue;
        const want = m.sail === 'full' ? 1 : m.sail === 'reef' ? 0.55 : 0;
        const k = `${m.id}`; let o = st.open.get(k); if (o == null) o = m.g < 1 ? 0 : want; if (!mo) o = want;
        o += (want - o) * (mo ? 0.06 : 1); if (Math.abs(want - o) < 0.01) o = want; st.open.set(k, o);
        const belly = m.sail === 'full' ? (mo ? 2 + Math.round((Math.sin(t / 1400 + m.x) + 1) / 2) : 2) : 0;
        const stripe = m.gold ? GOLD : m.down ? '#8a909c' : m.look.coat;
        m.yards.forEach((y, i) => { const oo = m.sail === 'reef' && i < m.yards.length - 1 ? Math.max(0, o * 2 - 1) : o; sail(s, m.x + 1, y.y, y.w, y.h, oo, belly, stripe); });
        const busy = m.sail === 'full';
        flag(s, m.flag, m.alarm ? '#ff5a4c' : m.gold ? GOLD : m.down ? '#8a909c' : m.look.coat, busy || m.alarm, t + m.x * 13, mo, !!m.gold);
      }
      for (const m of masts) if (m.g > 0.05) shroud(s, m.shrouds[1]);
      ensign(s, L.ensign, t, mo);
      // the jib, set from the bowsprit to the forestay while anyone works
      if (L.jib && L.stays.length) {
        const [x0, y0, x1, y1] = L.stays[0];
        const tip = [x0 + 2, y0 + 1]; const up = [Math.round(x0 + (x1 - x0) * 0.6), Math.round(y0 + (y1 - y0) * 0.6)]; const foot = [L.sprit.stem[0] + 6, L.sprit.stem[1] - 2];
        for (let y = up[1]; y <= foot[1]; y++) {
          const xa = Math.round(up[0] + ((tip[0] - up[0]) * (y - up[1])) / Math.max(1, tip[1] - up[1]));
          const xb = Math.round(up[0] + ((foot[0] - up[0]) * (y - up[1])) / Math.max(1, foot[1] - up[1]));
          const a = Math.min(xa, xb); const b = Math.max(xa, xb);
          if (y >= tip[1]) { const xc = Math.round(tip[0] + ((foot[0] - tip[0]) * (y - tip[1])) / Math.max(1, foot[1] - tip[1])); R(s, Math.min(xc, b), y, Math.abs(b - xc) + 1, 1, y > foot[1] - 2 ? CANV[0] : CANV[2]); }
          else R(s, a, y, b - a + 1, 1, CANV[2]);
        }
      }
      // the wheel on its post, turning a little this way and that, and the bell
      const wh = L.wheel;
      const ang = mo ? Math.sin(t / 2600) * 0.55 : 0;
      s.drawImage(wheelFrame(((Math.round(ang / (Math.PI / 16)) % 16) + 16) % 16), wh.hub[0] - 7, wh.hub[1] - 7);
      const ringing = mo && t - T.bell < FX_MS;
      const bdx = ringing ? [-1, 0, 1, 0][Math.floor((t - T.bell) / 110) % 4] : 0;
      const bx = L.bell.x + bdx; const by = L.bell.y;
      R(s, L.bell.post.x - 2, by - 1, 1, 1, W[1]);
      R(s, bx, by, 3, 1, '#c9902e'); R(s, bx - 1, by + 1, 5, 2, '#e0b84a'); R(s, bx - 2, by + 3, 7, 1, '#c9902e'); R(s, bx, by + 1, 1, 2, '#f6e08a'); R(s, bx + 1 - bdx, by + 4, 1, 1, MAST2);
      // the holds: crew asleep in canvas hammocks, crew who stopped slumped under an amber lantern
      for (const h of L.holds) R(s, h.lamp[0], h.lamp[1] - 2, 1, 2, MAST2);
      // the wardroom: ropes from the ceiling to each mate's hammock
      for (const c of L.chars) if (c.ropes) {
        const sw = mo ? Math.round(Math.sin(t / 1900 + seedOf(c.key) * 6) * 1) : 0;
        for (const [rx, ry, rb] of c.ropes) line(s, rx, ry, rx + sw, rb, ROPEC);
      }
      R(s, L.wardroom.lamp[0], L.wardroom.y0, 1, L.wardroom.lamp[1] - L.wardroom.y0, MAST2);
      // mates walking between the wardroom and their mast, over the decks and up and down the ladders,
      // behind anyone standing on the way
      st.walkBad = 0; const waiting = [];
      for (const [key, tr] of st.trav) {
        const w = walkerAt(L, tr, t);
        if (!w) { st.trav.delete(key); continue; }
        if (w.pose === 'wait') { waiting.push([tr, w]); continue; }
        if (w.stray) st.walkBad += 1;
        if (w.hit) st.walkHit += 1;
        s.drawImage(frameOf('mate', tr.look, w.pose, w.fr, 0), w.x, w.y);
      }
      for (const [tr, w] of waiting) {
        if (tr.dir === 'rest') { s.drawImage(frameOf('mate', tr.look, 'ease', 0, 0), w.x, w.y); continue; }
        const sw = mo ? Math.round(Math.sin(t / 1900 + seedOf(tr.key) * 6) * 1) : 0; const hang = tr.hang;
        for (const rx of [w.x + 1, w.x + SPR.berth[0] - 2]) line(s, rx, hang, rx + sw, tr.bed + 1, ROPEC);
        s.drawImage(frameOf('berth', tr.look, 'rest', mo ? Math.floor(t / 2100) % 2 : 0, 0), w.x + sw, tr.bed);
      }
      // everyone, with what just changed played once
      const hidden = new Set(st.trav.keys());
      for (const c of L.chars) {
        if (hidden.has(c.key)) continue;
        if (!st.seen.has(c.key)) st.seen.set(c.key, t);
        const fx = mo ? fxFor(c, t) : null;
        const { fr, v, dy } = frameFor(c, t, mo);
        let x = c.x; let y = c.y + dy + (fx ? fx.dy : 0);
        if (c.zone === 'climb' && mo) { const cyc = (t / 4200 + seedOf(c.key)) % 1; const step = Math.round(easeInOut(cyc < 0.5 ? cyc * 2 : 2 - cyc * 2) * 2) * 4; y -= step; x = atX(c.shroud, c.line - step) - 7; }
        if (c.sprite === 'berth' && mo) x += Math.round(Math.sin(t / 1900 + seedOf(c.key) * 6) * 1);
        s.globalAlpha = c.dim ? 0.25 : fx && fx.a != null ? fx.a : 1;
        s.drawImage(spriteOf(c, fx && fx.cheer ? Math.floor(t / 120) % 2 : fr, v), x, y);
        s.globalAlpha = 1;
        if (fx && fx.ring != null) { const rr = 3 + Math.round(fx.ring * 12); s.globalAlpha = 1 - fx.ring; for (let k = 0; k < 16; k++) { const a = (k / 16) * Math.PI * 2; R(s, Math.round(c.x + c.w / 2 + Math.cos(a) * rr), Math.round(c.y + c.h / 2 + Math.sin(a) * rr), 1, 1, '#ff6b5e'); } s.globalAlpha = 1; }
        if (fx && fx.sparkle != null) for (let k = 0; k < 4; k++) { const q = fx.sparkle; const sx2 = c.x + 2 + k * 3; const sy2 = c.y - 2 - Math.round(q * 10) - (k % 2) * 2; s.globalAlpha = 1 - q; R(s, sx2, sy2, 1, 1, '#ffe28a'); s.globalAlpha = 1; }
        if (c.sprite === 'berth' || c.pose === 'hammock') {
          const q = mo ? (t / 2600 + seedOf(c.key)) % 1 : 0.3; const top = c.sprite === 'berth' ? c.zTop : L.holdTop + 1;
          const gy = c.y + (c.sprite === 'berth' ? 0 : 6) - Math.round(q * 6);
          if (gy > top) pxGlyph(s, c.x + (c.sprite === 'berth' ? 4 : 2) + Math.round(q * 3), gy, 'z', (1 - q) * 0.9);
        }
        if (c.key === st.hover || (c.id && c.id === st.sel)) marks(s, c, c.id && c.id === st.sel ? '#ffffff' : '#c9d6ea');
      }
      // the crow's-nest baskets, over the legs of whoever stands in them
      for (const m of masts) {
        if (m.g <= 0.05) continue;
        const n = m.nest; R(s, n.x0, n.y - 4, n.x1 - n.x0, 4, W[2]); R(s, n.x0, n.y - 4, n.x1 - n.x0, 1, W[4]); R(s, n.x0, n.y - 1, n.x1 - n.x0, 1, W[1]);
        for (let x = n.x0 + 2; x < n.x1 - 1; x += 3) R(s, x, n.y - 3, 1, 2, W[1]);
      }
      // crew who have gone fade where they stood, following their mast if it is still moving
      for (const gh of st.ghosts) {
        const p = (t - gh.t0) / GHOST_MS; if (p >= 1) continue;
        const m = gh.mast && L.masts.find((x) => x.id === gh.mast);
        const dx = m ? m.x0 - gh.x0 : 0;
        s.globalAlpha = (1 - p) * (gh.c.dim ? 0.25 : 1);
        s.drawImage(spriteOf(gh.c, 0, 0), gh.c.x + dx, gh.c.y - Math.round(easeOut(p) * 2));
        s.globalAlpha = 1;
      }
      st.ghosts = st.ghosts.filter((gh) => t - gh.t0 < GHOST_MS);
      // Banks of fog drift through the rigging of a mate that is not answering, above the crew's heads:
      // drawn solid into their own layer and laid over once, so banks merge rather than stack. Fog is a
      // flat cold grey, darker than any cloud, and no sliver of a bank narrower than 4 px is drawn.
      for (const m of L.masts) {
        if (!m.fog || m.g < 0.99) continue;
        const fz = m.fog; const fw = fz.x1 - fz.x0; const fh = fz.y1 - fz.y0;
        if (fogC.width !== fw || fogC.height !== fh) { fogC.width = fw; fogC.height = fh; } else fc.clearRect(0, 0, fw, fh);
        const n = Math.max(3, Math.round(fh / 9));
        const bank = (x, y, w, h, c) => { const x0 = Math.max(0, x); const x1 = Math.min(fw, x + w); if (x1 - x0 >= 4) R(fc, x0, y, x1 - x0, h, c); };
        for (let i = 0; i < n; i++) {
          const bw = Math.round(fw * (0.5 + ((i * 0.29) % 0.35)));
          const span = fw + bw;
          const bx = Math.floor((((mo ? t : 20000) / 1000) * (1.6 + (i % 3) * 0.7) * (i % 2 ? -1 : 1) + i * 37) % span + span) % span - bw;
          const by = Math.round(((i + 0.5) / n) * (fh - 6)) + 1;
          bank(bx + 3, by - 2, Math.round(bw * 0.55), 2, '#c3c9d1'); bank(bx + Math.round(bw * 0.4), by - 3, Math.round(bw * 0.3), 1, '#c3c9d1');
          bank(bx, by, bw, 3, '#a7afba'); bank(bx + 2, by + 3, bw - 4, 1, '#8892a0');
        }
        s.globalAlpha = 0.72; s.drawImage(fogC, fz.x0, fz.y0); s.globalAlpha = 1;
      }
      // time of day as a shift of the whole ship's palette, then the lights, which it does not dim
      if (P.tint) { s.setTransform(1, 0, 0, 1, 0, 0); s.globalCompositeOperation = 'source-atop'; s.globalAlpha = P.tint[1]; R(s, 0, 0, F.bw, F.bh, P.tint[0]); s.globalAlpha = 1; s.globalCompositeOperation = 'source-over'; s.setTransform(1, 0, 0, 1, F.ox, F.wl); }
      const lit = P.light;
      // A lamp lights only its own room: its glow stops at the room's walls, deck and floor.
      const room = (x0, y0, x1, y1, paint) => { s.save(); s.beginPath(); s.rect(x0, y0, x1 - x0, y1 - y0); s.clip(); paint(); s.restore(); };
      const flick = (k) => (mo ? 0.88 + 0.12 * Math.sin(t / 130 + k * 3.1) : 1);
      for (const [i, h] of L.holds.entries()) {
        const col = h.stopped ? '#f2c14e' : LAMP; const a = h.down ? 0.15 : Math.max(0.35, lit) * flick(i);
        R(s, h.lamp[0] - 1, h.lamp[1], 3, 3, h.down ? '#6b5a3a' : col); R(s, h.lamp[0], h.lamp[1] + 1, 1, 1, LAMP2);
        room(h.x0, h.y0, h.x1, h.y1, () => glow(s, h.lamp[0], h.lamp[1] + 1, h.stopped ? 7 : 5, col, a));
      }
      const wr = L.wardroom; const wl2 = wr.lamp; R(s, wl2[0] - 1, wl2[1], 3, 4, LAMP); R(s, wl2[0], wl2[1] + 1, 1, 2, LAMP2);
      room(wr.x0, wr.y0, wr.x1, FLOOR, () => glow(s, wl2[0], wl2[1] + 2, 11, LAMP, Math.max(0.45, lit) * flick(9)));
      R(s, L.lantern.x - 1, L.lantern.y, 3, 4, LAMP); R(s, L.lantern.x, L.lantern.y + 1, 1, 2, LAMP2); glow(s, L.lantern.x, L.lantern.y + 2, 6, LAMP, lit * flick(5));
      for (let y = L.pd + 6; y < L.pd + 14; y += 4) { R(s, L.sternX - 3, y, 2, 3, lit > 0.3 ? LAMP : '#9fc3dd'); glow(s, L.sternX - 2, y + 1, 3, LAMP, lit * 0.8); }
      for (let x = L.quarterX + 5; x < L.poopX - 5; x += 9) { R(s, x, L.qd + 4, 4, 3, lit > 0.3 ? LAMP : '#9fc3dd'); glow(s, x + 2, L.qd + 5, 3, LAMP, lit * 0.6); }
      for (const m of L.masts) if (m.g >= 0.99 && lit > 0.3) { R(s, m.nest.x1 - 2, m.nest.y - 6, 2, 2, m.down ? '#5a5040' : LAMP); if (!m.down) glow(s, m.nest.x1 - 1, m.nest.y - 5, 4, LAMP, lit * 0.8 * flick(m.x)); }
      s.setTransform(1, 0, 0, 1, 0, 0);
    }

    function skyLife(c, F, P, t, mo) {
      // clouds and gulls drift by whole pixels at less than a pixel a frame
      {
        for (let i = 0; i < 4; i++) {
          const sp = [0.9, 0.55, 1.3, 0.7][i]; const span = F.bw + 70;
          const x = Math.floor((((mo ? t : 40000) / 1000) * sp + i * 191) % span) - 40; const y = 4 + ((i * 11) % Math.max(6, Math.round(F.wl * 0.4)));
          c.globalAlpha = st.sky.phase === 'night' ? 0.55 : 0.92;
          const w = 18 + i * 5;
          R(c, x, y, w, 3, P.cloud); R(c, x + 4, y - 2, Math.round(w * 0.45), 2, P.cloud); R(c, x + Math.round(w * 0.5), y - 3, Math.round(w * 0.3), 3, P.cloud); R(c, x + 2, y + 3, w - 4, 1, P.cloud2);
          c.globalAlpha = 1;
        }
        if (st.sky.phase !== 'night' && mo) for (let i = 0; i < 2; i++) {
          const span = F.bw + 60; const x = Math.floor(((t / 1000) * (5 + i * 2) + i * 230) % span) - 30; const y = 10 + i * 8 + Math.round(Math.sin(t / 900 + i) * 2);
          const up = Math.floor(t / 200 + i) % 2;
          R(c, x, y + up, 2, 1, '#2b3445'); R(c, x + 2, y + 1 - up, 1, 1, '#2b3445'); R(c, x + 3, y + up, 2, 1, '#2b3445');
        }
        // Now and then a shooting star crosses the night sky.
        const sh = (t % 17000) / 650;
        if (P.stars > 0.5 && mo && sh < 1) { const x0 = Math.floor(F.bw * (0.15 + ((Math.floor(t / 17000) * 0.37) % 0.7))); for (let k = 0; k < 6; k++) { c.globalAlpha = (1 - k / 6) * (1 - sh); R(c, x0 + Math.round(sh * 40) - k * 2, 6 + Math.round(sh * 14) - k, 2, 1, "#fff6d8"); } c.globalAlpha = 1; }
        if (P.stars && mo) for (let i = 0; i < 6; i++) { const x = (i * 211 + 37) % F.bw; const y = (i * 71 + 5) % Math.max(1, F.wl - 16); if (Math.floor(t / 700 + i * 1.7) % 4 === 0) R(c, x, y, 1, 1, '#ffffff'); }
      }
    }
    function seaLife(c, F, P, t, mo, x0, x1, y1) {
      // Wave rows fill the whole sea, spaced, sized and sped up toward the viewer so the water has depth.
      for (let b = 0; ; b++) {
        const y = F.wl + 1 + Math.round(b * 3 + b * b * 0.45); if (y >= y1) break;
        const sp = (6 + b * 2.5) * (b % 2 ? -1 : 1); const gap = 13 + b * 4; const len = Math.min(9, 3 + (b >> 1));
        const off = Math.floor(((((mo ? t : 0) / 1000) * sp) % gap + gap) % gap);
        c.globalAlpha = Math.max(0.16, 0.7 - b * 0.07);
        let x = -gap + off; while (x > x0) x -= gap;
        for (; x < x1; x += gap) R(c, x + ((Math.floor((x - off) / gap) * 7) % 5), y + ((Math.floor((x - off) / gap) & 1) ? 1 : 0), len, 1, P.foam);
      }
      // the sun's or moon's path on the water
      if (st.orb) for (let y = F.wl + 2; y < y1; y++) {
        if ((y * 5 + (mo ? Math.floor(t / 420) : 0)) % 7 < 3) continue;
        const d = (y - F.wl) / Math.max(1, F.bh - F.wl); const w = 1 + ((y * 3) % 3) + Math.round(d * 5);
        c.globalAlpha = 0.34 * (1 - d * 0.55); R(c, st.orb[0] - (w >> 1) + (mo ? Math.round(Math.sin(t / 700 + y * 0.9)) : 0), y, w, 1, st.sky.body === 'sun' ? '#fff3c8' : '#e9e3c9');
      }
      c.globalAlpha = 1;
    }
    // While the canvas eases, the sky and sea run on past its edges on a canvas behind it, drawn at the
    // same scale and moving with it, so the scene stays edge to edge with one waterline and no seam.
    function drawUnder(t, mo) {
      const F = st.F; const P = TOD[st.sky.phase]; const [ml, mt, mr, mb] = st.underM;
      const w = F.bw + ml + mr; const h = F.bh + mt + mb;
      if (under.width !== w || under.height !== h) { under.width = w; under.height = h; }
      uc.setTransform(1, 0, 0, 1, ml, mt);
      R(uc, -ml, -mt, w, mt + 1, rgb(skyStop(P, 0)));
      paintSky(uc, F, P, -ml, F.bw + mr);
      for (const dx of [-F.bw, F.bw]) paintStars(uc, F, P, dx);
      paintSea(uc, F, P, -ml, F.bw + mr, F.bh + mb);
      uc.drawImage(backC, 0, 0);
      skyLife(uc, F, P, t, mo);
      seaLife(uc, F, P, t, mo, -ml, F.bw + mr, F.bh + mb);
    }
    function draw(t, counted) {
      const t0 = performance.now();
      const L = st.L; const F = st.F;
      if (!L || !F || !F.bw) return;
      const mo = motion();
      if (st.backDirty) buildBack();
      const P = TOD[st.sky.phase];
      g.drawImage(backC, 0, 0);
      skyLife(g, F, P, t, mo);
      // the ship rides the swell by one art pixel and carries everyone on it
      const bob = mo ? Math.round((Math.sin(t / 520) + 1) / 2) : 0;
      drawShip(t, mo);
      g.drawImage(sb, 0, bob);
      // the sea over the hull's foot and its broken reflection
      const sea = F.bh - F.wl - 1;
      g.drawImage(backC, 0, F.wl + 1, F.bw, sea, 0, F.wl + 1, F.bw, sea);
      const RH = Math.min(-L.deck + 6, sea);
      for (let r = 0; r < RH; r++) {
        if (r % 3 === 2) continue;
        const dx = mo ? Math.round(Math.sin(t / 600 + r * 0.8)) : 0;
        g.globalAlpha = 0.26 * (1 - r / RH);
        g.drawImage(sb, 0, F.wl - r + bob - 1, F.bw, 1, dx, F.wl + 1 + r, F.bw, 1);
      }
      g.globalAlpha = 1;
      seaLife(g, F, P, t, mo, 0, F.bw, F.bh);
      // foam at the bow and a wake astern while anyone works
      if (L.jib) {
        const bx = F.ox + L.stemX + 1; const sx2 = F.ox + L.sternX;
        for (let i = 0; i < 4; i++) { const q = mo ? ((t / 700 + i / 4) % 1) : i / 4; g.globalAlpha = 0.8 * (1 - q); R(g, bx - 2 - Math.round(q * 8), F.wl + 1 + (i & 1), 3, 1, P.foam); R(g, sx2 + 2 + Math.round(q * 14), F.wl + 1 + (i & 1), 3, 1, P.foam); }
        g.globalAlpha = 1;
      }
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(buf, 0, 0);
      if (!under.hidden) drawUnder(t, mo);
      if (st.fade) {
        const p = (performance.now() - st.fade.t0) / 280;
        if (p >= 1 || !mo) st.fade = null;
        else { ctx.globalAlpha = 1 - p; ctx.drawImage(st.fade.img, 0, 0, (st.fade.img.width * st.fade.k) / F.k, (st.fade.img.height * st.fade.k) / F.k); ctx.globalAlpha = 1; }
      }
      if (counted) {
        const ms = performance.now() - t0; st.stats.frames += 1; st.stats.ms.push(ms); if (st.stats.ms.length > 900) st.stats.ms.shift();
        (st.stats.at ||= []).push(t); if (st.stats.at.length > 120) st.stats.at.shift();
      }
    }

    // ---- the buttons over the canvas: focus, clicks, names on hover ----
    function sayOf(c) {
      if (c.kind === 'captain') { const need = st.homes.reduce((n, hm) => n + live(hm.workers).filter((w) => w.state === 'blocked').length, 0); return { say: need ? `Captain (you): ${need} waiting on you. Show the next one.` : 'Captain (you): nothing is waiting on you.', name: 'Captain', word: need ? `${need} waiting on you` : 'All clear', need }; }
      if (c.kind === 'crew') { const where = [mateName(c.hm), c.worker.project].filter(Boolean).join(', '); const word = opts.crewWord ? opts.crewWord(c.worker, c.hm.reachable) : opts.word(c.worker.state, c.hm.reachable); return { say: `${c.worker.title}: ${word} (${where})`, name: c.worker.title, word }; }
      if (c.kind === 'crate') {
        if (c.more === 'mates') return { say: `${c.homes.length} more mates at work: ${c.homes.map(mateName).join(', ')}.`, name: `${c.homes.length} more mates`, word: c.homes.map(mateName).join(', ') };
        if (c.more === 'wardroom') return { say: `${c.homes.length} more mates resting: ${c.homes.map(mateName).join(', ')}.`, name: `${c.homes.length} more resting`, word: c.homes.map(mateName).join(', ') };
        return { say: `${c.hidden.length} more crew with ${mateName(c.hm)}: ${sentence(c.hidden)}.`, name: `${c.hidden.length} more crew`, word: sentence(c.hidden) };
      }
      const hm = c.hm; const ws = live(hm.workers);
      const role = hm.kind === 'main' ? 'Firstmate' : `Second mate ${hm.label}`;
      const doing = c.zone === 'wardroom' ? 'no crew aboard, asleep in the wardroom' : hm.filteredOut ? 'its work is filtered out' : ws.length ? sentence(ws) : 'no crew aboard, at ease';
      let say = `${role}: ${doing}`;
      if (!hm.reachable) say += `, not answering${hm.observed_at ? `, last seen ${opts.ago(hm.observed_at)} ago` : ''}`;
      return { say: `${say}. Open its details.`, name: mateName(hm), word: !hm.reachable ? 'Not answering' : c.zone === 'wardroom' ? 'Resting' : ws.length ? sentence(ws) : 'At ease' };
    }
    function clickOf(c) {
      if (c.kind === 'captain') return () => opts.onCaptain();
      if (c.kind === 'crew') return () => opts.onWorker(c.id);
      if (c.kind === 'crate' && c.more === 'mates') return () => popup(root, opts, c.key, null, { title: `${c.homes.length} more mates at work`, homes: c.homes });
      if (c.kind === 'crate' && c.more === 'wardroom') return () => popup(root, opts, c.key, null, { title: 'Resting in the wardroom', homes: c.homes });
      if (c.kind === 'crate') return () => (c.hidden ? popup(root, opts, c.key, c.hm, { title: `${c.hidden.length} more crew`, workers: c.hidden }) : popup(root, opts, c.key, c.hm));
      return () => popup(root, opts, c.key, c.hm);
    }
    function showTip(b, c) {
      const { name, word } = sayOf(c);
      tip.replaceChildren(txt('b', null, name), word && word !== name ? txt('span', null, word) : null);
      tip.hidden = false;
      const r = scene.getBoundingClientRect(); const a = b.getBoundingClientRect();
      const w = tip.offsetWidth; const h = tip.offsetHeight;
      tip.style.left = `${Math.round(scene.scrollLeft + Math.max(4, Math.min(r.width - w - 4, a.left - r.left + a.width / 2 - w / 2)))}px`;
      const top = a.top - r.top - h - 6;
      tip.style.top = `${Math.round(scene.scrollTop + (top >= 2 ? top : a.bottom - r.top + 6))}px`;
    }
    function placeButtons() {
      const L = st.L; const F = st.F; if (!L || !F) return;
      const u = F.k / (F.backW / (st.css[0] || 1));
      for (const b of ov.children) {
        const c = b._c; if (!c) continue;
        b.style.left = `${((F.ox + c.x) * u).toFixed(2)}px`; b.style.top = `${((F.wl + c.y) * u).toFixed(2)}px`;
        b.style.width = `${(c.w * u).toFixed(2)}px`; b.style.height = `${(c.h * u).toFixed(2)}px`;
      }
    }
    function buildOverlay() {
      const L = st.L; if (!L) return;
      const focus = scene.contains(document.activeElement) && document.activeElement.dataset.k ? document.activeElement.dataset.k : null;
      const frag = document.createDocumentFragment();
      for (const c of L.chars) {
        const b = el('button', `dk-hit dk-${c.kind}${c.dim ? ' is-dim' : ''}${c.id && c.id === st.sel ? ' is-sel' : ''}${c.down ? ' is-down' : ''}`);
        b.type = 'button'; b._c = c;
        const { say, need } = sayOf(c);
        b.setAttribute('aria-label', say);
        b.dataset.k = c.key;
        if (c.id) b.dataset.id = c.id;
        if (c.kind === 'mate') b.dataset.home = c.home;
        if (c.kind === 'captain') b.dataset.k = 'captain';
        if (c.dim) b.tabIndex = -1;
        if (c.kind === 'crate') b.append(txt('span', 'dk-chip', `+${c.homes ? c.homes.length : c.hidden.length}`));
        if (need) { const n = txt('span', 'dk-badge', String(need)); n.setAttribute('aria-hidden', 'true'); b.append(n); }
        b.onclick = clickOf(c);
        b.onmouseenter = b.onfocus = () => { st.hover = c.key; showTip(b, c); if (!st.running) draw(performance.now()); };
        b.onmouseleave = b.onblur = () => { if (st.hover === c.key) st.hover = null; tip.hidden = true; if (!st.running) draw(performance.now()); };
        frag.append(b);
      }
      ov.replaceChildren(frag);
      ov.setAttribute('role', 'group'); ov.setAttribute('aria-label', 'The ship, bow to stern: second mates and their crew, Firstmate, the captain, and mates resting in the wardroom');
      placeButtons();
      if (focus) ov.querySelector(`[data-k="${CSS.escape(focus)}"]`)?.focus({ preventScroll: true });
      const pop = root.querySelector('.dk-pop');
      if (pop) { const c = L.chars.find((x) => x.key === pop.dataset.for); if (c && c.hm && c.kind === 'mate') {
        // Refresh the open pop-up in place, leaving focus where it was.
        const was = document.activeElement; const inPop = pop.contains(was); const id = inPop && was.dataset.id;
        const next = popup(root, opts, c.key, c.hm);
        if (id) next.querySelector(`[data-id="${CSS.escape(id)}"]`)?.focus({ preventScroll: true });
        else if (!inPop && was && was.isConnected) was.focus({ preventScroll: true });
      } }
    }

    // ---- a change of fleet: masts raised and struck, mates walking between the wardroom and the deck ----
    function setData(fleet, homes, sel) {
      const t0 = performance.now();
      const prevL = st.L; const prevF = st.F;
      st.fleet = fleet; st.homes = homes; st.sel = sel;
      st.looks = placeLooks(fleet.homes.filter((h) => h.kind !== 'main').map((h) => h.label));
      st.sky = timeOfDay(skyClock()); const skyKey = `${st.sky.phase}:${st.sky.x}`;
      if (skyKey !== st.skyKey) { st.skyKey = skyKey; st.backDirty = true; }
      scene.dataset.sky = st.sky.phase; scene.dataset.orb = st.sky.body;
      if (root.firstElementChild !== scene || root.childElementCount !== 1 + (root.querySelector('.dk-pop') ? 1 : 0)) { root.replaceChildren(scene); measure(); }
      const { woke, slept } = T.update(homes);
      const mo = motion() && T.primed && prevL;
      const now = performance.now();
      if (mo) {
        const before = new Set(prevL.masts.filter((m) => m.kind === 'mate' && m.g > 0).map((m) => m.id));
        const nowAboard = new Set(homes.filter((h) => h.kind !== 'main' && (h.workers.length || !h.reachable)).map((h) => h.id));
        for (const id of nowAboard) if (!before.has(id)) { st.grow.set(id, 0.001); st.mastAt.set(id, now); }
        for (const id of before) if (!nowAboard.has(id) && !st.leaving.has(id)) { const m = prevL.masts.find((x) => x.id === id); st.leaving.set(id, { ...m.hm, workers: [] }); st.grow.set(id, 0.999); st.mastAt.set(id, now); }
        for (const id of nowAboard) st.leaving.delete(id);
        // A waking mate climbs out of their hammock and walks forward to the mast; one going to rest walks back.
        for (const id of woke) {
          const b = prevL.chars.find((c) => c.key === `home:${id}` && c.zone === 'wardroom'); if (!b) continue;
          st.trav.set(`home:${id}`, { key: `home:${id}`, id, dir: 'wake', t0: now, look: b.look, rel: b.x - prevL.wardroom.berthX, bed: b.y, hang: b.hang, fresh: true });
        }
        for (const id of slept) {
          const m = prevL.chars.find((c) => c.key === `home:${id}` && c.zone === 'deck'); if (!m) continue;
          st.trav.set(`home:${id}`, { key: `home:${id}`, id, dir: 'rest', t0: now + 150, look: m.look, x: m.x, fresh: true });
        }
        const fresh = [...st.trav.values()].filter((tr) => tr.fresh);
        // planned on the ship with every moving mast down: struck masts fall as their mates set off and
        // new ones rise only once the walks that cross them are done
        const settled = layout(st.homes, { mode: opts.mode, looks: st.looks, maxMasts: st.fold, leaving: st.leaving, grow: new Map([...st.grow.keys()].map((id) => [id, 0.001])) });
        schedule(settled, fresh);
        // A mast comes down as its mate sets off, and a new one is up as its mate steps onto the main deck.
        for (const tr of fresh) { delete tr.fresh; if (st.grow.has(tr.id)) st.mastAt.set(tr.id, tr.dir === 'wake' ? Math.max(now, tr.t0 + tr.up - MAST_MS) : tr.t0); }
      } else { st.grow.clear(); st.leaving.clear(); st.mastAt.clear(); st.trav.clear(); st.ghosts = []; }
      st.unsettled = !!mo;
      reframe(!prevF || !mo); relayout();
      if (prevF && prevL) easeFrom(prevF, prevL);
      if (mo) {
        const keys = new Set(st.L.chars.map((c) => c.key));
        for (const c of prevL.chars) if (c.kind === 'crew' && !keys.has(c.key)) st.ghosts.push({ c, t0: now, mast: c.mast && c.mast.id, x0: c.mast ? c.mast.x0 : 0 });
        for (const k of st.seen.keys()) if (!keys.has(k)) st.seen.delete(k);
      }
      buildOverlay();
      if (!st.running) draw(performance.now());
      st.stats.builds.push(performance.now() - t0);
      if (!motion()) { stop(); draw(performance.now()); } else start();
    }

    // Masts ease between no width and their own.
    function stepMasts() {
      if (!st.grow.size) return false;
      const now = performance.now(); let done = true;
      for (const id of [...st.grow.keys()]) {
        if (now < (st.mastAt.get(id) ?? 0) + MAST_MS) done = false;
        st.grow.set(id, mastG(id, now));
      }
      if (done) {
        st.grow.clear(); st.leaving.clear(); st.mastAt.clear();
        const oldF = st.F; const oldL = st.L;
        reframe(false); relayout(); easeFrom(oldF, oldL);
        buildOverlay();
        return true;
      }
      relayout(); placeButtons();
      return true;
    }

    function loop(t) {
      if (!st.running) return;
      st.raf = requestAnimationFrame(loop);
      const fps = band ? 30 : 60;
      if (t - st.last < 1000 / fps - 2) return;
      st.last = t;
      stepMasts();
      draw(t, true);
      if (st.unsettled && !st.grow.size && !st.trav.size) settle();
    }
    // Once a change has played out, a ship held small through it eases back to the largest scale that fits.
    function settle() {
      st.unsettled = false;
      const oldF = st.F; const oldL = st.L;
      reframe(true); relayout();
      if (st.F.k === oldF.k && st.F.wl === oldF.wl && st.F.ox === oldF.ox) return;
      easeFrom(oldF, oldL); buildOverlay();
    }
    function start() {
      if (opts.active && !opts.active()) return;
      if (!st.fleet || scene.parentNode !== root) return;
      if (st.running || !motion() || !st.visible || document.hidden) { if (!motion()) draw(performance.now()); return; }
      st.running = true; st.raf = requestAnimationFrame(loop);
    }
    function stop() { st.running = false; cancelAnimationFrame(st.raf); }

    // The scene is measured in device pixels; a resize redraws before the frame paints.
    const ro = new ResizeObserver((es) => {
      const e = es[0];
      const box = e.devicePixelContentBoxSize && e.devicePixelContentBoxSize[0];
      if (box) { st.deviceBox = true; st.back = [box.inlineSize, box.blockSize]; }
      measure();
      if (box) st.back = [box.inlineSize, box.blockSize];
      sizeSpace();
      if (!st.fleet || scene.parentNode !== root) return;
      refit();
    });
    st.z = 1;
    function sizeSpace() {
      const w = scene.clientWidth, h = scene.clientHeight;
      space.hidden = st.z === 1;
      space.style.width = `${w * st.z}px`; space.style.height = `${h * st.z}px`;
    }
    // Zooms to a whole-number step around a point of the scene's visible box (its centre by default).
    function setZoom(z, ax, ay) {
      const was = st.z;
      const next = Math.max(1, Math.min(ZOOM_MAX, Math.round(z)));
      if (next === was) return was;
      const w = scene.clientWidth, h = scene.clientHeight;
      const px = ax ?? w / 2, py = ay ?? h / 2;
      const sx = scene.scrollLeft, sy = scene.scrollTop;
      st.z = next;
      zoomBox.style.transform = next === 1 ? '' : `scale(${next})`;
      scene.classList.toggle('is-zoomed', next > 1);
      sizeSpace();
      scene.scrollLeft = ((sx + px) * next) / was - px;
      scene.scrollTop = ((sy + py) * next) / was - py;
      tip.hidden = true;
      return next;
    }
    // The zoom and the visible centre as shares of the zoomed scene, so a view survives a resize.
    function view() {
      const w = scene.clientWidth || 1, h = scene.clientHeight || 1;
      return { z: st.z, cx: (scene.scrollLeft + w / 2) / (w * st.z), cy: (scene.scrollTop + h / 2) / (h * st.z) };
    }
    function setView(v) {
      setZoom(v.z);
      const w = scene.clientWidth, h = scene.clientHeight;
      scene.scrollLeft = v.cx * w * st.z - w / 2;
      scene.scrollTop = v.cy * h * st.z - h / 2;
    }
    let wheelAcc = 0;
    scene.addEventListener('wheel', (e) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      wheelAcc += e.deltaY;
      if (Math.abs(wheelAcc) < 40) return;
      const r = scene.getBoundingClientRect();
      setZoom(st.z + (wheelAcc < 0 ? 1 : -1), e.clientX - r.left, e.clientY - r.top);
      wheelAcc = 0;
      if (opts.onView) opts.onView(view());
    }, { passive: false });
    scene.addEventListener('scroll', () => { if (opts.onView && st.z > 1) opts.onView(view()); }, { passive: true });
    // Dragging pans once zoomed; under 4 px it stays a click, so a press on someone still opens them.
    // The pan listens on the window, so a release anywhere ends it.
    scene.addEventListener('pointerdown', (e) => {
      if (st.z === 1 || e.button !== 0 || e.pointerType === 'touch') return;
      const x0 = e.clientX, y0 = e.clientY, l0 = scene.scrollLeft, t0 = scene.scrollTop, pid = e.pointerId;
      let panning = false;
      const mv = (ev) => {
        if (ev.pointerId !== pid) return;
        if (!ev.buttons) { up(ev); return; }
        if (!panning) {
          if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < 4) return;
          panning = true; scene.classList.add('is-pan'); tip.hidden = true;
        }
        scene.scrollLeft = l0 - (ev.clientX - x0); scene.scrollTop = t0 - (ev.clientY - y0);
      };
      const up = (ev) => {
        if (ev.pointerId !== pid) return;
        removeEventListener('pointermove', mv, true); removeEventListener('pointerup', up, true); removeEventListener('pointercancel', up, true);
        if (!panning) return;
        scene.classList.remove('is-pan');
        const eat = (ev) => { ev.stopPropagation(); ev.preventDefault(); };
        scene.addEventListener('click', eat, true);
        setTimeout(() => scene.removeEventListener('click', eat, true), 0);
      };
      addEventListener('pointermove', mv, true); addEventListener('pointerup', up, true); addEventListener('pointercancel', up, true);
    });
    // A new room size picks the scale afresh; when only what covers the scene changed (the full view's
    // key opening or closing), the ship eases to its new place.
    function refit() {
      if (!st.fleet || scene.parentNode !== root) return;
      const room = `${st.back[0]}x${st.back[1]}`; const same = room === st.room; st.room = room;
      const oldF = st.F; const oldL = st.L;
      reframe(true); relayout();
      if (same) easeFrom(oldF, oldL);
      buildOverlay(); draw(performance.now());
    }
    try { ro.observe(scene, { box: 'device-pixel-content-box' }); } catch { ro.observe(scene); }
    const io = new IntersectionObserver((es) => { st.visible = es[0].isIntersecting; if (st.visible) start(); else stop(); });
    io.observe(root);
    document.addEventListener('visibilitychange', () => (document.hidden ? stop() : start()));
    // The sky follows the clock: once a minute the sun or moon moves on, and a phase change fades in.
    setInterval(() => {
      if (!st.fleet || scene.parentNode !== root) return;
      const sky = timeOfDay(skyClock()); const key = `${sky.phase}:${sky.x}`;
      if (key === st.skyKey) return;
      const phaseChanged = sky.phase !== st.sky.phase;
      st.sky = sky; st.skyKey = key; st.backDirty = true; scene.dataset.sky = sky.phase; scene.dataset.orb = sky.body;
      if (phaseChanged && motion()) { const snap = document.createElement('canvas'); snap.width = cv.width; snap.height = cv.height; snap.getContext('2d').drawImage(cv, 0, 0); st.fade = { img: snap, k: st.F.k, t0: performance.now() }; }
      if (!st.running) draw(performance.now());
    }, 60000);

    return {
      st, setData, start, stop, refit, setZoom, view, setView,
      attached: () => scene.parentNode === root,
      closePopup: () => closePopup(root),
      geometry() {
        const L = st.L; const F = st.F; if (!L) return null;
        const settled = L.masts.filter((m) => m.g >= 1);
        return {
          k: F.k, css: +F.css.toFixed(3), buffer: [F.bw, F.bh], ox: F.ox, wl: F.wl, top: L.top, width: L.w,
          masts: settled.length, sails: Object.fromEntries([...settled, L.mizzen].map((m) => [m.kind === 'own' ? 'own' : m.kind === 'mizzen' ? 'mizzen' : m.id, m.sail])),
          resting: L.resting.length, zones: Object.fromEntries(L.chars.map((c) => [c.key, c.zone])),
          raising: [...st.grow.keys()].filter((id) => !st.leaving.has(id)), striking: [...st.leaving.keys()], walking: [...st.trav.keys()],
          walkers: [...st.trav].map(([key, tr]) => { const w = walkerAt(L, tr, performance.now()); return w && { key, dir: tr.dir, x: w.x, y: w.y, pose: w.pose, stray: w.stray, hit: w.hit }; }).filter(Boolean),
          rising: L.masts.filter((m) => m.g > 0.05 && m.g < 1 && !st.leaving.has(m.id)).map((m) => ({ id: m.id, x0: m.x0, x1: m.x1, g: +m.g.toFixed(3) })),
          mates: L.chars.filter((c) => c.kind === 'mate' && c.zone !== 'wardroom' && !st.trav.has(c.key)).map((c) => ({ key: c.key, x: c.x, y: c.y })),
          strays: st.walkBad, walkHits: st.walkHit, fading: st.ghosts.length, cover: F.cover,
          problems: check(L, F), scroll: [scene.scrollWidth, scene.clientWidth, scene.scrollHeight, scene.clientHeight, root.scrollWidth, root.clientWidth],
        };
      },
      stats() {
        const a = [...st.stats.ms].sort((x, y) => x - y);
        const secs = (performance.now() - st.stats.since) / 1000;
        const F = st.F || {}; const at = st.stats.at || [];
        const fps = at.length > 1 ? (at.length - 1) / ((at[at.length - 1] - at[0]) / 1000) : 0;
        return { frames: st.stats.frames, seconds: +secs.toFixed(1), fps: +fps.toFixed(1), drawAvgMs: +(a.reduce((x, y) => x + y, 0) / (a.length || 1)).toFixed(3), drawP95Ms: +(a[Math.floor(a.length * 0.95)] || 0).toFixed(3), drawMaxMs: +(a[a.length - 1] || 0).toFixed(3), builds: st.stats.builds.length, buildAvgMs: +(st.stats.builds.reduce((x, y) => x + y, 0) / (st.stats.builds.length || 1)).toFixed(2), running: st.running, animated: st.running ? (st.L ? st.L.chars.length : 0) : 0, characters: st.L ? st.L.chars.length : 0, scale: F.k, css: F.css, compact: band, canvas: `${F.bw}x${F.bh}@${F.k}` };
      },
      resetStats() { st.stats = { frames: 0, ms: [], builds: [], since: performance.now() }; },
    };
  }

  /* ================= Muster: a card per mate, the same characters, as DOM ================= */
  function musterScene(root, opts) {
    const band = opts.mode === 'band';
    const st = { fleet: null, homes: [], sel: null, items: [], running: false, timer: 0, visible: true, stats: { frames: 0, ms: [], builds: [], since: performance.now() } };
    const T = changeTracker();
    const motion = () => !opts.reduced();
    const since = (t) => performance.now() - t;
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
    function fxOf(id) {
      const f = T.fx.get(id);
      return f && motion() && since(f.at) < FX_MS ? [f.kind, Math.round(since(f.at))] : null;
    }
    function crewBtn(w, hm, look) {
      const where = [mateName(hm), w.project].filter(Boolean).join(', ');
      const word = opts.crewWord ? opts.crewWord(w, hm.reachable) : opts.word(w.state, hm.reachable);
      return charBtn('crew', crewLook(w.id, look), w.state, {
        say: `${w.title}: ${word} (${where})`, name: band ? '' : w.title, word, bubble: GLYPH[w.state] ? [w.state, GLYPH[w.state]] : null, id: w.id, dim: w.dim, sel: st.sel === w.id, down: !hm.reachable,
        animate: !w.dim && hm.reachable && w.state !== 'done' && w.state !== 'failed', prio: w.state === 'blocked' ? 2 : 1, fx: w.dim ? null : fxOf(w.id),
        click: () => opts.onWorker(w.id),
      });
    }
    function crewList(ws, max, hm, look) {
      const sorted = [...ws].sort(byPri);
      const shown = sorted.length > max ? sorted.slice(0, max - 1) : sorted;
      const out = shown.map((w) => crewBtn(w, hm, look));
      if (sorted.length > shown.length) {
        const hidden = sorted.slice(shown.length);
        const t = el('button', 'dk-tok'); t.type = 'button';
        const say = `${hidden.length} more crew with ${mateName(hm)}: ${sentence(hidden)}.`;
        t.title = say; t.setAttribute('aria-label', say); t.dataset.k = `more:${hm.id}:muster`;
        t.append(txt('span', 'dk-crates', `+${hidden.length}`));
        t.onclick = () => popup(root, opts, `more:${hm.id}:muster`, hm, { title: `${hidden.length} more crew`, workers: hidden });
        out.push(t);
      }
      return out;
    }
    function mateBtn(hm, look) {
      const ws = live(hm.workers); const c = counts(ws);
      const pose = c.blocked ? 'signal' : c.working ? 'direct' : 'ease';
      const role = hm.kind === 'main' ? 'Firstmate' : `Second mate ${hm.label}`;
      const doing = hm.filteredOut ? 'its work is filtered out' : ws.length ? sentence(ws) : 'no crew aboard, at ease';
      let say = `${role}: ${doing}`;
      if (!hm.reachable) say += `, not answering${hm.observed_at ? `, last seen ${opts.ago(hm.observed_at)} ago` : ''}`;
      const k = `home:${hm.id}`;
      return charBtn('mate', look, pose, {
        say: `${say}. Open its details.`, name: mateName(hm), word: ws.length ? sentence(ws) : 'At ease',
        bubble: c.blocked ? ['blocked', `${c.blocked}!`] : null, home: hm.id, k, down: !hm.reachable,
        animate: pose !== 'ease' && hm.reachable, prio: 3, click: () => popup(root, opts, k, hm),
      });
    }
    function captainBtn(homes) {
      const need = homes.reduce((n, hm) => n + live(hm.workers).filter((w) => w.state === 'blocked').length, 0);
      return charBtn('mate', CAPTAIN, 'ease', { say: need ? `Captain (you): ${need} waiting on you. Show the next one.` : 'Captain (you): nothing is waiting on you.', name: '', word: need ? `${need} waiting on you` : 'All clear', bubble: need ? ['blocked', String(need)] : null, k: 'captain', click: () => opts.onCaptain() });
    }
    function build() {
      const focus = root.contains(document.activeElement) ? (document.activeElement.dataset.id ? `[data-id="${CSS.escape(document.activeElement.dataset.id)}"]` : document.activeElement.dataset.k ? `[data-k="${CSS.escape(document.activeElement.dataset.k)}"]` : null) : null;
      T.update(st.homes);
      st.items = [];
      const looks = placeLooks(st.fleet.homes.filter((h) => h.kind !== 'main').map((h) => h.label));
      const homes = st.homes;
      const scene = el('div', 'dk-scene dk-muster');
      scene.style.setProperty('--s', '2');
      const all = homes.flatMap((h) => live(h.workers));
      const capCard = el('div', 'dk-card is-cap', [el('span', 'dk-stripe'), el('div', 'dk-por', [captainBtn(homes)]),
        el('div', 'dk-body', [el('h3', null, [document.createTextNode('Captain '), txt('small', null, 'you')]), txt('div', 'dk-cnt', all.length ? sentence(all) : st.fleet.homes.some((h) => h.workers.length) ? 'Filtered out' : 'All quiet. Nothing running.')])]);
      capCard.style.setProperty('--hue', GOLD);
      scene.append(capCard);
      for (const hm of homes) {
        const look = hm.kind === 'main' ? FIRST : looks.get(hm.label);
        const ws = hm.workers;
        const card = el('div', `dk-card${hm.reachable ? '' : ' is-down'}`); card.style.setProperty('--hue', look.flag || look.coat);
        const plank = el('div', 'dk-plankrow', ws.length ? crewList(ws, band ? 8 : 24, hm, look) : [txt('span', 'dk-empty', hm.filteredOut ? 'Its work is filtered out' : 'No crew aboard')]);
        const cnt = !hm.reachable ? (hm.reason || 'Not answering.') : ws.length ? sentence(live(ws)) || 'Filtered out' : 'At ease';
        card.append(el('span', 'dk-stripe'), el('div', 'dk-por', [mateBtn(hm, look)]),
          el('div', 'dk-body', [el('h3', null, [document.createTextNode(mateName(hm)), txt('small', null, hm.kind === 'main' ? 'first mate' : `${ws.length} crew`)]), txt('div', 'dk-cnt', cnt), plank]));
        scene.append(card);
      }
      scene.classList.toggle('is-live', st.running);
      root.replaceChildren(scene);
      let n = 0;
      for (const it of [...st.items].sort((a, b) => b.prio - a.prio)) it.live = !!it.anim && (it.prio >= 2 || n++ < MAX_ANIM);
      if (focus) root.querySelector(focus)?.focus({ preventScroll: true });
    }
    function tick() {
      const t0 = performance.now();
      for (const it of st.items) {
        if (!it.live) continue;
        const p = PERIOD[it.pose]; if (!p) continue;
        const fr = it.pose === 'waiting' ? ((t0 / p + it.seed * 3) % 1 < 0.06 ? 1 : 0) : it.pose === 'working' ? Math.floor(t0 / (p / 2) + it.seed * 4) % 4 : Math.floor(t0 / p + it.seed * 4) % 2;
        paintItem(it, fr);
      }
      const ms = performance.now() - t0;
      st.stats.frames += 1; st.stats.ms.push(ms); if (st.stats.ms.length > 900) st.stats.ms.shift();
    }
    const still = () => { for (const it of st.items) paintItem(it, KEYFRAME[it.pose] || 0); };
    const setLive = (on) => { const sc = root.firstElementChild; if (sc) sc.classList.toggle('is-live', on); };
    function start() {
      if (opts.active && !opts.active()) return;
      if (st.running || !motion() || !st.visible || document.hidden) { if (!motion()) still(); return; }
      st.running = true; setLive(true);
      st.timer = setInterval(tick, TICK_MS);
    }
    function stop() { st.running = false; clearInterval(st.timer); setLive(false); }
    function setData(fleet, homes, sel) {
      st.fleet = fleet; st.homes = homes; st.sel = sel;
      const t0 = performance.now();
      build();
      st.stats.builds.push(performance.now() - t0);
      if (!motion()) { stop(); still(); }
    }
    const io = new IntersectionObserver((es) => { st.visible = es[0].isIntersecting; if (st.visible && st.fleet && root.querySelector('.dk-muster')) start(); else stop(); });
    io.observe(root);
    document.addEventListener('visibilitychange', () => (document.hidden ? stop() : root.querySelector('.dk-muster') && start()));
    return {
      st, setData, start, stop, closePopup: () => closePopup(root),
      stats() {
        const a = [...st.stats.ms].sort((x, y) => x - y);
        const secs = (performance.now() - st.stats.since) / 1000;
        return { frames: st.stats.frames, seconds: +secs.toFixed(1), fps: +(st.stats.frames / secs).toFixed(1), drawAvgMs: +(a.reduce((x, y) => x + y, 0) / (a.length || 1)).toFixed(3), drawP95Ms: +(a[Math.floor(a.length * 0.95)] || 0).toFixed(3), drawMaxMs: +(a[a.length - 1] || 0).toFixed(3), builds: st.stats.builds.length, running: st.running, animated: st.running ? st.items.filter((i) => i.live).length : 0, characters: st.items.length, scale: 2, compact: band };
      },
      resetStats() { st.stats = { frames: 0, ms: [], builds: [], since: performance.now() }; },
    };
  }

  // One fleet surface (the band or the full fleet), showing the Ship or Muster style.
  function create(root, opts) {
    const ship = shipScene(root, opts);
    const must = musterScene(root, opts);
    let style = 'ship';
    const cur = () => (style === 'muster' ? must : ship);
    return {
      get st() { return { ...cur().st, style }; },
      setData(fleet, homes, sel, sty) {
        if (sty && sty !== style) { cur().stop(); closePopup(root); style = sty; }
        cur().setData(fleet, homes, sel);
      },
      start() { cur().start(); },
      stop() { ship.stop(); must.stop(); },
      closePopup: () => closePopup(root),
      refit() { if (style === 'ship') ship.refit(); },
      zoom: (z, x, y) => ship.setZoom(z, x, y),
      view: () => ship.view(),
      setView: (v) => ship.setView(v),
      zoomMax: ZOOM_MAX,
      geometry: () => (style === 'ship' ? ship.geometry() : null),
      stats() { return { ...cur().stats(), style }; },
      resetStats() { ship.resetStats(); must.resetStats(); },
    };
  }

  // The key: each state's pose, drawn still from the same sprites.
  function key(box, style) {
    const look = crewLook('key', { key: 'key', coat: hsl(200, 58, 56), shade: hsl(200, 52, 41) });
    const ship = style !== 'muster';
    const items = [
      ['working', 'working', 'Hauling, swabbing or hammering: running'],
      ['blocked', 'blocked', ship ? "Waving from the crow's nest: needs you" : 'Waving: needs you'],
      [ship ? 'hammock' : 'waiting', 'waiting', ship ? 'Asleep in a hammock in the hold: waiting on someone else' : 'Sat on a barrel: waiting on someone else'],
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
      ? "Each second mate with crew has a mast in their colour and stands at its foot; mates with no crew sleep in their own gold-trimmed hammocks in the wardroom under the poop deck. Firstmate is on the quarterdeck, you are on the poop deck, and the bell rings when someone new needs you. Sails are set and the flag flies while crew run, reefed when they only wait, furled otherwise. Click anyone for who they are and what they are doing. The sky follows your local time. Fog round a mast: that mate is not answering."
      : 'Each card is a mate and their crew, in the mate\'s colour. Click a mate for its details. Grey: mate not answering.';
    box.append(m);
  }

  window.Deck = { create, key, baseLook, placeLooks, crewLook, hueDist, timeOfDay, sailState, layout, frame, check };
})();
