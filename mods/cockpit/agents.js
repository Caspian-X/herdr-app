// All Open Agents sidebar: live fleet view with Urgency or Space grouping,
// quick filters (All / Active / Changed), live per-request & git change chips,
// nested sub-agents, pinning, right-click menu, and compact icon rail mode.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import {
  agents,
  terminals,
  spaces,
  run,
  theme,
  shared,
  setShared,
  setAgentOrder,
  layoutOptions,
  openOverlay,
  settings,
  checking,
} from "herdr";
import {
  I,
  stop,
  RANK,
  agentDisplayTitle,
  agentLocation,
  openRightTab,
  recordBodyHeight,
  duration,
  progIcon,
  layoutNode,
  statusColor,
} from "./helpers.js";
import { getAgentDelta } from "./tracker.js";

const SECTIONS = [
  { key: "blocked", label: "NEEDS YOU", rank: 4 },
  { key: "working", label: "WORKING", rank: 2 },
  { key: "done", label: "FINISHED", rank: 3 },
  { key: "idle", label: "IDLE", rank: 1 },
];

export class AgentsPanel {
  init(_p, cx) {
    this.width = 288;
    this.filter = localStorage.getItem("cockpit.agents.filter") ?? "all"; // all | active | changed
    this.groupOverride = localStorage.getItem("cockpit.agents.group") ?? null; // null -> follow layoutOptions
    this.folded = new Set();
    this.hover = null;
    if (checking()) return;
    // Update elapsed minutes smoothly every 30s without wasting battery.
    cx.timer.every(30_000, (cx) => cx.notify());
  }

  grouping() {
    return this.groupOverride ?? layoutOptions().agent_grouping ?? "urgency";
  }

  toggleGrouping(cx) {
    const next = this.grouping() === "urgency" ? "space" : "urgency";
    this.groupOverride = next;
    localStorage.setItem("cockpit.agents.group", next);
    cx.notify();
  }

  setFilter(f, cx) {
    this.filter = f;
    localStorage.setItem("cockpit.agents.filter", f);
    cx.notify();
  }

  toggleRail() {
    const node = layoutNode("sidebar");
    const curW = node?.size?.px ?? this.width;
    const isRail = curW < 150;
    if (!isRail) setShared("cockpit.sidebar.width", curW);
    run("layout.resize", {
      id: "sidebar",
      px: isRail ? (shared("cockpit.sidebar.width") ?? 288) : 64,
    });
  }

  focusAgent(a, openChanges = false) {
    run("agent.focus", { terminal: a.address });
    if (openChanges) {
      setShared("cockpit.inspect", { address: a.address, mode: "request", at: Date.now() });
      openRightTab("inspector-panel");
    }
  }

  openContextMenu(a, e) {
    const pos = e?.position;
    openOverlay({
      mod: "cockpit",
      kind: "popup",
      width: 224,
      height: 230,
      at: pos ? { x: pos.x + 4, y: pos.y + 4 } : "pointer",
      props: { part: "agentmenu", address: a.address, pane: a.pane, pinned: !!a.pinned },
    });
  }

  subAgentsMap(listedSet) {
    const map = new Map();
    for (const term of terminals()) {
      if (term.state !== "live" || !term.parent) continue;
      // Only show sub-agents that don't already have their own top-level agent card.
      if (listedSet.has(term.address)) continue;
      const arr = map.get(term.parent) ?? [];
      arr.push(term);
      map.set(term.parent, arr);
    }
    return map;
  }

  // --- Compact Rail (< 150px) ---
  renderRail(list, t) {
    return v_flex()
      .id("cockpit-agents-rail")
      .size_full()
      .bg(t.background)
      .py(8)
      .gap(6)
      .items_center()
      .child(
        h_flex()
          .id("rail-expand")
          .w(36)
          .h(28)
          .flex_none()
          .items_center()
          .justify_center()
          .rounded(6)
          .cursor_pointer()
          .text_color(t.muted)
          .hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click(() => this.toggleRail())
          .tooltip("Expand Agents Panel")
          .child(svg(I("panel-left")).size(14))
      )
      .child(div().w(28).h(1).bg(t.border))
      .child(
        v_flex()
          .id("rail-list")
          .flex_1()
          .w_full()
          .overflow_y_scrollbar()
          .items_center()
          .gap(6)
          .py(2)
          .children(
            list.map((a) => {
              const delta = getAgentDelta(a);
              const color = statusColor(a.status, t);
              const hasChanges =
                (delta.latestReq?.files?.length ||
                  delta.repo?.files?.length ||
                  (delta.repo?.isNonGit ? 0 : delta.externalFiles?.length) ||
                  0) > 0;
              return h_flex()
                .id(`rail-ag-${a.address}`)
                .w(42)
                .h(40)
                .flex_none()
                .relative()
                .items_center()
                .justify_center()
                .rounded(8)
                .cursor_pointer()
                .bg(a.focused ? t.selected : t.surface)
                .border_1()
                .border_color(a.focused ? t.accent : a.status === "blocked" ? t.blocked : t.border)
                .hover((s) => s.bg(t.raised))
                .on_click(() => this.focusAgent(a, false))
                .on_mouse_down("right", (e, cx) => {
                  cx.stop_propagation();
                  this.openContextMenu(a, e);
                })
                .tooltip(`${agentDisplayTitle(a)} (${a.space_name}) · ${a.status}`)
                .child(progIcon(a.program, 17, a.focused ? t.foreground : t.muted))
                // Status indicator corner dot / spinner
                .child(
                  div()
                    .absolute()
                    .top(4)
                    .right(4)
                    .child(
                      a.status === "working"
                        ? svg(I("spinner")).size(9).text_color(t.working).spin(900)
                        : svg(I("dot")).size(8).text_color(color)
                    )
                )
                // Changes dot bottom-right
                .when(hasChanges, (e) =>
                  e.child(div().absolute().bottom(4).right(5).w(5).h(5).rounded(3).bg("#b8bb26"))
                );
            })
          )
      );
  }

  // --- Full Agent Card ---
  renderCard(a, kids, t, compact) {
    const loc = agentLocation(a);
    const delta = getAgentDelta(a);
    const title = agentDisplayTitle(a);
    const color = statusColor(a.status, t);
    const hov = this.hover === a.address;
    const elapsed = a.since ? duration(Date.now() - a.since) : "";

    const req = delta.latestReq;
    const reqFiles = req?.files?.length ?? 0;
    const extFiles = delta.repo?.isNonGit ? [] : delta.externalFiles ?? [];
    const wtFiles = (delta.repo?.files?.length ?? 0) + extFiles.length;
    const hasReqChanges = reqFiles > 0;
    const hasWtChanges = wtFiles > 0;

    const statusBadge =
      a.status === "working"
        ? h_flex()
            .gap(4)
            .items_center()
            .px(5)
            .h(17)
            .rounded(4)
            .bg("#83a59822")
            .child(svg(I("spinner")).size(10).text_color(t.working).spin(900))
            .child(div().text_size(10).font_semibold().text_color(t.working).child(elapsed || "working"))
        : a.status === "blocked"
        ? h_flex()
            .gap(4)
            .items_center()
            .px(5)
            .h(17)
            .rounded(4)
            .bg("#fe801926")
            .child(svg(I("dot")).size(7).text_color(t.blocked).loop("opacity", { from: 0.4, to: 1, period: 1000 }))
            .child(div().text_size(10).font_semibold().text_color(t.blocked).child("Needs you"))
        : a.status === "done"
        ? h_flex()
            .gap(4)
            .items_center()
            .px(5)
            .h(17)
            .rounded(4)
            .bg("#b8bb2622")
            .child(svg(I("check")).size(10).text_color(t.done))
            .child(div().text_size(10).font_semibold().text_color(t.done).child("Done"))
        : elapsed
        ? div().text_size(10).text_color(t.dim).child(elapsed)
        : null;

    const card = v_flex()
      .id(`ag-${a.address}`)
      .flex_1()
      .min_w(0)
      .rounded(8)
      .cursor_pointer()
      .bg(a.focused ? "#2d2b29" : t.surface)
      .border_1()
      .border_color(a.focused ? "#fabd2f99" : a.status === "blocked" ? "#fe801970" : t.border)
      .hover((s) => s.bg(a.focused ? "#32302e" : t.hover))
      .px(9)
      .py(compact ? 6 : 8)
      .gap(compact ? 4 : 5)
      .on_hover((h, cx) => {
        this.hover = h ? a.address : this.hover === a.address ? null : this.hover;
        cx.notify();
      })
      .on_click(() => this.focusAgent(a, false))
      .on_mouse_down("right", (e, cx) => {
        cx.stop_propagation();
        this.openContextMenu(a, e);
      })
      // Row 1: Program Icon + Title + Pin + Status Badge
      .child(
        h_flex()
          .w_full()
          .gap(6)
          .items_center()
          .child(progIcon(a.program, 14, a.focused ? t.foreground : t.muted))
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_size(12.5)
              .font_semibold()
              .text_color(a.focused ? "#fbf1c7" : t.foreground)
              .child(title)
          )
          .when(a.pinned, (e) => e.child(svg(I("pin")).size(11).flex_none().text_color(t.accent)))
          .when(Boolean(statusBadge), (e) => e.child(statusBadge))
      )
      // Row 2: Space + Branch metadata
      .child(
        h_flex()
          .w_full()
          .gap(6)
          .items_center()
          .text_size(11)
          .text_color(t.dim)
          .child(div().truncate().text_color(t.muted).child(loc.spaceName || "space"))
          .when(Boolean(delta.branch), (e) =>
            e.child(
              h_flex()
                .flex_1()
                .min_w(0)
                .gap(3)
                .items_center()
                .child(svg(I("branch")).size(10).flex_none().text_color(t.dim))
                .child(div().truncate().text_color(t.dim).child(delta.branch))
            )
          )
          .when(hov, (e) =>
            e.child(
              h_flex()
                .id(`ag-diff-btn-${a.address}`)
                .h(18)
                .px(5)
                .gap(3)
                .flex_none()
                .items_center()
                .rounded(4)
                .bg(t.selected)
                .text_color(t.accent)
                .hover((s) => s.bg(t.input))
                .on_mouse_down("left", stop)
                .on_click((_ev, cx) => {
                  cx.stop_propagation();
                  this.focusAgent(a, true);
                })
                .tooltip("Inspect this agent's changes")
                .child(svg(I("diff")).size(10))
                .child(div().text_size(10).font_medium().child("Diff"))
            )
          )
      );

    // Row 3: Live Request / Working Tree Delta Strip (clickable straight to diff!)
    const showAutoLive = Boolean(req?.live && !req.manual);
    if (hasReqChanges || hasWtChanges || showAutoLive) {
      const extAdd = extFiles.reduce((s, f) => s + (f.add ?? 0), 0);
      const extDel = extFiles.reduce((s, f) => s + (f.del ?? 0), 0);
      const add = hasReqChanges ? req.totalAdd : (delta.repo?.totalAdd ?? 0) + extAdd;
      const del = hasReqChanges ? req.totalDel : (delta.repo?.totalDel ?? 0) + extDel;
      const fileCount = hasReqChanges ? reqFiles : wtFiles;
      const label = hasReqChanges
        ? `${req.manual ? "Base" : "Req"} #${req.num}${showAutoLive ? " · running" : ""}`
        : showAutoLive
        ? `Req #${req.num} · running`
        : delta.repo?.isNonGit
        ? "Touched Files"
        : "Working Tree";

      card.child(
        h_flex()
          .id(`ag-chg-${a.address}`)
          .w_full()
          .h(22)
          .px(7)
          .gap(6)
          .items_center()
          .rounded(5)
          .bg("#1d2021")
          .border_1()
          .border_color(hasReqChanges ? "#98971a44" : t.border)
          .hover((s) => s.bg("#242728").border_color("#504945"))
          .on_mouse_down("left", stop)
          .on_click((_ev, cx) => {
            cx.stop_propagation();
            setShared("cockpit.inspect", {
              address: a.address,
              mode: hasReqChanges ? "request" : "tree",
              reqId: hasReqChanges ? req.id : null,
              at: Date.now(),
            });
            run("agent.focus", { terminal: a.address });
            openRightTab("inspector-panel");
          })
          .tooltip("Click to inspect these file changes")
          .child(svg(I("diff")).size(10).flex_none().text_color(hasReqChanges ? t.accent : t.dim))
          .child(div().flex_1().truncate().text_size(10.5).text_color(t.muted).child(label))
          .when(fileCount > 0, (e) =>
            e
              .child(div().text_size(10.5).text_color(t.dim).child(`${fileCount}f`))
              .when(add > 0, (x) => x.child(div().text_size(10.5).font_semibold().text_color("#b8bb26").child(`+${add}`)))
              .when(del > 0, (x) => x.child(div().text_size(10.5).font_semibold().text_color("#fb4934").child(`-${del}`)))
          )
      );
    }

    // Nested Sub-Agents / Helpers
    if (kids && kids.length > 0) {
      card.child(
        v_flex()
          .w_full()
          .mt(2)
          .pt(4)
          .border_t(1)
          .border_color(t.border)
          .gap(3)
          .children(
            kids.map((k) => {
              const ks = k.status === "error" ? "blocked" : k.status === "done" ? "idle" : k.status;
              return h_flex()
                .id(`kid-${k.address}`)
                .h(22)
                .px(6)
                .gap(5)
                .items_center()
                .rounded(4)
                .bg("#1d2021")
                .hover((s) => s.bg(t.raised))
                .on_mouse_down("left", stop)
                .on_click((_ev, cx) => {
                  cx.stop_propagation();
                  run("terminal.peek", { terminal: k.address });
                })
                .tooltip("Sub-agent — click to peek")
                .child(
                  ks === "working"
                    ? svg(I("spinner")).size(9).flex_none().text_color(t.working).spin(900)
                    : svg(I("dot")).size(7).flex_none().text_color(statusColor(ks, t))
                )
                .child(
                  div()
                    .flex_1()
                    .truncate()
                    .text_size(10.5)
                    .text_color(t.muted)
                    .child(k.name || k.program?.name || k.address)
                )
                .child(svg(I("eye")).size(10).flex_none().text_color(t.dim));
            })
          )
      );
    }

    // Status bar sits just outside the left edge of the card.
    return h_flex()
      .w_full()
      .items_stretch()
      .gap(5)
      .child(
        v_flex()
          .w(3)
          .py(5)
          .flex_none()
          .child(div().w_full().flex_1().rounded(2).bg(a.focused ? t.accent : color))
      )
      .child(card);
  }

  render(cx) {
    shared("cockpit.rev");
    const t = theme();
    const all = agents();
    const listedSet = new Set(all.map((a) => a.address));
    const kidsMap = this.subAgentsMap(listedSet);
    const compact = layoutOptions().compact_cards === true;

    // Filter agents
    const filtered = all.filter((a) => {
      if (this.filter === "active") return a.status === "working" || a.status === "blocked" || a.status === "done";
      if (this.filter === "changed") {
        const d = getAgentDelta(a);
        return (d.latestReq?.files?.length || d.repo?.files?.length || (d.repo?.isNonGit ? 0 : d.externalFiles?.length) || 0) > 0;
      }
      return true;
    });

    // Sort agents cleanly and publish navigation order for cmd-] / cmd-[!
    const sortByUrgency = (arr) =>
      [...arr].sort(
        (a, b) =>
          (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) ||
          (RANK[b.status] ?? 0) - (RANK[a.status] ?? 0) ||
          (b.seq ?? 0) - (a.seq ?? 0)
      );

    const ordered = sortByUrgency(filtered);
    if (!checking()) setAgentOrder(ordered.map((a) => a.address));

    const nodeW = layoutNode("sidebar")?.size?.px ?? this.width;
    const isRail = nodeW < 150;

    const root = v_flex()
      .id("cockpit-agents")
      .size_full()
      .min_h(0)
      .bg(t.background)
      .on_size_change((size, cx) => {
        if (size?.height) recordBodyHeight(size.height);
        const w = size.width / (settings().zoom ?? 1);
        if (Math.abs(w - this.width) > 2) {
          this.width = w;
          cx.notify();
        }
      });

    if (isRail) return root.child(this.renderRail(ordered, t));

    const grouping = this.grouping();
    const pinned = ordered.filter((a) => a.pinned);
    const unpinned = ordered.filter((a) => !a.pinned);

    const groups = [];
    if (pinned.length) {
      groups.push({ id: "pinned", label: "PINNED", items: pinned, accent: t.accent });
    }
    if (grouping === "space") {
      const bySpace = new Map();
      for (const a of unpinned) {
        const arr = bySpace.get(a.space) ?? [];
        arr.push(a);
        bySpace.set(a.space, arr);
      }
      for (const s of spaces()) {
        const items = bySpace.get(s.id);
        if (items?.length) groups.push({ id: `sp-${s.id}`, label: s.name.toUpperCase(), items, accent: t.muted });
      }
    } else {
      for (const sec of SECTIONS) {
        const items = unpinned.filter((a) => a.status === sec.key);
        if (items.length) {
          groups.push({
            id: sec.key,
            label: sec.label,
            items,
            accent: statusColor(sec.key, t),
          });
        }
      }
    }

    const filterPill = (id, label, count) => {
      const on = this.filter === id;
      return h_flex()
        .id(`af-${id}`)
        .h(22)
        .px(7)
        .gap(4)
        .items_center()
        .rounded(5)
        .cursor_pointer()
        .bg(on ? t.selected : "#00000000")
        .text_color(on ? t.foreground : t.dim)
        .hover((s) => s.bg(on ? t.selected : t.hover).text_color(t.foreground))
        .on_click((_e, cx) => this.setFilter(id, cx))
        .child(div().text_size(11).when(on, (e) => e.font_semibold()).child(label))
        .when(count > 0, (e) =>
          e.child(div().text_size(10).text_color(on ? t.accent : t.dim).child(String(count)))
        );
    };

    const activeCount = all.filter((a) => a.status !== "idle").length;
    const changedCount = all.filter((a) => {
      const d = getAgentDelta(a);
      return (d.latestReq?.files?.length || d.repo?.files?.length || (d.repo?.isNonGit ? 0 : d.externalFiles?.length) || 0) > 0;
    }).length;

    return root
      // Panel Header
      .child(
        h_flex()
          .h(36)
          .flex_none()
          .px(10)
          .gap(6)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .child(svg(I("bot")).size(14).text_color(t.accent))
          .child(div().text_size(11.5).font_semibold().text_color(t.foreground).child("ALL AGENTS"))
          .child(
            div()
              .px(5)
              .h(16)
              .flex()
              .items_center()
              .rounded(4)
              .bg(t.surface)
              .text_size(10.5)
              .font_semibold()
              .text_color(t.muted)
              .child(String(all.length))
          )
          .child(div().flex_1())
          .child(
            h_flex()
              .id("ag-group-toggle")
              .w(24)
              .h(24)
              .items_center()
              .justify_center()
              .rounded(5)
              .cursor_pointer()
              .text_color(t.dim)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => this.toggleGrouping(cx))
              .tooltip(grouping === "urgency" ? "Grouped by Urgency (click for Space)" : "Grouped by Space (click for Urgency)")
              .child(svg(I(grouping === "urgency" ? "clock" : "layers")).size(13))
          )
          .child(
            h_flex()
              .id("ag-rail-btn")
              .w(24)
              .h(24)
              .items_center()
              .justify_center()
              .rounded(5)
              .cursor_pointer()
              .text_color(t.dim)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click(() => this.toggleRail())
              .tooltip("Fold to Icon Rail")
              .child(svg(I("panel-left")).size(13))
          )
      )
      // Quick Filter Bar
      .child(
        h_flex()
          .h(32)
          .flex_none()
          .px(8)
          .gap(3)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .child(filterPill("all", "All", all.length))
          .child(filterPill("active", "Active", activeCount))
          .child(filterPill("changed", "Changed", changedCount))
      )
      // Agent Groups List
      .child(
        v_flex()
          .id("agents-scroll")
          .flex_1()
          .min_h(0)
          .overflow_y_scrollbar()
          .p(8)
          .gap(10)
          .when(ordered.length === 0, (el) =>
            el.child(
              v_flex()
                .py(28)
                .px(12)
                .gap(8)
                .items_center()
                .child(svg(I("bot")).size(24).text_color(t.dim))
                .child(
                  div()
                    .text_size(12)
                    .text_color(t.muted)
                    .child(
                      all.length === 0
                        ? "No open agents yet"
                        : `No ${this.filter} agents`
                    )
                )
                .when(all.length === 0, (b) =>
                  b.child(
                    h_flex()
                      .id("empty-launch-agent")
                      .mt(4)
                      .h(26)
                      .px(10)
                      .gap(5)
                      .items_center()
                      .rounded(6)
                      .cursor_pointer()
                      .bg(t.selected)
                      .text_color(t.accent)
                      .text_size(11.5)
                      .font_medium()
                      .hover((s) => s.bg(t.input))
                      .on_click((e) => {
                        const pos = e?.position;
                        openOverlay({
                          mod: "cockpit",
                          kind: "popup",
                          width: 248,
                          height: 340,
                          at: pos ? { x: pos.x, y: pos.y + 8 } : "pointer",
                          props: { part: "newmenu" },
                        });
                      })
                      .child(svg(I("plus")).size(12))
                      .child("Launch Agent")
                  )
                )
            )
          )
          .children(
            groups.map((g) => {
              const folded = this.folded.has(g.id);
              return v_flex()
                .gap(5)
                .child(
                  h_flex()
                    .id(`grp-${g.id}`)
                    .h(20)
                    .px(4)
                    .gap(5)
                    .items_center()
                    .cursor_pointer()
                    .text_color(t.dim)
                    .hover((s) => s.text_color(t.muted))
                    .on_click((_e, cx) => {
                      if (folded) this.folded.delete(g.id);
                      else this.folded.add(g.id);
                      cx.notify();
                    })
                    .child(svg(I(folded ? "chevron-right" : "chevron-down")).size(11))
                    .child(
                      div()
                        .text_size(10)
                        .font_semibold()
                        .text_color(g.accent)
                        .child(g.label)
                    )
                    .child(div().text_size(10).text_color(t.dim).child(`(${g.items.length})`))
                )
                .when(!folded, (el) =>
                  el.children(g.items.map((a) => this.renderCard(a, kidsMap.get(a.address), t, compact)))
                );
            })
          )
      );
  }
}
