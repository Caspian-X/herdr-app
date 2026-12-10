// Overlays for Gruvbox Cockpit: New Agent/Worktree Menu, Agent Context Menu, Confirm Dialog.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar } from "gpui-base";
import {
  agents,
  spaces,
  props,
  run,
  theme,
  knownAgents,
  pickFolder,
  closeOverlay,
  openOverlay,
  shared,
  setShared,
  notify,
  checking,
} from "herdr";
import { I, progIcon, agentLocation, agentDisplayTitle } from "./helpers.js";
import * as G from "./git.js";
import { getRootFor, getRepo, repoKey, captureManualCheckpoint } from "./tracker.js";

function menuRow(id, iconEl, label, rightText, onClick, t, { danger = false } = {}) {
  return h_flex()
    .id(id)
    .h(29)
    .px(8)
    .gap(8)
    .items_center()
    .rounded(5)
    .cursor_pointer()
    .text_color(danger ? "#fb4934" : t.foreground)
    .hover((s) => s.bg(danger ? "#cc241d28" : t.hover))
    .on_click((_e, cx) => onClick(cx))
    .child(iconEl)
    .child(div().flex_1().truncate().text_size(12).child(label))
    .when(Boolean(rightText), (e) => e.child(div().text_size(10.5).text_color(t.dim).child(rightText)));
}

// --- 1. Quick-Launch Menu (+ button in topbar) ---
const KNOWN_AGENTS_KEY = "new-menu.agents";

export class NewMenu {
  init(_p, cx) {
    const sp = spaces().find((s) => s.active);
    const machine = sp?.machine ?? null;
    const where = machine ?? "";
    const cached = shared(KNOWN_AGENTS_KEY)?.[where] ?? [];
    this.agents = cached.filter((a) => a.installed).slice(0, 6);
    this.loading = this.agents.length === 0;
    if (checking()) return;
    cx.spawn(async (cx) => {
      try {
        const list = await knownAgents({ on: machine });
        setShared(KNOWN_AGENTS_KEY, { ...(shared(KNOWN_AGENTS_KEY) ?? {}), [where]: list });
        this.agents = list.filter((a) => a.installed).slice(0, 6);
      } catch {
        // Keep cached agents if background refresh fails
      } finally {
        this.loading = false;
        cx.notify();
      }
    });
  }

  close() {
    const id = props()?.overlay;
    if (id) closeOverlay(id);
  }

  render() {
    const t = theme();
    const sp = spaces().find((s) => s.active);

    return v_flex()
      .id("cockpit-newmenu")
      .size_full()
      .p(6)
      .gap(2)
      .bg(t.popover)
      .overflow_y_scrollbar()
      .child(div().px(8).pt(2).pb(3).text_size(10).font_semibold().text_color(t.dim).child("WORKSPACE"))
      .child(
        menuRow(
          "nm-shell",
          svg(I("terminal")).size(14).text_color(t.muted),
          "New Terminal Tab",
          "⌘T",
          () => {
            this.close();
            run("tab.new", sp ? { space: sp.id } : {});
          },
          t
        )
      )
      .child(
        menuRow(
          "nm-folder",
          svg(I("folder")).size(14).text_color(t.muted),
          "Open Folder as Space…",
          "⌘O",
          () => {
            this.close();
            pickFolder({ prompt: "Open Folder" }).then((folder) => {
              if (folder) run("space.new", { folder });
            });
          },
          t
        )
      )
      .when(Boolean(sp), (e) =>
        e
          .child(
            menuRow(
              "nm-wt-new",
              svg(I("branch")).size(14).text_color("#b8bb26"),
              "New Git Worktree…",
              "",
              () => {
                this.close();
                openOverlay({
                  mod: "worktree",
                  kind: "dialog",
                  width: 460,
                  height: 360,
                  props: { space: sp.id, action: "new" },
                });
              },
              t
            )
          )
          .child(
            menuRow(
              "nm-wt-open",
              svg(I("layers")).size(14).text_color("#83a598"),
              "Open Worktree…",
              "",
              () => {
                this.close();
                openOverlay({
                  mod: "worktree",
                  kind: "dialog",
                  width: 460,
                  height: 360,
                  props: { space: sp.id, action: "open" },
                });
              },
              t
            )
          )
      )
      .child(div().my(4).h(1).bg(t.border))
      .child(div().px(8).pb(4).text_size(10).font_semibold().text_color(t.dim).child("LAUNCH AGENT"))
      .when(this.loading && this.agents.length === 0, (e) =>
        e.child(div().px(8).py(6).text_size(11.5).text_color(t.dim).child("Checking installed agents…"))
      )
      .when(!this.loading && this.agents.length === 0, (e) =>
        e.child(div().px(8).py(6).text_size(11.5).text_color(t.dim).child("No installed agents found"))
      )
      .children(
        this.agents.map((a) =>
          menuRow(
            `nm-ag-${a.key}`,
            progIcon(a, 14, t.accent),
            a.name,
            "Tab",
            () => {
              this.close();
              run("tab.new", sp ? { space: sp.id, argv: a.run } : { argv: a.run });
            },
            t
          )
        )
      );
  }
}

// --- 2. Agent Card Right-Click Context Menu ---
export class AgentMenu {
  close() {
    const id = props()?.overlay;
    if (id) closeOverlay(id);
  }

  render(cx) {
    const t = theme();
    const p = props() ?? {};
    const a = agents().find((x) => x.address === p.address);

    return v_flex()
      .id("cockpit-agentmenu")
      .size_full()
      .p(6)
      .gap(2)
      .bg(t.popover)
      .child(
        menuRow(
          "am-focus",
          svg(I("bot")).size(13).text_color(t.accent),
          "Focus Agent",
          "",
          () => {
            this.close();
            run("agent.focus", { terminal: p.address });
          },
          t
        )
      )
      .child(
        menuRow(
          "am-diff",
          svg(I("diff")).size(13).text_color("#b8bb26"),
          "Inspect Request Changes",
          "",
          () => {
            this.close();
            run("agent.focus", { terminal: p.address });
            setShared("cockpit.inspect", { address: p.address, mode: "request", at: Date.now() });
            run("layout.show", { id: "inspector" });
          },
          t
        )
      )
      .child(
        menuRow(
          "am-snap",
          svg(I("camera")).size(13).text_color("#83a598"),
          "Capture Baseline Snapshot",
          "",
          () => {
            this.close();
            if (!a) return;
            const loc = agentLocation(a);
            const root = getRootFor(loc.cwd, loc.on);
            if (!root) {
              notify({ title: "Not a Git repo", level: "warning", timeout: 2400 });
              return;
            }
            captureManualCheckpoint(a.address, agentDisplayTitle(a), root, loc.on).then((req) => {
              if (req) {
                setShared("cockpit.inspect", { address: a.address, mode: "request", reqId: req.id, at: Date.now() });
                run("layout.show", { id: "inspector" });
                notify({ title: `Baseline Checkpoint #${req.num} captured`, level: "success", timeout: 2200 });
              }
            });
          },
          t
        )
      )
      .child(div().my(3).h(1).bg(t.border))
      .child(
        menuRow(
          "am-pin",
          svg(I("pin")).size(13).text_color(p.pinned ? t.accent : t.muted),
          p.pinned ? "Unpin Agent" : "Pin to Top",
          "",
          () => {
            this.close();
            run("terminal.pin", { terminal: p.address, pinned: !p.pinned });
          },
          t
        )
      )
      .child(
        menuRow(
          "am-peek",
          svg(I("eye")).size(13).text_color(t.muted),
          "Peek Terminal",
          "",
          () => {
            this.close();
            run("terminal.peek", { terminal: p.address });
          },
          t
        )
      )
      .child(div().my(3).h(1).bg(t.border))
      .child(
        menuRow(
          "am-kill",
          svg(I("trash")).size(13).text_color("#fb4934"),
          "Kill Agent",
          "",
          () => {
            this.close();
            run("terminal.kill", { terminal: p.address });
          },
          t,
          { danger: true }
        )
      );
  }
}

// --- 3. Gruvbox Confirmation Dialog ---
export class ConfirmDialog {
  close() {
    const id = props()?.overlay;
    if (id) closeOverlay(id);
  }

  render() {
    const t = theme();
    const p = props() ?? {};

    return v_flex()
      .id("cockpit-confirm")
      .size_full()
      .p(18)
      .gap(12)
      .bg(t.popover)
      .child(div().text_size(14).font_semibold().text_color("#fbf1c7").child(p.title || "Are you sure?"))
      .child(div().flex_1().text_size(12.5).text_color(t.muted).child(p.detail || ""))
      .child(
        h_flex()
          .justify_end()
          .gap(8)
          .child(
            h_flex()
              .id("cf-cancel")
              .h(30)
              .px(14)
              .items_center()
              .rounded(6)
              .cursor_pointer()
              .bg(t.surface)
              .border_1()
              .border_color(t.border)
              .text_size(12)
              .text_color(t.foreground)
              .hover((s) => s.bg(t.raised))
              .on_click(() => this.close())
              .child("Cancel")
          )
          .child(
            h_flex()
              .id("cf-ok")
              .h(30)
              .px(14)
              .items_center()
              .rounded(6)
              .cursor_pointer()
              .bg("#cc241d")
              .text_size(12)
              .font_semibold()
              .text_color("#fbf1c7")
              .hover((s) => s.bg("#fb4934"))
              .on_click(() => {
                const act = p.action;
                this.close();
                if (act?.kind === "discard") {
                  G.discardFile(act.root, act.on, act.file);
                }
              })
              .child(p.confirm || "Confirm")
          )
      );
  }
}

// --- 4. Multi-Repo Selector Popup (Option A) ---
export class RepoMenu {
  close() {
    const id = props()?.overlay;
    if (id) closeOverlay(id);
  }

  pick(wsKey, repoName) {
    const prev = shared("cockpit.repoFilter") ?? {};
    setShared("cockpit.repoFilter", { ...prev, [wsKey]: repoName });
    this.close();
  }

  render() {
    shared("cockpit.rev");
    const t = theme();
    const p = props() ?? {};
    const repo = p.root ? getRepo(p.root, p.on ?? null) : null;
    const wsKey = repoKey(p.root ?? "", p.on ?? null);
    const filters = shared("cockpit.repoFilter") ?? {};
    const selected = filters[wsKey] ?? null;

    const allRepos =
      repo?.childMeta ??
      (repo?.childRepos?.length
        ? repo.childRepos.map((c) => ({ ...c, branch: null, count: 0, add: 0, del: 0 }))
        : p.repos ?? []);
    const dirty = allRepos
      .filter((r) => r.count > 0)
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    const clean = allRepos
      .filter((r) => r.count === 0)
      .sort((a, b) => a.name.localeCompare(b.name));
    const totalFiles = dirty.reduce((s, r) => s + r.count, 0);
    const sectionHeaders = (dirty.length > 0 ? 28 : 0) + (clean.length > 0 ? 28 : 0);
    const menuH = Math.max(120, Math.min(440, Number(p.height) || 74 + sectionHeaders + allRepos.length * 32));

    const renderRepoItem = (r) => {
      const on = selected === r.name;
      return h_flex()
        .id(`rm-repo-${r.name}`)
        .h(30)
        .px(8)
        .gap(6)
        .flex_none()
        .items_center()
        .rounded(5)
        .cursor_pointer()
        .bg(on ? t.selected : "#00000000")
        .hover((s) => s.bg(on ? t.selected : t.hover))
        .on_click(() => this.pick(wsKey, r.name))
        .child(
          div()
            .w(14)
            .flex_none()
            .flex()
            .items_center()
            .justify_center()
            .child(
              on
                ? svg(I("check")).size(11).text_color(t.accent)
                : svg(I("branch")).size(11).text_color(r.count > 0 ? t.muted : t.dim)
            )
        )
        .child(
          div()
            .flex_1()
            .min_w(0)
            .truncate()
            .text_size(12)
            .text_color(on ? "#fbf1c7" : r.count > 0 ? t.foreground : t.muted)
            .when(on || r.count > 0, (e) => e.font_medium())
            .child(r.name)
        )
        .when(Boolean(r.branch), (e) =>
          e.child(
            div()
              .max_w(86)
              .truncate()
              .text_size(10)
              .text_color(t.dim)
              .child(r.branch)
          )
        )
        .when(r.count > 0, (e) =>
          e
            .child(
              div()
                .px(5)
                .h(16)
                .flex_none()
                .flex()
                .items_center()
                .rounded(4)
                .bg("#1d2021")
                .text_size(10)
                .font_semibold()
                .text_color(t.accent)
                .child(String(r.count))
            )
            .when(r.add > 0, (x) => x.child(div().flex_none().text_size(10).text_color("#b8bb26").child(`+${r.add}`)))
            .when(r.del > 0, (x) => x.child(div().flex_none().text_size(10).text_color("#fb4934").child(`-${r.del}`)))
        );
    };

    return v_flex()
      .w(330)
      .h(menuH)
      .min_h(0)
      .bg(t.popover)
      .child(
        div()
          .flex_none()
          .px(12)
          .pt(8)
          .pb(6)
          .border_b(1)
          .border_color(t.border)
          .text_size(10)
          .font_semibold()
          .text_color(t.dim)
          .child(`WORKSPACE REPOSITORIES (${allRepos.length})`)
      )
      .child(
        div()
          .flex_1()
          .min_h(0)
          .w_full()
          .relative()
          .child(
            v_flex()
              .id("cockpit-repomenu")
              .absolute()
              .inset_0()
              .overflow_y_scroll()
              .p(6)
              .gap(2)
              // All repos option
              .child(
                h_flex()
                  .id("rm-all")
                  .h(30)
                  .px(8)
                  .gap(6)
                  .flex_none()
                  .items_center()
                  .rounded(5)
                  .cursor_pointer()
                  .bg(!selected ? t.selected : "#00000000")
                  .hover((s) => s.bg(!selected ? t.selected : t.hover))
                  .on_click(() => this.pick(wsKey, null))
                  .child(
                    div()
                      .w(14)
                      .flex_none()
                      .flex()
                      .items_center()
                      .justify_center()
                      .child(
                        !selected
                          ? svg(I("check")).size(11).text_color(t.accent)
                          : svg(I("layers")).size(11).text_color(t.muted)
                      )
                  )
                  .child(
                    div()
                      .flex_1()
                      .truncate()
                      .text_size(12)
                      .font_medium()
                      .text_color(!selected ? "#fbf1c7" : t.foreground)
                      .child(`All repos (${allRepos.length})`)
                  )
                  .when(dirty.length > 0, (e) =>
                    e.child(
                      div()
                        .flex_none()
                        .text_size(10.5)
                        .text_color(t.dim)
                        .child(`${dirty.length} dirty · ${totalFiles}f`)
                    )
                  )
              )
              .when(dirty.length > 0, (e) =>
                e
                  .child(div().my(4).h(1).flex_none().bg(t.border))
                  .child(div().flex_none().px(8).pb(2).text_size(10).font_semibold().text_color(t.accent).child(`WITH CHANGES (${dirty.length})`))
                  .children(dirty.map(renderRepoItem))
              )
              .when(clean.length > 0, (e) =>
                e
                  .child(div().my(4).h(1).flex_none().bg(t.border))
                  .child(div().flex_none().px(8).pb(2).text_size(10).font_semibold().text_color(t.dim).child(`CLEAN (${clean.length})`))
                  .children(clean.map(renderRepoItem))
              )
          )
          .child(Scrollbar.vertical("cockpit-repomenu").absolute().inset_0())
      );
  }
}
