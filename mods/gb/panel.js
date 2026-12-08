// Terminal panel header: the project's Herdr tabs as terminals, plus VS Code's panel actions.
import { div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { spaces, panes, agents, run, theme, layout, shared } from "herdr";
import { chatName } from "./chats.js";

const I = (name) => `mods/gb/icons/${name}.svg`;

function find(node, id) {
  if (node?.id === id) return node;
  for (const c of node?.children ?? []) { const f = find(c, id); if (f) return f; }
  return null;
}

export class Panel {
  init() { this.hover = null; }

  button(id, icon, tip, onClick, t) {
    return h_flex().id(id).w(24).h(24).flex_none().items_center().justify_center().rounded(4).cursor_pointer()
      .text_color(t.muted).hover((s) => s.bg(t.selected).text_color(t.foreground))
      .tooltip(tip).on_click((_e, cx) => { onClick(); cx.notify(); }).child(svg(I(icon)).size(15));
  }

  render() {
    const t = theme(), space = spaces().find((s) => s.active);
    const all = panes();
    const editorHidden = !!find(layout(), "editor")?.hidden;
    const folder = shared("gb.repo")?.root ?? space?.folder;
    const tabs = (space?.tabs ?? []).map((tab) => {
      const first = all.find((p) => p.tab === tab.id && p.terminal);
      const program = first?.program;
      const agent = agents().find((a) => a.tab === tab.id);
      const label = tab.named ? tab.name : (first?.name || chatName(agent?.title ?? first?.title) || program?.name || `Terminal ${tab.index}`);
      const hov = this.hover === tab.id;
      const status = tab.status;
      return h_flex().id(`tt-${tab.id}`).h_full().flex_none().max_w(200).px(8).gap(6).items_center().relative().cursor_pointer()
        .text_color(tab.active ? t.foreground : t.dim).hover((s) => s.text_color(t.foreground))
        .on_hover((h, cx) => { this.hover = h ? tab.id : this.hover === tab.id ? null : this.hover; cx.notify(); })
        .on_click((e) => { if (e.click_count > 1) run("tab.rename", { id: tab.id }); else run("tab.select", { id: tab.id }); })
        .on_mouse_down("middle", () => run("tab.close", { id: tab.id }))
        .tooltip(`${tab.index}: ${label}${tab.panes > 1 ? ` (${tab.panes} panes)` : ""} — double-click to rename`)
        .when(tab.active, (e) => e.child(div().absolute().left(8).right(8).bottom(0).h(1).bg(t.accent)))
        .child(program?.icon
          ? (program.tint ? svg(program.icon).size(13).text_color(program.color ?? t.muted) : image(program.icon).size(13))
          : svg(I("terminal")).size(13))
        .child(div().truncate().text_size(11.5).child(label))
        .when(status === "working", (e) => e.child(svg(I("spinner")).size(10).text_color(t.working).spin(900)))
        .when(status === "blocked" || status === "done", (e) => e.child(svg(I("dot")).size(9).text_color(status === "blocked" ? t.blocked : t.done)))
        .child(h_flex().id(`tx-${tab.id}`).w(16).h(16).rounded(3).items_center().justify_center()
          .when(!hov, (e) => e.invisible()).hover((s) => s.bg(t.selected))
          .on_click((_e, cx) => { cx.stop_propagation(); run("tab.close", { id: tab.id }); })
          .child(svg(I("x")).size(11)));
    });
    return h_flex().id("gb-panel").size_full().pl(12).pr(6).gap(4).items_center().bg(t.background).border_t(1).border_color(t.border)
      .child(h_flex().h_full().pr(10).items_center().relative().text_size(11).text_color(t.foreground)
        .child("TERMINAL").child(div().absolute().left(0).right(10).bottom(0).h(1).bg(t.foreground)))
      .child(div().w(1).h(14).bg(t.border))
      .child(h_flex().id("tterms").flex_1().min_w(0).h_full().overflow_x_scroll().children(tabs))
      .child(this.button("t-new", "plus", "New Terminal (⌘T)", () => run("tab.new", folder ? { folder } : {}), t))
      .child(this.button("t-split", "split", "Split Terminal (⌘D)", () => run("pane.split", { direction: "right" }), t))
      .child(this.button("t-kill", "trash", "Kill Terminal Tab", () => { const a = space?.tabs.find((x) => x.active); if (a) run("tab.close", { id: a.id }); }, t))
      .child(div().w(1).h(14).mx(2).bg(t.border))
      .child(this.button("t-max", editorHidden ? "restore" : "maximize", editorHidden ? "Restore Panel Size" : "Maximize Panel Size",
        () => run("layout.toggle", { id: "editor" }), t))
      .child(this.button("t-close", "x", "Hide Panel (⌃`)", () => run("layout.hide", { id: "terminal-panel" }), t));
  }
}
