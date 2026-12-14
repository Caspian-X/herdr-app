// Top Command Ribbon: macOS traffic lights, Space pills, Active Space Tabs,
// Needs-You triage pill, Changes Inspector toggle, and the single tracker driver.
import { div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import {
  spaces,
  panes,
  agents,
  run,
  theme,
  window,
  shared,
  setShared,
  pickFolder,
  openOverlay,
  setWindowTitle,
  setBadge,
  checking,
} from "herdr";
import {
  I,
  stop,
  leadPanes,
  tabLabel,
  progIcon,
  activeRightTab,
  toggleRightTab,
  recordWindowWidth,
  activeTarget,
  RANK,
} from "./helpers.js";
import { jiraStore } from "./jira.js";
import { getActiveMyMrCount } from "./gitlab.js";
import {
  takeTrackerOwnership,
  releaseTrackerOwnership,
  noteWorkStart,
  hasActiveWork,
  tickTracker,
  getRootFor,
  getRepo,
  getAgentRecord,
  getLatestMeaningfulReq,
  getAgentExternalFiles,
} from "./tracker.js";

export class Topbar {
  init(_p, cx) {
    this.hoverSpace = null;
    this.hoverTab = null;
    this.lastTitle = null;
    this.lastBadge = null;
    this.agentStatuses = new Map();
    this.agentSinces = new Map();
    this.token = Symbol("cockpit-tracker");
    this.pollTask = null;
    this.lastTimerAt = 0;
    this.wasVisible = window()?.visible !== false;
    if (checking()) return;
    takeTrackerOwnership(this.token);
    this.bgTickCount = 0;
    // Initial tick immediately (even if window is covered), then poll gently.
    cx.spawn(async () => {
      await tickTracker(this.token, true);
    });
    this.startPolling(cx);
  }

  startPolling(cx) {
    this.pollTask?.cancel?.();
    this.lastTimerAt = Date.now();
    this.pollTask = cx.timer.every(1500, (cx) => {
      this.lastTimerAt = Date.now();
      const hidden = window()?.visible === false;
      if (hidden) {
        // Avoid spawning git/sqlite subprocesses while idle & hidden (e.g. macOS DarkWake overnight).
        if (!hasActiveWork()) {
          this.bgTickCount = 0;
          return;
        }
        this.bgTickCount = (this.bgTickCount + 1) % 4;
        if (this.bgTickCount !== 0) return;
      } else {
        this.bgTickCount = 0;
      }
      cx.spawn(async () => {
        await tickTracker(this.token, hidden);
      });
    });
  }

  close() {
    this.pollTask?.cancel?.();
    this.pollTask = null;
    releaseTrackerOwnership(this.token);
  }

  async openFolder() {
    const folder = await pickFolder({ prompt: "Open Folder" });
    if (!folder) return;
    const existing = spaces().find((s) => s.folder === folder);
    if (existing) run("space.select", { id: existing.id });
    else run("space.new", { folder });
  }

  command(c) {
    if (c === "open-folder") this.openFolder();
    else if (c === "toggle-tickets" || c === "toggle-changes" || c === "toggle-git") {
      // Guard against stale copy handling one command right after a hot reload.
      const now = Date.now();
      const prev = shared("cockpit.cmdGuard");
      if (prev && prev.c === c && now - prev.at < 200) return;
      setShared("cockpit.cmdGuard", { c, at: now });
      const target =
        c === "toggle-tickets"
          ? "tickets-panel"
          : c === "toggle-git"
          ? "git-panel"
          : "inspector-panel";
      toggleRightTab(target);
    }
  }

  openNewMenu(e) {
    const pos = e?.position;
    openOverlay({
      mod: "cockpit",
      kind: "popup",
      width: 248,
      height: 340,
      at: pos ? { x: Math.max(8, pos.x - 160), y: pos.y + 10 } : "pointer",
      props: { part: "newmenu" },
    });
  }

  render(cx) {
    // Subscribe to tracker, Jira, and Git revisions.
    shared("cockpit.rev");
    shared("cockpit.jiraRev");
    shared("cockpit.gitRev");
    const t = theme();
    const w = window();
    const spList = spaces();
    const active = spList.find((s) => s.active);
    const agList = agents();
    const paneList = panes();

    // Immediately tick tracker when any agent enters/leaves "working",
    // when the window becomes visible again (e.g. after macOS sleep), or if polling stalled.
    if (!checking()) {
      const visible = w?.visible !== false;
      const becameVisible = visible && !this.wasVisible;
      this.wasVisible = visible;

      let shouldTick = becameVisible;
      const now = Date.now();
      const timerStalled =
        visible &&
        (!this.pollTask ||
          this.pollTask.is_done?.() ||
          (this.lastTimerAt > 0 && now >= this.lastTimerAt && now - this.lastTimerAt > 10_000));
      if (timerStalled && cx) {
        this.startPolling(cx);
        shouldTick = true;
      }

      const seen = new Set();
      for (const a of agList) {
        seen.add(a.address);
        const prev = this.agentStatuses.get(a.address);
        const prevSince = this.agentSinces.get(a.address);
        const startedWorking =
          a.status === "working" &&
          (prev !== "working" || (a.since != null && prevSince != null && a.since !== prevSince));
        const leftWorking = prev === "working" && a.status !== "working";
        if (startedWorking) {
          noteWorkStart(a.address, a.since ?? now);
          shouldTick = true;
        } else if (leftWorking) {
          shouldTick = true;
        }
        this.agentStatuses.set(a.address, a.status);
        this.agentSinces.set(a.address, a.since ?? null);
      }
      for (const addr of this.agentStatuses.keys()) {
        if (!seen.has(addr)) {
          this.agentStatuses.delete(addr);
          this.agentSinces.delete(addr);
        }
      }
      if (shouldTick && cx) {
        cx.spawn(async () => {
          await tickTracker(this.token, true);
        });
      }
    }

    // Update OS window title and macOS Dock badge only when changed.
    if (!checking()) {
      const title = active ? `${active.name} — Gruvbox Cockpit` : "Gruvbox Cockpit";
      if (title !== this.lastTitle) {
        this.lastTitle = title;
        setWindowTitle(title);
      }
      const urgentCount = agList.filter((a) => a.status === "blocked" || a.status === "done").length;
      const badge = urgentCount > 0 ? String(urgentCount) : null;
      if (badge !== this.lastBadge) {
        this.lastBadge = badge;
        setBadge(badge);
      }
    }

    const lights = w?.platform === "macos" && !w.fullscreen ? 84 : 12;

    // 1. Space Switcher Pills
    const spacePills = spList.map((s) => {
      const hov = this.hoverSpace === s.id;
      const st = s.status;
      const mark =
        st === "working"
          ? svg(I("spinner")).size(10).text_color(t.working).spin(900)
          : st === "blocked"
          ? svg(I("dot")).size(9).text_color(t.blocked).loop("opacity", { from: 0.45, to: 1, period: 1100 })
          : st === "done"
          ? svg(I("dot")).size(9).text_color(t.done)
          : null;

      return h_flex()
        .id(`sp-${s.id}`)
        .h(26)
        .px(9)
        .gap(5)
        .flex_none()
        .max_w(165)
        .relative()
        .items_center()
        .rounded(6)
        .cursor_pointer()
        .bg(s.active ? t.selected : "#00000000")
        .when(s.active, (e) => e.border_1().border_color("#504945"))
        .when(!s.active, (e) => e.hover((el) => el.bg(t.surface)))
        .on_mouse_down("left", stop)
        .on_mouse_down("middle", (_e, cx) => {
          cx.stop_propagation();
          run("space.close", { id: s.id });
        })
        .on_hover((h, cx) => {
          this.hoverSpace = h ? s.id : this.hoverSpace === s.id ? null : this.hoverSpace;
          cx.notify();
        })
        .on_click(() => run("space.select", { id: s.id }))
        .tooltip(`${s.folder}${s.branch ? `  ·  ${s.branch}` : ""}`)
        .when(Boolean(mark), (e) => e.child(mark))
        .child(
          div()
            .truncate()
            .text_size(12)
            .text_color(s.active ? t.foreground : t.muted)
            .when(s.active, (e) => e.font_semibold())
            .child(s.name)
        )
        .when(Boolean(s.machine), (e) =>
          div().text_size(10).text_color(t.dim).child(`@${s.machine}`)
        )
        .when(spList.length > 1, (e) =>
          e.child(
            h_flex()
              .id(`spx-${s.id}`)
              .absolute()
              .right(3)
              .w(18)
              .h(18)
              .items_center()
              .justify_center()
              .rounded(4)
              .bg(s.active ? t.selected : t.surface)
              .text_color(t.muted)
              .when(!hov, (el) => el.invisible())
              .hover((el) => el.bg(t.input).text_color(t.foreground))
              .on_mouse_down("left", stop)
              .on_click((_ev, cx) => {
                cx.stop_propagation();
                run("space.close", { id: s.id });
              })
              .child(svg(I("x")).size(10))
          )
        );
    });

    // 2. Active Space Tabs
    const leads = leadPanes(paneList);
    const tabs = (active?.tabs ?? []).filter((tb) => !tb.settled);
    const tabPills = tabs.map((tb) => {
      const lead = leads.get(tb.id);
      const name = tabLabel(tb, lead);
      const hov = this.hoverTab === tb.id;
      const st = tb.status;
      const stMark =
        st === "working"
          ? svg(I("spinner")).size(10).flex_none().text_color(t.working).spin(900)
          : st === "blocked"
          ? svg(I("dot")).size(8).flex_none().text_color(t.blocked)
          : st === "done"
          ? svg(I("dot")).size(8).flex_none().text_color(t.done)
          : null;

      return h_flex()
        .id(`tb-${tb.id}`)
        .h(26)
        .px(8)
        .gap(5)
        .flex_none()
        .max_w(190)
        .relative()
        .items_center()
        .rounded(6)
        .cursor_pointer()
        .bg(tb.active ? t.surface : "#00000000")
        .when(tb.active, (e) => e.border_1().border_color(t.border))
        .when(!tb.active, (e) => e.hover((el) => el.bg(t.hover)))
        .on_mouse_down("left", stop)
        .on_mouse_down("middle", (_e, cx) => {
          cx.stop_propagation();
          run("tab.close", { id: tb.id });
        })
        .on_hover((h, cx) => {
          this.hoverTab = h ? tb.id : this.hoverTab === tb.id ? null : this.hoverTab;
          cx.notify();
        })
        .on_click((e) => {
          if (e.click_count > 1) run("tab.rename", { id: tb.id });
          else run("tab.select", { id: tb.id });
        })
        .child(progIcon(lead?.program, 12, tb.active ? t.accent : t.dim))
        .child(
          div()
            .truncate()
            .text_size(12)
            .text_color(tb.active ? t.foreground : t.muted)
            .when(tb.active, (e) => e.font_medium())
            .child(name)
        )
        .when(tb.panes > 1, (e) =>
          div().flex_none().text_size(10).text_color(t.dim).child(`·${tb.panes}`)
        )
        .when(Boolean(stMark), (e) => e.child(stMark))
        .when(tabs.length > 1, (e) =>
          e.child(
            h_flex()
              .id(`tbx-${tb.id}`)
              .absolute()
              .right(3)
              .w(18)
              .h(18)
              .items_center()
              .justify_center()
              .rounded(4)
              .bg(tb.active ? t.surface : t.hover)
              .text_color(t.muted)
              .when(!hov, (el) => el.invisible())
              .hover((el) => el.bg(t.input).text_color(t.foreground))
              .on_mouse_down("left", stop)
              .on_click((_ev, cx) => {
                cx.stop_propagation();
                run("tab.close", { id: tb.id });
              })
              .child(svg(I("x")).size(10))
          )
        );
    });

    // 3. Urgent Triage Pill (jumps straight to most urgent agent needing attention!)
    const urgentAgents = agList
      .filter((a) => a.status === "blocked" || a.status === "done")
      .sort((a, b) => (RANK[b.status] ?? 0) - (RANK[a.status] ?? 0) || (b.seq ?? 0) - (a.seq ?? 0));
    const blockedCount = urgentAgents.filter((a) => a.status === "blocked").length;
    const doneCount = urgentAgents.filter((a) => a.status === "done").length;
    const topUrgent = urgentAgents[0] ?? null;

    // 4. Right Drawer Tabs: Changes Inspector vs Tickets vs Git (mutually exclusive)
    const rightActive = activeRightTab();
    const changesOpen = rightActive === "inspector-panel";
    const ticketsOpen = rightActive === "tickets-panel";
    const gitOpen = rightActive === "git-panel";
    const target = activeTarget();
    const targetRoot = target ? getRootFor(target.cwd, target.on) : null;
    const targetRepo = targetRoot ? getRepo(targetRoot, target.on) : null;
    const targetRec = target?.agent ? getAgentRecord(target.agent.address) : null;
    const targetReq = getLatestMeaningfulReq(targetRec);
    const targetExt = !targetRepo?.isNonGit && target?.agent ? getAgentExternalFiles(target.agent.address) : [];
    const extAdd = targetExt.reduce((s, f) => s + (f.add ?? 0), 0);
    const extDel = targetExt.reduce((s, f) => s + (f.del ?? 0), 0);
    const changeFiles = targetReq?.files?.length || ((targetRepo?.files?.length ?? 0) + targetExt.length) || 0;
    const changeAdd = targetReq?.files?.length ? targetReq.totalAdd : (targetRepo?.totalAdd ?? 0) + extAdd;
    const changeDel = targetReq?.files?.length ? targetReq.totalDel : (targetRepo?.totalDel ?? 0) + extDel;
    const ticketCount = jiraStore.tabs.my.items.length;
    const mrCount = getActiveMyMrCount();

    return h_flex()
      .id("cockpit-topbar")
      .size_full()
      .on_size_change((size) => {
        if (size?.width) recordWindowWidth(size.width);
      })
      .pl(lights)
      .pr(10)
      .gap(6)
      .items_center()
      .bg(t.chrome)
      // Spaces cluster
      .child(
        h_flex()
          .id("spaces-cluster")
          .flex_none()
          .max_w(420)
          .gap(3)
          .items_center()
          .overflow_x_scroll()
          .children(spacePills)
      )
      .child(
        h_flex()
          .id("open-folder-btn")
          .w(24)
          .h(24)
          .flex_none()
          .items_center()
          .justify_center()
          .rounded(6)
          .cursor_pointer()
          .text_color(t.dim)
          .hover((s) => s.bg(t.surface).text_color(t.foreground))
          .on_mouse_down("left", stop)
          .on_click(() => this.openFolder())
          .tooltip("Open Folder as Space (⌘O)")
          .child(svg(I("folder")).size(13))
      )
      // Subtle vertical separator
      .child(div().w(1).h(16).mx(3).flex_none().bg(t.border))
      // Active space tabs cluster
      .child(
        h_flex()
          .id("tabs-cluster")
          .flex_1()
          .min_w(0)
          .gap(3)
          .items_center()
          .overflow_x_scroll()
          .children(tabPills)
          .child(
            h_flex()
              .id("new-tab-btn")
              .h(24)
              .px(7)
              .gap(4)
              .flex_none()
              .items_center()
              .rounded(6)
              .cursor_pointer()
              .text_color(t.muted)
              .text_size(11.5)
              .hover((s) => s.bg(t.surface).text_color(t.foreground))
              .on_mouse_down("left", stop)
              .on_click((e) => this.openNewMenu(e))
              .tooltip("Launch Agent, Shell, or Worktree")
              .child(svg(I("plus")).size(12))
          )
      )
      // Right Controls: Triage + Changes Inspector + Settings
      .when(Boolean(topUrgent), (el) =>
        el.child(
          h_flex()
            .id("triage-pill")
            .h(26)
            .px(9)
            .gap(6)
            .flex_none()
            .items_center()
            .rounded(6)
            .cursor_pointer()
            .bg(blockedCount > 0 ? "#fe801924" : "#b8bb2622")
            .border_1()
            .border_color(blockedCount > 0 ? "#fe801980" : "#b8bb2666")
            .hover((s) => s.bg(blockedCount > 0 ? "#fe801936" : "#b8bb2634"))
            .on_mouse_down("left", stop)
            .on_click(() => {
              run("agent.focus", { terminal: topUrgent.address });
              setShared("cockpit.inspect", { address: topUrgent.address, at: Date.now() });
            })
            .tooltip("Jump to next agent needing attention")
            .child(
              svg(I("dot"))
                .size(8)
                .text_color(blockedCount > 0 ? t.blocked : t.done)
                .when(blockedCount > 0, (d) => d.loop("opacity", { from: 0.4, to: 1, period: 1000 }))
            )
            .child(
              div()
                .text_size(11.5)
                .font_semibold()
                .text_color(blockedCount > 0 ? t.blocked : t.done)
                .child(
                  blockedCount > 0
                    ? `${blockedCount} Needs You`
                    : `${doneCount} Done`
                )
            )
        )
      )
      .child(
        h_flex()
          .id("toggle-inspector-btn")
          .h(26)
          .px(9)
          .gap(6)
          .flex_none()
          .items_center()
          .rounded(6)
          .cursor_pointer()
          .bg(changesOpen ? t.selected : t.surface)
          .border_1()
          .border_color(changesOpen ? "#504945" : t.border)
          .hover((s) => s.bg(t.raised))
          .on_mouse_down("left", stop)
          .on_click(() => toggleRightTab("inspector-panel"))
          .tooltip("Toggle Request Changes & Diff Inspector (⌘I)")
          .child(svg(I("diff")).size(13).text_color(changesOpen ? t.accent : t.muted))
          .child(
            div()
              .text_size(11.5)
              .font_medium()
              .text_color(changesOpen ? t.foreground : t.muted)
              .child("Changes")
          )
          .when(changeFiles > 0, (el) =>
            el
              .child(
                div()
                  .px(5)
                  .h(16)
                  .flex()
                  .items_center()
                  .rounded(4)
                  .bg("#1d2021")
                  .text_size(10.5)
                  .font_semibold()
                  .text_color(t.accent)
                  .child(String(changeFiles))
              )
              .when(changeAdd > 0 || changeDel > 0, (d) =>
                d
                  .when(changeAdd > 0, (a) => a.child(div().text_size(10.5).text_color("#b8bb26").child(`+${changeAdd}`)))
                  .when(changeDel > 0, (a) => a.child(div().text_size(10.5).text_color("#fb4934").child(`-${changeDel}`)))
              )
          )
      )
      .child(
        h_flex()
          .id("toggle-tickets-btn")
          .h(26)
          .px(9)
          .gap(6)
          .flex_none()
          .items_center()
          .rounded(6)
          .cursor_pointer()
          .bg(ticketsOpen ? t.selected : t.surface)
          .border_1()
          .border_color(ticketsOpen ? "#504945" : t.border)
          .hover((s) => s.bg(t.raised))
          .on_mouse_down("left", stop)
          .on_click(() => toggleRightTab("tickets-panel"))
          .tooltip("Toggle Jira Tickets Drawer (⇧⌘J)")
          .child(svg(I("ticket")).size(13).text_color(ticketsOpen ? t.accent : t.muted))
          .child(
            div()
              .text_size(11.5)
              .font_medium()
              .text_color(ticketsOpen ? t.foreground : t.muted)
              .child("Tickets")
          )
          .when(ticketCount > 0, (el) =>
            el.child(
              div()
                .px(5)
                .h(16)
                .flex()
                .items_center()
                .rounded(4)
                .bg("#1d2021")
                .text_size(10.5)
                .font_semibold()
                .text_color(t.accent)
                .child(String(ticketCount))
            )
          )
      )
      .child(
        h_flex()
          .id("toggle-git-btn")
          .h(26)
          .px(9)
          .gap(6)
          .flex_none()
          .items_center()
          .rounded(6)
          .cursor_pointer()
          .bg(gitOpen ? t.selected : t.surface)
          .border_1()
          .border_color(gitOpen ? "#504945" : t.border)
          .hover((s) => s.bg(t.raised))
          .on_mouse_down("left", stop)
          .on_click(() => toggleRightTab("git-panel"))
          .tooltip("Toggle Git Merge Requests Drawer (⇧⌘M)")
          .child(svg(I("git-mr")).size(13).text_color(gitOpen ? t.accent : t.muted))
          .child(
            div()
              .text_size(11.5)
              .font_medium()
              .text_color(gitOpen ? t.foreground : t.muted)
              .child("Git")
          )
          .when(mrCount > 0, (el) =>
            el.child(
              div()
                .px(5)
                .h(16)
                .flex()
                .items_center()
                .rounded(4)
                .bg("#1d2021")
                .text_size(10.5)
                .font_semibold()
                .text_color(t.accent)
                .child(String(mrCount))
            )
          )
      )
      .child(
        h_flex()
          .id("settings-btn")
          .w(26)
          .h(26)
          .flex_none()
          .items_center()
          .justify_center()
          .rounded(6)
          .cursor_pointer()
          .text_color(t.dim)
          .hover((s) => s.bg(t.surface).text_color(t.foreground))
          .on_mouse_down("left", stop)
          .on_click(() => run("app.settings"))
          .tooltip("Settings (⌘,)")
          .child(svg(I("settings")).size(14))
      );
  }
}
