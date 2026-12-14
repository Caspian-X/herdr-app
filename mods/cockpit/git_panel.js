// Git Merge Requests Right-Drawer Panel & Multi-Source Switcher Popup for Gruvbox Cockpit.
// Supports adding multiple per-device Git sources (different hosts, groups, or repos),
// swapping between them via header dropdown or settings list, manual refresh, and
// double-click full-window MR inspection. Zero personal/org info stored in git.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, InputState, Input } from "gpui-base";
import {
  props,
  run,
  theme,
  shared,
  setShared,
  openOverlay,
  closeOverlay,
  notify,
  checking,
} from "herdr";
import { I, stop, layoutNode, relTime } from "./helpers.js";
import * as GL from "./gitlab.js";
import { openMrViewerWindow } from "./mr_viewer.js";

function scopeBadgeStyle(kind) {
  if (kind === "project") return { label: "REPO", fg: "#83a598", bg: "#83a59820", border: "#83a59855" };
  if (kind === "group") return { label: "GROUP", fg: "#d3869b", bg: "#d3869b20", border: "#d3869b55" };
  return { label: "HOST", fg: "#b8bb26", bg: "#b8bb2620", border: "#b8bb2655" };
}

export class GitPanel {
  init(_p, cx) {
    this.tab = localStorage.getItem("cockpit.git.tab") || "my"; // my | reviews | all
    if (!["my", "reviews", "all"].includes(this.tab)) this.tab = "my";
    this.searchQuery = "";
    this.searchFocused = false;
    this.labelFocused = false;
    this.urlFocused = false;
    this.savingCfg = false;
    this.cfgError = null;
    this.selectedKey = null;
    this.hoverKey = null;
    this.hoverSrc = null;

    const { sources } = GL.getGitSources();
    this.providerDraft = "gitlab";
    this.editingSourceId = null; // null = adding new source, string = editing existing source
    this.showForm = sources.length === 0;
    this.showConfig = sources.length === 0;
    this.lastAddReq = shared("cockpit.gitAddReq") ?? 0;
    this.lastEditReq = shared("cockpit.gitEditReq")?.at ?? 0;
    this.lastSwitchReq = shared("cockpit.gitSwitchReq")?.at ?? 0;

    this.searchInput = InputState.new({ placeholder: "Filter !iid, title, repo, branch, author…" });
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

    this.labelInput = InputState.new({
      placeholder: "Optional name (e.g. Services Team, Personal)…",
      value: "",
    });
    this.labelInput.on("focus", (_e, cx) => {
      this.labelFocused = true;
      cx.notify();
    });
    this.labelInput.on("blur", (_e, cx) => {
      this.labelFocused = false;
      cx.notify();
    });
    this.labelInput.on("submit", (_e, cx) => this.saveSource(cx));

    this.urlInput = InputState.new({
      placeholder: "https://gitlab.com or group / repo URL…",
      value: "",
    });
    this.urlInput.on("focus", (_e, cx) => {
      this.urlFocused = true;
      cx.notify();
    });
    this.urlInput.on("blur", (_e, cx) => {
      this.urlFocused = false;
      cx.notify();
    });
    this.urlInput.on("submit", (_e, cx) => this.saveSource(cx));
  }

  close() {
    try {
      this.searchInput?.release?.();
      this.labelInput?.release?.();
      this.urlInput?.release?.();
    } catch {
      // ignore
    }
  }

  setTab(next, cx) {
    if (this.tab === next) return;
    this.tab = next;
    try {
      localStorage.setItem("cockpit.git.tab", next);
    } catch {
      // ignore
    }
    const slot = GL.getActiveTabs()[next];
    if (slot && slot.at > 0 && slot.state !== GL.gitStore.stateFilter && !checking()) {
      slot.items = [];
      slot.at = 0;
      slot.error = null;
      slot.state = GL.gitStore.stateFilter;
      slot.loading = true;
      cx?.notify?.();
      this.doRefresh(cx, null, true);
      return;
    }
    cx?.notify?.();
  }

  toggleWidth() {
    const node = layoutNode("inspector");
    const w = node?.size?.px ?? 420;
    run("layout.resize", { id: "inspector", px: w >= 600 ? 420 : 720 });
  }

  doRefresh(cx, sourceId = null, force = false) {
    if (checking()) return;
    cx.spawn(async (cx) => {
      await GL.refreshMrTab(this.tab, sourceId, { force });
      cx.notify();
    });
  }

  selectState(nextState, cx) {
    if (GL.gitStore.stateFilter === nextState) return;
    GL.setStateFilter(nextState);
    const tabs = GL.getActiveTabs();
    const slot = tabs[this.tab];
    const { active } = GL.getGitSources();
    if ((slot.at > 0 || slot.loading || active) && !checking()) {
      // Switch UI state immediately and show loading spinner in the MR list area.
      slot.items = [];
      slot.at = 0;
      slot.error = null;
      slot.state = nextState;
      slot.loading = true;
      cx.notify();
      this.doRefresh(cx, null, true);
    } else {
      cx.notify();
    }
  }

  startAddSource(cx) {
    this.editingSourceId = null;
    this.providerDraft = "gitlab";
    this.labelInput.set_value("");
    this.urlInput.set_value("");
    this.cfgError = null;
    this.showConfig = true;
    this.showForm = true;
    cx?.notify?.();
  }

  startEditSource(src, cx) {
    if (!src) return;
    this.editingSourceId = src.id;
    this.providerDraft = src.provider || "gitlab";
    this.labelInput.set_value(src.label || "");
    this.urlInput.set_value(src.url || "");
    this.cfgError = null;
    this.showConfig = true;
    this.showForm = true;
    cx?.notify?.();
  }

  swapToSource(id, cx) {
    const activated = GL.selectGitSource(id);
    if (!activated) return;
    this.selectedKey = null;
    const tabs = GL.getTabsForSource(id);
    const slot = tabs[this.tab];
    // Auto-fetch if this source has never been loaded for the current tab or state changed.
    if ((slot.at === 0 || slot.state !== GL.gitStore.stateFilter) && !slot.loading && !checking()) {
      this.doRefresh(cx, id);
    } else {
      cx?.notify?.();
    }
  }

  deleteSource(id, cx) {
    if (this.editingSourceId === id) {
      this.editingSourceId = null;
      this.labelInput.set_value("");
      this.urlInput.set_value("");
    }
    GL.removeGitSource(id);
    const { sources } = GL.getGitSources();
    if (sources.length === 0) {
      this.showConfig = true;
      this.showForm = true;
    }
    cx?.notify?.();
  }

  saveSource(cx) {
    if (this.savingCfg || checking()) return;
    const rawUrl = (this.urlInput.value() ?? "").trim();
    const label = (this.labelInput.value() ?? "").trim();
    const editId = this.editingSourceId;

    this.savingCfg = true;
    this.cfgError = null;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const saved = await GL.saveGitSource({
          editId,
          provider: this.providerDraft,
          rawUrl,
          label,
        });
        this.editingSourceId = null;
        this.labelInput.set_value("");
        this.urlInput.set_value("");
        this.showForm = false;
        this.showConfig = false;
        const name = GL.sourceDisplayName(saved);
        notify({
          title: editId ? "Git source updated" : "Git source added",
          body: `${name} (${saved.scopeKind})`,
          level: "success",
          timeout: 2400,
        });
        await GL.refreshMrTab(this.tab, saved.id);
      } catch (e) {
        this.cfgError = String(e?.message ?? e);
      } finally {
        this.savingCfg = false;
        cx.notify();
      }
    });
  }

  openSourceMenu(e) {
    const { sources } = GL.getGitSources();
    if (sources.length === 0) {
      this.showConfig = true;
      this.showForm = true;
      return;
    }
    const pos = e?.position;
    const h = Math.max(150, Math.min(360, 82 + sources.length * 42));
    openOverlay({
      mod: "cockpit",
      kind: "popup",
      width: 296,
      height: h,
      at: pos ? { x: Math.max(8, pos.x - 40), y: pos.y + 14 } : "pointer",
      props: { part: "gitsourcemenu", width: 296, height: h, tab: this.tab },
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

  renderSettings(sources, activeSourceId, t) {
    const auth = GL.gitStore.auth;
    const editing = Boolean(this.editingSourceId);

    return v_flex()
      .flex_none()
      .px(10)
      .py(9)
      .gap(8)
      .bg("#191b1c")
      .border_b(1)
      .border_color(t.border)
      // Header row
      .child(
        h_flex()
          .items_center()
          .justify_between()
          .child(
            div()
              .text_size(10.5)
              .font_semibold()
              .text_color(t.muted)
              .child(`GIT SOURCES (${sources.length}) · LOCAL ONLY`)
          )
          .child(
            h_flex()
              .gap(4)
              .items_center()
              .when(sources.length > 0 && !this.showForm, (el) =>
                el.child(
                  h_flex()
                    .id("git-cfg-new-btn")
                    .h(20)
                    .px(7)
                    .gap(3)
                    .items_center()
                    .rounded(4)
                    .cursor_pointer()
                    .bg("#fabd2f22")
                    .border_1()
                    .border_color("#fabd2f66")
                    .hover((s) => s.bg("#fabd2f34"))
                    .on_click((_e, cx) => this.startAddSource(cx))
                    .child(svg(I("plus")).size(10).text_color("#fabd2f"))
                    .child(div().text_size(10).font_semibold().text_color("#fabd2f").child("Add"))
                )
              )
              .when(sources.length > 0, (el) =>
                el.child(
                  div()
                    .id("git-cfg-hide")
                    .px(5)
                    .py(1)
                    .rounded(4)
                    .cursor_pointer()
                    .text_size(10.5)
                    .text_color(t.dim)
                    .hover((s) => s.bg(t.surface).text_color(t.foreground))
                    .on_click((_e, cx) => {
                      this.showConfig = false;
                      this.editingSourceId = null;
                      cx.notify();
                    })
                    .child("Hide")
                )
              )
          )
      )
      // Saved Sources List (clickable to swap, plus edit/remove)
      .when(sources.length > 0, (el) =>
        el.child(
          v_flex()
            .gap(4)
            .children(
              sources.map((src) => {
                const isActive = src.id === activeSourceId;
                const hov = this.hoverSrc === src.id;
                const sb = scopeBadgeStyle(src.scopeKind);
                return h_flex()
                  .id(`git-src-row-${src.id}`)
                  .px(8)
                  .py(5)
                  .gap(6)
                  .items_center()
                  .rounded(5)
                  .cursor_pointer()
                  .bg(isActive ? t.selected : t.surface)
                  .border_1()
                  .border_color(isActive ? "#fabd2f66" : t.border)
                  .hover((s) => s.bg(isActive ? t.selected : t.raised))
                  .on_hover((h, cx) => {
                    this.hoverSrc = h ? src.id : this.hoverSrc === src.id ? null : this.hoverSrc;
                    cx.notify();
                  })
                  .on_click((_e, cx) => this.swapToSource(src.id, cx))
                  .child(
                    div()
                      .w(6)
                      .h(6)
                      .rounded(3)
                      .flex_none()
                      .bg(isActive ? "#b8bb26" : t.dim)
                  )
                  .child(
                    v_flex()
                      .flex_1()
                      .min_w(0)
                      .gap(1)
                      .child(
                        h_flex()
                          .gap(5)
                          .items_center()
                          .child(
                            div()
                              .truncate()
                              .text_size(11.5)
                              .font_medium()
                              .text_color(isActive ? "#fbf1c7" : t.foreground)
                              .child(GL.sourceDisplayName(src))
                          )
                          .child(
                            div()
                              .flex_none()
                              .px(4)
                              .h(14)
                              .flex()
                              .items_center()
                              .rounded(3)
                              .bg(sb.bg)
                              .text_size(8.5)
                              .font_semibold()
                              .text_color(sb.fg)
                              .child(sb.label)
                          )
                      )
                      .child(
                        div()
                          .truncate()
                          .text_size(9.5)
                          .text_color(t.dim)
                          .child(GL.sourceSubtitle(src))
                      )
                  )
                  .when(hov || isActive, (act) =>
                    act
                      .child(
                        h_flex()
                          .id(`git-src-edit-${src.id}`)
                          .w(20)
                          .h(20)
                          .flex_none()
                          .items_center()
                          .justify_center()
                          .rounded(4)
                          .cursor_pointer()
                          .text_color(t.dim)
                          .hover((s) => s.bg(t.hover).text_color(t.foreground))
                          .on_mouse_down("left", stop)
                          .on_click((_e, cx) => {
                            cx.stop_propagation();
                            this.startEditSource(src, cx);
                          })
                          .tooltip("Edit source")
                          .child(svg(I("settings")).size(10.5))
                      )
                      .child(
                        h_flex()
                          .id(`git-src-del-${src.id}`)
                          .w(20)
                          .h(20)
                          .flex_none()
                          .items_center()
                          .justify_center()
                          .rounded(4)
                          .cursor_pointer()
                          .text_color(t.dim)
                          .hover((s) => s.bg("#fb493424").text_color("#fb4934"))
                          .on_mouse_down("left", stop)
                          .on_click((_e, cx) => {
                            cx.stop_propagation();
                            this.deleteSource(src.id, cx);
                          })
                          .tooltip("Remove source")
                          .child(svg(I("trash")).size(10.5))
                      )
                  );
              })
            )
        )
      )
      // Add / Edit Source Form
      .when(this.showForm || sources.length === 0, (el) =>
        el.child(
          v_flex()
            .pt(sources.length > 0 ? 6 : 0)
            .gap(7)
            .when(sources.length > 0, (b) => b.border_t(1).border_color(t.border))
            .child(
              div()
                .text_size(10)
                .font_semibold()
                .text_color(t.accent)
                .child(editing ? "EDIT SOURCE" : "ADD GIT SOURCE")
            )
            // Provider Selector
            .child(
              h_flex()
                .gap(5)
                .items_center()
                .children(
                  GL.GIT_PROVIDERS.map((prov) => {
                    const selected = this.providerDraft === prov.id;
                    return h_flex()
                      .id(`git-prov-${prov.id}`)
                      .h(23)
                      .px(8)
                      .gap(5)
                      .items_center()
                      .rounded(5)
                      .cursor_pointer()
                      .bg(selected ? "#fabd2f22" : t.surface)
                      .border_1()
                      .border_color(selected ? "#fabd2f77" : t.border)
                      .on_click((_e, cx) => {
                        this.providerDraft = prov.id;
                        cx.notify();
                      })
                      .child(div().w(6).h(6).rounded(3).bg(selected ? "#fabd2f" : t.dim))
                      .child(
                        div()
                          .text_size(10.5)
                          .font_semibold()
                          .text_color(selected ? "#fbf1c7" : t.muted)
                          .child(`${prov.label} (${prov.cli})`)
                      );
                  })
                )
                .child(div().text_size(10).text_color(t.dim).child("· GitLab supported"))
            )
            // Optional Custom Name
            .child(
              div()
                .id("git-label-input-wrap")
                .w_full()
                .px(8)
                .py(4)
                .rounded(5)
                .bg(t.surface)
                .border_1()
                .border_color(this.labelFocused ? t.accent : t.border)
                .cursor_text()
                .on_mouse_down("left", (_e, cx) => {
                  cx.stop_propagation();
                  this.labelInput.focus();
                })
                .child(Input.new(this.labelInput).w_full().text_size(11).text_color(t.foreground))
            )
            // URL Input
            .child(
              v_flex()
                .gap(3)
                .child(
                  div()
                    .id("git-url-input-wrap")
                    .w_full()
                    .px(8)
                    .py(5)
                    .rounded(5)
                    .bg(t.surface)
                    .border_1()
                    .border_color(this.urlFocused ? t.accent : t.input)
                    .cursor_text()
                    .on_mouse_down("left", (_e, cx) => {
                      cx.stop_propagation();
                      this.urlInput.focus();
                    })
                    .child(Input.new(this.urlInput).w_full().text_size(11.5).text_color(t.foreground))
                )
                .child(
                  div()
                    .text_size(10)
                    .text_color(t.dim)
                    .child("Paste instance root (https://gitlab.com), group/subgroup URL, or repo URL.")
                )
            )
            // Action Row
            .child(
              h_flex()
                .items_center()
                .justify_between()
                .gap(6)
                .child(
                  auth.checked && auth.authenticated
                    ? div()
                        .flex_1()
                        .min_w(0)
                        .truncate()
                        .text_size(10)
                        .text_color("#b8bb26")
                        .child(`glab: @${auth.username} (${auth.hostname})`)
                    : div().flex_1().text_size(10).text_color(t.dim).child("Uses authenticated `glab` CLI")
                )
                .child(
                  h_flex()
                    .gap(5)
                    .flex_none()
                    .when(sources.length > 0, (c) =>
                      c.child(
                        h_flex()
                          .id("git-cfg-cancel")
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
                            this.editingSourceId = null;
                            this.showForm = false;
                            this.cfgError = null;
                            cx.notify();
                          })
                          .child("Cancel")
                      )
                    )
                    .child(
                      h_flex()
                        .id("git-cfg-save")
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
                        .on_click((_e, cx) => this.saveSource(cx))
                        .when(this.savingCfg, (s) =>
                          s.child(svg(I("spinner")).size(11).text_color("#fabd2f").spin(900))
                        )
                        .child(
                          div()
                            .text_size(11)
                            .font_semibold()
                            .text_color("#fabd2f")
                            .child(
                              this.savingCfg
                                ? "Connecting…"
                                : editing
                                ? "Update & Fetch"
                                : "Add & Fetch"
                            )
                        )
                    )
                )
            )
            .when(Boolean(this.cfgError), (e) =>
              e.child(div().text_size(11).text_color("#fb4934").child(this.cfgError))
            )
        )
      );
  }

  renderMrRow(mr, t) {
    const selected = this.selectedKey === mr.key;
    const hovered = this.hoverKey === mr.key;
    const st = GL.mrStateBadge(mr);
    const mergeInfo = GL.mergeReadinessInfo(mr);
    const apprInfo = GL.approvalSummaryInfo(mr.approvals);
    const rel = GL.shortRelIso(mr.updatedAt);

    return v_flex()
      .id(`mr-${mr.key}`)
      .px(10)
      .py(8)
      .gap(4)
      .flex_none()
      .cursor_pointer()
      .border_b(1)
      .border_color("#282828")
      .bg(selected ? t.selected : hovered ? t.surface : "#00000000")
      .on_hover((h, cx) => {
        this.hoverKey = h ? mr.key : this.hoverKey === mr.key ? null : this.hoverKey;
        cx.notify();
      })
      .on_click((e, cx) => {
        this.selectedKey = mr.key;
        cx.notify();
        if (e.click_count >= 2) {
          openMrViewerWindow(mr);
        }
      })
      .child(
        h_flex()
          .items_center()
          .gap(5)
          .child(
            div()
              .flex_none()
              .px(5)
              .h(16)
              .flex()
              .items_center()
              .rounded(3)
              .bg(st.bg)
              .border_1()
              .border_color(st.border)
              .text_size(9)
              .font_semibold()
              .text_color(st.fg)
              .child(st.label)
          )
          .child(
            div()
              .flex_none()
              .text_size(11.5)
              .font_semibold()
              .text_color(t.accent)
              .child(`!${mr.iid}`)
          )
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_size(10.5)
              .text_color(t.muted)
              .tooltip(mr.repoPath)
              .child(mr.repoName)
          )
          .when(hovered || selected, (el) =>
            el.child(
              h_flex()
                .gap(2)
                .flex_none()
                .child(
                  h_flex()
                    .id(`mr-open-${mr.key}`)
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
                      openMrViewerWindow(mr);
                    })
                    .tooltip("Open MR Viewer")
                    .child(svg(I("expand")).size(11))
                )
                .when(Boolean(mr.webUrl), (w) =>
                  w.child(
                    h_flex()
                      .id(`mr-web-${mr.key}`)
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
                        GL.openUrlInBrowser(mr.webUrl);
                      })
                      .tooltip("Open in GitLab")
                      .child(svg(I("external-link")).size(11))
                  )
                )
            )
          )
          .when(Boolean(apprInfo && mr.state === "opened"), (el) =>
            el.child(
              h_flex()
                .px(5)
                .h(16)
                .gap(3)
                .flex_none()
                .items_center()
                .rounded(3)
                .bg(apprInfo.bg)
                .border_1()
                .border_color(apprInfo.border)
                .when(apprInfo.ok, (c) => c.child(svg(I("check")).size(8.5).text_color(apprInfo.fg)))
                .child(
                  div()
                    .text_size(9.5)
                    .font_semibold()
                    .text_color(apprInfo.fg)
                    .child(apprInfo.shortLabel || (apprInfo.ok ? "Appr" : "0 appr"))
                )
            )
          )
      )
      .child(
        div()
          .text_size(12)
          .text_color(selected ? "#fbf1c7" : t.foreground)
          .overflow_hidden()
          .max_h(36)
          .child(mr.title)
      )
      .child(
        h_flex()
          .items_center()
          .gap(6)
          .child(svg(I("branch")).size(9.5).flex_none().text_color(t.dim))
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_size(10.5)
              .text_color(t.dim)
              .tooltip(`${mr.sourceBranch} → ${mr.targetBranch}`)
              .child(`${mr.sourceBranch} → ${mr.targetBranch}`)
          )
          .when(mr.state === "opened", (el) =>
            el.child(
              div()
                .flex_none()
                .px(5)
                .h(15)
                .flex()
                .items_center()
                .rounded(3)
                .bg(mergeInfo.bg)
                .text_size(9.5)
                .font_medium()
                .text_color(mergeInfo.fg)
                .child(mergeInfo.label)
            )
          )
          .when(mr.userNotesCount > 0, (el) =>
            el.child(
              h_flex()
                .flex_none()
                .gap(2)
                .items_center()
                .text_color(t.dim)
                .child(svg(I("message")).size(9.5))
                .child(div().text_size(10).child(String(mr.userNotesCount)))
            )
          )
          .when(Boolean(rel), (el) =>
            el.child(div().flex_none().text_size(10).text_color(t.dim).child(rel))
          )
      );
  }

  render(cx) {
    shared("cockpit.gitRev");
    shared("cockpit.gitConfig");

    // Handle requests coming from the GitSourceMenu popup ("Add", "Edit", or source switch).
    const addReq = shared("cockpit.gitAddReq");
    if (addReq && addReq !== this.lastAddReq) {
      this.lastAddReq = addReq;
      this.editingSourceId = null;
      this.providerDraft = "gitlab";
      this.labelInput.set_value("");
      this.urlInput.set_value("");
      this.cfgError = null;
      this.showConfig = true;
      this.showForm = true;
    }
    const editReq = shared("cockpit.gitEditReq");
    if (editReq?.at && editReq.at !== this.lastEditReq) {
      this.lastEditReq = editReq.at;
      const target = GL.getGitSources().sources.find((s) => s.id === editReq.id);
      if (target) {
        this.editingSourceId = target.id;
        this.providerDraft = target.provider || "gitlab";
        this.labelInput.set_value(target.label || "");
        this.urlInput.set_value(target.url || "");
        this.cfgError = null;
        this.showConfig = true;
        this.showForm = true;
      }
    }
    const swReq = shared("cockpit.gitSwitchReq");
    if (swReq?.at && swReq.at !== this.lastSwitchReq) {
      this.lastSwitchReq = swReq.at;
      this.selectedKey = null;
      const tabs = GL.getTabsForSource(swReq.id);
      const sl = tabs[this.tab];
      if ((sl.at === 0 || sl.state !== GL.gitStore.stateFilter) && !sl.loading && !checking() && cx) {
        this.doRefresh(cx, swReq.id);
      }
    }

    const t = theme();
    const { sources, activeSourceId, active } = GL.getGitSources();
    const cfg = active ?? GL.getGitConfig();
    const tabs = GL.getActiveTabs();
    const slot = tabs[this.tab];
    const stFilter = GL.gitStore.stateFilter;
    const nodeW = layoutNode("inspector")?.size?.px ?? 420;
    const isWide = nodeW >= 600;

    const scopeLabel = active ? GL.sourceDisplayName(active) : "Add Source";
    const visibleItems = slot.items.filter((mr) => GL.matchesMrSearch(mr, this.searchQuery));

    const tabBtn = (key, label, count) => {
      const isAct = this.tab === key;
      return h_flex()
        .id(`git-tab-${key}`)
        .flex_1()
        .h(26)
        .px(6)
        .gap(5)
        .items_center()
        .justify_center()
        .rounded(5)
        .cursor_pointer()
        .bg(isAct ? t.selected : "#00000000")
        .when(isAct, (e) => e.border_1().border_color("#504945"))
        .when(!isAct, (e) => e.hover((s) => s.bg(t.surface)))
        .on_click((_e, cx) => this.setTab(key, cx))
        .child(
          div()
            .text_size(11.5)
            .font_medium()
            .text_color(isAct ? "#fbf1c7" : t.muted)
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
              .text_color(isAct ? t.accent : t.dim)
              .child(String(count))
          )
        );
    };

    const statePill = (val, label) => {
      const on = stFilter === val;
      return h_flex()
        .id(`git-st-${val}`)
        .h(21)
        .px(7)
        .flex_none()
        .items_center()
        .rounded(4)
        .cursor_pointer()
        .bg(on ? "#fabd2f20" : t.surface)
        .border_1()
        .border_color(on ? "#fabd2f66" : t.border)
        .hover((s) => s.bg(on ? "#fabd2f2e" : t.raised))
        .on_click((_e, cx) => this.selectState(val, cx))
        .child(
          div()
            .text_size(10.5)
            .font_medium()
            .text_color(on ? "#fabd2f" : t.muted)
            .child(label)
        );
    };

    return v_flex()
      .id("cockpit-git")
      .size_full()
      .min_h(0)
      .bg(t.background)
      .text_color(t.foreground)
      // 1. Header Bar
      .child(
        h_flex()
          .flex_none()
          .h(36)
          .px(10)
          .gap(6)
          .items_center()
          .border_b(1)
          .border_color(t.border)
          .child(svg(I("git-mr")).size(13).flex_none().text_color(t.accent))
          .child(div().text_size(11).font_semibold().text_color("#fbf1c7").child("GIT"))
          .child(
            h_flex()
              .id("git-scope-pill")
              .h(22)
              .px(7)
              .gap(4)
              .max_w(178)
              .items_center()
              .rounded(5)
              .cursor_pointer()
              .bg(t.surface)
              .border_1()
              .border_color(active ? t.border : "#fabd2f66")
              .hover((s) => s.bg(t.raised))
              .on_mouse_down("left", (e, cx) => {
                cx.stop_propagation();
                if (sources.length > 0) {
                  this.openSourceMenu(e);
                } else {
                  this.startAddSource(cx);
                }
              })
              .tooltip(
                active
                  ? `${GL.sourceSubtitle(active)} (${sources.length} source${sources.length === 1 ? "" : "s"} — click to switch)`
                  : "Add a Git source"
              )
              .child(
                div()
                  .truncate()
                  .text_size(10.5)
                  .font_medium()
                  .text_color(active ? t.foreground : "#fabd2f")
                  .child(scopeLabel)
              )
              .when(sources.length > 1, (el) =>
                el.child(
                  div()
                    .px(4)
                    .h(14)
                    .flex_none()
                    .flex()
                    .items_center()
                    .rounded(3)
                    .bg("#1d2021")
                    .text_size(9)
                    .font_semibold()
                    .text_color(t.accent)
                    .child(String(sources.length))
                )
              )
              .child(svg(I("chevron-down")).size(9).flex_none().text_color(t.dim))
          )
          .child(div().flex_1())
          .child(
            this.iconBtn(
              "git-refresh",
              slot.loading ? "spinner" : "refresh",
              "Refresh Merge Requests via glab",
              (cx) => this.doRefresh(cx),
              t,
              { spinning: slot.loading }
            )
          )
          .child(
            this.iconBtn(
              "git-settings",
              "settings",
              "Manage Git Sources (local only)",
              (cx) => {
                this.showConfig = !this.showConfig;
                if (this.showConfig && sources.length === 0) this.showForm = true;
                cx.notify();
              },
              t,
              { active: this.showConfig }
            )
          )
          .child(
            this.iconBtn(
              "git-expand",
              isWide ? "shrink" : "expand",
              isWide ? "Standard Width" : "Wide Drawer",
              () => this.toggleWidth(),
              t
            )
          )
          .child(
            this.iconBtn("git-close", "x", "Hide Drawer", () => run("layout.hide", { id: "inspector" }), t)
          )
      )
      // 2. Collapsible Sources Manager & Add/Edit Form
      .when(this.showConfig, (el) => el.child(this.renderSettings(sources, activeSourceId, t)))
      // 3. Preset Tabs
      .child(
        h_flex()
          .flex_none()
          .px(8)
          .py(6)
          .gap(4)
          .border_b(1)
          .border_color(t.border)
          .child(tabBtn("my", "My MRs", tabs.my.items.length))
          .child(tabBtn("reviews", "Reviews", tabs.reviews.items.length))
          .child(tabBtn("all", cfg.scopeKind === "instance" ? "All Mine" : "Team", tabs.all.items.length))
      )
      // 4. Search & State Filter Bar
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
              .id("git-search-wrap")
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
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .child(Input.new(this.searchInput).w_full().text_size(11.5).text_color(t.foreground))
              )
              .when(Boolean(this.searchQuery), (el) =>
                el.child(
                  h_flex()
                    .id("git-search-clear")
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
              .gap(4)
              .items_center()
              .child(statePill("opened", "Open"))
              .child(statePill("merged", "Merged"))
              .child(statePill("closed", "Closed"))
              .child(statePill("all", "All"))
          )
      )
      // 5. Scrollable MR List Body
      .child(
        div()
          .flex_1()
          .min_h(0)
          .relative()
          .child(
            v_flex()
              .id("git-mr-scroll")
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
                    .child(div().text_size(11.5).font_semibold().text_color("#fb4934").child("GitLab fetch failed"))
                    .child(div().text_size(11).text_color(t.foreground).child(slot.error))
                    .child(
                      h_flex()
                        .pt(2)
                        .child(
                          h_flex()
                            .id("git-retry-btn")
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
                    .child(svg(I("git-mr")).size(24).text_color(t.dim))
                    .child(
                      div()
                        .text_size(12.5)
                        .font_semibold()
                        .text_color(t.foreground)
                        .child(
                          this.tab === "my"
                            ? "My Merge Requests"
                            : this.tab === "reviews"
                            ? "Review Requests & Assigned"
                            : "Team / All Merge Requests"
                        )
                    )
                    .child(
                      div()
                        .text_size(11.5)
                        .text_color(t.dim)
                        .child(
                          active
                            ? `Source: ${GL.sourceDisplayName(active)} · manual refresh only.`
                            : "Add a GitLab source above or fetch directly via `glab`."
                        )
                    )
                    .child(
                      h_flex()
                        .id("git-initial-fetch")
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
                        .child(div().text_size(12).font_semibold().text_color("#fabd2f").child("Fetch MRs from GitLab"))
                    )
                )
              )
              .when(slot.loading, (el) =>
                el.child(
                  v_flex()
                    .px(16)
                    .py(36)
                    .gap(8)
                    .items_center()
                    .justify_center()
                    .child(svg(I("spinner")).size(16).text_color(t.accent).spin(900))
                    .child(
                      div()
                        .text_size(12)
                        .text_color(t.muted)
                        .child(
                          `Fetching ${stFilter === "opened" ? "open" : stFilter === "all" ? "" : stFilter} MRs from GitLab…`.replace(
                            "  ",
                            " "
                          )
                        )
                    )
                )
              )
              .when(!slot.loading && slot.at > 0, (el) =>
                el
                  .children(visibleItems.map((mr) => this.renderMrRow(mr, t)))
                  .when(visibleItems.length === 0, (e) =>
                    e.child(
                      v_flex()
                        .px(16)
                        .py(24)
                        .gap(6)
                        .items_center()
                        .child(
                          div()
                            .text_size(12)
                            .text_color(t.muted)
                            .child(
                              this.searchQuery
                                ? "No MRs match your search."
                                : `No ${stFilter === "all" ? "" : stFilter + " "}MRs found.`
                            )
                        )
                        .when(Boolean(this.searchQuery), (x) =>
                          x.child(
                            div()
                              .id("git-empty-clear")
                              .px(10)
                              .py(4)
                              .rounded(5)
                              .cursor_pointer()
                              .bg(t.surface)
                              .text_size(11)
                              .text_color(t.accent)
                              .hover((s) => s.bg(t.raised))
                              .on_click((_e, cx) => {
                                this.searchQuery = "";
                                this.searchInput.set_value("");
                                cx.notify();
                              })
                              .child("Clear search")
                          )
                        )
                    )
                  )
              )
          )
          .child(Scrollbar.vertical("git-mr-scroll").absolute().inset_0())
      )
      // 6. Footer Bar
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
          .child(div().text_size(10).text_color(t.dim).child("Double-click to inspect"))
      );
  }
}

// --- Quick Git Source Switcher Popup (opened from header pill) ---

export class GitSourceMenu {
  init() {
    this.hoverId = null;
  }

  close() {
    const id = props()?.overlay;
    if (id) closeOverlay(id);
  }

  render() {
    shared("cockpit.gitRev");
    shared("cockpit.gitConfig");
    const t = theme();
    const p = props() ?? {};
    const W = Number(p.width) || 296;
    const H = Number(p.height) || 220;
    const { sources, activeSourceId } = GL.getGitSources();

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
          .child(div().text_size(10).font_semibold().text_color(t.dim).child(`SWITCH GIT SOURCE (${sources.length})`))
      )
      .child(
        div()
          .flex_1()
          .min_h(0)
          .relative()
          .child(
            v_flex()
              .id("git-src-pop-scroll")
              .absolute()
              .inset_0()
              .p(6)
              .gap(3)
              .overflow_y_scroll()
              .children(
                sources.map((src) => {
                  const isActive = src.id === activeSourceId;
                  const hov = this.hoverId === src.id;
                  const sb = scopeBadgeStyle(src.scopeKind);
                  const cachedCount = GL.gitStore.tabsBySource.get(src.id)?.my?.items?.length ?? 0;

                  return h_flex()
                    .id(`gsp-${src.id}`)
                    .px(8)
                    .py(6)
                    .gap(7)
                    .flex_none()
                    .items_center()
                    .rounded(5)
                    .cursor_pointer()
                    .bg(isActive ? t.selected : "#00000000")
                    .hover((s) => s.bg(isActive ? t.selected : t.hover))
                    .on_hover((h, cx) => {
                      this.hoverId = h ? src.id : this.hoverId === src.id ? null : this.hoverId;
                      cx.notify();
                    })
                    .on_click(() => {
                      GL.selectGitSource(src.id);
                      setShared("cockpit.gitSwitchReq", { id: src.id, at: Date.now() });
                      this.close();
                    })
                    .child(
                      div()
                        .w(14)
                        .flex_none()
                        .flex()
                        .items_center()
                        .justify_center()
                        .when(isActive, (el) => el.child(svg(I("check")).size(11).text_color("#b8bb26")))
                    )
                    .child(
                      v_flex()
                        .flex_1()
                        .min_w(0)
                        .gap(1)
                        .child(
                          h_flex()
                            .gap(5)
                            .items_center()
                            .child(
                              div()
                                .truncate()
                                .text_size(11.5)
                                .font_medium()
                                .text_color(isActive ? "#fbf1c7" : t.foreground)
                                .child(GL.sourceDisplayName(src))
                            )
                            .child(
                              div()
                                .flex_none()
                                .px(4)
                                .h(14)
                                .flex()
                                .items_center()
                                .rounded(3)
                                .bg(sb.bg)
                                .text_size(8.5)
                                .font_semibold()
                                .text_color(sb.fg)
                                .child(sb.label)
                            )
                        )
                        .child(
                          div()
                            .truncate()
                            .text_size(9.5)
                            .text_color(t.dim)
                            .child(GL.sourceSubtitle(src))
                        )
                    )
                    .when(cachedCount > 0 && !hov, (el) =>
                      el.child(
                        div()
                          .px(5)
                          .h(16)
                          .flex_none()
                          .flex()
                          .items_center()
                          .rounded(4)
                          .bg("#1d2021")
                          .text_size(9.5)
                          .font_semibold()
                          .text_color(t.accent)
                          .child(String(cachedCount))
                      )
                    )
                    .when(hov, (el) =>
                      el
                        .child(
                          h_flex()
                            .id(`gsp-edit-${src.id}`)
                            .w(22)
                            .h(22)
                            .flex_none()
                            .items_center()
                            .justify_center()
                            .rounded(4)
                            .cursor_pointer()
                            .text_color(t.muted)
                            .hover((s) => s.bg(t.raised).text_color(t.foreground))
                            .on_mouse_down("left", stop)
                            .on_click((_e, cx) => {
                              cx.stop_propagation();
                              setShared("cockpit.gitEditReq", { id: src.id, at: Date.now() });
                              this.close();
                            })
                            .tooltip("Source settings")
                            .child(svg(I("settings")).size(11.5))
                        )
                        .child(
                          h_flex()
                            .id(`gsp-del-${src.id}`)
                            .w(22)
                            .h(22)
                            .flex_none()
                            .items_center()
                            .justify_center()
                            .rounded(4)
                            .cursor_pointer()
                            .text_color(t.dim)
                            .hover((s) => s.bg("#fb493424").text_color("#fb4934"))
                            .on_mouse_down("left", stop)
                            .on_click((_e, cx) => {
                              cx.stop_propagation();
                              GL.removeGitSource(src.id);
                              if (GL.getGitSources().sources.length === 0) this.close();
                            })
                            .tooltip("Remove source")
                            .child(svg(I("trash")).size(11))
                        )
                    );
                })
              )
          )
          .child(Scrollbar.vertical("git-src-pop-scroll").absolute().inset_0())
      )
      .child(
        h_flex()
          .flex_none()
          .h(34)
          .px(8)
          .items_center()
          .justify_between()
          .border_t(1)
          .border_color(t.border)
          .child(
            h_flex()
              .id("gsp-add-source")
              .h(24)
              .px(9)
              .gap(5)
              .items_center()
              .rounded(4)
              .cursor_pointer()
              .bg("#fabd2f22")
              .border_1()
              .border_color("#fabd2f66")
              .hover((s) => s.bg("#fabd2f34"))
              .on_click(() => {
                setShared("cockpit.gitAddReq", Date.now());
                this.close();
              })
              .child(svg(I("plus")).size(11).text_color("#fabd2f"))
              .child(div().text_size(11).font_semibold().text_color("#fabd2f").child("Add Git Source"))
          )
          .child(
            h_flex()
              .id("gsp-done")
              .h(22)
              .px(9)
              .items_center()
              .rounded(4)
              .cursor_pointer()
              .bg(t.surface)
              .border_1()
              .border_color(t.border)
              .hover((s) => s.bg(t.raised))
              .on_click(() => this.close())
              .child(div().text_size(10.5).text_color(t.muted).child("Close"))
          )
      );
  }
}
