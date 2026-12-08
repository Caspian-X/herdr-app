// Calm Gruvbox Dark Hard telemetry footer (26px).
import { div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { agents, run, theme, shared, setShared } from "herdr";
import { I, shortCwd, activeTarget, layoutNode } from "./helpers.js";
import { getRootFor, getRepo, getAgentRecord, getLatestMeaningfulReq, getAgentExternalFiles } from "./tracker.js";

export class StatusBar {
  render() {
    shared("cockpit.rev");
    const t = theme();
    const target = activeTarget();
    const root = target ? getRootFor(target.cwd, target.on) : null;
    const repo = root ? getRepo(root, target.on) : null;
    const rec = target?.agent ? getAgentRecord(target.agent.address) : null;
    const req = getLatestMeaningfulReq(rec);
    const extFiles = !repo?.isNonGit && target?.agent ? getAgentExternalFiles(target.agent.address) : [];
    const wtCount = (repo?.files?.length ?? 0) + extFiles.length;
    const wtAdd = (repo?.totalAdd ?? 0) + extFiles.reduce((s, f) => s + (f.add ?? 0), 0);
    const wtDel = (repo?.totalDel ?? 0) + extFiles.reduce((s, f) => s + (f.del ?? 0), 0);

    const all = agents();
    const blocked = all.filter((a) => a.status === "blocked").length;
    const working = all.filter((a) => a.status === "working").length;
    const done = all.filter((a) => a.status === "done").length;

    const sidebarHidden = layoutNode("sidebar")?.hidden === true;
    const inspectorHidden = layoutNode("inspector")?.hidden === true;
    const busy = shared("cockpit.busy");

    return h_flex()
      .id("cockpit-status")
      .size_full()
      .px(10)
      .gap(10)
      .items_center()
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .text_size(11)
      .text_color(t.dim)
      // Sidebar toggle
      .child(
        h_flex()
          .id("st-sidebar-btn")
          .h(20)
          .px(6)
          .gap(4)
          .items_center()
          .rounded(4)
          .cursor_pointer()
          .text_color(sidebarHidden ? t.dim : t.muted)
          .hover((s) => s.bg(t.surface).text_color(t.foreground))
          .on_click(() => run("layout.toggle", { id: "sidebar" }))
          .tooltip("Toggle All Agents Sidebar (⌘B)")
          .child(svg(I("panel-left")).size(12))
          .child("Agents")
      )
      // Branch & sync status
      .when(Boolean(repo?.branch || target?.branch), (e) =>
        e.child(
          h_flex()
            .gap(4)
            .items_center()
            .text_color(t.muted)
            .child(svg(I(repo?.isNonGit ? "folder" : "branch")).size(11).text_color(t.accent))
            .child(div().font_medium().child(repo?.branch || target.branch))
            .when((repo?.ahead ?? 0) > 0, (a) => a.child(div().text_color("#b8bb26").child(`↑${repo.ahead}`)))
            .when((repo?.behind ?? 0) > 0, (a) => a.child(div().text_color("#fe8019").child(`↓${repo.behind}`)))
        )
      )
      // CWD
      .when(Boolean(target?.cwd), (e) =>
        e.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(shortCwd(target.cwd)))
      )
      .when(!target?.cwd, (e) => e.child(div().flex_1()))
      // Busy git op indicator
      .when(Boolean(busy), (e) =>
        e.child(
          h_flex()
            .gap(4)
            .items_center()
            .text_color(t.accent)
            .child(svg(I("spinner")).size(10).spin(900))
            .child(busy.label)
        )
      )
      // Fleet telemetry pills
      .child(
        h_flex()
          .gap(8)
          .items_center()
          .when(blocked > 0, (e) =>
            e.child(
              h_flex()
                .gap(4)
                .items_center()
                .text_color(t.blocked)
                .child(svg(I("dot")).size(7))
                .child(`${blocked} blocked`)
            )
          )
          .when(working > 0, (e) =>
            e.child(
              h_flex()
                .gap(4)
                .items_center()
                .text_color(t.working)
                .child(svg(I("spinner")).size(10).spin(900))
                .child(`${working} working`)
            )
          )
          .when(done > 0, (e) =>
            e.child(
              h_flex()
                .gap(4)
                .items_center()
                .text_color(t.done)
                .child(svg(I("check")).size(10))
                .child(`${done} done`)
            )
          )
          .when(blocked === 0 && working === 0 && done === 0 && all.length > 0, (e) =>
            e.child(div().text_color(t.dim).child(`${all.length} ${all.length === 1 ? "agent" : "agents"} idle`))
          )
      )
      // Active Request / Changes summary button
      .when(Boolean(req || wtCount > 0), (e) =>
        e.child(
          h_flex()
            .id("st-diff-btn")
            .h(20)
            .px(6)
            .gap(5)
            .items_center()
            .rounded(4)
            .cursor_pointer()
            .bg(inspectorHidden ? "#00000000" : t.surface)
            .hover((s) => s.bg(t.raised))
            .on_click(() => {
              if (req) setShared("cockpit.inspect", { mode: "request", reqId: req.id, at: Date.now() });
              run("layout.toggle", { id: "inspector" });
            })
            .tooltip("Toggle Changes Inspector (⌘I)")
            .child(svg(I("panel-right")).size(11.5).text_color(t.accent))
            .child(
              div()
                .text_color(t.muted)
                .child(req && req.files.length > 0 ? `Req #${req.num}: ${req.files.length}f` : `${wtCount}f`)
            )
            .when((req && req.files.length > 0 ? req.totalAdd : wtAdd) > 0, (a) =>
              a.child(div().text_color("#b8bb26").child(`+${req && req.files.length > 0 ? req.totalAdd : wtAdd}`))
            )
            .when((req && req.files.length > 0 ? req.totalDel : wtDel) > 0, (a) =>
              a.child(div().text_color("#fb4934").child(`-${req && req.files.length > 0 ? req.totalDel : wtDel}`))
            )
        )
      )
      // Command Palette button
      .child(
        h_flex()
          .id("st-palette")
          .h(20)
          .px(6)
          .items_center()
          .rounded(4)
          .cursor_pointer()
          .text_color(t.dim)
          .hover((s) => s.bg(t.surface).text_color(t.foreground))
          .on_click(() => run("app.palette"))
          .tooltip("Command Palette (⇧⌘P)")
          .child("⇧⌘P")
      );
  }
}
