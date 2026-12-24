// What needs the captain, and in what order. The dashboard server and the page
// both load this file, so the summary view and the page cannot disagree.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.FmOrder = api;
}(typeof globalThis === 'undefined' ? this : globalThis, () => {
  'use strict';

  // THE KIND MAP: every ask kind shows in exactly one section of the page.
  //   question, command, action -> answer   ("Needs your answer": quick calls work is blocked on)
  //   review            -> review   ("Your queue", To review: a review someone asked of the captain)
  //   signoff           -> signoff  ("Your queue", To sign off: finished firstmate work)
  //   wait              -> waiting  ("Waiting on others": nothing for the captain to do)
  // bin/fm-ask.mjs takes its kinds from here, so the record contract and the page
  // cannot disagree. A record with no kind, or one this page does not know, shows
  // under answer so it is never lost.
  const KIND_SECTION = Object.freeze({ question: 'answer', command: 'answer', action: 'answer', review: 'review', signoff: 'signoff', wait: 'waiting' });
  const SECTIONS = Object.freeze({
    answer: 'Needs your answer',
    review: 'Your queue: To review',
    signoff: 'Your queue: To sign off',
    waiting: 'Waiting on others',
  });
  // Words that open a UI instruction, never a shell command.
  const UI_VERBS = new Set(['click', 'press', 'tap', 'select', 'retry', 'rerun', 're-run', 'navigate', 'visit', 'scroll', 'toggle', 'tick', 'choose', 'approve', 'hit', 'sign', 'log', 'login', 'find', 'enable', 'disable', 'check', 'tell', 'ask', 'please']);
  const UI_PHRASE_RE = /\b(click|button|in the (ui|browser|console|dashboard|app|web ?app|settings)|retry\b.*\bjob|the failed\b.*\bjob|go to|log ?in to|sign in)\b/i;
  const SHELL_SIGNAL_RE = /(^|\s)--?[A-Za-z]|[|&;<>$`"'\\/=~]/;

  // True when text could plausibly be a shell command. A heuristic over the text
  // only; nothing is executed. Refuses prose, UI instructions and sentences.
  function looksRunnable(text) {
    const lines = String(text ?? '').replace(/\r/g, '').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    if (!lines.length) return false;
    const first = lines[0];
    const words = first.split(/\s+/);
    let i = 0;
    while (i < words.length - 1 && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]) || words[i] === 'time' || words[i] === '!')) i += 1;
    const exe = words[i];
    const rest = words.slice(i + 1);
    if (!/^[A-Za-z0-9_.\/~$({[-][^\s]*$/.test(exe)) return false;
    const lower = exe.toLowerCase();
    if (UI_VERBS.has(lower)) return false;
    if ((lower === 'go' || lower === 'open') && rest.length && /^(to|the|on|in|a|an)$/i.test(rest[0])) return false;
    if (/^[A-Z][a-z]+$/.test(exe) && rest.length && /^[a-z]+$/.test(rest[0])) return false;
    if (/:$/.test(exe)) return false;
    const shellish = lines.some((l) => SHELL_SIGNAL_RE.test(l));
    if (!shellish) {
      if (UI_PHRASE_RE.test(first)) return false;
      const stop = rest.filter((w) => /^(the|a|an|to|then|and|of|on|in|it|this|that|your|you|for|job|build)$/i.test(w)).length;
      if (rest.length >= 3 && (stop >= 2 || /[.:]$/.test(first))) return false;
    }
    return true;
  }

  // A command record filed before the check, whose text is prose, shows as a do-this card.
  const isDoThis = (r) => Boolean(r) && (r.kind === 'action' || (r.kind === 'command' && Boolean(r.command) && !looksRunnable(r.command)));

  const sectionOf = (r) => KIND_SECTION[r && r.kind] || 'answer';
  // A review and a sign-off share the item-and-action machinery: answered per item with a verb.
  const isQueued = (r) => sectionOf(r) === 'review' || sectionOf(r) === 'signoff';

  // An ask needs an answer while it is open, or snoozed and past its time.
  const isOpen = (r) => sectionOf(r) === 'answer' && (r.status === 'open' || (r.status === 'sleeping' && Boolean(r.awake)));

  const num = (r) => Number.parseInt(String(r.id).slice(1), 10) || 0;
  const at = (r, f) => Date.parse(r[f] || r.created_at) || 0;

  // Ids of the asks that need an answer now, oldest first.
  function nowOrder(asks) {
    return asks.filter(isOpen).sort((a, b) => num(a) - num(b)).map((r) => r.id);
  }

  const isSnoozed = (r) => r.status === 'sleeping' && !r.awake && sectionOf(r) === 'answer';
  const isHandedOver = (r) => sectionOf(r) === 'answer' && r.status === 'answered' && !(r.answer && r.answer.action === 'later');

  // A queue item waits while it is open, and is on hold once every answer was hold.
  const isSignoff = (r) => sectionOf(r) === 'signoff';
  const isSignoffOpen = (r) => isSignoff(r) && r.status === 'open';
  const isSignoffHeld = (r) => isSignoff(r) && r.status === 'sleeping';
  const isReviewOpen = (r) => sectionOf(r) === 'review' && r.status === 'open';
  const isReviewHeld = (r) => sectionOf(r) === 'review' && r.status === 'sleeping';
  // Something a source saw after the work was finished: a failing check or new comments.
  const needsLook = (r) => (r.items || []).some((i) => i.live && (i.live.checks === 'fail' || i.live.comments > 0) && !i.answer);

  // Ids of the sign-offs waiting for the captain: urgent, then anything needing a look, then oldest first.
  function signoffOrder(asks) {
    return asks.filter(isSignoffOpen)
      .sort((a, b) => Number(Boolean(b.urgent)) - Number(Boolean(a.urgent)) || Number(needsLook(b)) - Number(needsLook(a)) || num(a) - num(b)).map((r) => r.id);
  }

  // Ids of the reviews waiting for the captain: urgent first, then the longest-asked first.
  function reviewOrder(asks) {
    return asks.filter(isReviewOpen)
      .sort((a, b) => Number(Boolean(b.urgent)) - Number(Boolean(a.urgent)) || at(a, 'requested_at') - at(b, 'requested_at') || num(a) - num(b)).map((r) => r.id);
  }

  const DAY_MS = 86400000;
  // A running worker with no sign of life for this long reads as silent.
  const SILENT_MS = 30 * 60000;

  // Why a worker needs a look, or null: blocked (an open question names it, so the captain),
  // stuck (its home is untangling it), unknown (its state cannot be read), or silent (running,
  // with no sign of life for SILENT_MS). The last sign of life is active_at, else last_event_at.
  // A worker whose session has closed (ended) or that sits idle at its prompt is never a look:
  // nothing is running there to be stuck or silent. Only blocked waits on the captain; the rest
  // are its home's to check.
  function workerLook(w, nowMs = Date.now()) {
    if (w.state === 'blocked') return 'blocked';
    if (w.ended) return null;
    if (w.tangled) return 'stuck';
    if (w.unknown) return 'unknown';
    const seen = Date.parse(w.active_at || w.last_event_at || '');
    if (w.state === 'working' && !w.idle && Number.isFinite(seen) && nowMs - seen >= SILENT_MS) return 'silent';
    return null;
  }

  // A worker whose session is still open. Every fleet view draws and counts only these.
  const isLive = (w) => !w.ended;
  // A dismissed PR leaves every count; one handed to Firstmate leaves "needs you" until Firstmate picks it up.
  const prShown = (p) => !p.dismissed;
  const prNeeds = (p) => Boolean(p.need) && !p.dismissed && !(p.with_firstmate && !p.with_firstmate.acknowledged);
  // The one meaning of "running" on every surface: working, its session open, not idle at its
  // prompt, and nothing for anyone to look at.
  const isRunning = (w, nowMs = Date.now()) => w.state === 'working' && isLive(w) && !w.idle && !workerLook(w, nowMs);
  // What a crew row, a ship pop-up or a fleet tooltip calls a worker: its look, else ended or idle,
  // else its plain state.
  const CREW_WORD = Object.freeze({
    blocked: 'Needs you', stuck: 'Snagged', unknown: 'Unclear', silent: 'Quiet', ended: 'Ended', idle: 'Idle',
    working: 'Running', waiting: 'Waiting', done: 'Ready', failed: 'Stopped',
  });
  function crewState(w, nowMs = Date.now()) {
    const look = workerLook(w, nowMs);
    if (look) return look;
    if (w.ended) return 'ended';
    if (w.idle && w.state === 'working') return 'idle';
    return w.state;
  }

  // The header counters. `prs` is the server's prs block and `fleet` its fleet block; either may be
  // absent. PR counters are null while the GitHub read is off or has never answered, so a reader
  // hides them rather than showing a zero it does not know; once a read has answered, a later
  // failed one keeps the last known counts rather than hiding and bringing them back.
  function counts(asks, waitingHolds, { prs = null, fleet = null, now = Date.now() } = {}) {
    const signoffs = asks.filter(isSignoffOpen);
    const born = signoffs.map((r) => Date.parse(r.created_at)).filter(Number.isFinite);
    const workers = fleet && Array.isArray(fleet.homes) ? fleet.homes.flatMap((hm) => hm.workers || []) : [];
    const looks = workers.map((w) => workerLook(w, now));
    const known = Boolean(prs && (prs.status === 'ok' || (prs.status === 'error' && prs.read_at)));
    const mine = known ? (prs.mine || []).filter(prShown) : [];
    return {
      needs_you: asks.filter(isOpen).length,
      waiting: asks.filter((r) => sectionOf(r) === 'waiting' && r.status !== 'closed').length + (waitingHolds || []).length,
      snoozed: asks.filter(isSnoozed).length,
      handed_over: asks.filter(isHandedOver).length,
      review: asks.filter(isReviewOpen).length,
      signoff: signoffs.length,
      signoff_old: born.filter((t) => now - t >= DAY_MS).length,
      signoff_oldest: born.length ? new Date(Math.min(...born)).toISOString() : null,
      prs_open: known ? mine.length : null,
      prs_need: known ? mine.filter(prNeeds).length : null,
      prs_need_bad: known ? mine.filter((p) => prNeeds(p) && p.need.level === 'bad').length : null,
      prs_asked: known ? (prs.asked || []).filter(prShown).length : null,
      prs_merged_today: prs && Array.isArray(prs.merged_today) ? prs.merged_today.length : null,
      running: workers.filter((w) => isRunning(w, now)).length,
      stuck: looks.filter((l) => l === 'stuck' || l === 'unknown' || l === 'silent').length,
      workers_blocked: looks.filter((l) => l === 'blocked').length,
    };
  }

  return { KIND_SECTION, SECTIONS, looksRunnable, isDoThis, sectionOf, isQueued, isOpen, nowOrder, counts, signoffOrder, reviewOrder, isSignoffOpen, isSignoffHeld, isReviewOpen, isReviewHeld, needsLook, workerLook, SILENT_MS, isLive, isRunning, CREW_WORD, crewState, prShown, prNeeds };
}));
