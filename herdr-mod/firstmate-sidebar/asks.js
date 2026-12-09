// The Needs-you section: the firstmate dashboard's open asks, read from its /api/events stream and
// answered through POST /api/answer. Draws what the dashboard decides; no ask logic lives here.

import { div } from "gpui-kit";
import { v_flex, h_flex, TextareaState, Textarea } from "gpui-base";
import { exec, notify, readTextFile, window as appWindow } from "herdr";
import { FM_ROOT } from "./kit/firstmate.js";
import { DashStream, readServer, derive, sendAnswer } from "./kit/fmdash.js";
import { age, pill, heading } from "./kit/ui.js";

const ALERTED_KEY = "asks.alerted";
const ROW_PX = 34;
const CARD_PX = 430;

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

const stripMd = (s) => String(s ?? "").replace(/\*\*/g, "").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").trim();
const clip = (s, n) => (s.length > n ? `${s.slice(0, n).trimEnd()}…` : s);
const field = (t, child) => div().rounded(6).border_1().border_color(t.input).bg(t.background).p(6).child(child);

export function button(id, label, t, kind, action, disabled = false) {
  const primary = kind === "primary";
  const warn = kind === "warn";
  return div()
    .id(id)
    .flex_none()
    .h(24)
    .px(9)
    .flex()
    .items_center()
    .rounded(6)
    .text_size(11.5)
    .border_1()
    .border_color(primary ? t.solid : warn ? t.blocked : t.input)
    .bg(primary ? t.solid : t.popover)
    .text_color(primary ? t.solid_foreground : warn ? t.blocked : kind === "quiet" ? t.muted : t.foreground)
    .opacity(disabled ? 0.45 : 1)
    .when(!disabled, (el) => el.hover((s) => s.opacity(0.85)).on_click((_e, cx) => {
      cx.stop_propagation();
      action(cx);
      cx.notify();
    }))
    .child(label);
}

const snoozePicks = () => {
  const at = (days) => {
    const d = new Date();
    d.setDate(d.getDate() + days);
    d.setHours(9, 0, 0, 0);
    return d.toISOString();
  };
  return [
    ["1 hour", () => new Date(Date.now() + 3600000).toISOString()],
    ["Tomorrow 9am", () => at(1)],
    ["Next week", () => at(7)],
  ];
};

export class Asks {
  constructor({ connect, fetch: doFetch }) {
    this.root = FM_ROOT();
    this.fetch = doFetch;
    this.stream = new DashStream({
      connect,
      readServer: () => readServer(readTextFile, this.root),
      onChange: () => {},
    });
    this.drafts = new Map();
    this.openId = null;
    const stored = loadJson(ALERTED_KEY);
    this.alerted = new Set(stored ?? []);
    this.seeded = stored != null;
  }

  // Starts or stops the socket to match the window. Called at init and from the block's one 60 s timer.
  ensure(cx) {
    const win = appWindow();
    if (!win) return;
    if (win.visible && !this.stream.active) {
      cx.spawn(async (cx) => {
        this.stream.onChange = () => {
          this.sync();
          this.onSync?.();
          cx.notify();
        };
        this.stream.onTick = () => cx.timer.after(1, () => {});
        await this.stream.run((ms) => new Promise((resolve) => cx.timer.after(ms, () => resolve())));
      });
    } else if (!win.visible && this.stream.active) {
      this.stream.stop();
    }
  }

  stop() {
    this.stream.stop();
  }

  get live() {
    return this.stream.status === "live";
  }

  view() {
    return derive(this.stream.snap);
  }

  needsCount() {
    return this.live ? this.view().open.length : 0;
  }

  downText() {
    const s = this.stream;
    if (s.error) return `Can't read the dashboard: ${s.error}`;
    return "Dashboard not running";
  }

  dashboardUrl() {
    return this.stream.server?.url ?? null;
  }

  sync() {
    if (!this.live) return;
    const open = this.view().open;
    const ids = new Set(open.map((r) => r.id));
    for (const [id, d] of this.drafts) {
      if (ids.has(id)) continue;
      d.note.release?.();
      this.drafts.delete(id);
      if (this.openId === id) this.openId = null;
    }
    for (const r of open) {
      let d = this.drafts.get(r.id);
      if (!d) {
        const note = TextareaState.new({ placeholder: r.kind === "command" ? "Anything Firstmate should know? (optional)" : "Add a note for Firstmate (optional)" });
        note.set_auto_grow(2, 6);
        d = { choice: null, note, snoozeOpen: false, dropArmed: false, busy: false, msg: null, ctxOpen: false };
        this.drafts.set(r.id, d);
      }
      if (d.choice && !(r.options ?? []).some((o) => o.label === d.choice)) d.choice = null;
    }
    this.alert(open);
  }

  alert(open) {
    const ids = open.map((r) => r.id);
    if (!this.seeded) {
      this.seeded = true;
      this.alerted = new Set(ids);
      saveJson(ALERTED_KEY, ids);
      return;
    }
    const fresh = open.filter((r) => !this.alerted.has(r.id));
    const next = new Set(ids);
    const changed = fresh.length || [...this.alerted].some((id) => !next.has(id));
    this.alerted = next;
    if (changed) saveJson(ALERTED_KEY, ids);
    if (!appWindow()?.active) return;
    for (const r of fresh) notify({ title: "Needs you", body: stripMd(r.title), level: "info" });
  }

  openDashboard() {
    const url = this.dashboardUrl();
    if (url) exec("open", [url]).catch(() => {});
  }

  submit(ask, action, cx, until) {
    const d = this.drafts.get(ask.id);
    if (!d || d.busy) return;
    const note = d.note.value().trim();
    if (action === "answer" && !d.choice && !note) {
      d.msg = { ok: false, text: "Pick an option or write a note." };
      return;
    }
    if (action === "drop" && !d.dropArmed) {
      d.dropArmed = true;
      d.snoozeOpen = false;
      d.msg = { ok: false, text: "This closes the call as not being done. Press Not doing this again to confirm." };
      return;
    }
    d.dropArmed = false;
    d.busy = true;
    d.msg = null;
    const port = this.stream.server?.port;
    cx.spawn(async (cx) => {
      const res = await sendAnswer({ fetch: this.fetch, port, ask, action, choice: d.choice, note, until });
      d.busy = false;
      d.msg = res.ok ? { ok: true, text: res.warning ? `Sent. ${res.warning}` : "Sent to Firstmate." } : { ok: false, text: res.error };
      cx.notify();
    });
  }

  copy(text, d, cx) {
    try {
      cx.write_to_clipboard(text);
      d.msg = { ok: true, text: "Command copied." };
    } catch (e) {
      d.msg = { ok: false, text: `Herdr blocked the clipboard: ${String(e?.message ?? e)}` };
    }
  }

  // Height the block needs for this section, in px. `folded` keeps just the heading.
  height(folded = false) {
    if (folded) return 30;
    if (!this.live) return 30 + 26;
    const { open } = this.view();
    return 30 + Math.max(1, open.length) * ROW_PX + (this.openId && this.drafts.has(this.openId) ? CARD_PX : 0) + 26;
  }

  summary() {
    if (!this.live) return this.stream.status === "connecting" ? "connecting…" : this.downText();
    const n = this.view().open.length;
    return n ? `${n} to answer` : "nothing needs you";
  }

  list(t, toggle) {
    const title = heading("asks", "NEEDS YOU", this.live ? this.view().open.length : null, t, toggle);
    const out = [this.live
      ? h_flex().w_full().items_center().pr(6).child(div().flex_1().child(title)).child(button("fm-dashboard-open", "Dashboard ↗", t, "quiet", () => this.openDashboard()))
      : title];
    if (toggle && !toggle.open) return out;
    if (!this.live) {
      const text = this.stream.status === "connecting" ? "Connecting to the dashboard…" : this.stream.status === "idle" ? "Dashboard not connected" : this.downText();
      out.push(div().px(10).pb(2).text_size(12).text_color(this.stream.error ? t.blocked : t.dim).child(text));
      return out;
    }
    const { open, waiting, snoozed, handed } = this.view();
    if (!open.length) out.push(div().px(10).pb(2).text_size(12).text_color(t.dim).child("Nothing needs you."));
    for (const r of open) out.push(this.openId === r.id && this.drafts.has(r.id) ? this.card(r, t) : this.row(r, t));
    out.push(div().px(10).pt(6).pb(2).text_size(11).text_color(t.dim).child(`${waiting} waiting · ${snoozed} snoozed · ${handed} handed over`));
    return out;
  }

  row(r, t) {
    const created = Date.parse(r.created_at);
    return h_flex()
      .id(`ask-${r.id}`)
      .w_full()
      .px(10)
      .py(5)
      .gap(7)
      .items_center()
      .rounded(6)
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => {
        this.openId = r.id;
        cx.notify();
      })
      .child(div().flex_1().truncate().text_color(t.foreground).child(stripMd(r.title)))
      .when(r.kind === "command", (el) => el.child(pill("command", t.raised, t.muted)))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(Number.isFinite(created) ? age(created) : ""));
  }

  card(r, t) {
    const d = this.drafts.get(r.id);
    const options = r.options ?? [];
    const ctx = stripMd(r.context);
    const longCtx = ctx.length > 280;
    const created = Date.parse(r.created_at);
    const answering = this.stream.snap?.answering !== false;
    return v_flex()
      .id(`ask-card-${r.id}`)
      .mx(6)
      .my(3)
      .p(10)
      .gap(8)
      .rounded(8)
      .bg(t.background)
      .border_1()
      .border_color(t.accent)
      .child(h_flex().gap(6).items_center()
        .child(div().flex_1().font_semibold().text_size(13).child(stripMd(r.title)))
        .child(button(`ask-close-${r.id}`, "Close", t, "quiet", () => { this.openId = null; })))
      .child(div().text_size(11).text_color(t.dim).child([r.id, Number.isFinite(created) ? `asked ${age(created)} ago` : null, ...(r.chips ?? [])].filter(Boolean).join(" · ")))
      .when(r.kind === "command" && !!r.command, (el) => el.child(v_flex().gap(4)
        .child(h_flex().items_center().gap(6)
          .child(div().flex_1().text_size(11).text_color(t.dim).child("Run this in your terminal"))
          .child(button(`ask-copy-${r.id}`, "Copy", t, "quiet", (cx) => this.copy(r.command, d, cx))))
        .child(div().p(6).rounded(6).bg(t.surface).text_size(11.5).child(r.command))))
      .when(!!ctx, (el) => el.child(div().text_color(t.muted).child(d.ctxOpen || !longCtx ? ctx : clip(ctx, 280))))
      .when(longCtx, (el) => el.child(h_flex().child(button(`ask-more-${r.id}`, d.ctxOpen ? "Show less" : "Read the rest", t, "quiet", () => { d.ctxOpen = !d.ctxOpen; }))))
      .when(options.length > 0, (el) => el.child(v_flex().gap(3).children(options.map((o, i) => this.option(r, d, o, i, t)))))
      .child(field(t, Textarea.new(d.note).w_full().text_size(12.5)))
      .child(h_flex().gap(6).items_center()
        .child(button(`ask-send-${r.id}`, d.busy ? "Sending…" : "Send", t, "primary", (cx) => this.submit(r, "answer", cx), d.busy || !answering))
        .child(button(`ask-snooze-${r.id}`, "Snooze ▾", t, null, () => { d.snoozeOpen = !d.snoozeOpen; d.dropArmed = false; }, d.busy || !answering))
        .child(div().flex_1())
        .child(button(`ask-drop-${r.id}`, d.dropArmed ? "Confirm" : "Not doing this", t, "warn", (cx) => this.submit(r, "drop", cx), d.busy || !answering)))
      .when(d.snoozeOpen, (el) => el.child(h_flex().gap(5).items_center().flex_wrap()
        .children(snoozePicks().map(([label, until], i) => button(`ask-snz-${r.id}-${i}`, label, t, "quiet", (cx) => {
          d.snoozeOpen = false;
          this.submit(r, "later", cx, until());
        })))))
      .when(!answering, (el) => el.child(div().text_size(11).text_color(t.blocked).child("The dashboard is not taking answers right now.")))
      .when(!!d.msg, (el) => el.child(div().text_size(11).text_color(d.msg.ok ? t.working : t.blocked).child(d.msg.text)));
  }

  option(r, d, o, i, t) {
    const on = d.choice === o.label;
    return v_flex()
      .id(`ask-opt-${r.id}-${i}`)
      .gap(2)
      .px(6)
      .py(4)
      .rounded(6)
      .bg(on ? t.selected : t.surface)
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => {
        d.choice = on ? null : o.label;
        cx.notify();
      })
      .child(h_flex().gap(8).items_center()
        .child(div().w(9).h(9).rounded(5).flex_none().border_1().border_color(on ? t.accent : t.input).bg(on ? t.accent : t.background))
        .child(div().flex_1().child(o.label))
        .when(o.recommended, (el) => el.child(pill("recommended", t.raised, t.accent))))
      .when(!!o.detail, (el) => el.child(div().pl(17).text_size(11).text_color(t.muted).child(o.detail)));
  }
}
