// What needs the captain, and in what order. The dashboard server and the page
// both load this file, so the summary view and the page cannot disagree.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.FmOrder = api;
}(typeof globalThis === 'undefined' ? this : globalThis, () => {
  'use strict';

  // THE KIND MAP: every ask kind shows in exactly one section of the page.
  //   question, command -> answer   ("Needs your answer": quick calls work is blocked on)
  //   review            -> review   ("Your queue", To review: a review someone asked of the captain)
  //   signoff           -> signoff  ("Your queue", To sign off: finished firstmate work)
  //   wait              -> waiting  ("Waiting on others": nothing for the captain to do)
  // bin/fm-ask.mjs takes its kinds from here, so the record contract and the page
  // cannot disagree. A record with no kind, or one this page does not know, shows
  // under answer so it is never lost.
  const KIND_SECTION = Object.freeze({ question: 'answer', command: 'answer', review: 'review', signoff: 'signoff', wait: 'waiting' });
  const SECTIONS = Object.freeze({
    answer: 'Needs your answer',
    review: 'Your queue: To review',
    signoff: 'Your queue: To sign off',
    waiting: 'Waiting on others',
  });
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

  function counts(asks, waitingHolds) {
    return {
      needs_you: asks.filter(isOpen).length,
      waiting: asks.filter((r) => sectionOf(r) === 'waiting' && r.status !== 'closed').length + (waitingHolds || []).length,
      snoozed: asks.filter(isSnoozed).length,
      handed_over: asks.filter(isHandedOver).length,
      review: asks.filter(isReviewOpen).length,
      signoff: asks.filter(isSignoffOpen).length,
    };
  }

  return { KIND_SECTION, SECTIONS, sectionOf, isQueued, isOpen, nowOrder, counts, signoffOrder, reviewOrder, isSignoffOpen, isSignoffHeld, isReviewOpen, isReviewHeld, needsLook };
}));
