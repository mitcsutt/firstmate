// Firstmate in Herdr: one accordion docked at the bottom of the sidebar, above Settings.
// Closed it is one line; open it shows the dashboard's Needs-you asks (asks.js), then the Crew
// (secondmates with their crew nested, then the main home's crew), sized to its content. Asks come
// from the dashboard's event stream, the crew from firstmate's files through watchFolder and
// Herdr's live terminals; nothing polls.

import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import net from "net";
import { theme, run, props, watchFolder, nextCommand } from "herdr";
import { FM_ROOT } from "./data.js";
import { Crew } from "./crew.js";
import { Asks } from "./asks.js";
import { dot } from "./kit/ui.js";

const BLOCK = "firstmate";
const HEADER_PX = 38;
const OVERVIEW_MAX_PX = 620;
const OPEN_KEY = "firstmate.open";
const RELOAD_ON = /(\.status|\.meta|\.busy-state)$/;

export default class Firstmate extends View {
  init(_props, cx) {
    this.crew = new Crew();
    this.asks = new Asks({ connect: net.connect, fetch: (url, opts) => fetch(url, opts) });
    this.loaded = false;
    this.error = null;
    this.watching = new Set();
    this.size = null;
    try {
      this.open = localStorage.getItem(OPEN_KEY) === "1";
    } catch {
      this.open = false;
    }
    cx.timer.every(60000, (cx) => {
      if (props()?.auto) this.asks.ensure(cx);
      cx.notify();
    });
    this.reload(cx);
    this.watch(`${FM_ROOT()}/state`, cx);
    if (props()?.auto) this.asks.ensure(cx);
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "toggle" && props()?.auto) this.toggle();
        cx.notify();
      }
    });
  }

  async close() {
    this.asks.stop();
  }

  reload(cx) {
    cx.spawn(async (cx) => {
      try {
        await this.crew.load();
        this.error = null;
      } catch (e) {
        this.error = String(e?.message ?? e);
      }
      this.loaded = true;
      cx.notify();
    });
  }

  watch(dir, cx) {
    if (this.watching.has(dir)) return;
    this.watching.add(dir);
    cx.spawn(async (cx) => {
      for (;;) {
        let changed;
        try {
          changed = await watchFolder(dir);
        } catch {
          this.watching.delete(dir);
          return;
        }
        if (changed.some((f) => f === dir || RELOAD_ON.test(f))) this.reload(cx);
      }
    });
  }

  toggle() {
    this.open = !this.open;
    try {
      localStorage.setItem(OPEN_KEY, this.open ? "1" : "");
    } catch {}
  }

  // The layout block follows the content: one line closed, the list's height open (capped, then
  // it scrolls). Only the layout's own block (props.auto) resizes; `herdr-app check` renders too.
  fit() {
    if (!props()?.auto) return;
    let block;
    if (!this.open) block = { px: HEADER_PX };
    else {
      const crew = this.crew;
      const empties = (crew.mates.length ? 0 : 1) + (crew.topCrew().length ? 0 : 1);
      block = { px: Math.min(OVERVIEW_MAX_PX, HEADER_PX + this.asks.height() + crew.rowCount() * 44 + 2 * 30 + empties * 22 + 16) };
    }
    const key = JSON.stringify(block);
    if (key === this.size) return;
    this.size = key;
    run("layout.resize", { id: BLOCK, ...block });
  }

  header(t) {
    const stuck = this.crew.needsYou().length;
    const toAnswer = this.asks.needsCount();
    const summary = this.error ? "can't read firstmate's records" : !this.loaded ? "…" : this.asks.live ? this.crew.summary() : this.asks.summary();
    return h_flex()
      .id("fm-header")
      .flex_none()
      .h(HEADER_PX)
      .px(12)
      .gap(8)
      .items_center()
      .border_t(1)
      .border_color(t.border)
      .bg(this.open ? t.raised : t.chrome)
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => {
        this.toggle();
        cx.notify();
      })
      .child(div().w(10).flex_none().text_size(10).text_color(t.dim).child(this.open ? "▾" : "▸"))
      .child(div().flex_none().text_size(12.5).font_semibold().text_color(t.foreground).child("Firstmate"))
      .when(toAnswer > 0, (el) => el.child(div().flex_none().text_size(11.5).font_semibold().text_color(t.accent).child(`${toAnswer} to answer`)))
      .when(stuck > 0, (el) => el.child(div().flex_none().text_size(11.5).font_semibold().text_color(t.blocked).child(`${stuck} need${stuck === 1 ? "s" : ""} you`)))
      .child(div().flex_1().truncate().text_size(11.5).text_color(this.error ? t.blocked : t.muted).child(summary))
      .when(stuck > 0, (el) => el.child(dot(t.blocked)));
  }

  render() {
    const t = theme();
    this.crew.autoHide();
    this.crew.alert();
    this.fit();
    return v_flex()
      .id("firstmate")
      .size_full()
      .bg(t.chrome)
      .text_size(13)
      .child(this.header(t))
      .when(this.open, (el) => el.child(
        v_flex().id("fm-lists").flex_1().min_h(0).overflow_y_scrollbar().px(4).pb(8)
          .children(this.asks.list(t))
          .child(this.crew.list(t)),
      ));
  }
}
