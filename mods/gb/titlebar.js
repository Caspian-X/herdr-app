// Title bar: one tab per project (Herdr space), Open Folder, window title.
import { div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { spaces, run, theme, window, layout, settings, pickFolder, setWindowTitle, checking } from "herdr";

const I = (name) => `mods/gb/icons/${name}.svg`;
const stop = (_e, cx) => cx.stop_propagation();

export class Titlebar {
  init() { this.hover = null; this.title = null; }

  async openFolder() {
    const folder = await pickFolder({ prompt: "Open Folder" });
    if (!folder) return;
    const existing = spaces().find((s) => s.folder === folder);
    if (existing) run("space.select", { id: existing.id });
    else run("space.new", { folder });
  }

  command(c) { if (c === "open-folder") this.openFolder(); }

  render() {
    const t = theme(), w = window(), list = spaces();
    const active = list.find((s) => s.active);
    const title = active ? `${active.name} — Herdr` : "Herdr";
    if (title !== this.title && !checking()) { this.title = title; setWindowTitle(title); }
    const lights = w?.platform === "macos" && !w.fullscreen ? 78 : 10;
    const tabs = list.map((s) => {
      const hov = this.hover === s.id;
      const status = s.status;
      const mark = status === "working" ? svg(I("spinner")).size(11).text_color(t.working).spin(900)
        : status === "blocked" ? svg(I("dot")).size(10).text_color(t.blocked)
        : status === "done" ? svg(I("dot")).size(10).text_color(t.done) : null;
      return h_flex().id(`p-${s.id}`).h(26).flex_1().min_w(90).max_w(220).px(10).gap(6).items_center().justify_center().rounded(5)
        .relative().cursor_pointer()
        .bg(s.active ? t.selected : "#00000000")
        .when(!s.active, (e) => e.hover((st) => st.bg(t.surface)))
        .on_mouse_down("left", stop)
        .on_mouse_down("middle", (_e, cx) => { cx.stop_propagation(); run("space.close", { id: s.id }); })
        .on_hover((h, cx) => { this.hover = h ? s.id : this.hover === s.id ? null : this.hover; cx.notify(); })
        .on_click(() => run("space.select", { id: s.id }))
        .tooltip(`${s.folder}${s.branch ? `  ·  ${s.branch}` : ""}`)
        .when(Boolean(mark), (e) => e.child(mark))
        .child(div().truncate().text_size(12).text_color(s.active ? t.foreground : t.muted).when(s.active, (e) => e.font_semibold()).child(s.name))
        .when(s.machine !== null && s.machine !== undefined, (e) => e.child(div().text_size(10).text_color(t.dim).child(`@${s.machine}`)))
        .child(h_flex().id(`px-${s.id}`).absolute().right(4).w(18).h(18).items_center().justify_center().rounded(4)
          .when(!hov, (e) => e.invisible())
          .text_color(t.muted).hover((st) => st.bg(t.input).text_color(t.foreground))
          .on_mouse_down("left", stop)
          .on_click((_e, cx) => { cx.stop_propagation(); run("space.close", { id: s.id }); })
          .tooltip("Close Project (middle-click)")
          .child(svg(I("x")).size(12)));
    });
    return h_flex().id("gb-titlebar").size_full().pl(lights).pr(8).gap(4).items_center().bg(t.canvas).border_b(1).border_color(t.border)
      .children(tabs)
      .child(h_flex().id("open-folder").h(26).px(8).gap(6).flex_none().items_center().rounded(5).cursor_pointer()
        .text_color(t.muted).text_size(12).hover((s) => s.bg(t.surface).text_color(t.foreground))
        .on_mouse_down("left", stop)
        .on_click(() => this.openFolder())
        .tooltip("Open Folder… (⌘O)")
        .child(svg(I("plus")).size(14)).when(list.length < 6, (e) => e.child("Open Folder")))
      .child(div().flex_1().min_w(20));
  }
}
