// Floating Jira Ticket Editor Window for Gruvbox Cockpit (openOverlay kind: "window").
// Automatically fetches fresh ticket details & comments on open, supports manual editing
// via `acli`, clamps all 4 edges inside the Herdr window, and provides an Open in Browser link.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, InputState, Input, TextareaState, Textarea } from "gpui-base";
import {
  props,
  theme,
  shared,
  openOverlay,
  closeOverlay,
  notify,
  checking,
} from "herdr";
import { I, stop, getWindowBoundsPx } from "./helpers.js";
import * as J from "./jira.js";

const EDGE_MARGIN_PX = 8;

function clampEditorPos(x, y, boxW, boxH) {
  const b = getWindowBoundsPx();
  const margin = EDGE_MARGIN_PX * b.zoom;
  const maxX = Math.max(margin, b.width - boxW - margin);
  const maxY = Math.max(margin, b.height - boxH - margin);
  return {
    x: Math.round(Math.max(margin, Math.min(maxX, x))),
    y: Math.round(Math.max(margin, Math.min(maxY, y))),
  };
}

export function openTicketEditorWindow(issueKey, { at = null, skipFetch = false } = {}) {
  const b = getWindowBoundsPx();
  const logicalW = Math.min(820, Math.max(580, Math.round(b.width / b.zoom - 48)));
  const logicalH = Math.min(680, Math.max(460, Math.round(b.height / b.zoom - 84)));
  const boxW = logicalW * b.zoom;
  const boxH = logicalH * b.zoom;

  let pos = at ?? J.jiraStore.editorPos;
  if (!pos) {
    pos = {
      x: Math.round((b.width - boxW) / 2),
      y: Math.round((b.height - boxH) / 2),
    };
  }
  const clamped = clampEditorPos(pos.x, pos.y, boxW, boxH);
  J.jiraStore.editorPos = clamped;

  const prevId = J.jiraStore.editorOverlayId;
  if (prevId) {
    J.jiraStore.editorOverlayId = null;
    closeOverlay(prevId);
  }

  const id = openOverlay({
    mod: "cockpit",
    kind: "window",
    width: logicalW,
    height: logicalH,
    at: clamped,
    props: {
      part: "ticketeditor",
      key: issueKey,
      width: logicalW,
      height: logicalH,
      skipFetch,
    },
  });
  J.jiraStore.editorOverlayId = id;
  return id;
}

export class TicketEditor {
  init(p, cx) {
    const initProps = p ?? props() ?? {};
    this.key = initProps.key ?? "";
    this.handle = cx.focus_handle();
    this.boxSize = null;
    this.dragging = false;
    this.lastPos = null;

    const cached = J.findCachedIssue(this.key);
    const cachedDetail = J.jiraStore.details.get(this.key);
    const savedDraft = J.jiraStore.editorDrafts.get(this.key);

    this.origSummary = savedDraft?.origSummary ?? cachedDetail?.issue?.summary ?? cached?.summary ?? "";
    this.origDesc = savedDraft?.origDesc ?? cachedDetail?.plainDesc ?? "";
    this.origLabels = [...(savedDraft?.origLabels ?? cachedDetail?.issue?.labels ?? cached?.labels ?? [])];

    this.summaryDraft = savedDraft?.summaryDraft ?? this.origSummary;
    this.descDraft = savedDraft?.descDraft ?? this.origDesc;
    this.labelsDraft = [...(savedDraft?.labelsDraft ?? this.origLabels)];
    this.commentDraft = savedDraft?.commentDraft ?? "";

    this.hydratedAt = savedDraft?.hydratedAt ?? cachedDetail?.at ?? 0;
    this.saving = false;
    this.transitioning = false;
    this.assigning = false;
    this.commenting = false;
    this.actionError = null;

    this.showStatusPicker = false;
    this.showAssigneePicker = false;
    this.focusedField = null;

    this.summaryInput = InputState.new({
      placeholder: "Ticket summary…",
      value: this.summaryDraft,
    });
    this.summaryInput.on("change", (_e, cx) => {
      this.summaryDraft = this.summaryInput.value();
      this.persistDraft();
      cx.notify();
    });
    this.summaryInput.on("focus", (_e, cx) => {
      this.focusedField = "summary";
      cx.notify();
    });
    this.summaryInput.on("blur", (_e, cx) => {
      if (this.focusedField === "summary") this.focusedField = null;
      cx.notify();
    });

    this.descInput = TextareaState.new({
      placeholder: "Ticket description…",
      value: this.descDraft,
      rows: 10,
    });
    this.descInput.set_auto_grow(6, 18);
    this.descInput.set_soft_wrap(true);
    this.descInput.on("change", (_e, cx) => {
      this.descDraft = this.descInput.value();
      this.persistDraft();
      cx.notify();
    });
    this.descInput.on("focus", (_e, cx) => {
      this.focusedField = "desc";
      cx.notify();
    });
    this.descInput.on("blur", (_e, cx) => {
      if (this.focusedField === "desc") this.focusedField = null;
      cx.notify();
    });

    this.labelInput = InputState.new({ placeholder: "Add label + Enter…" });
    this.labelInput.on("submit", (_e, cx) => this.addDraftLabel(cx));
    this.labelInput.on("focus", (_e, cx) => {
      this.focusedField = "label";
      cx.notify();
    });
    this.labelInput.on("blur", (_e, cx) => {
      if (this.focusedField === "label") this.focusedField = null;
      cx.notify();
    });

    this.customStatusInput = InputState.new({ placeholder: "Custom status name…" });
    this.customStatusInput.on("submit", (_e, cx) => {
      const val = (this.customStatusInput.value() ?? "").trim();
      if (val) this.doTransition(val, cx);
    });
    this.customStatusInput.on("focus", (_e, cx) => {
      this.focusedField = "status";
      cx.notify();
    });
    this.customStatusInput.on("blur", (_e, cx) => {
      if (this.focusedField === "status") this.focusedField = null;
      cx.notify();
    });

    this.customAssigneeInput = InputState.new({ placeholder: "Email or account ID…" });
    this.customAssigneeInput.on("submit", (_e, cx) => {
      const val = (this.customAssigneeInput.value() ?? "").trim();
      if (val) this.doAssign(val, false, cx);
    });
    this.customAssigneeInput.on("focus", (_e, cx) => {
      this.focusedField = "assignee";
      cx.notify();
    });
    this.customAssigneeInput.on("blur", (_e, cx) => {
      if (this.focusedField === "assignee") this.focusedField = null;
      cx.notify();
    });

    this.commentInput = TextareaState.new({
      placeholder: "Write a comment…",
      value: this.commentDraft,
      rows: 3,
    });
    this.commentInput.set_auto_grow(2, 8);
    this.commentInput.set_soft_wrap(true);
    this.commentInput.on("change", (_e, cx) => {
      this.commentDraft = this.commentInput.value();
      this.persistDraft();
      cx.notify();
    });
    this.commentInput.on("focus", (_e, cx) => {
      this.focusedField = "comment";
      cx.notify();
    });
    this.commentInput.on("blur", (_e, cx) => {
      if (this.focusedField === "comment") this.focusedField = null;
      cx.notify();
    });

    if (checking() || !this.key) return;
    if (!initProps.skipFetch) this.loadFresh(cx);
  }

  persistDraft() {
    if (!this.key) return;
    J.jiraStore.editorDrafts.set(this.key, {
      summaryDraft: this.summaryDraft,
      descDraft: this.descDraft,
      labelsDraft: [...this.labelsDraft],
      commentDraft: this.commentDraft,
      origSummary: this.origSummary,
      origDesc: this.origDesc,
      origLabels: [...this.origLabels],
      hydratedAt: this.hydratedAt,
    });
  }

  close() {
    const myId = props()?.overlay;
    if (myId && J.jiraStore.editorOverlayId === myId) {
      J.jiraStore.editorOverlayId = null;
    }
    try {
      this.summaryInput?.release?.();
      this.descInput?.release?.();
      this.labelInput?.release?.();
      this.customStatusInput?.release?.();
      this.customAssigneeInput?.release?.();
      this.commentInput?.release?.();
    } catch {
      // ignore
    }
  }

  closeWindow() {
    if (this.key) J.jiraStore.editorDrafts.delete(this.key);
    const id = props()?.overlay;
    if (id) {
      if (J.jiraStore.editorOverlayId === id) J.jiraStore.editorOverlayId = null;
      closeOverlay(id);
    }
  }

  finishDrag(e) {
    if (!this.dragging) return;
    this.dragging = false;
    const pos =
      e?.position && e?.local_position
        ? { x: e.position.x - e.local_position.x, y: e.position.y - e.local_position.y }
        : this.lastPos;
    this.lastPos = null;
    if (!pos) return;

    const p = props() ?? {};
    const b = getWindowBoundsPx();
    const boxW = this.boxSize?.width || (Number(p.width) || 780) * b.zoom;
    const boxH = this.boxSize?.height || (Number(p.height) || 640) * b.zoom;
    const clamped = clampEditorPos(pos.x, pos.y, boxW, boxH);
    J.jiraStore.editorPos = clamped;

    // If dropped past left, right, bottom, or top edge, snap cleanly inside all 4 window edges.
    if (Math.abs(clamped.x - pos.x) > 1 || Math.abs(clamped.y - pos.y) > 1) {
      this.persistDraft();
      openTicketEditorWindow(this.key, { at: clamped, skipFetch: true });
    }
  }

  hasDirtyFields() {
    if (this.summaryDraft !== this.origSummary) return true;
    if (this.descDraft !== this.origDesc) return true;
    if (this.labelsDraft.length !== this.origLabels.length) return true;
    for (let i = 0; i < this.labelsDraft.length; i++) {
      if (this.labelsDraft[i] !== this.origLabels[i]) return true;
    }
    return false;
  }

  hydrateFromDetail(detail, force = false) {
    if (!detail?.issue) return;
    if (!force && this.hasDirtyFields() && this.hydratedAt > 0) return;
    this.origSummary = detail.issue.summary ?? "";
    this.origDesc = detail.plainDesc ?? "";
    this.origLabels = [...(detail.issue.labels ?? [])];
    this.summaryDraft = this.origSummary;
    this.descDraft = this.origDesc;
    this.labelsDraft = [...this.origLabels];
    this.summaryInput.set_value(this.summaryDraft);
    this.descInput.set_value(this.descDraft);
    this.hydratedAt = detail.at || Date.now();
    this.persistDraft();
  }

  loadFresh(cx, forceHydrate = false) {
    if (!this.key || checking()) return;
    this.actionError = null;
    cx.spawn(async (cx) => {
      const detail = await J.fetchTicketDetail(this.key);
      if (detail?.issue) this.hydrateFromDetail(detail, forceHydrate);
      cx.notify();
    });
  }

  addDraftLabel(cx) {
    const raw = (this.labelInput.value() ?? "").trim().replace(/\s+/g, "-");
    if (!raw) return;
    if (!this.labelsDraft.includes(raw)) {
      this.labelsDraft = [...this.labelsDraft, raw];
      this.persistDraft();
    }
    this.labelInput.set_value("");
    cx.notify();
  }

  removeDraftLabel(lbl, cx) {
    this.labelsDraft = this.labelsDraft.filter((x) => x !== lbl);
    this.persistDraft();
    cx.notify();
  }

  discardDrafts(cx) {
    this.summaryDraft = this.origSummary;
    this.descDraft = this.origDesc;
    this.labelsDraft = [...this.origLabels];
    this.summaryInput.set_value(this.summaryDraft);
    this.descInput.set_value(this.descDraft);
    this.actionError = null;
    this.persistDraft();
    cx.notify();
  }

  saveDrafts(cx) {
    if (this.saving || !this.hasDirtyFields() || checking()) return;
    const changes = {};
    if (this.summaryDraft !== this.origSummary) changes.summary = this.summaryDraft.trim();
    if (this.descDraft !== this.origDesc) changes.description = this.descDraft;

    const added = this.labelsDraft.filter((l) => !this.origLabels.includes(l));
    const removed = this.origLabels.filter((l) => !this.labelsDraft.includes(l));
    if (added.length > 0) changes.labelsToAdd = added;
    if (removed.length > 0) changes.labelsToRemove = removed;

    this.saving = true;
    this.actionError = null;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        await J.editTicketFields(this.key, changes);
        const fresh = J.jiraStore.details.get(this.key);
        if (fresh) this.hydrateFromDetail(fresh, true);
        notify({ title: `Updated ${this.key}`, body: "Saved changes to Jira", level: "success", timeout: 2200 });
      } catch (e) {
        this.actionError = String(e?.message ?? e);
      } finally {
        this.saving = false;
        cx.notify();
      }
    });
  }

  doTransition(statusName, cx) {
    if (this.transitioning || !statusName || checking()) return;
    this.transitioning = true;
    this.showStatusPicker = false;
    this.actionError = null;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        await J.transitionTicket(this.key, statusName);
        this.customStatusInput.set_value("");
        notify({ title: `${this.key} → ${statusName}`, level: "success", timeout: 2000 });
      } catch (e) {
        this.actionError = `Status transition failed: ${String(e?.message ?? e)}`;
      } finally {
        this.transitioning = false;
        cx.notify();
      }
    });
  }

  doAssign(target, remove, cx) {
    if (this.assigning || checking()) return;
    this.assigning = true;
    this.showAssigneePicker = false;
    this.actionError = null;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        await J.editTicketFields(this.key, remove ? { removeAssignee: true } : { assignee: target });
        this.customAssigneeInput.set_value("");
        notify({
          title: `Updated ${this.key}`,
          body: remove ? "Unassigned" : `Assigned to ${target}`,
          level: "success",
          timeout: 2000,
        });
      } catch (e) {
        this.actionError = `Assignee update failed: ${String(e?.message ?? e)}`;
      } finally {
        this.assigning = false;
        cx.notify();
      }
    });
  }

  postComment(cx) {
    const body = (this.commentInput.value() ?? "").trim();
    if (!body || this.commenting || checking()) return;
    this.commenting = true;
    this.actionError = null;
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        await J.addTicketComment(this.key, body);
        this.commentDraft = "";
        this.commentInput.set_value("");
        this.persistDraft();
        notify({ title: `Comment added to ${this.key}`, level: "success", timeout: 2000 });
      } catch (e) {
        this.actionError = `Comment failed: ${String(e?.message ?? e)}`;
      } finally {
        this.commenting = false;
        cx.notify();
      }
    });
  }

  blurAll() {
    this.summaryInput?.blur?.();
    this.descInput?.blur?.();
    this.labelInput?.blur?.();
    this.customStatusInput?.blur?.();
    this.customAssigneeInput?.blur?.();
    this.commentInput?.blur?.();
    this.focusedField = null;
  }

  render(cx) {
    shared("cockpit.jiraRev");
    const t = theme();
    const detail = J.jiraStore.details.get(this.key);
    const issue = detail?.issue ?? J.findCachedIssue(this.key);
    const comments = detail?.comments ?? [];
    const loading = Boolean(detail?.loading);
    const dirty = this.hasDirtyFields();

    const sc = J.statusColors(issue?.statusCategory ?? "new", issue?.status ?? "");
    const tc = J.issueTypeColor(issue?.issueType ?? "");
    const pc = J.priorityColor(issue?.priority ?? "");

    const knownStatuses = Array.from(J.jiraStore.facets.statuses.values()).sort((a, b) =>
      a.name.localeCompare(b.name)
    );
    const knownPeople = Array.from(J.jiraStore.facets.people.values())
      .filter((u) => u.email || u.accountId)
      .sort((a, b) => a.displayName.localeCompare(b.displayName));

    const metaRow = (label, value, color = t.foreground) =>
      v_flex()
        .flex_none()
        .gap(2)
        .child(div().text_size(10).font_semibold().text_color(t.dim).child(label))
        .child(div().text_size(11.5).text_color(color).truncate().child(value || "—"));

    return v_flex()
      .id("cockpit-ticket-editor")
      .size_full()
      .min_h(0)
      .bg(t.background)
      .text_color(t.foreground)
      .track_focus(this.handle)
      .on_size_change((size) => {
        if (size?.width && size?.height) this.boxSize = size;
      })
      .on_window_mouse_move((e) => {
        if (!this.dragging) return;
        if (e.pressed_button !== "left") {
          this.finishDrag(e);
          return;
        }
        if (e.position && e.local_position) {
          this.lastPos = {
            x: e.position.x - e.local_position.x,
            y: e.position.y - e.local_position.y,
          };
        }
      })
      .on_window_mouse_up("left", (e) => {
        if (this.dragging) this.finishDrag(e);
      })
      .on_key_down((e, cx) => {
        if (e.keystroke === "escape") {
          if (this.focusedField) {
            this.blurAll();
            cx.notify();
          } else {
            this.closeWindow();
          }
          cx.stop_propagation();
        } else if (e.keystroke === "cmd-enter" && dirty) {
          this.saveDrafts(cx);
          cx.stop_propagation();
        }
      })
      // 1. Draggable Window Title Bar (do NOT stop propagation on header background!)
      .child(
        h_flex()
          .id("te-titlebar")
          .flex_none()
          .w_full()
          .h(40)
          .px(14)
          .gap(8)
          .items_center()
          .bg(t.chrome)
          .border_b(1)
          .border_color(t.border)
          .on_mouse_down("left", (e) => {
            this.dragging = true;
            if (e?.position && e?.local_position) {
              this.lastPos = {
                x: e.position.x - e.local_position.x,
                y: e.position.y - e.local_position.y,
              };
            }
          })
          .child(div().w(8).h(8).rounded(4).flex_none().bg(tc))
          .child(
            div()
              .id("te-key-copy")
              .px(7)
              .py(2)
              .rounded(4)
              .bg(t.surface)
              .cursor_pointer()
              .text_size(12.5)
              .font_semibold()
              .text_color(t.accent)
              .hover((s) => s.bg(t.raised))
              .on_mouse_down("left", stop)
              .on_click(() => J.copyText(this.key, "Copied Ticket Key"))
              .tooltip("Click to copy key")
              .child(this.key || "Ticket")
          )
          .when(Boolean(issue?.issueType), (el) =>
            el.child(div().text_size(11).text_color(t.muted).child(issue.issueType))
          )
          .when(loading, (el) =>
            el.child(
              h_flex()
                .gap(5)
                .items_center()
                .child(svg(I("spinner")).size(11).text_color(t.accent).spin(900))
                .child(div().text_size(10.5).text_color(t.dim).child("Syncing…"))
            )
          )
          .child(div().flex_1())
          .child(
            h_flex()
              .id("te-refresh")
              .h(26)
              .px(8)
              .gap(5)
              .items_center()
              .rounded(5)
              .cursor_pointer()
              .bg(t.surface)
              .border_1()
              .border_color(t.border)
              .hover((s) => s.bg(t.raised))
              .on_mouse_down("left", stop)
              .on_click((_e, cx) => this.loadFresh(cx, true))
              .tooltip("Reload from Jira")
              .child(svg(I(loading ? "spinner" : "refresh")).size(12).text_color(t.muted).when(loading, (s) => s.spin(900)))
              .child(div().text_size(11).text_color(t.foreground).child("Refresh"))
          )
          .child(
            h_flex()
              .id("te-browser")
              .h(26)
              .px(9)
              .gap(5)
              .items_center()
              .rounded(5)
              .cursor_pointer()
              .bg(t.surface)
              .border_1()
              .border_color(t.border)
              .hover((s) => s.bg(t.raised))
              .on_mouse_down("left", stop)
              .on_click(() => J.openTicketInBrowser(this.key))
              .tooltip("Open in Jira Web")
              .child(svg(I("external-link")).size(12).text_color(t.accent))
              .child(div().text_size(11).font_medium().text_color(t.foreground).child("Open in Jira"))
          )
          .child(
            h_flex()
              .id("te-close")
              .w(26)
              .h(26)
              .items_center()
              .justify_center()
              .rounded(5)
              .cursor_pointer()
              .text_color(t.muted)
              .hover((s) => s.bg(t.surface).text_color(t.foreground))
              .on_mouse_down("left", stop)
              .on_click(() => this.closeWindow())
              .tooltip("Close (Esc)")
              .child(svg(I("x")).size(13))
          )
      )
      // Optional Error Banner
      .when(Boolean(this.actionError || detail?.error), (el) =>
        el.child(
          h_flex()
            .flex_none()
            .w_full()
            .px(14)
            .py(7)
            .gap(8)
            .items_center()
            .bg("#fb49341e")
            .border_b(1)
            .border_color("#fb493455")
            .on_mouse_down("left", stop)
            .child(div().flex_1().text_size(11.5).text_color("#fb4934").child(this.actionError || detail?.error || ""))
            .child(
              div()
                .id("te-err-dismiss")
                .px(6)
                .py(1)
                .rounded(4)
                .cursor_pointer()
                .text_size(10.5)
                .text_color(t.muted)
                .hover((s) => s.bg(t.surface))
                .on_click((_e, cx) => {
                  this.actionError = null;
                  cx.notify();
                })
                .child("Dismiss")
            )
        )
      )
      // 2. Main 2-Column Body (plain flex_row + items_stretch so columns fill 100% height!)
      .child(
        div()
          .flex()
          .flex_row()
          .items_stretch()
          .flex_1()
          .w_full()
          .min_h(0)
          .on_mouse_down("left", stop)
          // Left Column: Summary + Description + Comments
          .child(
            div()
              .flex_1()
              .h_full()
              .min_w(0)
              .min_h(0)
              .relative()
              .child(
                v_flex()
                  .id("te-main-scroll")
                  .absolute()
                  .inset_0()
                  .p(16)
                  .gap(14)
                  .overflow_y_scroll()
                  // Summary
                  .child(
                    v_flex()
                      .flex_none()
                      .gap(5)
                      .child(div().text_size(10).font_semibold().text_color(t.dim).child("SUMMARY"))
                      .child(
                        div()
                          .id("te-summary-box")
                          .w_full()
                          .px(10)
                          .py(7)
                          .rounded(6)
                          .bg(t.surface)
                          .border_1()
                          .border_color(this.focusedField === "summary" ? t.accent : t.input)
                          .cursor_text()
                          .on_mouse_down("left", (_e, cx) => {
                            cx.stop_propagation();
                            this.summaryInput.focus();
                          })
                          .child(Input.new(this.summaryInput).w_full().text_size(14).font_semibold().text_color("#fbf1c7"))
                      )
                  )
                  // Description
                  .child(
                    v_flex()
                      .flex_none()
                      .gap(5)
                      .child(
                        h_flex()
                          .items_center()
                          .justify_between()
                          .child(div().text_size(10).font_semibold().text_color(t.dim).child("DESCRIPTION (MARKDOWN → ADF)"))
                          .when(Boolean(detail?.hasComplexAdf), (el) =>
                            el.child(
                              div()
                                .text_size(10)
                                .text_color("#fabd2f")
                                .child("Has Jira-only blocks (tables/panels/media)")
                            )
                          )
                      )
                      .child(
                        div()
                          .id("te-desc-box")
                          .w_full()
                          .min_h(140)
                          .px(10)
                          .py(8)
                          .rounded(6)
                          .bg(t.surface)
                          .border_1()
                          .border_color(this.focusedField === "desc" ? t.accent : t.input)
                          .cursor_text()
                          .on_mouse_down("left", (_e, cx) => {
                            cx.stop_propagation();
                            this.descInput.focus();
                          })
                          .child(Textarea.new(this.descInput).w_full().text_size(12.5).text_color(t.foreground))
                      )
                  )
                  // Save Changes Bar (shown when Summary, Description, or Labels are dirty)
                  .when(dirty, (el) =>
                    el.child(
                      h_flex()
                        .flex_none()
                        .p(8)
                        .gap(8)
                        .items_center()
                        .rounded(6)
                        .bg("#fabd2f18")
                        .border_1()
                        .border_color("#fabd2f55")
                        .child(div().flex_1().text_size(11.5).text_color("#fabd2f").child("Unsaved field edits"))
                        .child(
                          h_flex()
                            .id("te-discard")
                            .h(26)
                            .px(10)
                            .items_center()
                            .rounded(5)
                            .cursor_pointer()
                            .bg(t.surface)
                            .border_1()
                            .border_color(t.border)
                            .hover((s) => s.bg(t.raised))
                            .on_click((_e, cx) => this.discardDrafts(cx))
                            .child(div().text_size(11.5).text_color(t.muted).child("Discard"))
                        )
                        .child(
                          h_flex()
                            .id("te-save")
                            .h(26)
                            .px(12)
                            .gap(6)
                            .items_center()
                            .rounded(5)
                            .cursor_pointer()
                            .bg("#b8bb262e")
                            .border_1()
                            .border_color("#b8bb2688")
                            .hover((s) => s.bg("#b8bb2644"))
                            .on_click((_e, cx) => this.saveDrafts(cx))
                            .when(this.saving, (s) => s.child(svg(I("spinner")).size(11).text_color("#b8bb26").spin(900)))
                            .child(
                              div()
                                .text_size(11.5)
                                .font_semibold()
                                .text_color("#b8bb26")
                                .child(this.saving ? "Saving…" : "Save Changes (⌘⏎)")
                            )
                        )
                    )
                  )
                  // Comments Section
                  .child(
                    v_flex()
                      .flex_none()
                      .pt(6)
                      .gap(8)
                      .border_t(1)
                      .border_color(t.border)
                      .child(
                        div()
                          .text_size(10)
                          .font_semibold()
                          .text_color(t.dim)
                          .child(`COMMENTS (${comments.length})`)
                      )
                      // Add comment composer
                      .child(
                        v_flex()
                          .flex_none()
                          .gap(6)
                          .child(
                            div()
                              .id("te-comment-box")
                              .w_full()
                              .min_h(56)
                              .px(10)
                              .py(7)
                              .rounded(6)
                              .bg(t.surface)
                              .border_1()
                              .border_color(this.focusedField === "comment" ? t.accent : t.input)
                              .cursor_text()
                              .on_mouse_down("left", (_e, cx) => {
                                cx.stop_propagation();
                                this.commentInput.focus();
                              })
                              .child(Textarea.new(this.commentInput).w_full().text_size(12).text_color(t.foreground))
                          )
                          .when(Boolean(this.commentDraft.trim()), (c) =>
                            c.child(
                              h_flex()
                                .justify_end()
                                .child(
                                  h_flex()
                                    .id("te-post-comment")
                                    .h(26)
                                    .px(12)
                                    .gap(5)
                                    .items_center()
                                    .rounded(5)
                                    .cursor_pointer()
                                    .bg("#83a59826")
                                    .border_1()
                                    .border_color("#83a59877")
                                    .hover((s) => s.bg("#83a5983a"))
                                    .on_click((_e, cx) => this.postComment(cx))
                                    .when(this.commenting, (s) =>
                                      s.child(svg(I("spinner")).size(11).text_color("#83a598").spin(900))
                                    )
                                    .child(
                                      div()
                                        .text_size(11.5)
                                        .font_semibold()
                                        .text_color("#83a598")
                                        .child(this.commenting ? "Posting…" : "Post Comment")
                                    )
                                )
                            )
                          )
                      )
                      // Comment list
                      .when(comments.length === 0, (c) =>
                        c.child(div().text_size(11.5).text_color(t.dim).child("No comments yet."))
                      )
                      .children(
                        comments.map((cm, idx) =>
                          v_flex()
                            .id(`te-cm-${cm.id || idx}`)
                            .flex_none()
                            .p(10)
                            .gap(5)
                            .rounded(6)
                            .bg("#1a1c1d")
                            .border_1()
                            .border_color(t.border)
                            .child(
                              h_flex()
                                .items_center()
                                .justify_between()
                                .child(div().text_size(11).font_semibold().text_color("#ebdbb2").child(cm.author))
                                .child(div().text_size(10).text_color(t.dim).child(J.fullIsoDate(cm.created)))
                            )
                            .child(div().text_size(12).text_color(t.foreground).child(cm.text || ""))
                        )
                      )
                  )
              )
              .child(Scrollbar.vertical("te-main-scroll").absolute().inset_0())
          )
          // Right Metadata Sidebar (238px)
          .child(
            div()
              .w(238)
              .h_full()
              .flex_none()
              .min_h(0)
              .border_l(1)
              .border_color(t.border)
              .bg("#181a1b")
              .relative()
              .child(
                v_flex()
                  .id("te-side-scroll")
                  .absolute()
                  .inset_0()
                  .p(12)
                  .gap(13)
                  .overflow_y_scroll()
                  // Status + Transition Picker
                  .child(
                    v_flex()
                      .flex_none()
                      .gap(6)
                      .child(div().text_size(10).font_semibold().text_color(t.dim).child("STATUS"))
                      .child(
                        h_flex()
                          .id("te-status-toggle")
                          .h(28)
                          .px(9)
                          .gap(6)
                          .items_center()
                          .justify_between()
                          .rounded(5)
                          .cursor_pointer()
                          .bg(sc.bg)
                          .border_1()
                          .border_color(sc.border)
                          .on_click((_e, cx) => {
                            this.showStatusPicker = !this.showStatusPicker;
                            cx.notify();
                          })
                          .child(
                            div()
                              .truncate()
                              .text_size(11.5)
                              .font_semibold()
                              .text_color(sc.fg)
                              .child(this.transitioning ? "Transitioning…" : issue?.status || "Unknown")
                          )
                          .child(svg(I("chevron-down")).size(11).flex_none().text_color(sc.fg))
                      )
                      .when(this.showStatusPicker, (el) =>
                        el.child(
                          v_flex()
                            .flex_none()
                            .p(6)
                            .gap(3)
                            .rounded(6)
                            .bg(t.popover)
                            .border_1()
                            .border_color(t.border)
                            .children(
                              knownStatuses.map((s) => {
                                const cur = s.name === issue?.status;
                                const ssc = J.statusColors(s.category, s.name);
                                return h_flex()
                                  .id(`te-st-${s.name}`)
                                  .h(24)
                                  .px(7)
                                  .gap(6)
                                  .items_center()
                                  .rounded(4)
                                  .cursor_pointer()
                                  .bg(cur ? t.selected : "#00000000")
                                  .hover((st) => st.bg(t.hover))
                                  .on_click((_e, cx) => this.doTransition(s.name, cx))
                                  .child(div().w(6).h(6).rounded(3).bg(ssc.fg))
                                  .child(div().flex_1().truncate().text_size(11).text_color(t.foreground).child(s.name));
                              })
                            )
                            .child(
                              div()
                                .mt(4)
                                .px(6)
                                .py(4)
                                .rounded(4)
                                .bg(t.surface)
                                .border_1()
                                .border_color(this.focusedField === "status" ? t.accent : t.border)
                                .cursor_text()
                                .on_mouse_down("left", (_e, cx) => {
                                  cx.stop_propagation();
                                  this.customStatusInput.focus();
                                })
                                .child(Input.new(this.customStatusInput).w_full().text_size(11).text_color(t.foreground))
                            )
                        )
                      )
                  )
                  // Assignee + Picker
                  .child(
                    v_flex()
                      .flex_none()
                      .gap(6)
                      .child(div().text_size(10).font_semibold().text_color(t.dim).child("ASSIGNEE"))
                      .child(
                        h_flex()
                          .id("te-assignee-toggle")
                          .h(28)
                          .px(9)
                          .gap(6)
                          .items_center()
                          .justify_between()
                          .rounded(5)
                          .cursor_pointer()
                          .bg(t.surface)
                          .border_1()
                          .border_color(t.border)
                          .hover((s) => s.bg(t.raised))
                          .on_click((_e, cx) => {
                            this.showAssigneePicker = !this.showAssigneePicker;
                            cx.notify();
                          })
                          .child(
                            div()
                              .truncate()
                              .text_size(11.5)
                              .text_color(issue?.assignee ? t.foreground : t.dim)
                              .child(this.assigning ? "Updating…" : issue?.assignee?.displayName || "Unassigned")
                          )
                          .child(svg(I("chevron-down")).size(11).flex_none().text_color(t.dim))
                      )
                      .child(
                        h_flex()
                          .gap(5)
                          .child(
                            h_flex()
                              .id("te-assign-me")
                              .flex_1()
                              .h(22)
                              .items_center()
                              .justify_center()
                              .rounded(4)
                              .cursor_pointer()
                              .bg(t.surface)
                              .border_1()
                              .border_color(t.border)
                              .hover((s) => s.bg(t.raised))
                              .on_click((_e, cx) => this.doAssign("@me", false, cx))
                              .child(div().text_size(10.5).text_color(t.accent).child("Assign to me"))
                          )
                          .child(
                            h_flex()
                              .id("te-unassign")
                              .h(22)
                              .px(8)
                              .items_center()
                              .justify_center()
                              .rounded(4)
                              .cursor_pointer()
                              .bg(t.surface)
                              .border_1()
                              .border_color(t.border)
                              .hover((s) => s.bg(t.raised))
                              .on_click((_e, cx) => this.doAssign("", true, cx))
                              .child(div().text_size(10.5).text_color(t.muted).child("Unassign"))
                          )
                      )
                      .when(this.showAssigneePicker, (el) =>
                        el.child(
                          v_flex()
                            .flex_none()
                            .p(6)
                            .gap(3)
                            .rounded(6)
                            .bg(t.popover)
                            .border_1()
                            .border_color(t.border)
                            .children(
                              knownPeople.slice(0, 14).map((u) =>
                                h_flex()
                                  .id(`te-asg-${u.displayName}`)
                                  .h(24)
                                  .px(7)
                                  .items_center()
                                  .rounded(4)
                                  .cursor_pointer()
                                  .hover((s) => s.bg(t.hover))
                                  .on_click((_e, cx) => this.doAssign(u.email || u.accountId, false, cx))
                                  .child(div().truncate().text_size(11).text_color(t.foreground).child(u.displayName))
                              )
                            )
                            .child(
                              div()
                                .mt(4)
                                .px(6)
                                .py(4)
                                .rounded(4)
                                .bg(t.surface)
                                .border_1()
                                .border_color(this.focusedField === "assignee" ? t.accent : t.border)
                                .cursor_text()
                                .on_mouse_down("left", (_e, cx) => {
                                  cx.stop_propagation();
                                  this.customAssigneeInput.focus();
                                })
                                .child(Input.new(this.customAssigneeInput).w_full().text_size(11).text_color(t.foreground))
                            )
                        )
                      )
                  )
                  // Labels Editor
                  .child(
                    v_flex()
                      .flex_none()
                      .gap(6)
                      .child(div().text_size(10).font_semibold().text_color(t.dim).child("LABELS"))
                      .when(this.labelsDraft.length > 0, (el) =>
                        el.child(
                          h_flex()
                            .gap(4)
                            .flex_wrap()
                            .children(
                              this.labelsDraft.map((lbl) =>
                                h_flex()
                                  .id(`te-lbl-${lbl}`)
                                  .h(20)
                                  .px(6)
                                  .gap(4)
                                  .items_center()
                                  .rounded(4)
                                  .bg("#3c3836")
                                  .cursor_pointer()
                                  .hover((s) => s.bg("#504945"))
                                  .on_click((_e, cx) => this.removeDraftLabel(lbl, cx))
                                  .tooltip("Click to remove label")
                                  .child(div().text_size(10.5).text_color(t.foreground).child(lbl))
                                  .child(svg(I("x")).size(9).text_color(t.dim))
                              )
                            )
                        )
                      )
                      .child(
                        h_flex()
                          .gap(4)
                          .child(
                            div()
                              .id("te-label-input")
                              .flex_1()
                              .px(7)
                              .py(4)
                              .rounded(4)
                              .bg(t.surface)
                              .border_1()
                              .border_color(this.focusedField === "label" ? t.accent : t.border)
                              .cursor_text()
                              .on_mouse_down("left", (_e, cx) => {
                                cx.stop_propagation();
                                this.labelInput.focus();
                              })
                              .child(Input.new(this.labelInput).w_full().text_size(11).text_color(t.foreground))
                          )
                          .child(
                            h_flex()
                              .id("te-label-add")
                              .w(24)
                              .h(24)
                              .items_center()
                              .justify_center()
                              .rounded(4)
                              .cursor_pointer()
                              .bg(t.surface)
                              .border_1()
                              .border_color(t.border)
                              .hover((s) => s.bg(t.raised))
                              .on_click((_e, cx) => this.addDraftLabel(cx))
                              .child(svg(I("plus")).size(11).text_color(t.foreground))
                          )
                      )
                  )
                  .child(div().flex_none().h(1).bg(t.border))
                  // Read-only Metadata
                  .child(
                    v_flex()
                      .flex_none()
                      .gap(3)
                      .child(div().text_size(10).font_semibold().text_color(t.dim).child("EPIC"))
                      .when(Boolean(issue?.epic), (el) =>
                        el.child(
                          h_flex()
                            .id("te-epic-link")
                            .px(7)
                            .py(4)
                            .gap(5)
                            .items_center()
                            .rounded(5)
                            .cursor_pointer()
                            .bg("#d3869b1e")
                            .border_1()
                            .border_color("#d3869b55")
                            .hover((s) => s.bg("#d3869b34"))
                            .on_click(() => J.openTicketInBrowser(issue.epic.key))
                            .tooltip(`Open ${issue.epic.key} in Jira`)
                            .child(
                              div()
                                .flex_1()
                                .min_w(0)
                                .truncate()
                                .text_size(11)
                                .font_medium()
                                .text_color("#d3869b")
                                .child(`${issue.epic.key} · ${issue.epic.summary || ""}`)
                            )
                            .child(svg(I("external-link")).size(10).flex_none().text_color("#d3869b"))
                        )
                      )
                      .when(!issue?.epic, (el) =>
                        el.child(div().text_size(11.5).text_color(t.dim).child("—"))
                      )
                  )
                  .child(metaRow("PRIORITY", issue?.priority || "None", pc))
                  .child(metaRow("SPRINT", issue?.sprintName || "—"))
                  .child(metaRow("REPORTER", issue?.reporter?.displayName || "—"))
                  .child(metaRow("CREATED", J.fullIsoDate(issue?.created), t.muted))
                  .child(metaRow("UPDATED", J.fullIsoDate(issue?.updated), t.muted))
              )
              .child(Scrollbar.vertical("te-side-scroll").absolute().inset_0())
          )
      );
  }
}
