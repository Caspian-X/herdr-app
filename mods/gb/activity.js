// Activity bar: switches the sidebar between Source Control, Explorer and Agents.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { run, theme, layout, shared, agents } from "herdr";

const I = (name) => `mods/gb/icons/${name}.svg`;

function find(node, id) {
  if (node?.id === id) return node;
  for (const c of node?.children ?? []) { const f = find(c, id); if (f) return f; }
  return null;
}

const VIEWS = [
  { id: "explorer", icon: "files", tip: "Explorer (⇧⌘E)" },
  { id: "agents", icon: "bot", tip: "Agents (⇧⌘A)" },
  { id: "scm", icon: "scm", tip: "Source Control (⇧⌘G)" },
];

export function show(view) {
  const side = find(layout(), "sidebar");
  if (side?.hidden) run("layout.show", { id: "sidebar" });
  run("layout.select", { stack: "sidebar", child: view });
}

export function toggle(view) {
  const side = find(layout(), "sidebar");
  if (!side?.hidden && side?.active === view) run("layout.hide", { id: "sidebar" });
  else show(view);
}

// What each sidebar view shows in the main column: Agents get full-height terminals,
// Source Control and Explorer get the editor alone.
export function applyView(view) {
  if (view === "agents") { run("layout.hide", { id: "editor" }); run("layout.show", { id: "terminal-panel" }); }
  else { run("layout.show", { id: "editor" }); run("layout.hide", { id: "terminal-panel" }); }
}

export class Activity {
  init() { this.applied = null; }

  command(c) {
    if (c === "show-scm") { show("scm"); try { run("gb.scm-focus"); } catch {} }
    else if (c === "show-explorer") show("explorer");
    else if (c === "show-agents") show("agents");
  }

  item(v, t, side) {
    const on = !side?.hidden && side?.active === v.id;
    const repo = shared("gb.repo");
    const list = agents();
    const badge = v.id === "scm" ? repo?.count || 0
      : v.id === "agents" ? list.filter((a) => a.status === "blocked" || a.status === "done").length : 0;
    const working = v.id === "agents" && list.some((a) => a.status === "working");
    return h_flex().id(`act-${v.id}`).w_full().h(48).relative().items_center().justify_center().cursor_pointer()
      .text_color(on ? t.foreground : t.dim).hover((s) => s.text_color(t.foreground))
      .tooltip(v.tip)
      .on_click(() => toggle(v.id))
      .when(on, (e) => e.child(div().absolute().left(0).top(0).bottom(0).w(2).bg(t.accent)))
      .child(svg(I(v.icon)).size(24))
      .when(badge > 0, (e) => e.child(div().absolute().bottom(8).right(7).min_w(16).h(16).px(4).rounded(8).flex().items_center().justify_center()
        .bg(v.id === "agents" ? t.blocked : t.solid).text_color(v.id === "agents" ? "#1d2021" : t.solid_foreground).text_size(9.5).font_semibold()
        .child(badge > 99 ? "99+" : String(badge))))
      .when(working && !badge, (e) => e.child(svg(I("spinner")).absolute().bottom(9).right(9).size(11).text_color(t.working).spin(900)));
  }

  render() {
    const t = theme(), side = find(layout(), "sidebar");
    const view = side?.active ?? "scm";
    if (view !== this.applied && side) { this.applied = view; applyView(view); }
    return v_flex().id("gb-activity").size_full().bg(t.canvas).border_r(1).border_color(t.border)
      .children(VIEWS.map((v) => this.item(v, t, side)))
      .child(div().flex_1())
      .child(h_flex().id("act-layout").w_full().h(44).items_center().justify_center().cursor_pointer().text_color(t.dim)
        .hover((s) => s.text_color(t.foreground)).tooltip("Switch Layout (⇧⌘L)").on_click(() => run("layout.switch"))
        .child(svg(I("columns")).size(20)))
      .child(h_flex().id("act-settings").w_full().h(48).items_center().justify_center().cursor_pointer().text_color(t.dim)
        .hover((s) => s.text_color(t.foreground)).tooltip("Settings (⌘,)").on_click(() => run("app.settings"))
        .child(svg(I("settings")).size(22)));
  }
}
