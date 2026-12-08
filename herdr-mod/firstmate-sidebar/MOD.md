# firstmate

Firstmate in Herdr, as one accordion at the bottom of the desk sidebar (block `firstmate`, props
`{auto: true, root: "<firstmate checkout>"}`). `cmd-u` toggles it. A smaller twin of the firstmate
dashboard: it reads the dashboard's event stream and answers through the dashboard's own route, so
the ask logic lives in one place. Files: `main.js` (shell, watching, sizing), `asks.js` (Needs you),
`crew.js`, `data.js` (re-exports), `kit/` (`fmdash.js` stream client and answer POST, `firstmate.js`
paths, `ui.js` view helpers), `attach.sh` (opens a secondmate's tmux window in a pane).

- **Needs you**: the dashboard's open asks, in the dashboard's order, at the top of the open block.
  Click a row for the inline card: options, context, a note box, **Send**, **Snooze** and
  **Not doing this** (two presses). A command ask shows the command with **Copy**. **Dashboard ↗**
  opens the page. Dashboard down or no `state/dashboard/server.json`: "Dashboard not running".
  A toast once for each ask that appears while Herdr is in front.
- **Data flow**: `state/dashboard/server.json` (port) -> `net.connect("127.0.0.1", port)` -> one
  `GET /api/events?view=summary` over HTTP/1.0 -> a `state` event per change. Answers:
  `POST /api/answer` with `X-Firstmate-Client: herdr` and no Origin. The switch is `SUMMARY_VIEW`
  in `kit/fmdash.js` (false: full stream and Origin header). Needs a dashboard that has the summary
  view and the Herdr client header.
- **Secondmates**, each with its own crew nested under it, then **Crew**: the main home's crew.
  Rows: click peeks, Here/Hide keeps or parks the terminal. A crew terminal whose status goes
  `blocked` gets a red "needs you" badge, a count on its mate and "N need you" in the header.
- Reads outside its folder: firstmate's `state/` (`.meta`, `.busy-state`, `.status`, and
  `dashboard/server.json`), at the `root` prop (default `~/firstmate`).
- Network: one loopback socket to the dashboard while the window is visible; closed when hidden;
  reconnect backoff 2 s, 10 s, 1 min, then 5 min.
- Processes and timers: none idle. One `osascript` per crew block while Herdr is in the background,
  one `hc run` per mate first opened, one `open` per Dashboard click. A 60 s re-render timer, no
  process.
- Auth: none. The dashboard accepts answers only from its own origin or the `herdr` client header.
- Storage: localStorage per copy: `firstmate.open`, `crew.handled`, `crew.blocked`, `asks.alerted`.
- Wiring: `wiring.json` (a block at the end of `sidebar-lists` in layout `desk`), `keys.json`
  (`cmd-u`). Install, update and uninstall: `bin/fm-herdr-sidebar.sh` in the firstmate repo.
