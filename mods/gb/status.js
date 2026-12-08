// Status bar: branch, sync, busy git work, agents and the project folder.
import { div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { run, theme, shared, agents, spaces, home } from "herdr";
import * as G from "./git.js";
import { show, toggle } from "./activity.js";

const I = (name) => `mods/gb/icons/${name}.svg`;

export class Status {
  init() {}

  item(id, t, onClick, tip, children) {
    return h_flex().id(id).h_full().px(8).gap(5).items_center().flex_none().cursor_pointer()
      .hover((s) => s.bg("#ffffff14")).tooltip(tip).on_click(() => onClick()).children(children);
  }

  render() {
    const t = theme(), repo = shared("gb.repo"), busy = shared("gb.busy");
    const space = spaces().find((s) => s.active);
    const list = agents();
    const n = (s) => list.filter((a) => a.status === s).length;
    const working = n("working"), blocked = n("blocked"), done = n("done");
    const folder = (repo?.root ?? space?.folder ?? "").replace(home(), "~");
    const left = [];
    left.push(h_flex().h_full().px(10).flex_none().items_center().bg(t.solid).text_color(t.solid_foreground).child(svg(I("terminal")).size(13)));
    if (repo?.root) {
      left.push(this.item("sb-branch", t, () => { show("scm"); }, "Source Control",
        [svg(I("branch")).size(13), div().child(repo.branch ?? (repo.oid ? repo.oid.slice(0, 7) : "no commits"))]));
      if (busy) left.push(h_flex().h_full().px(8).gap(5).items_center().child(svg(I("spinner")).size(12).spin(800)).child(div().child(busy.label)));
      else left.push(this.item("sb-sync", t, () => G.sync(repo.root, repo.on, repo),
        !repo.upstream ? "Publish Branch" : repo.ahead || repo.behind ? `Synchronize Changes (${repo.behind} down, ${repo.ahead} up)` : "Fetch",
        !repo.upstream ? [svg(I("cloud-up")).size(13)]
          : [svg(I("sync")).size(13), ...(repo.ahead || repo.behind ? [div().child(`${repo.behind}↓ ${repo.ahead}↑`)] : [])]));
      if (repo.count) left.push(this.item("sb-changes", t, () => show("scm"), "Changes", [svg(I("file")).size(12), div().child(String(repo.count))]));
    }
    const right = [];
    if (working || blocked || done) right.push(this.item("sb-agents", t, () => toggle("agents"), "Agents", [
      ...(working ? [svg(I("spinner")).size(11).text_color(t.working).spin(900), div().child(`${working} working`)] : []),
      ...(blocked ? [svg(I("dot")).size(9).text_color(t.blocked), div().text_color(t.blocked).child(`${blocked} need${blocked === 1 ? "s" : ""} you`)] : []),
      ...(done ? [svg(I("dot")).size(9).text_color(t.done), div().child(`${done} done`)] : []),
    ]));
    right.push(this.item("sb-folder", t, () => run("layout.toggle", { id: "terminal-panel" }), "Toggle Terminal (⌃`)",
      [svg(I("terminal")).size(12), div().max_w(360).truncate().child(folder || "~")]));
    return h_flex().id("gb-status").size_full().bg(t.canvas).border_t(1).border_color(t.border).text_size(11.5).text_color(t.muted)
      .children(left).child(div().flex_1()).children(right);
  }
}
