// What needs the captain, and in what order. The dashboard server and the page
// both load this file, so the summary view and the page cannot disagree.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.FmOrder = api;
}(typeof globalThis === 'undefined' ? this : globalThis, () => {
  'use strict';

  // An ask needs the captain while it is open, or snoozed and past its time.
  const isOpen = (r) => r.kind !== 'wait' && (r.status === 'open' || (r.status === 'sleeping' && Boolean(r.awake)));

  const num = (r) => Number.parseInt(String(r.id).slice(1), 10) || 0;

  // Ids of the asks that need the captain now, oldest first.
  function nowOrder(asks) {
    return asks.filter(isOpen).sort((a, b) => num(a) - num(b)).map((r) => r.id);
  }

  const isSnoozed = (r) => r.status === 'sleeping' && !r.awake && r.kind !== 'wait';
  const isHandedOver = (r) => r.kind !== 'wait' && r.status === 'answered' && !(r.answer && r.answer.action === 'later');

  function counts(asks, waitingHolds) {
    return {
      needs_you: asks.filter(isOpen).length,
      waiting: asks.filter((r) => r.kind === 'wait' && r.status !== 'closed').length + (waitingHolds || []).length,
      snoozed: asks.filter(isSnoozed).length,
      handed_over: asks.filter(isHandedOver).length,
    };
  }

  return { isOpen, nowOrder, counts };
}));
