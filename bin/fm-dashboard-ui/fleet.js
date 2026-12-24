// The fleet on the dashboard: the strip above the panes on Now (Ship, Muster or List), the
// full-screen fleet, the strip and pop-up in the header on every tab, the details panel and the
// needs-you announcer. The Harbour scene (harbour.js, one boat per home) is still built but no
// longer offered; a remembered Harbour choice opens as Ship. It renders only the server's `fleet`
// block (bin/fm-dashboard.mjs owns its shape). app.js calls init() once with its helpers, so the band's fold uses the same remembered
// folds as the other sections, and update() with each snapshot's fleet.
(function () {
  'use strict';
  const $ = (s, r = document) => r.querySelector(s);
  const put = (el, ...kids) => el.replaceChildren(...kids.flat().filter((k) => k != null && k !== false && k !== ''));
  const WORD = { working: 'Running', waiting: 'Waiting', blocked: 'Needs you', done: 'Ready for review', failed: 'Stopped' };
  const NAUT = { working: 'At sea', waiting: 'In harbour', blocked: 'Flag up', done: 'Moored', failed: 'Aground' };
  const NAUT_ICON = { working: 'sail', waiting: 'anchor', blocked: 'flag', done: 'ship', failed: 'alert' };
  const PLAIN = { working: 'running', waiting: 'waiting on someone else', blocked: 'needs you', done: 'ready for review', failed: 'stopped, needs a look' };
  const ORDER = ['blocked', 'working', 'waiting', 'done', 'failed'];
  const QUIET = 'All quiet. Every ship at anchor; new work rows out from its mate as soon as it starts.';
  let D = null;
  const F = {
    fleet: null, style: 'ship', modal: false, pop: false, open: null, filt: false, key: false, mkey: true,
    homes: new Set(), states: new Set(), project: '', hideIdle: false, filtersOpen: false, cam: null, prev: null,
  };
  let band = null;
  let modal = null;
  let deckBand = null;
  let deckModal = null;

  const word = (s, reachable = true) => (reachable ? WORD[s] : `Last seen ${WORD[s].toLowerCase()}`);
  // A worker's word as Crew shows it (Snagged, Idle, Quiet), for the ship's pop-up and tooltips.
  const crewWord = (w, reachable = true) => (reachable ? FmOrder.CREW_WORD[FmOrder.crewState(w)] || WORD[w.state] : word(w.state, false));
  const ago = (iso) => {
    const t = Date.parse(iso);
    if (!Number.isFinite(t)) return 'a while';
    const m = Math.max(0, Math.round((Date.now() - t) / 60000));
    if (m < 1) return 'now';
    if (m < 60) return `${m}m`;
    const hr = Math.floor(m / 60);
    return hr < 24 ? `${hr}h${m % 60 ? ` ${m % 60}m` : ''}` : `${Math.floor(hr / 24)}d`;
  };
  const homeName = (hm) => (hm.kind === 'main' ? 'Firstmate' : hm.label);
  const sortW = (ws) => [...ws].sort((a, b) => ORDER.indexOf(a.state) - ORDER.indexOf(b.state) || String(a.since || '').localeCompare(String(b.since || '')));
  const busy = (hm) => hm.workers.some((w) => w.state === 'working' || w.state === 'blocked' || w.state === 'waiting');
  // The Running chip means order.cjs isRunning, as every other surface does; the rest are raw states.
  const inState = (w, s) => (s === 'working' ? FmOrder.isRunning(w) : w.state === s);
  const matches = (w) => (!F.states.size || [...F.states].some((s) => inState(w, s))) && (!F.project || w.project === F.project);
  // Every fleet view draws and counts live workers only; an ended one is listed only in Crew.
  function liveFleet(fleet) {
    if (!fleet || !Array.isArray(fleet.homes)) return fleet;
    const c = fleet.counts || {};
    return { ...fleet, counts: { ...c, workers: (c.workers || 0) - (c.ended || 0) }, homes: fleet.homes.map((hm) => ({ ...hm, workers: hm.workers.filter(FmOrder.isLive) })) };
  }
  const filterCount = () => F.homes.size + F.states.size + (F.project ? 1 : 0) + (F.hideIdle ? 1 : 0);
  // In the widget layout the fleet has no fold: its gutters and Expand do that job.
  const widgets = () => Boolean(D && D.widgets && D.widgets());
  const bandOpen = () => widgets() || D.foldOf('sec:fleet');
  const harbour = () => F.style === 'harbour';
  const decky = () => F.style === 'ship' || F.style === 'muster';
  const STYLES = ['ship', 'muster', 'list'];

  function lineParts(c) {
    if (!c.workers) return [['', 'All quiet. Nothing running.']];
    const parts = [];
    if (c.blocked) parts.push(['need', `${c.blocked} need${c.blocked === 1 ? 's' : ''} you`]);
    if (c.running) parts.push(['', `${c.running} running`]);
    if (c.waiting) parts.push(['', `${c.waiting} waiting`]);
    if (c.done) parts.push(['', `${c.done} ready`]);
    if (c.failed) parts.push(['', `${c.failed} stopped`]);
    return parts;
  }
  const sentence = (c) => lineParts(c).map((p) => p[1]).join(' · ');
  function line(c, withNeedButton) {
    const out = [];
    for (const [kind, text] of lineParts(c)) {
      if (out.length) out.push(' · ');
      if (kind === 'need' && withNeedButton) out.push(D.h('button', { type: 'button', class: 'fl-need', title: 'Show the next one that needs you', onclick: nextNeed }, text));
      else if (kind === 'need') out.push(D.h('em', null, text));
      else out.push(text);
    }
    return out;
  }

  // A mate filter and "hide idle" drop whole ships; state and project filters dim boats, so the
  // shape of the fleet stays readable.
  function sceneHomes() {
    return F.fleet.homes
      .filter((hm) => hm.kind === 'main' || !F.homes.size || F.homes.has(hm.id))
      .filter((hm) => hm.kind === 'main' || !F.hideIdle || busy(hm) || !hm.reachable)
      .map((hm) => {
        const out = hm.kind === 'main' && F.homes.size && !F.homes.has('main');
        return { ...hm, filteredOut: out, workers: out ? [] : hm.workers.map((w) => ({ ...w, dim: !matches(w) })) };
      });
  }
  function listHomes() {
    return F.fleet.homes.filter((hm) => !F.homes.size || F.homes.has(hm.id))
      .map((hm) => ({ ...hm, workers: hm.workers.filter(matches) }))
      .filter((hm) => !F.hideIdle || hm.workers.length || !hm.reachable);
  }

  const sceneOpts = (mode) => ({
    mode, ago, word, reduced: () => D.reduced(),
    fps: mode === 'band' ? 15 : 30,
    active: () => harbour() && (mode === 'modal' ? F.modal : !F.modal && bandOpen()),
    onWorker: (id) => openWorker(id),
    onHome: (id) => { if (F.homes.size === 1 && F.homes.has(id)) F.homes.clear(); else { F.homes.clear(); F.homes.add(id); } update(); },
    onMore: () => setModal(true),
  });
  const deckOpts = (mode) => ({
    mode, ago, word, crewWord, reduced: () => D.reduced(),
    active: () => decky() && (mode === 'modal' ? F.modal : !F.modal && bandOpen()),
    onWorker: (id) => openWorker(id),
    onHome: (id) => { if (F.homes.size === 1 && F.homes.has(id)) F.homes.clear(); else { F.homes.clear(); F.homes.add(id); } update(); },
    onMore: () => setModal(true),
    onCaptain: () => nextNeed(),
    onCrewRow: mode === 'band' ? (id) => D.goWorker(id) : null,
    onView: mode === 'band' ? (v) => saveZoom(v) : null,
    // The full view's key floats over the top of the scene; the Ship frames itself below it.
    inset: () => { const k = $('#flModalKey'); return mode === 'modal' && !k.hidden ? k.offsetTop + k.offsetHeight + 8 : 0; },
  });

  /* ---------- header strip and pop-up, on every tab ---------- */
  function renderStrip() {
    const c = F.fleet.counts;
    const st = $('#flStrip');
    st.hidden = false;
    const tot = Math.max(1, c.workers);
    const bar = D.h('span', { class: 'fl-strip__bar fl-long', 'aria-hidden': 'true' });
    for (const s of ORDER) if (c[s]) { const i = D.h('i', { class: `s-${s}` }); i.style.width = `${(c[s] / tot) * 100}%`; bar.append(i); }
    put(st, bar, D.h('span', { class: 'fl-long' }, `${c.running || 0} running`),
      c.blocked ? D.h('span', { class: 'fl-bad' }, `${c.blocked} need${c.blocked === 1 ? 's' : ''} you`) : null,
      D.h('span', { class: 'fl-short' }, D.h('span', { class: 'fl-dot s-working' }), ` ${c.running || 0}`),
      c.unreachable ? D.ico('alert', 'ico--sm') : null);
    st.setAttribute('aria-label', `Fleet: ${sentence(c)}. Open the fleet summary.`);
    st.setAttribute('aria-expanded', String(F.pop));
  }
  function renderPop() {
    const pop = $('#flPop');
    pop.hidden = !F.pop;
    $('#flStrip').setAttribute('aria-expanded', String(F.pop));
    if (!F.pop) return;
    const f = F.fleet;
    pop.replaceChildren(D.h('h2', null, 'Fleet'), D.h('p', { class: 'fl-pop__sub' }, sentence(f.counts)));
    for (const hm of f.homes) {
      const sec = D.h('div', { class: 'fl-pop__home' }, D.h('div', { class: 'fl-pop__h' }, D.ico(hm.kind === 'main' ? 'ship' : 'sail', 'ico--sm'), homeName(hm),
        D.h('span', { class: 'fl-pop__meta' }, hm.workers.length ? `${hm.workers.length} worker${hm.workers.length === 1 ? '' : 's'}` : 'idle')));
      if (!hm.reachable) sec.append(D.h('div', { class: 'fl-pop__warn' }, D.ico('alert', 'ico--sm'), hm.reason || 'Not answering.'));
      const ul = D.h('ul');
      const ws = sortW(hm.workers);
      for (const w of ws.slice(0, 5)) {
        ul.append(D.h('li', { class: `is-${w.state}` }, D.h('span', { class: `fl-dot s-${w.state}` }),
          D.h('button', { type: 'button', class: 'fl-pop__t', onclick: () => { F.pop = false; renderPop(); openWorker(w.id); } }, w.title),
          D.h('span', { class: 'fl-pop__st' }, WORD[w.state])));
      }
      if (ws.length > 5) ul.append(D.h('li', null, D.h('span', { class: 'fl-pop__st' }, `and ${ws.length - 5} more`)));
      sec.append(ul);
      pop.append(sec);
    }
    pop.append(D.h('div', { class: 'fl-pop__foot' },
      D.h('button', { type: 'button', class: 'fl-link', onclick: () => { F.pop = false; renderPop(); setModal(true); } }, 'Open the full fleet'),
      D.h('span', { class: 'fl-meta' }, 'Esc closes')));
  }

  /* ---------- filters, one state shown in the band and the full fleet ---------- */
  const toggle = (set, v) => { if (set.has(v)) set.delete(v); else set.add(v); update(); };
  function renderFilters(box, withFold) {
    const f = F.fleet;
    const n = filterCount();
    box.replaceChildren();
    if (withFold) box.append(D.h('button', { type: 'button', class: 'fl-chip fl-chip--fold', 'aria-expanded': String(F.filtersOpen), onclick: () => { F.filtersOpen = !F.filtersOpen; update(); } }, `Filters${n ? ` · ${n}` : ''}`));
    box.classList.toggle('is-open', !withFold || F.filtersOpen);
    const chip = (label, on, click, cnt) => D.h('button', { type: 'button', class: 'fl-chip', 'aria-pressed': String(on), onclick: click }, label, cnt != null ? D.h('span', { class: 'n' }, cnt) : null);
    box.append(D.h('span', { class: 'fl-filters__l' }, 'Mate'));
    for (const hm of f.homes) box.append(chip(homeName(hm), F.homes.has(hm.id), () => toggle(F.homes, hm.id), hm.workers.length));
    box.append(D.h('span', { class: 'fl-filters__sep' }), D.h('span', { class: 'fl-filters__l' }, 'State'));
    for (const s of ORDER) box.append(chip(WORD[s], F.states.has(s), () => toggle(F.states, s), f.counts[s === 'working' ? 'running' : s] || 0));
    box.append(D.h('span', { class: 'fl-filters__sep' }));
    const projects = [...new Set(f.homes.flatMap((hm) => hm.workers.map((w) => w.project).filter(Boolean)))].sort();
    box.append(D.h('select', { 'aria-label': 'Project', onchange: (e) => { F.project = e.target.value; update(); } },
      D.h('option', { value: '' }, 'All projects'), projects.map((p) => D.h('option', { value: p, selected: p === F.project }, p))),
    chip('Hide idle mates', F.hideIdle, () => { F.hideIdle = !F.hideIdle; update(); }));
    if (n) box.append(D.h('button', { type: 'button', class: 'fl-chip', onclick: () => { F.homes.clear(); F.states.clear(); F.project = ''; F.hideIdle = false; update(); } }, 'Clear'));
  }

  /* ---------- key: the scene's own sprites, drawn still ---------- */
  function renderKey(box) {
    box.replaceChildren();
    if (decky()) { window.Deck.key(box, F.style); return; }
    const items = [['working', 'Rowing: running'], ['blocked', 'Flag and flare: needs you'], ['waiting', 'Anchored, dozing: waiting on someone else'], ['done', 'Crate and green pennant: ready for review'], ['failed', 'Listing, smoke: stopped'], ['fog', 'Fog: mate not answering']];
    for (const [s, label] of items) {
      const cv = D.h('canvas', { width: 20, height: 20, 'aria-hidden': 'true' });
      window.Harbour.sprite(cv, s, 600, false);
      box.append(D.h('span', { class: 'fl-key__i' }, cv, label));
    }
    box.append(D.h('span', { class: 'fl-meta' }, 'Ropes: who works for whom. A light along a rope is news: up to Firstmate when work changes state, down when new work starts.'));
  }

  /* ---------- List style, in the band and the full fleet ---------- */
  function renderList(box, withTide) {
    const homes = listHomes();
    const wrap = D.h('div', { class: withTide ? 'fl-listpad' : '' });
    if (withTide) {
      const tide = D.h('div', { class: 'fl-tide' });
      for (const hm of F.fleet.homes) {
        const boats = D.h('div', { class: 'fl-tide__boats', 'aria-hidden': 'true' });
        if (!hm.workers.length) boats.append(D.h('span', { class: 'fl-tide__calm' }, 'Calm water. Idle.'));
        for (const w of sortW(hm.workers)) boats.append(D.h('span', { class: `fl-tide__b s-${w.state}` }, D.ico(NAUT_ICON[w.state])));
        tide.append(D.h('button', { type: 'button', class: `fl-tide__h${hm.reachable ? '' : ' is-down'}`, 'aria-pressed': String(F.homes.has(hm.id)), onclick: () => toggle(F.homes, hm.id) },
          D.h('div', { class: 'fl-tide__nm' }, homeName(hm), D.h('span', { class: 'fl-meta' }, hm.reachable ? (hm.source === 'live' ? 'live' : `as of ${ago(hm.observed_at)}`) : 'not answering')), boats));
      }
      wrap.append(tide);
    }
    const all = homes.flatMap((hm) => hm.workers.map((w) => ({ ...w, home: homeName(hm), stale: !hm.reachable })));
    if (!all.length) {
      const any = F.fleet.counts.workers;
      wrap.append(D.h('div', { class: 'fl-empty' }, D.h('b', null, any ? 'Nothing matches these filters' : 'All quiet'), any ? 'Clear a filter to see the rest of the fleet.' : 'No workers are running. New work shows up here as soon as it starts.'));
      box.replaceChildren(wrap);
      return;
    }
    const log = D.h('div', { class: 'fl-log' });
    for (const s of ORDER) {
      const ws = all.filter((w) => w.state === s);
      if (!ws.length) continue;
      log.append(D.h('div', { class: 'fl-log__g' }, D.h('h3', null, D.ico(NAUT_ICON[s]), NAUT[s]), D.h('span', { class: 'fl-log__plain' }, PLAIN[s]), D.h('span', { class: 'fl-log__n' }, ws.length)));
      for (const w of sortW(ws)) {
        log.append(D.h('button', { type: 'button', class: `fl-lrow s-${w.state}`, 'data-id': w.id, onclick: () => openWorker(w.id) },
          D.h('span', { class: `fl-dot s-${w.state}` }), D.h('span', { class: 'fl-lrow__t' }, w.title), D.h('span', { class: 'fl-lrow__home' }, w.home),
          D.h('span', { class: 'fl-lrow__proj' }, w.project ? D.h('span', { class: 'fl-pchip' }, w.project) : null),
          D.h('span', { class: 'fl-lrow__why' }, w.stale && w.detail ? `Last seen: ${w.detail}` : w.detail || ''),
          D.h('span', { class: 'fl-lrow__age' }, w.since ? ago(w.since) : '')));
      }
    }
    wrap.append(log);
    box.replaceChildren(wrap);
  }

  /* ---------- details panel ---------- */
  function findWorker(id) {
    for (const hm of (F.raw || F.fleet).homes) for (const w of hm.workers) if (w.id === id) return [hm, w];
    return null;
  }
  // Steps through what needs the captain, so the band answers "which one?" without a search.
  function nextNeed() {
    const need = F.fleet.homes.flatMap((hm) => sortW(hm.workers).filter((w) => w.state === 'blocked').map((w) => w.id));
    if (need.length) openWorker(need[(need.indexOf(F.open) + 1) % need.length]);
  }
  function openWorker(id) { F.open = id; renderDrawer(); pushScenes(); }
  function renderDrawer() {
    const d = $('#flDrawer');
    const hit = F.open && findWorker(F.open);
    d.hidden = !hit;
    if (!hit) return;
    const [hm, w] = hit;
    const at = Date.parse(w.last_event_at);
    const dd = (k, v) => (v ? [D.h('dt', null, k), D.h('dd', null, v)] : null);
    put(d, 
      D.h('button', { type: 'button', class: 'fl-drawer__x', 'aria-label': 'Close', onclick: () => closeDrawer() }, D.ico('x')),
      D.h('h2', { id: 'flDrTitle' }, w.title),
      D.h('div', null, D.h('span', { class: `fl-stl s-${hm.reachable ? w.state : 'waiting'}` }, word(w.state, hm.reachable)),
        Number.isFinite(at) ? D.h('span', { class: 'fl-meta' }, ` · since ${D.time(at)}`) : null),
      w.state === 'blocked' && w.detail ? D.h('div', { class: 'fl-drawer__why' }, w.detail) : w.detail ? D.h('p', { class: 'fl-meta' }, w.detail) : null,
      D.h('dl', null,
        dd('Mate', hm.kind === 'main' ? 'Firstmate' : `${hm.label}${hm.scope ? ` (second mate: ${hm.scope})` : ''}`),
        dd('Project', w.project),
        dd('Kind', w.kind === 'scout' ? 'Scout: a report, no code change' : 'Ship: a code change'),
        dd('Worker', [w.harness, w.model, w.effort ? `${w.effort} effort` : null].filter(Boolean).join(' · ')),
        dd('Started', w.since ? `${ago(w.since)} ago` : null),
        dd('Waiting on', w.waiting_on),
        dd('The snag', w.tangled ? w.stuck : null),
        dd('Freshness', hm.reachable ? (hm.source === 'live' ? 'Live' : `Published by ${hm.label} ${ago(hm.observed_at)} ago`) : `Stale: ${hm.reason || 'not answering'}`)),
      D.h('div', { class: 'fl-drawer__acts' },
        w.state === 'blocked' && w.ask ? D.h('button', { type: 'button', class: 'btn btn--sm btn--primary', 'data-ask': w.ask, onclick: () => { closeDrawer(); setModal(false); D.setView('now'); location.hash = w.ask; } }, 'Answer it') : null,
        w.pr ? D.h('a', { class: 'btn btn--sm', href: w.pr, target: '_blank', rel: 'noopener' }, 'Open the PR', D.ico('ext', 'ico--sm')) : null,
        hm.kind === 'main' ? D.h('button', { type: 'button', class: 'btn btn--sm', onclick: () => { closeDrawer(); setModal(false); D.showBacklog(w.title); } }, 'See it in Backlog')
          : D.h('span', { class: 'fl-meta' }, `This work is in ${hm.label}'s own backlog; its questions reach you in Needs you.`)));
    $('.fl-drawer__x', d).focus({ preventScroll: true });
  }
  function closeDrawer() {
    const id = F.open;
    F.open = null;
    renderDrawer();
    pushScenes();
    const b = document.querySelector(`${F.modal ? '#flModal' : '#flBand'} [data-id="${CSS.escape(id || '')}"]`);
    if (b) b.focus({ preventScroll: true });
  }

  /* ---------- full-screen fleet ---------- */
  function setModal(on) {
    if (on === F.modal) return;
    if (!on) F.cam = modal.camera();
    F.modal = on;
    $('#flModal').hidden = !on;
    document.body.style.overflow = on ? 'hidden' : '';
    if (on) {
      band.stop();
      deckBand.stop();
      requestAnimationFrame(() => { update(); modal.setCamera(F.cam); modal.start(); $('#flClose').focus(); });
    } else {
      modal.stop();
      deckModal.stop();
      update();
      $('#flExpand').focus({ preventScroll: true });
    }
  }

  /* ---------- page ---------- */
  function pushScenes() {
    if (!F.fleet) return;
    if (harbour()) {
      if (F.modal) modal.setData(F.fleet, sceneHomes(), F.open);
      else if (bandOpen()) band.setData(F.fleet, sceneHomes(), F.open);
    }
    if (decky()) {
      if (F.modal) deckModal.setData(F.fleet, sceneHomes(), F.open, F.style);
      else if (bandOpen()) { deckBand.setData(F.fleet, sceneHomes(), F.open, F.style); restoreZoom(); }
    }
    const quiet = !F.fleet.counts.workers;
    for (const id of ['#flSceneBand', '#flSceneModal']) {
      const el = $(id);
      el.classList.toggle('is-quiet', quiet);
      el.dataset.quiet = quiet ? QUIET : '';
    }
  }
  function renderBand() {
    const open = bandOpen();
    const fb = $('#flBand');
    fb.hidden = false;
    fb.classList.toggle('is-folded', !open);
    $('#flBody').hidden = !open;
    const fold = $('#flFold');
    fold.setAttribute('aria-expanded', String(open));
    fold.setAttribute('aria-label', open ? 'Fold the fleet' : 'Unfold the fleet');
    $('#flSub').replaceChildren(...line(F.fleet.counts, true));
    for (const b of document.querySelectorAll('[data-fl-style]')) b.setAttribute('aria-pressed', String(b.dataset.flStyle === F.style));
    const n = filterCount();
    const fbtn = $('#flFilter');
    put(fbtn, D.ico('filter', 'ico--sm'), D.h('span', null, 'Filter'), n ? D.h('span', { class: 'n' }, n) : null);
    fbtn.classList.toggle('is-on', n > 0);
    fbtn.setAttribute('aria-expanded', String(F.filt));
    fbtn.setAttribute('aria-label', n ? `Filter the fleet, ${n} on` : 'Filter the fleet');
    fbtn.hidden = !open;
    $('#flKey').hidden = !open || !(harbour() || decky());
    $('#flKey').setAttribute('aria-expanded', String(F.key));
    $('#flBandSeg').hidden = !open;
    fold.hidden = widgets();
    renderZoom(open);
    if (!open) { band.stop(); deckBand.stop(); return; }
    $('#flFilters').hidden = !F.filt;
    if (F.filt) renderFilters($('#flFilters'), false);
    $('#flKeyBox').hidden = !F.key || !(harbour() || decky());
    if (F.key && (harbour() || decky())) renderKey($('#flKeyBox'));
    $('#flSceneBand').hidden = !harbour();
    $('#flDeckBand').hidden = !decky();
    $('#flListBand').hidden = F.style !== 'list';
    if (F.style === 'list') renderList($('#flListBand'), false);
  }
  // The band's Ship zoom: whole-number steps over the fitted ship, saved per browser.
  const ZKEY = 'fleet-zoom';
  let zoomTimer = 0, zoomRestored = false;
  function renderZoom(open) {
    const box = $('#flBandZoom');
    box.hidden = !open || F.style !== 'ship';
    if (box.hidden) return;
    const z = deckBand.view().z;
    box.querySelector('[data-bz="-1"]').disabled = z <= 1;
    box.querySelector('[data-bz="0"]').disabled = z <= 1;
    box.querySelector('[data-bz="1"]').disabled = z >= deckBand.zoomMax;
    box.dataset.z = String(z);
  }
  function saveZoom(v) {
    renderZoom(bandOpen());
    clearTimeout(zoomTimer);
    zoomTimer = setTimeout(() => {
      if (v.z <= 1) { try { localStorage.removeItem('fm-dash-' + ZKEY); } catch { /* private mode */ } return; }
      D.store.set(ZKEY, { v: 1, z: v.z, cx: +v.cx.toFixed(4), cy: +v.cy.toFixed(4) });
    }, 300);
  }
  function restoreZoom() {
    if (zoomRestored || F.style !== 'ship' || !bandOpen() || F.modal) return;
    zoomRestored = true;
    const v = D.store.get(ZKEY, null);
    if (!v || v.v !== 1 || !Number.isFinite(v.z) || v.z <= 1) return;
    const c = (x) => (Number.isFinite(x) ? Math.max(0, Math.min(1, x)) : 0.5);
    requestAnimationFrame(() => { deckBand.setView({ z: Math.round(v.z), cx: c(v.cx), cy: c(v.cy) }); renderZoom(bandOpen()); });
  }
  function resetZoom() {
    clearTimeout(zoomTimer);
    deckBand.zoom(1);
    try { localStorage.removeItem('fm-dash-' + ZKEY); } catch { /* private mode */ }
    renderZoom(bandOpen());
  }
  function zoomBy(step) {
    if (step === 0) deckBand.zoom(1); else deckBand.zoom(deckBand.view().z + step);
    saveZoom(deckBand.view());
  }

  function renderModal() {
    if (!F.modal) return;
    put($('#flModalSub'), ...line(F.fleet.counts, false), F.fleet.homes.length > 1 ? ` · Firstmate and ${F.fleet.homes.length - 1} second mate${F.fleet.homes.length > 2 ? 's' : ''}` : '');
    const down = F.fleet.homes.filter((hm) => !hm.reachable);
    $('#flModalStale').replaceChildren(...down.map((hm) => D.h('div', { class: 'fl-stale' }, D.ico('alert', 'ico--sm'), hm.reason || `${hm.label} is not answering.`)));
    renderFilters($('#flModalFilters'), true);
    $('#flSceneModal').hidden = !harbour();
    $('#flDeckModal').hidden = !decky();
    $('#flListModal').hidden = F.style !== 'list';
    $('#flZoom').hidden = !harbour();
    $('#flKeyBtn').hidden = !(harbour() || decky());
    $('#flKeyBtn').setAttribute('aria-expanded', String(F.mkey));
    const key = $('#flModalKey');
    key.hidden = !(harbour() || decky()) || !F.mkey;
    if (!key.hidden) {
      renderKey(key);
      key.append(D.h('button', { type: 'button', class: 'fl-key__x', 'aria-label': 'Hide the key', onclick: () => { F.mkey = false; D.store.set('fleet-key', false); update(); } }, D.ico('x', 'ico--sm')));
    }
    if (F.style === 'list') renderList($('#flListModal'), true);
  }
  function announce() {
    const now = new Map(F.fleet.homes.flatMap((hm) => hm.workers.map((w) => [w.id, w.state])));
    if (F.prev) {
      const fresh = F.fleet.homes.flatMap((hm) => hm.workers.filter((w) => w.state === 'blocked' && F.prev.get(w.id) !== 'blocked').map((w) => `${w.title} in ${homeName(hm)} needs you.`));
      if (fresh.length) $('#flAnnounce').textContent = fresh.join(' ');
    }
    F.prev = now;
  }
  function update(fleet) {
    if (fleet !== undefined) { F.raw = fleet; F.fleet = liveFleet(fleet); }
    if (!F.fleet || !Array.isArray(F.fleet.homes)) return;
    renderStrip();
    renderPop();
    renderBand();
    renderModal();
    pushScenes();
    if (!harbour()) { band.stop(); modal.stop(); } else if (F.modal) modal.start(); else if (bandOpen()) band.start();
    if (!decky()) { deckBand.stop(); deckModal.stop(); } else if (F.modal) deckModal.start(); else if (bandOpen()) deckBand.start();
    renderDrawer();
    if (fleet !== undefined) announce();
  }

  function onKey(e) {
    const tgt = e.target;
    const typing = tgt.matches?.('input, textarea, select, [contenteditable]');
    if (e.key === 'Escape') {
      if (decky() && scene().closePopup()) { e.preventDefault(); e.stopPropagation(); return; }
      if (F.open) { e.preventDefault(); e.stopPropagation(); closeDrawer(); } else if (F.modal) { e.preventDefault(); e.stopPropagation(); setModal(false); } else if (F.pop) { e.preventDefault(); e.stopPropagation(); F.pop = false; renderPop(); $('#flStrip').focus(); }
      return;
    }
    if ((e.key === 'f' || e.key === 'F') && F.fleet && !typing && !e.metaKey && !e.ctrlKey && !e.altKey && !$('#help')?.open) { e.preventDefault(); setModal(!F.modal); }
  }

  function wire() {
    for (const b of document.querySelectorAll('[data-fl-style]')) b.onclick = () => { F.style = b.dataset.flStyle; D.store.set('fleet-style', F.style); update(); };
    $('#flFold').onclick = () => { D.setFold('sec:fleet', !bandOpen()); update(); };
    $('#flFilter').onclick = () => { F.filt = !F.filt; update(); };
    $('#flKey').onclick = () => { F.key = !F.key; update(); };
    $('#flExpand').onclick = () => setModal(true);
    for (const b of document.querySelectorAll('#flBandZoom [data-bz]')) b.onclick = () => zoomBy(Number(b.dataset.bz));
    $('#flClose').onclick = () => setModal(false);
    $('#flKeyBtn').onclick = () => { F.mkey = !F.mkey; D.store.set('fleet-key', F.mkey); update(); };
    for (const b of document.querySelectorAll('#flZoom [data-z]')) b.onclick = () => { const z = Number(b.dataset.z); if (z) modal.zoom(z); else modal.fit(); F.cam = modal.camera(); };
    const sm = $('#flSceneModal');
    let drag = null;
    sm.addEventListener('pointerdown', (e) => { if (e.target.closest('button')) return; drag = { x: e.clientX, y: e.clientY }; sm.setPointerCapture(e.pointerId); sm.classList.add('is-drag'); });
    sm.addEventListener('pointermove', (e) => { if (!drag) return; modal.pan(drag.x - e.clientX, drag.y - e.clientY); drag = { x: e.clientX, y: e.clientY }; });
    sm.addEventListener('pointerup', () => { drag = null; sm.classList.remove('is-drag'); F.cam = modal.camera(); });
    sm.addEventListener('wheel', (e) => { e.preventDefault(); if (e.ctrlKey) modal.zoom(e.deltaY < 0 ? 1 : -1); else modal.pan(e.shiftKey ? e.deltaY : e.deltaX, e.shiftKey ? 0 : e.deltaY); F.cam = modal.camera(); }, { passive: false });
    $('#flStrip').onclick = () => { F.pop = !F.pop; renderPop(); };
    document.addEventListener('click', (e) => { if (F.pop && !e.target.closest('#flPop') && !e.target.closest('#flStrip')) { F.pop = false; renderPop(); } });
    document.addEventListener('keydown', onKey, true);
    matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', () => update());
  }

  function init(deps) {
    D = deps;
    const saved = D.store.get('fleet-style', 'ship');
    F.style = STYLES.includes(saved) ? saved : 'ship';
    F.mkey = D.store.get('fleet-key', true) !== false;
    band = window.Harbour.create($('#flSceneBand canvas'), $('#flSceneBand .fl-scene__ov'), sceneOpts('band'));
    modal = window.Harbour.create($('#flSceneModal canvas'), $('#flSceneModal .fl-scene__ov'), sceneOpts('modal'));
    deckBand = window.Deck.create($('#flDeckBand'), deckOpts('band'));
    deckModal = window.Deck.create($('#flDeckModal'), deckOpts('modal'));
    new ResizeObserver(() => deckModal.refit()).observe($('#flModalKey'));
    wire();
  }

  const scene = () => (decky() ? (F.modal ? deckModal : deckBand) : F.modal ? modal : band);
  window.FmFleet = {
    init, update, open: (id) => openWorker(id), resetZoom,
    zoom: () => deckBand.view(),
    get state() { return { style: F.style, modal: F.modal, open: F.open, pop: F.pop, homes: [...F.homes], states: [...F.states], project: F.project, camera: F.modal ? modal.camera() : F.cam, bandOpen: D ? bandOpen() : null }; },
    stats: () => scene().stats(),
    geometry: () => (decky() ? scene().geometry() : null),
    resetStats: () => scene().resetStats(),
  };
})();
