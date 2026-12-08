// Small view helpers shared by the firstmate sections.

import { div } from "gpui-kit";
import { h_flex } from "gpui-base";

export function age(ms) {
  if (!ms) return "";
  const m = Math.floor((Date.now() - ms) / 60000);
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

export const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// kind: "primary" (solid), "quiet" (muted text), or default.
export function button(id, label, t, kind, action) {
  const primary = kind === "primary";
  return div()
    .id(id)
    .flex_none()
    .h(24)
    .px(8)
    .flex()
    .items_center()
    .rounded(6)
    .text_size(11.5)
    .border_1()
    .border_color(primary ? t.solid : t.input)
    .bg(primary ? t.solid : t.popover)
    .text_color(primary ? t.solid_foreground : kind === "quiet" ? t.muted : t.foreground)
    .hover((s) => s.opacity(0.85))
    .on_click((_e, cx) => {
      cx.stop_propagation();
      action(cx);
      cx.notify();
    })
    .child(label);
}

export function pill(label, bg, fg) {
  return div().flex_none().px(6).rounded(4).text_size(10.5).bg(bg).text_color(fg).child(label);
}

export function dot(color) {
  return div().w(7).h(7).rounded(4).flex_none().bg(color);
}

// A section title inside the panel; `toggle` makes it a collapsible row.
export function heading(id, label, count, t, toggle) {
  const row = h_flex()
    .id(`h-${id}`)
    .px(10)
    .pt(10)
    .pb(3)
    .gap(6)
    .items_center()
    .text_size(10.5)
    .font_semibold()
    .text_color(t.dim)
    .when(!!toggle, (el) => el
      .hover((s) => s.text_color(t.foreground))
      .on_click((_e, cx) => {
        toggle.flip();
        cx.notify();
      }))
    .when(!!toggle, (el) => el.child(div().w(8).child(toggle.open ? "▾" : "▸")))
    .child(label);
  return count == null ? row : row.child(div().text_color(t.muted).child(String(count)));
}
