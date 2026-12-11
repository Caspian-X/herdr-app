// Custom Gruvbox Dark Hard pane header with program_background blending,
// inline live changes pill, status indicator, and hover split/zoom/close controls.
import { div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { panes, spaces, props, run, theme, shared, setShared } from "herdr";
import { I, stop, shortCwd, progIcon, openRightTab } from "./helpers.js";
import { getRootFor, getRepo, getAgentRecord, getLatestMeaningfulReq, getAgentExternalFiles } from "./tracker.js";

function programInk(base, background) {
  const rgb = [1, 3, 5].map((i) => parseInt(background.slice(i, i + 2), 16));
  const lin = (c) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const light = 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
  const ink = (light + 0.05) / 0.05 >= 1.05 / (light + 0.05) ? 0 : 255;
  const mix = (w) =>
    "#" +
    rgb
      .map((ch) => Math.round(ch + (ink - ch) * w).toString(16).padStart(2, "0"))
      .join("");
  const foreground = mix(1);
  return {
    ...base,
    foreground,
    muted: mix(0.82),
    dim: mix(0.65),
    hover: mix(0.12),
    accent: foreground,
    working: foreground,
    blocked: foreground,
    done: foreground,
  };
}

export class PaneHeader {
  init() {
    this.hovered = false;
  }

  btn(t, id, icon, tip, command, args) {
    return h_flex()
      .id(id)
      .w(22)
      .h(22)
      .flex_none()
      .items_center()
      .justify_center()
      .rounded(4)
      .cursor_pointer()
      .text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(tip)
      .on_mouse_down("left", stop)
      .on_click((_e, cx) => {
        cx.stop_propagation();
        run(command, args);
      })
      .child(svg(I(icon)).size(12.5));
  }

  render() {
    shared("cockpit.rev");
    const paneId = props()?.pane;
    const all = panes();
    const p = all.find((x) => x.pane === paneId);
    if (!p) return div();

    const base = theme();
    const bg = p.program_background;
    const t = bg ? programInk(base, bg) : base;

    const cleanRaw = p.title && p.title !== p.terminal && !/^t\d+$/.test(p.title) ? p.title : null;
    const name =
      p.name ||
      ((p.program?.agent || p.program?.shell) && p.program.name) ||
      cleanRaw ||
      p.program?.name ||
      "terminal";

    // Look up live request / repo delta for this pane!
    const activeSp = spaces().find((s) => s.tabs.some((tb) => tb.id === p.tab));
    const on = activeSp?.machine ?? null;
    const root = p.cwd ? getRootFor(p.cwd, on) : null;
    const repo = root ? getRepo(root, on) : null;
    const rec = p.terminal ? getAgentRecord(p.terminal) : null;
    const req = getLatestMeaningfulReq(rec);
    const extFiles = p.terminal ? getAgentExternalFiles(p.terminal) : [];

    const reqCount = req?.files?.length ?? 0;
    const wtCount = (repo?.files?.length ?? 0) + (repo?.isNonGit ? 0 : extFiles.length);
    const extAdd = repo?.isNonGit ? 0 : extFiles.reduce((s, f) => s + (f.add ?? 0), 0);
    const extDel = repo?.isNonGit ? 0 : extFiles.reduce((s, f) => s + (f.del ?? 0), 0);
    const hasDelta = reqCount > 0 || wtCount > 0;
    const dFiles = reqCount > 0 ? reqCount : wtCount;
    const dAdd = reqCount > 0 ? req.totalAdd : (repo?.totalAdd ?? 0) + extAdd;
    const dDel = reqCount > 0 ? req.totalDel : (repo?.totalDel ?? 0) + extDel;

    return h_flex()
      .id(`cp-head-${paneId}`)
      .size_full()
      .px(12)
      .gap(8)
      .items_center()
      .when(!bg, (e) => e.bg(t.background).border_b(1).border_color(t.border))
      .text_size(12)
      .on_hover((h, cx) => {
        this.hovered = h;
        cx.notify();
      })
      .on_click(() => run("pane.focus", { pane: paneId }))
      .child(div().flex_none().opacity(p.focused || bg ? 1 : 0.65).child(progIcon(p.program, 13, p.focused ? t.accent : t.dim)))
      .child(
        div()
          .flex_none()
          .max_w(220)
          .truncate()
          .font_semibold()
          .text_color(p.focused ? t.foreground : t.muted)
          .child(name)
      )
      .when(p.zoomed, (e) =>
        e.child(
          h_flex()
            .id(`cp-zoomed-${paneId}`)
            .flex_none()
            .h(19)
            .px(6)
            .gap(4)
            .items_center()
            .rounded(5)
            .bg(t.accent + "24")
            .text_size(10.5)
            .font_semibold()
            .text_color(t.accent)
            .cursor_pointer()
            .hover((s) => s.bg(t.accent + "38"))
            .on_mouse_down("left", stop)
            .on_click((_ev, cx) => {
              cx.stop_propagation();
              run("pane.zoom", { pane: paneId });
            })
            .child(svg(I("unzoom")).size(11))
            .child(`Zoomed · ${all.filter((o) => o.tab === p.tab).length}`)
        )
      )
      .child(
        div()
          .flex_1()
          .min_w(0)
          .truncate()
          .text_size(11.5)
          .text_color(t.dim)
          .child(p.branch ? `${shortCwd(p.cwd)}  ·  ${p.branch}` : shortCwd(p.cwd))
      )
      // Inline Changes Pill (1-click opens Request/Tree Diff Inspector!)
      .when(hasDelta && !bg, (e) =>
        e.child(
          h_flex()
            .id(`cp-chg-${paneId}`)
            .h(20)
            .px(7)
            .gap(5)
            .flex_none()
            .items_center()
            .rounded(5)
            .cursor_pointer()
            .bg(base.surface)
            .border_1()
            .border_color(reqCount > 0 ? "#98971a55" : base.border)
            .hover((s) => s.bg(base.selected))
            .on_mouse_down("left", stop)
            .on_click((_ev, cx) => {
              cx.stop_propagation();
              run("pane.focus", { pane: paneId });
              setShared("cockpit.inspect", {
                address: p.terminal,
                mode: reqCount > 0 ? "request" : "tree",
                reqId: reqCount > 0 ? req.id : null,
                at: Date.now(),
              });
              openRightTab("inspector-panel");
            })
            .tooltip(reqCount > 0 ? `Request #${req.num} changes — click to inspect` : "Uncommitted changes — click to inspect")
            .child(svg(I("diff")).size(10.5).text_color(reqCount > 0 ? base.accent : base.dim))
            .child(div().text_size(10.5).text_color(base.muted).child(`${dFiles}f`))
            .when(dAdd > 0, (a) => a.child(div().text_size(10.5).font_semibold().text_color("#b8bb26").child(`+${dAdd}`)))
            .when(dDel > 0, (a) => a.child(div().text_size(10.5).font_semibold().text_color("#fb4934").child(`-${dDel}`)))
        )
      )
      // Status Indicator
      .when(p.status === "working", (e) =>
        e.child(svg(I("spinner")).size(12).flex_none().text_color(t.working).spin(900))
      )
      .when(p.status === "blocked", (e) =>
        e.child(
          div()
            .flex_none()
            .px(6)
            .h(18)
            .flex()
            .items_center()
            .rounded(4)
            .bg(t.blocked + "28")
            .text_size(10.5)
            .font_semibold()
            .text_color(t.blocked)
            .child("Needs you")
        )
      )
      .when(p.status === "done", (e) =>
        e.child(div().w(7).h(7).flex_none().rounded(4).bg(t.done))
      )
      // Always-mounted Pane Actions (dimmed at rest, full opacity on hover — zero layout shift!)
      .child(
        h_flex()
          .flex_none()
          .items_center()
          .gap(2)
          .opacity(this.hovered ? 1 : 0.35)
          .child(this.btn(t, `cpr-${paneId}`, "split-right", "Split Right (⌘D)", "pane.split", { direction: "right", pane: paneId }))
          .child(this.btn(t, `cpd-${paneId}`, "split-down", "Split Down (⇧⌘D)", "pane.split", { direction: "down", pane: paneId }))
          .child(this.btn(t, `cpz-${paneId}`, p.zoomed ? "unzoom" : "zoom", p.zoomed ? "Unzoom Pane" : "Zoom Pane (⇧⌘⏎)", "pane.zoom", { pane: paneId }))
          .child(this.btn(t, `cpx-${paneId}`, "x", "Close Pane (⇧⌘W)", "pane.close", { pane: paneId }))
      );
  }
}
