# firstmate

Firstmate in Herdr, as one accordion at the bottom of the desk sidebar (block `firstmate`, props
`{auto: true, root: "<firstmate checkout>"}`). `cmd-u` toggles it. A smaller twin of the firstmate
dashboard: it reads the dashboard's event stream and answers through the dashboard's own route, so
the ask logic lives in one place. Files: `main.js` (shell, sizing, folds), `asks.js` (Needs you),
`signoff.js` (Ready for your sign-off), `crew.js` (the fleet), `data.js` (re-exports), `kit/` (`fmdash.js` stream client and answer POST, `firstmate.js`
paths, `ui.js` view helpers), `attach.sh` (opens a secondmate's tmux window in a pane).

- **Needs you**: the dashboard's open asks, in the dashboard's order, at the top of the open block.
  Click a row for the inline card: options, context, a note box, **Send**, **Snooze** and
  **Not doing this** (two presses). A command ask shows the command with **Copy**. **Dashboard ↗**
  opens the page. Dashboard down or no `state/dashboard/server.json`: "Dashboard not running".
  A toast once for each ask that appears while Herdr is in front.
- **Ready for your sign-off**: finished work the dashboard holds for your go-ahead, in the
  dashboard's order, under Needs you and hidden when there is none. Click a row for the inline card:
  its items, each with the dashboard's go button (a stack's "Make all N live" and "Make the other N
  live" wording comes from the dashboard), the four option buttons, and a note box. A PR item shows
  its live checks and comments as the dashboard overlays them. Nothing a button says happens until
  Firstmate does it. A count of held sign-offs shows as "N on hold". The header adds "N to sign off".
  Both this section and Needs you fold; the fold is kept in `firstmate.fold.asks` and
  `firstmate.fold.signoff`. An older dashboard without sign-offs shows no section and nothing else changes.
- **Data flow**: `state/dashboard/server.json` (port) -> `net.connect("127.0.0.1", port)` -> one
  `GET /api/events?view=summary` over HTTP/1.0 -> a `state` event per change, whose `fleet` block
  (`bin/fm-dashboard.mjs` header) feeds the fleet list and the asks feed the sections above. Answers:
  `POST /api/answer` with `X-Firstmate-Client: herdr` and no Origin. The switch is `SUMMARY_VIEW`
  in `kit/fmdash.js` (false: full stream and Origin header). Needs a dashboard that has the summary
  view and the Herdr client header.
- **Secondmates**, each with its own workers nested under it, then **Fleet**: the main home's
  workers, both from the stream's `fleet`. **Fleet** is left out when it is empty and there are
  secondmates. A mate the dashboard cannot reach shows "not answering"
  and why; clicking a mate opens its window from its published open handle. A worker row shows its
  state and age; when Herdr has its terminal (label `firstmate.task`) a click peeks and Here/Hide keeps
  or parks it, and a crew terminal live in Herdr that the fleet does not list still shows. A crew
  terminal whose status goes `blocked` (a permission prompt) gets a red "needs you" badge, a count
  on its mate and "N need you" in the header. Without a fleet (an older dashboard, or none running)
  only Herdr's live crew terminals are listed, under **Crew**.
- Reads outside its folder: firstmate's `state/dashboard/server.json`, at the `root` prop
  (default `~/firstmate`). Nothing else; no folder is watched.
- Network: one loopback socket to the dashboard while the window is visible; closed when hidden;
  reconnect backoff 2 s, 10 s, 1 min, then 5 min.
- Processes and timers: none idle. One `osascript` per crew block while Herdr is in the background,
  one `hc run` per mate first opened, one `open` per Dashboard click. A 60 s re-render timer, no
  process.
- Auth: none. The dashboard accepts answers only from its own origin or the `herdr` client header.
- Storage: localStorage per copy: `firstmate.open`, `firstmate.fold.asks`, `firstmate.fold.signoff`, `crew.handled`, `crew.blocked`, `asks.alerted`.
- Wiring: `wiring.json` (a block at the end of `sidebar-lists` in layout `desk`), `keys.json`
  (`cmd-u`). Install, update and uninstall: `bin/fm-herdr-sidebar.sh` in the firstmate repo.
