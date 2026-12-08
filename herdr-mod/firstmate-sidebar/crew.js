// The Crew section: firstmate's secondmates with their own crew nested under them, then the main
// home's crew. Click a row to peek at its terminal; "Here" splits it into the current tab, "Hide"
// parks it. A crew terminal that goes blocked (a permission prompt) raises an alert.

import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { terminals, panes, run, hc, home, props, notify, exec, playSound, window as appWindow } from "herdr";
import * as fs from "fs/promises";
import { FM_ROOT, parseKv } from "./data.js";
import { age, plural, button, pill, dot, heading } from "./kit/ui.js";

const ATTACH = () => `${home()}/.config/herdr-app/mods/firstmate/attach.sh`;
const HANDLED_KEY = "crew.handled";
const BLOCKED_KEY = "crew.blocked";
const QUIET_MS = 2 * 60 * 60 * 1000;

function lastStatus(text) {
  let last = null;
  for (const line of text.split("\n")) {
    const kind = line.match(/^([a-z-]+)\s/)?.[1];
    if (!kind) continue;
    const at = line.match(/\[at=(\d+)\]/)?.[1];
    const body = line.replace(/^[^:]*?\]:\s*/, "").replace(/^(?:(?:corr=\S+|\[[^\]]*\])\s*)+/, "").trim();
    last = { kind, at: at ? Number(at) * 1000 : null, text: body };
  }
  return last;
}

const live = () => terminals().filter((t) => t.state === "live");
const hasPane = (address) => panes().some((p) => p.terminal === address);
const taskOf = (t) => t.labels?.["firstmate.task"];
const crewName = (t) => taskOf(t).replace(/^fm-/, "");
// fm-spawn labels a second mate's crew `firstmate.home=2ndmate-<mate>-<hash>`.
const mateOf = (t) => t.labels?.["firstmate.home"]?.match(/^2ndmate-(.+)-[0-9a-f]+$/)?.[1] ?? null;
const blocked = (t) => t.status === "blocked";
const mateTerminal = (m) => live().find((t) => (t.argv ?? []).some((a) => a.endsWith("/firstmate/attach.sh")) && t.argv[t.argv.length - 1] === m.window);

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
  constructor() {
    this.mates = [];
    this.loaded = false;
    this.starting = new Set();
    const handled = loadJson(HANDLED_KEY);
    this.handled = new Set(handled ?? []);
    // First run: adopt today's placement instead of parking terminals already on screen.
    this.seeded = handled != null;
    this.alerted = new Set(loadJson(BLOCKED_KEY) ?? []);
  }

  async load() {
    const dir = `${FM_ROOT()}/state`;
    const read = (n) => fs.readFile(`${dir}/${n}`, "utf8").catch(() => "");
    const mates = [];
    for (const n of (await fs.readdir(dir).catch(() => [])).filter((n) => n.endsWith(".meta")).sort()) {
      const meta = parseKv(await read(n));
      if (meta.kind !== "secondmate" || (meta.backend && meta.backend !== "tmux")) continue;
      const [session, window] = (meta.window ?? "").split(":");
      if (!session || !window) continue;
      const id = n.slice(0, -5);
      const busy = parseKv((await read(`${id}.busy-state`)).replace(/ /g, "\n"));
      mates.push({ id, session, window, state: busy.state ?? "unknown", busyTs: busy.ts ? Number(busy.ts) * 1000 : null, last: lastStatus(await read(`${id}.status`)) });
    }
    this.mates = mates;
    this.loaded = true;
  }

  crew() { return live().filter(taskOf); }
  mateCrew(m) { return this.crew().filter((t) => mateOf(t) === m.id); }
  // Crew of a mate that isn't running any more stays visible at the top level.
  topCrew() {
    const ids = new Set(this.mates.map((m) => m.id));
    return this.crew().filter((t) => !ids.has(mateOf(t)));
  }
  needsYou() { return this.crew().filter(blocked); }

  // "quiet" = busy for 2h+ with no status line and no busy-state change: worth a peek, not a verdict.
  health(m) {
    if (m.state !== "working" && m.state !== "busy") return { label: m.state === "idle" ? "idle" : "", quiet: false };
    const last = Math.max(m.busyTs ?? 0, m.last?.at ?? 0);
    if (last && Date.now() - last > QUIET_MS) return { label: `quiet ${age(last)}`, quiet: true };
    return { label: `working${m.busyTs ? ` ${age(m.busyTs)}` : ""}`, quiet: false };
  }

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
    const n = this.crew().length;
    return [plural(this.mates.length, "mate"), n ? `${n} crew` : null].filter(Boolean).join(" · ");
  }

  openMate(m, cx) {
    const t = mateTerminal(m);
    if (t) return run("terminal.peek", { terminal: t.address });
    if (this.starting.has(m.id)) return;
    this.starting.add(m.id);
    cx.spawn(async (cx) => {
      const r = await hc(["run", "--bg", "--no-parent", "--outlive-parent", "--no-notify", "--keep", "--cwd", FM_ROOT(), "--", "sh", ATTACH(), m.session, m.window]);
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

  rowCount() {
    return this.mates.length + this.crew().length;
  }

  list(t) {
    const mates = this.mates.flatMap((m) => {
      const h = this.health(m);
      const crew = this.mateCrew(m);
      const stuck = crew.filter(blocked).length;
      return [this.row({
        key: m.id,
        name: m.id,
        color: stuck ? t.blocked : m.state === "working" || m.state === "busy" ? t.working : t.idle,
        badge: stuck ? `${stuck} needs you` : null,
        when: h.label || age(m.last?.at),
        whenColor: h.quiet ? t.working : null,
        line: this.starting.has(m.id) ? "opening…" : m.last ? `${m.last.kind}: ${m.last.text}` : null,
        address: mateTerminal(m)?.address,
        onOpen: (cx) => this.openMate(m, cx),
      }, t), ...crew.map((c) => this.crewRow(c, t, 12))];
    });
    const top = this.topCrew().map((c) => this.crewRow(c, t, 0));
    const empty = (text) => div().px(10).pb(2).text_size(12).text_color(t.dim).child(text);
    return v_flex()
      .gap(1)
      .child(heading("mates", "SECONDMATES", this.mates.length, t))
      .children(mates.length ? mates : [empty("No secondmates running")])
      .child(heading("crew", "CREW", top.length, t))
      .children(top.length ? top : [empty("No crew running")]);
  }
}
