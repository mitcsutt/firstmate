// What needs the captain, and in what order. The dashboard server and the page
// both load this file, so the summary view and the page cannot disagree.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.FmOrder = api;
}(typeof globalThis === 'undefined' ? this : globalThis, () => {
  'use strict';

  // An ask needs the captain while it is open, or snoozed and past its time. A
  // sign-off is finished work held for a go-ahead: it has its own count and list.
  const isOpen = (r) => r.kind !== 'wait' && r.kind !== 'signoff' && (r.status === 'open' || (r.status === 'sleeping' && Boolean(r.awake)));

  const num = (r) => Number.parseInt(String(r.id).slice(1), 10) || 0;

  // Ids of the asks that need the captain now, oldest first.
  function nowOrder(asks) {
    return asks.filter(isOpen).sort((a, b) => num(a) - num(b)).map((r) => r.id);
  }

  const isSnoozed = (r) => r.status === 'sleeping' && !r.awake && r.kind !== 'wait' && r.kind !== 'signoff';
  const isHandedOver = (r) => r.kind !== 'wait' && r.status === 'answered' && !(r.answer && r.answer.action === 'later');

  // A sign-off waits while it is open, and is on hold once every answer was hold.
  const isSignoff = (r) => r.kind === 'signoff';
  const isSignoffOpen = (r) => isSignoff(r) && r.status === 'open';
  const isSignoffHeld = (r) => isSignoff(r) && r.status === 'sleeping';
  // Something a source saw after the work was finished: a failing check or new comments.
  const needsLook = (r) => (r.items || []).some((i) => i.live && (i.live.checks === 'fail' || i.live.comments > 0) && !i.answer);

  // Ids of the sign-offs waiting for the captain: anything needing a look first, then oldest first.
  function signoffOrder(asks) {
    return asks.filter(isSignoffOpen)
      .sort((a, b) => Number(needsLook(b)) - Number(needsLook(a)) || num(a) - num(b)).map((r) => r.id);
  }

  function counts(asks, waitingHolds) {
    return {
      needs_you: asks.filter(isOpen).length,
      waiting: asks.filter((r) => r.kind === 'wait' && r.status !== 'closed').length + (waitingHolds || []).length,
      snoozed: asks.filter(isSnoozed).length,
      handed_over: asks.filter(isHandedOver).length,
      signoff: asks.filter(isSignoffOpen).length,
    };
  }

  return { isOpen, nowOrder, counts, signoffOrder, isSignoffOpen, isSignoffHeld, needsLook };
}));
