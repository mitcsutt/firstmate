// The FLEET section: the dashboard stream's `fleet` (every second mate with its workers nested under
// it, then this home's own workers), so Herdr shows the same fleet as the dashboard. Click a row to
// peek at its terminal; "Here" splits it into the current tab, "Hide" parks it. A crew terminal that
// goes blocked (a permission prompt) raises an alert. Without a fleet (an older dashboard, or none
// running) the live crew terminals are listed on their own.

import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { terminals, panes, run, hc, home, props, notify, exec, playSound, window as appWindow } from "herdr";
import { FM_ROOT } from "./data.js";
import { fleetRows } from "./kit/fmdash.js";
import { age, plural, button, pill, dot, heading } from "./kit/ui.js";

const ATTACH = () => `${home()}/.config/herdr-app/mods/firstmate/attach.sh`;
const HANDLED_KEY = "crew.handled";
const BLOCKED_KEY = "crew.blocked";

const live = () => terminals().filter((t) => t.state === "live");
const hasPane = (address) => panes().some((p) => p.terminal === address);
const taskOf = (t) => t.labels?.["firstmate.task"];
const crewName = (t) => taskOf(t).replace(/^fm-/, "");
// fm-spawn labels a second mate's crew `firstmate.home=2ndmate-<mate>-<hash>`.
const mateOf = (t) => t.labels?.["firstmate.home"]?.match(/^2ndmate-(.+)-[0-9a-f]+$/)?.[1] ?? null;
const blocked = (t) => t.status === "blocked";
const mateTerminal = (m) => m.open && live().find((t) => (t.argv ?? []).some((a) => a.endsWith("/firstmate/attach.sh")) && t.argv[t.argv.length - 1] === m.open.window);
const terminalOf = (id) => live().find((t) => taskOf(t) === id);

const loadJson = (key) => {
  try {
    const v = localStorage.getItem(key);
    return v == null ? null : JSON.parse(v);
  } catch {
    return null;
  }
};
const saveJson = (key, v) => {
  try {
    localStorage.setItem(key, JSON.stringify(v));
  } catch {}
};

export class Crew {
  constructor(stream) {
    this.stream = stream;
    this.starting = new Set();
    const handled = loadJson(HANDLED_KEY);
    this.handled = new Set(handled ?? []);
    // First run: adopt today's placement instead of parking terminals already on screen.
    this.seeded = handled != null;
    this.alerted = new Set(loadJson(BLOCKED_KEY) ?? []);
  }

  get fleet() {
    return fleetRows(this.stream.snap);
  }
  get mates() {
    return this.fleet?.mates ?? [];
  }
  get loaded() {
    return this.stream.status === "live";
  }

  crew() { return live().filter(taskOf); }
  mateCrew(m) { return this.crew().filter((t) => mateOf(t) === m.id); }
  // Crew of a mate the fleet no longer lists stays visible at the top level.
  topCrew() {
    const ids = new Set(this.mates.map((m) => m.id));
    return this.crew().filter((t) => !ids.has(mateOf(t)));
  }
  needsYou() { return this.crew().filter(blocked); }

  remember(address) {
    this.handled.add(address);
    saveJson(HANDLED_KEY, [...this.handled].slice(-200));
  }

  // Each top-level crew terminal and mate is hidden once, the first time it is seen with a pane,
  // so "Here" afterwards sticks. Only the layout block passes `auto`: `herdr-app check` renders
  // the mod against the live window and must not park anything.
  autoHide() {
    if (!props()?.auto || !this.loaded) return;
    const crew = [...this.topCrew().filter((t) => !mateOf(t)), ...this.mates.map(mateTerminal).filter(Boolean)];
    if (!this.seeded) {
      this.seeded = true;
      crew.forEach((t) => this.remember(t.address));
      if (!crew.length) this.remember("seeded");
      return;
    }
    for (const t of crew) {
      if (this.handled.has(t.address)) continue;
      this.remember(t.address);
      if (hasPane(t.address)) run("terminal.park", { terminal: t.address });
    }
  }

  // One alert each time a crew terminal goes blocked. Herdr already toasts and chimes for
  // terminals that have a pane, so the in-app toast and sound are only for parked ones; a macOS
  // notification covers every one while Herdr is in the background.
  alert() {
    if (!props()?.auto || !this.loaded) return;
    const now = this.needsYou();
    const ids = new Set(now.map((t) => t.address));
    const fresh = now.filter((t) => !this.alerted.has(t.address));
    const changed = fresh.length || [...this.alerted].some((a) => !ids.has(a));
    this.alerted = ids;
    if (changed) saveJson(BLOCKED_KEY, [...ids]);
    for (const t of fresh) {
      const mate = mateOf(t);
      const title = `${crewName(t)} needs you`;
      const body = `${t.report?.msg ?? "waiting on you"}${mate ? ` · ${mate}` : ""}`;
      if (!hasPane(t.address)) {
        notify({ title, body, level: "error", action: { name: "terminal.peek", args: { terminal: t.address } } });
        playSound("blocked");
      }
      if (!appWindow().active) {
        exec("osascript", ["-e", "on run argv", "-e", "display notification (item 2 of argv) with title (item 1 of argv)", "-e", "end run", title, body]).catch(() => {});
      }
    }
  }

  summary() {
    const c = this.fleet?.counts;
    if (!c) return [plural(this.mates.length, "mate"), this.crew().length ? `${this.crew().length} crew` : null].filter(Boolean).join(" · ");
    return [plural(this.mates.length, "mate"), c.working ? `${c.working} running` : null, c.workers ? null : "all quiet"].filter(Boolean).join(" · ");
  }

  openMate(m, cx) {
    const t = mateTerminal(m);
    if (t) return run("terminal.peek", { terminal: t.address });
    if (!m.open) return;
    if (this.starting.has(m.id)) return;
    this.starting.add(m.id);
    cx.spawn(async (cx) => {
      const r = await hc(["run", "--bg", "--no-parent", "--outlive-parent", "--no-notify", "--keep", "--cwd", FM_ROOT(), "--", "sh", ATTACH(), m.open.session, m.open.window]);
      this.starting.delete(m.id);
      let address = null;
      try {
        address = JSON.parse(r.stdout.trim().split("\n").pop()).address;
      } catch {}
      if (r.code !== 0 || !address) {
        notify({ title: `Couldn't open ${m.id}`, body: (r.stderr || `hc exited ${r.code}`).trim(), level: "error" });
        return;
      }
      this.remember(address);
      run("terminal.peek", { terminal: address });
      cx.notify();
    });
  }

  row({ key, name, color, badge, when, whenColor, line, lineColor, address, onOpen, indent }, t) {
    const shown = address && hasPane(address);
    return v_flex()
      .id(`crew-${key}`)
      .w_full()
      .pl(10 + (indent ?? 0))
      .pr(10)
      .py(5)
      .gap(2)
      .rounded(6)
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => onOpen(cx))
      .child(
        h_flex().gap(7).items_center()
          .when(!!indent, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child("└")))
          .child(dot(color))
          .child(div().flex_1().truncate().text_color(t.foreground).child(name))
          .when(!!badge, (el) => el.child(pill(badge, t.blocked, t.background)))
          .child(div().flex_none().text_color(whenColor ?? t.dim).text_size(11).child(when ?? ""))
          .when(!!address, (el) => el.child(shown
            ? button(`hide-${key}`, "Hide", t, "quiet", () => run("terminal.park", { terminal: address }))
            : button(`here-${key}`, "Here", t, "quiet", () => run("terminal.keep", { terminal: address, place: "right" })))),
      )
      .when(!!line, (el) => el.child(div().pl(14 + (indent ? 12 : 0)).text_size(11).text_color(lineColor ?? t.muted).truncate().child(line)));
  }

  // A crew terminal with no fleet row (no dashboard, or a worker not yet published).
  crewRow(c, t, indent) {
    const stuck = blocked(c);
    const color = stuck ? t.blocked : c.status === "working" ? t.working : c.status === "done" ? t.done : t.idle;
    return this.row({
      key: c.address,
      name: crewName(c),
      color,
      badge: stuck ? "needs you" : null,
      when: stuck ? null : c.status ?? "",
      line: stuck ? c.report?.msg ?? "waiting on you" : c.title || null,
      lineColor: stuck ? t.blocked : null,
      address: c.address,
      onOpen: () => run("terminal.peek", { terminal: c.address }),
      indent,
    }, t);
  }

  // A fleet worker; its live terminal, when Herdr has one, gives peek, Here/Hide and the prompt badge.
  workerRow(w, t, indent) {
    const term = terminalOf(w.id);
    const prompt = term && blocked(term);
    const stuck = prompt || w.state === "blocked";
    const color = stuck ? t.blocked : w.state === "working" ? t.working : w.state === "done" ? t.done : t.idle;
    return this.row({
      key: term?.address ?? `w-${w.id}`,
      name: w.title,
      color,
      badge: stuck ? "needs you" : null,
      when: stuck ? null : `${w.word}${w.since ? ` ${age(w.since)}` : ""}`,
      line: prompt ? term.report?.msg ?? "waiting on you" : w.detail || null,
      lineColor: stuck ? t.blocked : null,
      address: term?.address,
      onOpen: () => term && run("terminal.peek", { terminal: term.address }),
      indent,
    }, t);
  }

  // Live crew terminals the fleet does not list, so nothing running is hidden.
  unlisted(ids) {
    return this.topCrew().filter((c) => !ids.has(taskOf(c)));
  }

  // Rows of the main home's own block. An empty one is left out beside second mates, where "No
  // workers running" would read as if none of theirs were running either.
  ownRows(f) {
    const ids = new Set([...f.crew, ...f.mates.flatMap((m) => m.workers)].map((w) => w.id));
    const unlisted = this.unlisted(ids);
    const count = f.crew.length + unlisted.length;
    return { unlisted, count, hidden: f.mates.length > 0 && !count };
  }

  height() {
    const f = this.fleet;
    const own = f && this.ownRows(f);
    const rows = f ? f.mates.length + f.mates.reduce((n, m) => n + m.workers.length, 0) + own.count : this.crew().length;
    const empties = (this.mates.length ? 0 : 1) + (own?.hidden || this.topCrew().length ? 0 : 1);
    return rows * 44 + (own?.hidden ? 1 : 2) * 30 + empties * 22;
  }

  list(t) {
    const f = this.fleet;
    const empty = (text) => div().px(10).pb(2).text_size(12).text_color(t.dim).child(text);
    if (!f) {
      const top = this.crew().map((c) => this.crewRow(c, t, 0));
      return v_flex()
        .gap(1)
        .child(heading("crew", "CREW", top.length, t))
        .children(top.length ? top : [empty("No crew running")]);
    }
    const mates = f.mates.flatMap((m) => {
      const prompt = this.mateCrew(m).filter(blocked).length;
      const need = Math.max(m.need, prompt);
      return [this.row({
        key: m.id,
        name: m.label,
        color: need ? t.blocked : !m.reachable ? t.working : m.running ? t.working : t.idle,
        badge: need ? `${need} needs you` : null,
        when: m.reachable ? (m.running ? `${m.running} running` : m.workers.length ? "" : "idle") : `not answering${m.observedAt ? ` ${age(m.observedAt)}` : ""}`,
        whenColor: m.reachable ? null : t.working,
        line: this.starting.has(m.id) ? "opening…" : m.reachable ? null : m.reason,
        address: mateTerminal(m)?.address,
        onOpen: (cx) => this.openMate(m, cx),
      }, t), ...m.workers.map((w) => this.workerRow(w, t, 12))];
    });
    const own = this.ownRows(f);
    const top = [...f.crew.map((w) => this.workerRow(w, t, 0)), ...own.unlisted.map((c) => this.crewRow(c, t, 0))];
    return v_flex()
      .gap(1)
      .child(heading("mates", "SECONDMATES", f.mates.length, t))
      .children(mates.length ? mates : [empty("No secondmates")])
      .when(!own.hidden, (el) => el
        .child(heading("crew", "FLEET", top.length, t))
        .children(top.length ? top : [empty("No workers running")]));
  }
}
