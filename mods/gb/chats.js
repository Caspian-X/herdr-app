// Chats: the active project's agent sessions (its Herdr tabs), named by the chat itself.
// "OC | Fix login" → "Fix login"; no space name, since the list belongs to one project.
import { div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Scrollbar } from "gpui-base";
import { spaces, panes, agents, run, theme, shared } from "herdr";

const I = (name) => `mods/gb/icons/${name}.svg`;

// Drops status glyphs and an app tag ("OC | ", "CC - ", "✦  ") before the chat's title.
export function chatName(title) {
  let s = (title ?? "").trim();
  s = s.replace(/^[^\p{L}\p{N}[("']+\s*/u, "");
  s = s.replace(/^[A-Za-z]{1,4}\s*[|·:–—-]\s+/, "");
  return s.trim();
}

function ago(ms) {
  if (!ms) return "";
  const s = Math.max(0, (Date.now() - ms) / 1000);
  return s < 60 ? "now" : s < 3600 ? `${Math.floor(s / 60)}m` : s < 86400 ? `${Math.floor(s / 3600)}h` : `${Math.floor(s / 86400)}d`;
}

export class Chats {
  init(_p, cx) {
    this.hover = null;
    cx.timer.every(30000, (cx) => cx.notify()); // keeps "5m" ages honest
  }

  render() {
    const t = theme(), space = spaces().find((s) => s.active);
    const all = panes(), ags = agents();
    const folder = shared("gb.repo")?.root ?? space?.folder;
    // Only tabs where a chat (an agent) has started; plain terminal tabs stay out.
    const rows = (space?.tabs ?? []).filter((tab) => ags.some((a) => a.tab === tab.id)).map((tab) => {
      const agent = ags.find((a) => a.tab === tab.id);
      const pane = all.find((p) => p.tab === tab.id && p.terminal);
      const program = agent?.program ?? pane?.program;
      const name = tab.named ? tab.name : chatName(agent?.title ?? pane?.title) || program?.name || `Terminal ${tab.index}`;
      const status = agent?.status ?? tab.status;
      const hov = this.hover === tab.id;
      const on = tab.active;
      const mark = status === "working" ? svg(I("spinner")).size(12).text_color(t.working).spin(900)
        : status === "blocked" ? svg(I("dot")).size(10).text_color(t.blocked)
        : status === "done" ? svg(I("dot")).size(10).text_color(t.done)
        : status === "idle" ? svg(I("dot")).size(8).text_color(t.idle) : null;
      return h_flex().id(`chat-${tab.id}`).h(30).flex_none().mx(6).px(8).gap(8).items_center().rounded(4).cursor_pointer()
        .bg(on ? t.selected : "#00000000")
        .when(!on, (e) => e.hover((s) => s.bg(t.hover)))
        .on_hover((h, cx) => { this.hover = h ? tab.id : this.hover === tab.id ? null : this.hover; cx.notify(); })
        .on_click((e) => run(e.click_count > 1 ? "tab.rename" : "tab.select", { id: tab.id }))
        .on_mouse_down("middle", () => run("tab.close", { id: tab.id }))
        .tooltip(`${program?.name ?? "Terminal"}${tab.panes > 1 ? ` · ${tab.panes} panes` : ""} — double-click to rename`)
        .child(program?.icon
          ? (program.tint ? svg(program.icon).size(14).flex_none().text_color(program.color ?? t.muted) : image(program.icon).size(14).flex_none())
          : svg(I("terminal")).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(on ? t.foreground : t.muted).when(on, (e) => e.font_medium()).child(name))
        .when(hov, (e) => e.child(h_flex().id(`chat-x-${tab.id}`).w(18).h(18).flex_none().items_center().justify_center().rounded(3)
          .text_color(t.muted).hover((s) => s.bg(t.input).text_color(t.foreground)).tooltip("Close Chat")
          .on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: tab.id }); })
          .child(svg(I("x")).size(12))))
        .when(!hov, (e) => e
          .child(div().flex_none().text_size(11).text_color(t.dim).child(ago(agent?.since ?? tab.changed_at)))
          .child(h_flex().w(12).flex_none().justify_center().when(Boolean(mark), (m) => m.child(mark))));
    });
    return v_flex().id("gb-chats").size_full().min_h(0).bg(t.chrome).text_color(t.foreground)
      .child(h_flex().h(35).flex_none().pl(20).pr(8).gap(6).items_center()
        .child(div().text_size(11).text_color(t.muted).child("SPACE CHATS"))
        .child(div().px(6).h(16).flex().items_center().rounded(8).bg(t.selected).text_size(10).font_semibold().child(String(rows.length)))
        .child(div().flex_1())
        .child(h_flex().id("chat-new").w(22).h(22).items_center().justify_center().rounded(4).cursor_pointer()
          .text_color(t.muted).hover((s) => s.bg(t.selected).text_color(t.foreground)).tooltip("New Terminal (⌘T)")
          .on_click(() => run("tab.new", folder ? { folder } : {}))
          .child(svg(I("plus")).size(15))))
      .child(div().flex_1().min_h(0).relative()
        .child(v_flex().id("chat-list").absolute().inset_0().overflow_y_scroll().gap(1).pb(6).children(rows)
          .when(!rows.length, (e) => e.child(div().px(20).py(6).text_size(12).text_color(t.dim).child("No chats in this space yet. Start an agent in a terminal to see it here."))))
        .child(Scrollbar.vertical("chat-list").absolute().inset_0()));
  }
}
