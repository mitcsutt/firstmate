// The Ready-for-your-sign-off section: finished work the dashboard holds for the captain's go-ahead,
// read from the same event stream as Needs you and answered through POST /api/answer. It draws what
// the dashboard decides (order, count, option words); no sign-off logic lives here. Nothing a button
// says happens until Firstmate does it.

import { div } from "gpui-kit";
import { v_flex, h_flex, TextareaState, Textarea } from "gpui-base";
import { sendAnswer, liveText, remaining, goLabel } from "./kit/fmdash.js";
import { age, pill, heading } from "./kit/ui.js";
import { button } from "./asks.js";

const ROW_PX = 34;
const ITEM_PX = 30;
const CARD_BASE_PX = 250;

const SUBJECTS = { pr: "Draft PRs", prready: "Ready PR", plan: "Plan", design: "Design", branch: "Branch" };
const clip = (s, n) => (s.length > n ? `${s.slice(0, n).trimEnd()}…` : s);
const stripMd = (s) => String(s ?? "").replace(/\*\*/g, "").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").trim();
const field = (t, child) => div().rounded(6).border_1().border_color(t.input).bg(t.background).p(6).child(child);

export class Signoffs {
  // `asks` is the Asks section, which owns the stream and the fetch.
  constructor(asks) {
    this.asks = asks;
    this.drafts = new Map();
    this.openId = null;
  }

  view() {
    return this.asks.live ? this.asks.view().signoff : [];
  }

  count() {
    return this.view().length;
  }

  // Keeps one note box per sign-off that is still waiting; frees the rest.
  sync() {
    if (!this.asks.live) return;
    const ids = new Set(this.view().map((r) => r.id));
    for (const [id, d] of this.drafts) {
      if (ids.has(id)) continue;
      d.note.release?.();
      this.drafts.delete(id);
      if (this.openId === id) this.openId = null;
    }
    for (const r of this.view()) {
      if (this.drafts.has(r.id)) continue;
      const note = TextareaState.new({ placeholder: "Add a note to your answer (optional)" });
      note.set_auto_grow(2, 5);
      this.drafts.set(r.id, { note, busy: false, msg: null });
    }
  }

  // Height this section needs, in px; 0 when there is nothing to show.
  height() {
    const list = this.view();
    if (!list.length) return 0;
    const card = this.openId && this.drafts.has(this.openId) ? this.view().find((r) => r.id === this.openId) : null;
    return 30 + list.length * ROW_PX + (card ? CARD_BASE_PX + (card.items ?? []).length * ITEM_PX : 0) + 22;
  }

  press(rec, option, item, cx) {
    const d = this.drafts.get(rec.id);
    if (!d || d.busy) return;
    d.busy = true;
    d.msg = null;
    const port = this.asks.stream.server?.port;
    cx.spawn(async (cx) => {
      const res = await sendAnswer({ fetch: this.asks.fetch, port, ask: rec, action: "answer", choice: option.label, note: d.note.value().trim(), item });
      d.busy = false;
      d.msg = res.ok ? { ok: true, text: res.warning ? `Sent. ${res.warning}` : "Sent to Firstmate." } : { ok: false, text: res.error };
      cx.notify();
    });
  }

  list(t, toggle) {
    const list = this.view();
    if (!list.length) return [];
    const { held } = this.asks.view();
    const out = [heading("signoff", "READY FOR YOUR SIGN-OFF", list.length, t, toggle)];
    if (toggle && !toggle.open) return out;
    for (const r of list) out.push(this.openId === r.id && this.drafts.has(r.id) ? this.card(r, t) : this.row(r, t));
    if (held > 0) out.push(div().px(10).pt(4).pb(2).text_size(11).text_color(t.dim).child(`${held} on hold`));
    return out;
  }

  row(r, t) {
    const created = Date.parse(r.created_at);
    const n = (r.items ?? []).length;
    return h_flex()
      .id(`so-${r.id}`)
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
      .child(pill(n > 1 ? `${SUBJECTS[r.subject] ?? "Sign-off"} · ${n}` : SUBJECTS[r.subject] ?? "Sign-off", t.raised, t.muted))
      .child(div().flex_none().text_size(11).text_color(t.dim).child(Number.isFinite(created) ? age(created) : ""));
  }

  card(r, t) {
    const d = this.drafts.get(r.id);
    const items = r.items ?? [];
    const options = r.options ?? [];
    const go = options.find((o) => o.verb === "go");
    const ctx = stripMd(r.context);
    const answering = this.asks.stream.snap?.answering !== false;
    const off = d.busy || !answering;
    return v_flex()
      .id(`so-card-${r.id}`)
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
        .child(button(`so-close-${r.id}`, "Close", t, "quiet", () => { this.openId = null; })))
      .child(div().text_size(11).text_color(t.dim).child([r.id, ...(r.chips ?? [])].filter(Boolean).join(" · ")))
      .when(!!ctx, (el) => el.child(div().text_color(t.muted).child(clip(ctx, 280))))
      .when(items.length > 0, (el) => el.child(v_flex().gap(2).children(items.map((it, i) => this.item(r, d, it, i, go, off, t)))))
      .child(field(t, Textarea.new(d.note).w_full().text_size(12.5)))
      .child(h_flex().gap(6).items_center().flex_wrap()
        .children(options.map((o, i) => button(`so-opt-${r.id}-${i}`, o.verb === "go" ? goLabel(o, r) : o.label, t, o.verb === "go" ? "primary" : null, (cx) => this.press(r, o, null, cx), off || remaining(r) === 0))))
      .when(!answering, (el) => el.child(div().text_size(11).text_color(t.blocked).child("The dashboard is not taking answers right now.")))
      .when(!!d.msg, (el) => el.child(div().text_size(11).text_color(d.msg.ok ? t.working : t.blocked).child(d.msg.text)));
  }

  item(r, d, it, i, go, off, t) {
    const live = liveText(it.live);
    return h_flex()
      .id(`so-item-${r.id}-${i}`)
      .gap(8)
      .items_center()
      .py(2)
      .child(div().flex_none().w(16).text_size(11).text_color(t.dim).child(String(i + 1)))
      .child(v_flex().flex_1().min_w(0)
        .child(div().truncate().text_color(t.foreground).child(stripMd(it.label)))
        .when(!!live, (el) => el.child(div().truncate().text_size(11).text_color(it.live?.checks === "fail" || it.live?.sync === "conflict" ? t.blocked : t.dim).child(live))))
      .child(it.answer
        ? div().flex_none().text_size(11).text_color(t.working).child(`✓ ${it.answer.verb}`)
        : go ? button(`so-go-${r.id}-${i}`, go.label, t, null, (cx) => this.press(r, go, it.key, cx), off) : div());
  }
}
