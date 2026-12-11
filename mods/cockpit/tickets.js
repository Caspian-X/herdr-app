// Jira Tickets Side Panel & Multi-Select Filter Popups for Gruvbox Cockpit.
// Fetches strictly on manual refresh, board save, or opening a ticket for editing.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, InputState, Input } from "gpui-base";
import {
  props,
  run,
  theme,
  shared,
  openOverlay,
  closeOverlay,
  notify,
  checking,
} from "herdr";
import { I, stop, layoutNode, relTime } from "./helpers.js";
import * as J from "./jira.js";
import { openTicketEditorWindow } from "./ticket_editor.js";

function openTicketEditor(issue) {
  openTicketEditorWindow(issue.key);
}

// --- Main Right-Drawer Tickets Panel ---

export class TicketsPanel {
  init(_p, cx) {
    this.tab = localStorage.getItem("cockpit.tickets.tab") || "my"; // my | created | team
    if (!["my", "created", "team"].includes(this.tab)) this.tab = "my";
    this.searchQuery = "";
    this.searchFocused = false;
    this.boardFocused = false;
    this.savingBoard = false;
    this.boardError = null;
    this.selectedKey = null;
    this.hoverKey = null;
    this.collapsedGroups = new Set();

    const cfg = J.getJiraConfig();
    this.showConfig = !cfg.boardId && !cfg.projectKey;
    this.scopeToProject = cfg.scopeToProject !== false;

    this.searchInput = InputState.new({ placeholder: "Filter key, summary, epic, assignee…" });
    this.searchInput.on("change", (_e, cx) => {
      this.searchQuery = this.searchInput.value();
      cx.notify();
    });
    this.searchInput.on("focus", (_e, cx) => {
      this.searchFocused = true;
      cx.notify();
    });
    this.searchInput.on("blur", (_e, cx) => {
      this.searchFocused = false;
      cx.notify();
    });

    this.boardInput = InputState.new({
      placeholder: "Paste Jira board URL, board ID, or project key…",
      value: cfg.boardUrl || (cfg.boardId ? String(cfg.boardId) : cfg.projectKey || ""),
    });
    this.boardInput.on("focus", (_e, cx) => {
      this.boardFocused = true;
      cx.notify();
    });
    this.boardInput.on("blur", (_e, cx) => {
      this.boardFocused = false;
      cx.notify();
    });
    this.boardInput.on("submit", (_e, cx) => {
      this.saveBoard(cx);
    });
  }

  close() {
    try {
      this.searchInput?.release?.();
      this.boardInput?.release?.();
    } catch {
      // ignore
    }
  }

  setTab(next, cx) {
    if (this.tab === next) return;
    this.tab = next;
    try {
      localStorage.setItem("cockpit.tickets.tab", next);
    } catch {
      // ignore
    }
    cx?.notify?.();
  }

  toggleWidth() {
    const node = layoutNode("inspector");
    const w = node?.size?.px ?? 420;
    run("layout.resize", { id: "inspector", px: w >= 600 ? 420 : 720 });
  }

  doRefresh(cx) {
    if (checking()) return;
    cx.spawn(async (cx) => {
      await J.refreshTab(this.tab);
      cx.notify();
    });
  }

  saveBoard(cx) {
    if (this.savingBoard || checking()) return;
    const raw = (this.boardInput.value() ?? "").trim();
    this.savingBoard = true;
    this.boardError = null;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        if (!raw) {
          J.saveJiraConfig({
            boardUrl: "",
            boardId: null,
            boardName: "",
            projectKey: "",
            scopeToProject: false,
          });
          this.scopeToProject = false;
          this.showConfig = false;
          notify({ title: "Jira board cleared", body: "Using all projects", level: "info", timeout: 2200 });
        } else {
          const cfg = await J.configureBoardFromInput(raw, this.scopeToProject);
          this.showConfig = false;
          const desc = cfg.boardName
            ? `${cfg.boardName}${cfg.projectKey ? ` (${cfg.projectKey})` : ""}`
            : cfg.boardId
            ? `Board #${cfg.boardId}`
            : cfg.projectKey || "Configured";
          notify({ title: "Jira board saved", body: desc, level: "success", timeout: 2400 });
        }
        await J.refreshTab(this.tab);
      } catch (e) {
        this.boardError = String(e?.message ?? e);
      } finally {
        this.savingBoard = false;
        cx.notify();
      }
    });
  }

  openFilterPopup(kind, e) {
    if (kind === "people" && J.jiraStore.boardPeopleAt === 0 && !checking()) {
      const cfg = J.getJiraConfig();
      if (cfg.projectKey) J.fetchBoardDirectory(cfg);
    }
    const pos = e?.position;
    const widths = { people: 250, statuses: 240, sprints: 260, more: 260 };
    const w = widths[kind] ?? 240;
    const h = kind === "more" ? 340 : 280;
    openOverlay({
      mod: "cockpit",
      kind: "popup",
      width: w,
      height: h,
      at: pos ? { x: Math.max(8, pos.x - 16), y: pos.y + 14 } : "pointer",
      props: { part: "ticketfilter", kind, width: w, height: h, tab: this.tab },
    });
  }

  iconBtn(id, icon, tip, onClick, t, { spinning = false, active = false } = {}) {
    return h_flex()
      .id(id)
      .w(24)
      .h(24)
      .flex_none()
      .items_center()
      .justify_center()
      .rounded(5)
      .cursor_pointer()
      .bg(active ? t.selected : "#00000000")
      .text_color(active ? t.accent : t.muted)
      .hover((s) => s.bg(t.surface).text_color(t.foreground))
      .on_mouse_down("left", stop)
      .on_click((_e, cx) => onClick(cx))
      .tooltip(tip)
      .child(
        svg(I(icon))
          .size(13)
          .when(spinning, (s) => s.spin(900))
      );
  }

  filterPill(id, label, count, kind, t) {
    const on = count > 0;
    return h_flex()
      .id(id)
      .h(22)
      .px(7)
      .gap(4)
      .flex_none()
      .items_center()
      .rounded(5)
      .cursor_pointer()
      .bg(on ? "#fabd2f1e" : t.surface)
      .border_1()
      .border_color(on ? "#fabd2f66" : t.border)
      .hover((s) => s.bg(on ? "#fabd2f2c" : t.raised))
      .on_mouse_down("left", (e, cx) => {
        cx.stop_propagation();
        this.openFilterPopup(kind, e);
      })
      .child(
        div()
          .text_size(11)
          .font_medium()
          .text_color(on ? "#fabd2f" : t.muted)
          .child(label)
      )
      .when(on, (el) =>
        el.child(
          div()
            .px(4)
            .h(14)
            .flex()
            .items_center()
            .rounded(3)
            .bg("#1d2021")
            .text_size(9.5)
            .font_semibold()
            .text_color("#fabd2f")
            .child(String(count))
        )
      )
      .child(svg(I("chevron-down")).size(10).text_color(on ? "#fabd2f" : t.dim));
  }

  renderBoardConfig(cfg, t) {
    const auth = J.jiraStore.auth;
    return v_flex()
      .flex_none()
      .px(10)
      .py(8)
      .gap(7)
      .bg("#191b1c")
      .border_b(1)
      .border_color(t.border)
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .child(
            div()
              .text_size(10.5)
              .font_semibold()
              .text_color(t.muted)
              .child("BOARD CONFIG (LOCAL ONLY — NOT IN GIT)")
          )
          .when(Boolean(cfg.boardId || cfg.projectKey), (el) =>
            el.child(
              div()
                .id("jira-cfg-close")
                .px(5)
                .py(1)
                .rounded(4)
                .cursor_pointer()
                .text_size(10.5)
                .text_color(t.dim)
                .hover((s) => s.bg(t.surface).text_color(t.foreground))
                .on_click((_e, cx) => {
                  this.showConfig = false;
                  cx.notify();
                })
                .child("Hide")
            )
          )
      )
      .child(
        div()
          .id("jira-board-input-wrap")
          .w_full()
          .px(8)
          .py(5)
          .rounded(5)
          .bg(t.surface)
          .border_1()
          .border_color(this.boardFocused ? t.accent : t.input)
          .cursor_text()
          .on_mouse_down("left", (_e, cx) => {
            cx.stop_propagation();
            this.boardInput.focus();
          })
          .child(Input.new(this.boardInput).w_full().text_size(11.5).text_color(t.foreground))
      )
      .child(
        div()
          .text_size(10.5)
          .text_color(t.dim)
          .child("Paste full Jira board URL (e.g. …/projects/KEY/boards/123), board ID, or project key.")
      )
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .gap(6)
          .child(
            h_flex()
              .id("jira-scope-toggle")
              .gap(5)
              .items_center()
              .cursor_pointer()
              .on_click((_e, cx) => {
                this.scopeToProject = !this.scopeToProject;
                cx.notify();
              })
              .child(
                h_flex()
                  .w(14)
                  .h(14)
                  .items_center()
                  .justify_center()
                  .rounded(3)
                  .bg(this.scopeToProject ? t.accent : t.surface)
                  .border_1()
                  .border_color(this.scopeToProject ? t.accent : t.border)
                  .when(this.scopeToProject, (el) => el.child(svg(I("check")).size(10).text_color("#1d2021")))
              )
              .child(div().text_size(11).text_color(t.muted).child("Scope queries to board project"))
          )
          .child(
            h_flex()
              .gap(5)
              .when(Boolean(cfg.boardId || cfg.projectKey), (el) =>
                el.child(
                  h_flex()
                    .id("jira-cfg-clear")
                    .h(24)
                    .px(8)
                    .items_center()
                    .rounded(5)
                    .cursor_pointer()
                    .bg(t.surface)
                    .border_1()
                    .border_color(t.border)
                    .text_size(11)
                    .text_color(t.muted)
                    .hover((s) => s.bg(t.raised).text_color(t.foreground))
                    .on_click((_e, cx) => {
                      this.boardInput.set_value("");
                      J.clearJiraConfig();
                      this.boardError = null;
                      cx.notify();
                    })
                    .child("Reset")
                )
              )
              .child(
                h_flex()
                  .id("jira-cfg-save")
                  .h(24)
                  .px(10)
                  .gap(5)
                  .items_center()
                  .rounded(5)
                  .cursor_pointer()
                  .bg("#fabd2f28")
                  .border_1()
                  .border_color("#fabd2f80")
                  .hover((s) => s.bg("#fabd2f3a"))
                  .on_click((_e, cx) => this.saveBoard(cx))
                  .when(this.savingBoard, (el) => el.child(svg(I("spinner")).size(11).text_color("#fabd2f").spin(900)))
                  .child(
                    div()
                      .text_size(11)
                      .font_semibold()
                      .text_color("#fabd2f")
                      .child(this.savingBoard ? "Connecting…" : "Save & Fetch")
                  )
              )
          )
      )
      .when(Boolean(auth.checked && auth.authenticated), (el) =>
        el.child(
          div()
            .text_size(10)
            .text_color("#b8bb26")
            .truncate()
            .child(`acli connected: ${auth.site}${auth.email ? ` (${auth.email})` : ""}`)
        )
      )
      .when(Boolean(this.boardError), (el) =>
        el.child(div().text_size(11).text_color("#fb4934").child(this.boardError))
      );
  }

  renderTicketRow(issue, t) {
    const selected = this.selectedKey === issue.key;
    const hovered = this.hoverKey === issue.key;
    const sc = J.statusColors(issue.statusCategory, issue.status);
    const tc = J.issueTypeColor(issue.issueType);
    const pc = J.priorityColor(issue.priority);

    return v_flex()
      .id(`tkt-${issue.key}`)
      .px(10)
      .py(7)
      .gap(4)
      .flex_none()
      .cursor_pointer()
      .border_b(1)
      .border_color("#282828")
      .bg(selected ? t.selected : hovered ? t.surface : "#00000000")
      .on_hover((h, cx) => {
        this.hoverKey = h ? issue.key : this.hoverKey === issue.key ? null : this.hoverKey;
        cx.notify();
      })
      .on_click((e, cx) => {
        this.selectedKey = issue.key;
        cx.notify();
        if (e.click_count >= 2) {
          openTicketEditor(issue);
        }
      })
      // Top meta row: Type dot + Key + Priority + Status badge + hover quick buttons
      .child(
        h_flex()
          .items_center()
          .gap(6)
          .child(div().w(6).h(6).rounded(3).flex_none().bg(tc).tooltip(issue.issueType || "Issue"))
          .child(
            div()
              .flex_none()
              .text_size(11.5)
              .font_semibold()
              .text_color(t.accent)
              .child(issue.key)
          )
          .when(Boolean(issue.priority), (el) =>
            el.child(
              div()
                .flex_none()
                .text_size(10)
                .text_color(pc)
                .child(issue.priority)
            )
          )
          .child(div().flex_1())
          .when(hovered || selected, (el) =>
            el.child(
              h_flex()
                .gap(3)
                .flex_none()
                .child(
                  h_flex()
                    .id(`tkt-open-${issue.key}`)
                    .w(20)
                    .h(18)
                    .items_center()
                    .justify_center()
                    .rounded(4)
                    .cursor_pointer()
                    .text_color(t.muted)
                    .hover((s) => s.bg(t.raised).text_color(t.foreground))
                    .on_mouse_down("left", stop)
                    .on_click((_e, cx) => {
                      cx.stop_propagation();
                      openTicketEditor(issue);
                    })
                    .tooltip("Open Ticket Editor")
                    .child(svg(I("expand")).size(11))
                )
                .child(
                  h_flex()
                    .id(`tkt-web-${issue.key}`)
                    .w(20)
                    .h(18)
                    .items_center()
                    .justify_center()
                    .rounded(4)
                    .cursor_pointer()
                    .text_color(t.muted)
                    .hover((s) => s.bg(t.raised).text_color(t.foreground))
                    .on_mouse_down("left", stop)
                    .on_click((_e, cx) => {
                      cx.stop_propagation();
                      J.openTicketInBrowser(issue.key);
                    })
                    .tooltip("Open in Browser")
                    .child(svg(I("external-link")).size(11))
                )
            )
          )
          .child(
            div()
              .flex_none()
              .px(6)
              .h(17)
              .flex()
              .items_center()
              .rounded(4)
              .bg(sc.bg)
              .border_1()
              .border_color(sc.border)
              .text_size(10)
              .font_semibold()
              .text_color(sc.fg)
              .child(issue.status)
          )
      )
      // Summary
      .child(
        div()
          .text_size(12)
          .text_color(selected ? "#fbf1c7" : t.foreground)
          .overflow_hidden()
          .max_h(36)
          .child(issue.summary || "(No summary)")
      )
      // Bottom row: Assignee + clickable Epic pill + Issue Type
      .child(
        h_flex()
          .items_center()
          .gap(6)
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_size(10.5)
              .text_color(issue.assignee ? t.muted : t.dim)
              .child(issue.assignee ? issue.assignee.displayName : "Unassigned")
          )
          .when(Boolean(issue.epic), (el) =>
            el.child(
              h_flex()
                .id(`tkt-epic-${issue.key}`)
                .max_w(165)
                .h(17)
                .px(5)
                .gap(3)
                .flex_none()
                .items_center()
                .rounded(4)
                .cursor_pointer()
                .bg("#d3869b1e")
                .border_1()
                .border_color("#d3869b55")
                .hover((s) => s.bg("#d3869b34"))
                .on_mouse_down("left", stop)
                .on_click((_e, cx) => {
                  cx.stop_propagation();
                  J.openTicketInBrowser(issue.epic.key);
                })
                .tooltip(`Open Epic in Jira: ${issue.epic.key} — ${issue.epic.summary}`)
                .child(
                  div()
                    .truncate()
                    .text_size(9.5)
                    .font_medium()
                    .text_color("#d3869b")
                    .child(issue.epic.summary || issue.epic.key)
                )
                .child(svg(I("external-link")).size(8.5).flex_none().text_color("#d3869b"))
            )
          )
          .when(Boolean(issue.issueType), (el) =>
            el.child(div().flex_none().text_size(10).text_color(t.dim).child(issue.issueType))
          )
      );
  }

  renderGroup(group, t) {
    const filtered = group.items.filter((it) => J.matchesFilters(it, this.searchQuery));
    if (filtered.length === 0 && (J.activeFilterCount() > 0 || this.searchQuery.trim())) {
      return null;
    }

    const collapsed = this.collapsedGroups.has(group.id);
    const isActive = group.state === "active";
    const isFuture = group.state === "future";
    const dates =
      group.startDate && group.endDate
        ? `${J.shortIsoDate(group.startDate)} – ${J.shortIsoDate(group.endDate)}`
        : "";

    return v_flex()
      .flex_none()
      .child(
        h_flex()
          .id(`grp-${this.tab}-${group.id}`)
          .h(28)
          .px(10)
          .gap(6)
          .items_center()
          .cursor_pointer()
          .bg("#1a1c1d")
          .border_b(1)
          .border_color(t.border)
          .hover((s) => s.bg(t.surface))
          .on_click((_e, cx) => {
            if (this.collapsedGroups.has(group.id)) this.collapsedGroups.delete(group.id);
            else this.collapsedGroups.add(group.id);
            cx.notify();
          })
          .child(
            svg(I(collapsed ? "chevron-right" : "chevron-down"))
              .size(11)
              .flex_none()
              .text_color(t.dim)
          )
          .when(isActive, (el) =>
            el.child(
              div()
                .px(5)
                .h(15)
                .flex_none()
                .flex()
                .items_center()
                .rounded(3)
                .bg("#b8bb2624")
                .border_1()
                .border_color("#b8bb2666")
                .text_size(9)
                .font_semibold()
                .text_color("#b8bb26")
                .child("ACTIVE")
            )
          )
          .when(isFuture, (el) =>
            el.child(
              div()
                .px(5)
                .h(15)
                .flex_none()
                .flex()
                .items_center()
                .rounded(3)
                .bg("#83a5981f")
                .border_1()
                .border_color("#83a59855")
                .text_size(9)
                .font_semibold()
                .text_color("#83a598")
                .child("NEXT")
            )
          )
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_size(11)
              .font_semibold()
              .text_color(isActive ? "#fbf1c7" : t.foreground)
              .child(group.name)
          )
          .when(Boolean(dates), (el) =>
            el.child(div().flex_none().text_size(10).text_color(t.dim).child(dates))
          )
          .child(
            div()
              .px(5)
              .h(16)
              .flex_none()
              .flex()
              .items_center()
              .rounded(4)
              .bg(t.surface)
              .text_size(10)
              .font_semibold()
              .text_color(t.muted)
              .child(String(filtered.length))
          )
      )
      .when(!collapsed, (el) =>
        el
          .children(filtered.map((it) => this.renderTicketRow(it, t)))
          .when(filtered.length === 0, (e) =>
            e.child(
              div()
                .px(14)
                .py(10)
                .text_size(11.5)
                .text_color(t.dim)
                .child("No tickets in this sprint.")
            )
          )
      );
  }

  render(cx) {
    shared("cockpit.jiraRev");
    shared("cockpit.jiraConfig");
    const t = theme();
    const cfg = J.getJiraConfig();
    const slot = J.jiraStore.tabs[this.tab];
    const filters = J.jiraStore.filters;
    const nodeW = layoutNode("inspector")?.size?.px ?? 420;
    const isWide = nodeW >= 600;

    const boardLabel = cfg.projectKey
      ? `${cfg.projectKey}${cfg.boardId ? ` · #${cfg.boardId}` : ""}`
      : cfg.boardId
      ? `Board #${cfg.boardId}`
      : "Set Board";

    const moreCount = filters.priorities.length + filters.types.length;
    const totalFilters = J.activeFilterCount();

    const visibleItems = slot.items.filter((it) => J.matchesFilters(it, this.searchQuery));
    const renderedGroups = slot.groups.map((g) => this.renderGroup(g, t)).filter(Boolean);

    // Active filter chips for quick removal.
    const chips = [];
    for (const p of filters.people) {
      const lbl = p === "__me__" ? "Me" : p === "__unassigned__" ? "Unassigned" : p;
      chips.push({ id: `chip-p-${p}`, label: `Person: ${lbl}`, onRemove: () => J.toggleFilterValue("people", p) });
    }
    for (const s of filters.statuses) {
      chips.push({ id: `chip-s-${s}`, label: s, onRemove: () => J.toggleFilterValue("statuses", s) });
    }
    for (const sp of filters.sprints) {
      const spName =
        sp === "backlog"
          ? "Backlog"
          : J.jiraStore.sprints.find((x) => String(x.id) === sp)?.name ?? `Sprint ${sp}`;
      chips.push({ id: `chip-sp-${sp}`, label: spName, onRemove: () => J.toggleFilterValue("sprints", sp) });
    }
    for (const pr of filters.priorities) {
      chips.push({ id: `chip-pr-${pr}`, label: `Priority: ${pr}`, onRemove: () => J.toggleFilterValue("priorities", pr) });
    }
    for (const tp of filters.types) {
      chips.push({ id: `chip-tp-${tp}`, label: `Type: ${tp}`, onRemove: () => J.toggleFilterValue("types", tp) });
    }

    const tabBtn = (key, label, count) => {
      const active = this.tab === key;
      return h_flex()
        .id(`tkt-tab-${key}`)
        .flex_1()
        .h(26)
        .px(6)
        .gap(5)
        .items_center()
        .justify_center()
        .rounded(5)
        .cursor_pointer()
        .bg(active ? t.selected : "#00000000")
        .when(active, (e) => e.border_1().border_color("#504945"))
        .when(!active, (e) => e.hover((s) => s.bg(t.surface)))
        .on_click((_e, cx) => this.setTab(key, cx))
        .child(
          div()
            .text_size(11.5)
            .font_medium()
            .text_color(active ? "#fbf1c7" : t.muted)
            .child(label)
        )
        .when(count > 0, (e) =>
          e.child(
            div()
              .px(4)
              .h(15)
              .flex()
              .items_center()
              .rounded(3)
              .bg("#1d2021")
              .text_size(9.5)
              .font_semibold()
              .text_color(active ? t.accent : t.dim)
              .child(String(count))
          )
        );
    };

    return v_flex()
      .id("cockpit-tickets")
      .size_full()
      .min_h(0)
      .bg(t.background)
      .text_color(t.foreground)
      // 1. Header bar
      .child(
        h_flex()
          .flex_none()
          .h(36)
          .px(10)
          .gap(6)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .child(svg(I("ticket")).size(13).flex_none().text_color(t.accent))
          .child(div().text_size(11).font_semibold().text_color("#fbf1c7").child("TICKETS"))
          .child(
            h_flex()
              .id("jira-board-pill")
              .h(21)
              .px(7)
              .gap(4)
              .max_w(160)
              .items_center()
              .rounded(5)
              .cursor_pointer()
              .bg(this.showConfig ? t.selected : t.surface)
              .border_1()
              .border_color(cfg.boardId ? t.border : "#fabd2f66")
              .hover((s) => s.bg(t.raised))
              .on_click((_e, cx) => {
                this.showConfig = !this.showConfig;
                cx.notify();
              })
              .tooltip(cfg.boardName ? `${cfg.boardName} (click to configure)` : "Configure Jira Board URL")
              .child(
                div()
                  .truncate()
                  .text_size(10.5)
                  .font_medium()
                  .text_color(cfg.boardId || cfg.projectKey ? t.foreground : "#fabd2f")
                  .child(boardLabel)
              )
              .child(svg(I("chevron-down")).size(9).flex_none().text_color(t.dim))
          )
          .child(div().flex_1())
          .child(
            this.iconBtn(
              "tkt-refresh",
              slot.loading ? "spinner" : "refresh",
              "Refresh Tickets from Jira",
              (cx) => this.doRefresh(cx),
              t,
              { spinning: slot.loading }
            )
          )
          .child(
            this.iconBtn(
              "tkt-settings",
              "settings",
              "Configure Board URL (stored locally)",
              (cx) => {
                this.showConfig = !this.showConfig;
                cx.notify();
              },
              t,
              { active: this.showConfig }
            )
          )
          .child(
            this.iconBtn(
              "tkt-expand",
              isWide ? "shrink" : "expand",
              isWide ? "Standard Width" : "Wide Drawer",
              () => this.toggleWidth(),
              t
            )
          )
          .child(
            this.iconBtn("tkt-close", "x", "Hide Drawer", () => run("layout.hide", { id: "inspector" }), t)
          )
      )
      // 2. Collapsible per-device board config
      .when(this.showConfig, (el) => el.child(this.renderBoardConfig(cfg, t)))
      // 3. Preset tabs row
      .child(
        h_flex()
          .flex_none()
          .px(8)
          .py(6)
          .gap(4)
          .border_b(1)
          .border_color(t.border)
          .child(tabBtn("my", "My Tickets", J.jiraStore.tabs.my.items.length))
          .child(tabBtn("created", "Created", J.jiraStore.tabs.created.items.length))
          .child(tabBtn("team", "Team", J.jiraStore.tabs.team.items.length))
      )
      // 4. Search + Multi-select filter dropdowns
      .child(
        v_flex()
          .flex_none()
          .px(8)
          .py(7)
          .gap(6)
          .border_b(1)
          .border_color(t.border)
          .child(
            h_flex()
              .id("tkt-search-wrap")
              .h(27)
              .px(8)
              .gap(6)
              .items_center()
              .rounded(5)
              .bg(t.surface)
              .border_1()
              .border_color(this.searchFocused ? t.accent : t.border)
              .cursor_text()
              .on_mouse_down("left", (_e, cx) => {
                cx.stop_propagation();
                this.searchInput.focus();
              })
              .child(svg(I("search")).size(12).flex_none().text_color(t.dim))
              .child(div().flex_1().min_w(0).child(Input.new(this.searchInput).w_full().text_size(11.5).text_color(t.foreground)))
              .when(Boolean(this.searchQuery), (el) =>
                el.child(
                  h_flex()
                    .id("tkt-search-clear")
                    .w(16)
                    .h(16)
                    .flex_none()
                    .items_center()
                    .justify_center()
                    .rounded(3)
                    .cursor_pointer()
                    .text_color(t.dim)
                    .hover((s) => s.bg(t.raised).text_color(t.foreground))
                    .on_mouse_down("left", stop)
                    .on_click((_e, cx) => {
                      this.searchQuery = "";
                      this.searchInput.set_value("");
                      cx.notify();
                    })
                    .child(svg(I("x")).size(10))
                )
              )
          )
          .child(
            h_flex()
              .gap(5)
              .items_center()
              .flex_wrap()
              .child(this.filterPill("flt-people", "People", filters.people.length, "people", t))
              .child(this.filterPill("flt-status", "Status", filters.statuses.length, "statuses", t))
              .when(this.tab !== "created", (el) =>
                el.child(this.filterPill("flt-sprint", "Sprint", filters.sprints.length, "sprints", t))
              )
              .child(this.filterPill("flt-more", "More", moreCount, "more", t))
              .when(totalFilters > 0, (el) =>
                el.child(
                  div()
                    .id("flt-clear-all")
                    .px(5)
                    .py(2)
                    .rounded(4)
                    .cursor_pointer()
                    .text_size(10.5)
                    .text_color("#fb4934")
                    .hover((s) => s.bg("#fb493420"))
                    .on_click(() => J.clearAllFilters())
                    .child("Clear")
                )
              )
          )
          .when(chips.length > 0, (el) =>
            el.child(
              h_flex()
                .gap(4)
                .flex_wrap()
                .children(
                  chips.slice(0, 8).map((c) =>
                    h_flex()
                      .id(c.id)
                      .h(19)
                      .px(6)
                      .gap(4)
                      .items_center()
                      .rounded(4)
                      .bg("#3c3836")
                      .cursor_pointer()
                      .hover((s) => s.bg("#504945"))
                      .on_click(() => c.onRemove())
                      .child(div().max_w(130).truncate().text_size(10).text_color(t.foreground).child(c.label))
                      .child(svg(I("x")).size(9).text_color(t.dim))
                  )
                )
            )
          )
      )
      // 5. Scrollable body
      .child(
        div()
          .flex_1()
          .min_h(0)
          .relative()
          .child(
            v_flex()
              .id("tickets-scroll")
              .absolute()
              .inset_0()
              .overflow_y_scroll()
              .when(Boolean(slot.error), (el) =>
                el.child(
                  v_flex()
                    .m(10)
                    .p(10)
                    .gap(6)
                    .rounded(6)
                    .bg("#fb493418")
                    .border_1()
                    .border_color("#fb493455")
                    .child(div().text_size(11.5).font_semibold().text_color("#fb4934").child("Jira fetch failed"))
                    .child(div().text_size(11).text_color(t.foreground).child(slot.error))
                    .child(
                      h_flex()
                        .pt(2)
                        .child(
                          h_flex()
                            .id("tkt-retry-btn")
                            .h(24)
                            .px(10)
                            .items_center()
                            .rounded(5)
                            .cursor_pointer()
                            .bg(t.surface)
                            .border_1()
                            .border_color(t.border)
                            .hover((s) => s.bg(t.raised))
                            .on_click((_e, cx) => this.doRefresh(cx))
                            .child(div().text_size(11).text_color(t.foreground).child("Try Again"))
                        )
                    )
                )
              )
              .when(slot.at === 0 && !slot.loading && !slot.error, (el) =>
                el.child(
                  v_flex()
                    .px(18)
                    .py(32)
                    .gap(10)
                    .items_center()
                    .child(svg(I("ticket")).size(24).text_color(t.dim))
                    .child(
                      div()
                        .text_size(12.5)
                        .font_semibold()
                        .text_color(t.foreground)
                        .child(
                          this.tab === "my"
                            ? "My Sprint Tickets"
                            : this.tab === "created"
                            ? "Recently Created by Me"
                            : "Team Sprint Board"
                        )
                    )
                    .child(
                      div()
                        .text_size(11.5)
                        .text_color(t.dim)
                        .child("Manual refresh only — click below to fetch from Jira via acli.")
                    )
                    .child(
                      h_flex()
                        .id("tkt-initial-fetch")
                        .mt(4)
                        .h(30)
                        .px(14)
                        .gap(6)
                        .items_center()
                        .rounded(6)
                        .cursor_pointer()
                        .bg("#fabd2f24")
                        .border_1()
                        .border_color("#fabd2f80")
                        .hover((s) => s.bg("#fabd2f38"))
                        .on_click((_e, cx) => this.doRefresh(cx))
                        .child(svg(I("refresh")).size(12).text_color("#fabd2f"))
                        .child(div().text_size(12).font_semibold().text_color("#fabd2f").child("Fetch from Jira"))
                    )
                )
              )
              .when(slot.loading && slot.at === 0, (el) =>
                el.child(
                  h_flex()
                    .px(16)
                    .py(28)
                    .gap(8)
                    .items_center()
                    .justify_center()
                    .child(svg(I("spinner")).size(14).text_color(t.accent).spin(900))
                    .child(div().text_size(12).text_color(t.muted).child("Fetching tickets from Jira…"))
                )
              )
              .when(slot.at > 0, (el) =>
                el
                  .children(renderedGroups)
                  .when(renderedGroups.length === 0, (e) =>
                    e.child(
                      v_flex()
                        .px(16)
                        .py(24)
                        .gap(6)
                        .items_center()
                        .child(div().text_size(12).text_color(t.muted).child("No tickets match current filters."))
                        .when(totalFilters > 0 || Boolean(this.searchQuery), (x) =>
                          x.child(
                            div()
                              .id("tkt-empty-clear")
                              .px(10)
                              .py(4)
                              .rounded(5)
                              .cursor_pointer()
                              .bg(t.surface)
                              .text_size(11)
                              .text_color(t.accent)
                              .hover((s) => s.bg(t.raised))
                              .on_click((_e, cx) => {
                                J.clearAllFilters();
                                this.searchQuery = "";
                                this.searchInput.set_value("");
                                cx.notify();
                              })
                              .child("Clear filters")
                          )
                        )
                    )
                  )
              )
          )
          .child(Scrollbar.vertical("tickets-scroll").absolute().inset_0())
      )
      // 6. Footer bar
      .child(
        h_flex()
          .flex_none()
          .h(24)
          .px(10)
          .gap(8)
          .items_center()
          .border_t(1)
          .border_color(t.border)
          .bg("#181a1b")
          .child(
            div()
              .text_size(10)
              .text_color(t.dim)
              .child(
                slot.at > 0
                  ? `${visibleItems.length}/${slot.items.length} shown · ${relTime(slot.at)}`
                  : "Not loaded yet"
              )
          )
          .child(div().flex_1())
          .child(div().text_size(10).text_color(t.dim).child("Double-click to edit"))
      );
  }
}

// --- Multi-Select Filter Dropdown Popup ---

export class TicketFilterMenu {
  close() {
    const id = props()?.overlay;
    if (id) closeOverlay(id);
  }

  checkRow(id, label, checked, onClick, t, { dotColor = null, sub = "" } = {}) {
    return h_flex()
      .id(id)
      .h(28)
      .px(8)
      .gap(7)
      .flex_none()
      .items_center()
      .rounded(5)
      .cursor_pointer()
      .bg(checked ? t.selected : "#00000000")
      .hover((s) => s.bg(checked ? t.selected : t.hover))
      .on_click(() => onClick())
      .child(
        h_flex()
          .w(14)
          .h(14)
          .flex_none()
          .items_center()
          .justify_center()
          .rounded(3)
          .bg(checked ? t.accent : t.surface)
          .border_1()
          .border_color(checked ? t.accent : t.border)
          .when(checked, (el) => el.child(svg(I("check")).size(10).text_color("#1d2021")))
      )
      .when(Boolean(dotColor), (el) => el.child(div().w(7).h(7).rounded(4).flex_none().bg(dotColor)))
      .child(
        div()
          .flex_1()
          .min_w(0)
          .truncate()
          .text_size(11.5)
          .text_color(checked ? "#fbf1c7" : t.foreground)
          .child(label)
      )
      .when(Boolean(sub), (el) =>
        el.child(div().flex_none().text_size(9.5).text_color(t.dim).child(sub))
      );
  }

  render() {
    shared("cockpit.jiraRev");
    const t = theme();
    const p = props() ?? {};
    const kind = p.kind || "statuses";
    const W = Number(p.width) || 240;
    const H = Number(p.height) || 280;
    const filters = J.jiraStore.filters;

    let title = "FILTER";
    let clearFn = () => {};
    let selectedCount = 0;
    const rows = [];

    if (kind === "people") {
      title = "FILTER BY PEOPLE";
      selectedCount = filters.people.length;
      clearFn = () => J.clearFilterKind("people");

      rows.push(
        this.checkRow(
          "fp-me",
          "Assigned to Me",
          filters.people.includes("__me__"),
          () => J.toggleFilterValue("people", "__me__"),
          t,
          { dotColor: "#fabd2f" }
        )
      );
      rows.push(
        this.checkRow(
          "fp-unassigned",
          "Unassigned",
          filters.people.includes("__unassigned__"),
          () => J.toggleFilterValue("people", "__unassigned__"),
          t,
          { dotColor: "#928374" }
        )
      );

      const people = Array.from(J.jiraStore.facets.people.values()).sort((a, b) =>
        a.displayName.localeCompare(b.displayName)
      );
      if (people.length > 0) {
        rows.push(div().my(3).h(1).flex_none().bg(t.border));
        for (const u of people) {
          rows.push(
            this.checkRow(
              `fp-u-${u.displayName}`,
              u.displayName,
              filters.people.includes(u.displayName),
              () => J.toggleFilterValue("people", u.displayName),
              t
            )
          );
        }
      }
    } else if (kind === "statuses") {
      title = "FILTER BY STATUS";
      selectedCount = filters.statuses.length;
      clearFn = () => J.clearFilterKind("statuses");

      const statuses = Array.from(J.jiraStore.facets.statuses.values()).sort((a, b) =>
        a.name.localeCompare(b.name)
      );
      for (const s of statuses) {
        const sc = J.statusColors(s.category, s.name);
        rows.push(
          this.checkRow(
            `fs-${s.name}`,
            s.name,
            filters.statuses.includes(s.name),
            () => J.toggleFilterValue("statuses", s.name),
            t,
            { dotColor: sc.fg }
          )
        );
      }
    } else if (kind === "sprints") {
      title = "FILTER BY SPRINT";
      selectedCount = filters.sprints.length;
      clearFn = () => J.clearFilterKind("sprints");

      for (const sp of J.jiraStore.sprints) {
        const idStr = String(sp.id);
        rows.push(
          this.checkRow(
            `fsp-${idStr}`,
            sp.name,
            filters.sprints.includes(idStr),
            () => J.toggleFilterValue("sprints", idStr),
            t,
            {
              dotColor: sp.state === "active" ? "#b8bb26" : "#83a598",
              sub: sp.state === "active" ? "ACTIVE" : "NEXT",
            }
          )
        );
      }
      rows.push(
        this.checkRow(
          "fsp-backlog",
          "Backlog / No Sprint",
          filters.sprints.includes("backlog"),
          () => J.toggleFilterValue("sprints", "backlog"),
          t,
          { dotColor: "#928374" }
        )
      );
    } else if (kind === "more") {
      title = "PRIORITY & TYPE";
      selectedCount = filters.priorities.length + filters.types.length;
      clearFn = () => {
        J.clearFilterKind("priorities");
        J.clearFilterKind("types");
      };

      const priorities = Array.from(J.jiraStore.facets.priorities);
      const types = Array.from(J.jiraStore.facets.types).sort();

      rows.push(div().px(8).py(3).flex_none().text_size(9.5).font_semibold().text_color(t.dim).child("PRIORITY"));
      for (const pr of priorities) {
        rows.push(
          this.checkRow(
            `fpr-${pr}`,
            pr,
            filters.priorities.includes(pr),
            () => J.toggleFilterValue("priorities", pr),
            t,
            { dotColor: J.priorityColor(pr) }
          )
        );
      }
      rows.push(div().my(4).h(1).flex_none().bg(t.border));
      rows.push(div().px(8).py(3).flex_none().text_size(9.5).font_semibold().text_color(t.dim).child("ISSUE TYPE"));
      for (const tp of types) {
        rows.push(
          this.checkRow(
            `ftp-${tp}`,
            tp,
            filters.types.includes(tp),
            () => J.toggleFilterValue("types", tp),
            t,
            { dotColor: J.issueTypeColor(tp) }
          )
        );
      }
    }

    return v_flex()
      .w(W)
      .h(H)
      .min_h(0)
      .bg(t.popover)
      .child(
        h_flex()
          .flex_none()
          .h(30)
          .px(10)
          .items_center()
          .justify_between()
          .border_b(1)
          .border_color(t.border)
          .child(div().text_size(10).font_semibold().text_color(t.dim).child(title))
          .when(selectedCount > 0, (el) =>
            el.child(
              div()
                .id("flt-pop-clear")
                .px(5)
                .py(1)
                .rounded(4)
                .cursor_pointer()
                .text_size(10.5)
                .text_color("#fb4934")
                .hover((s) => s.bg("#fb493420"))
                .on_click(() => clearFn())
                .child("Clear")
            )
          )
      )
      .child(
        div()
          .flex_1()
          .min_h(0)
          .relative()
          .child(
            v_flex()
              .id(`flt-scroll-${kind}`)
              .absolute()
              .inset_0()
              .p(6)
              .gap(2)
              .overflow_y_scroll()
              .children(rows)
              .when(rows.length === 0, (el) =>
                el.child(
                  div()
                    .px(8)
                    .py(12)
                    .text_size(11.5)
                    .text_color(t.dim)
                    .child("Fetch tickets first to populate filter options.")
                )
              )
          )
          .child(Scrollbar.vertical(`flt-scroll-${kind}`).absolute().inset_0())
      )
      .child(
        h_flex()
          .flex_none()
          .h(32)
          .px(8)
          .items_center()
          .justify_between()
          .border_t(1)
          .border_color(t.border)
          .child(
            div()
              .text_size(10.5)
              .text_color(t.dim)
              .child(selectedCount > 0 ? `${selectedCount} selected` : "Multi-select")
          )
          .child(
            h_flex()
              .id("flt-pop-done")
              .h(22)
              .px(10)
              .items_center()
              .rounded(4)
              .cursor_pointer()
              .bg(t.surface)
              .border_1()
              .border_color(t.border)
              .hover((s) => s.bg(t.raised))
              .on_click(() => this.close())
              .child(div().text_size(11).font_medium().text_color(t.foreground).child("Done"))
          )
      );
  }
}
