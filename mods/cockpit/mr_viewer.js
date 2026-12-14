// Nearly Full-Window GitLab Merge Request Viewer (openOverlay kind: "window").
// Shows MR overview, Markdown description, approval status (with Approve/Revoke),
// merge readiness & pipeline status, threaded discussions (with Reply/Resolve/Comment),
// and syntax-highlighted file diffs with inline review threads.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, InputState, Input, TextareaState, Textarea, TextView } from "gpui-base";
import {
  props,
  theme,
  shared,
  settings,
  openOverlay,
  closeOverlay,
  notify,
  checking,
} from "herdr";
import { I, stop, letterColor, getWindowBoundsPx } from "./helpers.js";
import { langFromPath, tokenizeLine, tokenColor } from "./syntax.js";
import * as GL from "./gitlab.js";

const EDGE_MARGIN_PX = 10;

function clampViewerPos(x, y, boxW, boxH) {
  const b = getWindowBoundsPx();
  const margin = EDGE_MARGIN_PX * b.zoom;
  const maxX = Math.max(margin, b.width - boxW - margin);
  const maxY = Math.max(margin, b.height - boxH - margin);
  return {
    x: Math.round(Math.max(margin, Math.min(maxX, x))),
    y: Math.round(Math.max(margin, Math.min(maxY, y))),
  };
}

export function openMrViewerWindow(mr, { at = null, skipFetch = false, initialView = "overview", selectedPath = null } = {}) {
  if (!mr?.projectId || !mr?.iid) return null;
  const b = getWindowBoundsPx();
  // Nearly full window popup with clean breathing room around the app edges.
  const logicalW = Math.max(680, Math.round(b.width / b.zoom - 40));
  const logicalH = Math.max(480, Math.round(b.height / b.zoom - 56));
  const boxW = logicalW * b.zoom;
  const boxH = logicalH * b.zoom;

  let pos = at;
  if (!pos) {
    pos = {
      x: Math.round((b.width - boxW) / 2),
      y: Math.round((b.height - boxH) / 2),
    };
  }
  const clamped = clampViewerPos(pos.x, pos.y, boxW, boxH);
  GL.gitStore.viewerPos = clamped;

  const prevId = GL.gitStore.viewerOverlayId;
  if (prevId) {
    GL.gitStore.viewerOverlayId = null;
    closeOverlay(prevId);
  }

  const host = mr.hostname || GL.getGitConfig().hostname || "gitlab.com";
  const id = openOverlay({
    mod: "cockpit",
    kind: "window",
    width: logicalW,
    height: logicalH,
    at: clamped,
    props: {
      part: "mrviewer",
      hostname: host,
      projectId: mr.projectId,
      iid: mr.iid,
      width: logicalW,
      height: logicalH,
      skipFetch,
      initialView,
      selectedPath,
    },
  });
  GL.gitStore.viewerOverlayId = id;
  return id;
}

// Word-level common prefix/suffix highlight for paired del/add lines.
function wordRange(x, y) {
  let p = 0;
  const n = Math.min(x.length, y.length);
  while (p < n && x[p] === y[p]) p++;
  let s = 0;
  while (s < n - p && x[x.length - 1 - s] === y[y.length - 1 - s]) s++;
  const share = (p + s) / Math.max(1, Math.max(x.length, y.length));
  if (share < 0.2) return [null, null];
  const hx = [p, x.length - s];
  const hy = [p, y.length - s];
  return [hx[1] > hx[0] ? hx : null, hy[1] > hy[0] ? hy : null];
}

function buildHighlightedDiffRows(file) {
  const lines = file?.lines ?? [];
  const lang = langFromPath(file?.path);
  const rows = [];
  let inBlockA = false;
  let inBlockB = false;

  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (l.t === "hunk") {
      inBlockA = false;
      inBlockB = false;
      rows.push({ k: "hunk", text: l.text });
      i++;
      continue;
    }
    if (l.t === "ctx") {
      const tok = tokenizeLine(l.text, lang, inBlockB);
      inBlockA = tok.inBlock;
      inBlockB = tok.inBlock;
      rows.push({ k: "ctx", a: l.a, b: l.b, text: l.text, tokens: tok.tokens, hl: null });
      i++;
      continue;
    }
    const dels = [];
    const adds = [];
    while (i < lines.length && lines[i].t === "del") dels.push(lines[i++]);
    while (i < lines.length && lines[i].t === "add") adds.push(lines[i++]);
    const pairs = Math.max(dels.length, adds.length);
    const hls = [];
    for (let j = 0; j < pairs; j++) {
      hls.push(dels[j] && adds[j] ? wordRange(dels[j].text, adds[j].text) : [null, null]);
    }
    dels.forEach((d, j) => {
      const tok = tokenizeLine(d.text, lang, inBlockA);
      inBlockA = tok.inBlock;
      rows.push({ k: "del", a: d.a, b: null, text: d.text, tokens: tok.tokens, hl: hls[j][0] });
    });
    adds.forEach((d, j) => {
      const tok = tokenizeLine(d.text, lang, inBlockB);
      inBlockB = tok.inBlock;
      rows.push({ k: "add", a: null, b: d.b, text: d.text, tokens: tok.tokens, hl: hls[j][1] });
    });
  }
  return rows;
}

export class MrViewer {
  init(p, cx) {
    const initProps = p ?? props() ?? {};
    this.hostname = initProps.hostname || GL.getGitConfig().hostname || "gitlab.com";
    this.projectId = Number(initProps.projectId) || 0;
    this.iid = Number(initProps.iid) || 0;
    this.key = `${this.hostname}::${this.projectId}#${this.iid}`;
    this.handle = cx.focus_handle();
    this.boxSize = null;
    this.dragging = false;
    this.lastPos = null;

    this.view = initProps.initialView === "diffs" ? "diffs" : "overview"; // "overview" | "diffs"
    this.selectedPath = initProps.selectedPath || null;
    this.fileFilter = "";
    this.showSystemNotes = false;
    this.unresolvedOnly = false;
    this.focusedField = null;

    this.approving = false;
    this.commenting = false;
    this.replyingTo = null; // discussion id
    this.replySubmitting = false;
    this.resolvingId = null;
    this.actionError = null;
    this.diffRowCache = new Map(); // path::at -> rows

    const saved = GL.gitStore.viewerDrafts.get(this.key);
    this.commentDraft = saved?.commentDraft ?? "";
    this.replyDraft = saved?.replyDraft ?? "";

    this.fileFilterInput = InputState.new({ placeholder: "Filter changed files…" });
    this.fileFilterInput.on("change", (_e, cx) => {
      this.fileFilter = this.fileFilterInput.value();
      cx.notify();
    });
    this.fileFilterInput.on("focus", (_e, cx) => {
      this.focusedField = "fileFilter";
      cx.notify();
    });
    this.fileFilterInput.on("blur", (_e, cx) => {
      if (this.focusedField === "fileFilter") this.focusedField = null;
      cx.notify();
    });

    this.commentInput = TextareaState.new({
      placeholder: "Write a comment (Markdown supported)…",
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

    this.replyInput = TextareaState.new({
      placeholder: "Write a reply…",
      value: this.replyDraft,
      rows: 2,
    });
    this.replyInput.set_auto_grow(2, 6);
    this.replyInput.set_soft_wrap(true);
    this.replyInput.on("change", (_e, cx) => {
      this.replyDraft = this.replyInput.value();
      this.persistDraft();
      cx.notify();
    });
    this.replyInput.on("focus", (_e, cx) => {
      this.focusedField = "reply";
      cx.notify();
    });
    this.replyInput.on("blur", (_e, cx) => {
      if (this.focusedField === "reply") this.focusedField = null;
      cx.notify();
    });

    if (checking() || !this.projectId || !this.iid) return;
    if (!initProps.skipFetch) this.loadFresh(cx);
  }

  persistDraft() {
    GL.gitStore.viewerDrafts.set(this.key, {
      commentDraft: this.commentDraft,
      replyDraft: this.replyDraft,
    });
  }

  close() {
    const myId = props()?.overlay;
    if (myId && GL.gitStore.viewerOverlayId === myId) {
      GL.gitStore.viewerOverlayId = null;
    }
    try {
      this.fileFilterInput?.release?.();
      this.commentInput?.release?.();
      this.replyInput?.release?.();
    } catch {
      // ignore
    }
  }

  closeWindow() {
    GL.gitStore.viewerDrafts.delete(this.key);
    const id = props()?.overlay;
    if (id) {
      if (GL.gitStore.viewerOverlayId === id) GL.gitStore.viewerOverlayId = null;
      closeOverlay(id);
    }
  }

  blurAll() {
    this.fileFilterInput?.blur?.();
    this.commentInput?.blur?.();
    this.replyInput?.blur?.();
    this.focusedField = null;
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
    const boxW = this.boxSize?.width || (Number(p.width) || 1000) * b.zoom;
    const boxH = this.boxSize?.height || (Number(p.height) || 700) * b.zoom;
    const clamped = clampViewerPos(pos.x, pos.y, boxW, boxH);
    GL.gitStore.viewerPos = clamped;

    if (Math.abs(clamped.x - pos.x) > 1 || Math.abs(clamped.y - pos.y) > 1) {
      this.persistDraft();
      openMrViewerWindow(
        { hostname: this.hostname, projectId: this.projectId, iid: this.iid },
        { at: clamped, skipFetch: true, initialView: this.view, selectedPath: this.selectedPath }
      );
    }
  }

  loadFresh(cx) {
    if (checking() || !this.projectId || !this.iid) return;
    this.actionError = null;
    cx.spawn(async (cx) => {
      await GL.fetchMrDetail(this.projectId, this.iid, this.hostname);
      cx.notify();
    });
  }

  doToggleApprove(shouldApprove, cx) {
    if (this.approving || checking()) return;
    this.approving = true;
    this.actionError = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await GL.toggleApproveMr(this.projectId, this.iid, shouldApprove, this.hostname);
        notify({
          title: shouldApprove ? `Approved !${this.iid}` : `Revoked approval on !${this.iid}`,
          level: "success",
          timeout: 2200,
        });
      } catch (e) {
        this.actionError = `Approval action failed: ${String(e?.message ?? e)}`;
      } finally {
        this.approving = false;
        cx.notify();
      }
    });
  }

  doPostComment(cx) {
    const body = (this.commentInput.value() ?? "").trim();
    if (!body || this.commenting || checking()) return;
    this.commenting = true;
    this.actionError = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await GL.postMrComment(this.projectId, this.iid, body, this.hostname);
        this.commentDraft = "";
        this.commentInput.set_value("");
        this.persistDraft();
        notify({ title: `Comment posted on !${this.iid}`, level: "success", timeout: 2000 });
      } catch (e) {
        this.actionError = `Failed to post comment: ${String(e?.message ?? e)}`;
      } finally {
        this.commenting = false;
        cx.notify();
      }
    });
  }

  doReply(discussionId, cx) {
    const body = (this.replyInput.value() ?? "").trim();
    if (!body || !discussionId || this.replySubmitting || checking()) return;
    this.replySubmitting = true;
    this.actionError = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await GL.replyMrDiscussion(this.projectId, this.iid, discussionId, body, this.hostname);
        this.replyDraft = "";
        this.replyInput.set_value("");
        this.replyingTo = null;
        this.persistDraft();
        notify({ title: "Reply posted", level: "success", timeout: 1800 });
      } catch (e) {
        this.actionError = `Failed to post reply: ${String(e?.message ?? e)}`;
      } finally {
        this.replySubmitting = false;
        cx.notify();
      }
    });
  }

  doSetResolved(discussionId, resolved, cx) {
    if (this.resolvingId || checking()) return;
    this.resolvingId = discussionId;
    this.actionError = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        await GL.setDiscussionResolved(this.projectId, this.iid, discussionId, resolved, this.hostname);
      } catch (e) {
        this.actionError = `Could not update thread: ${String(e?.message ?? e)}`;
      } finally {
        this.resolvingId = null;
        cx.notify();
      }
    });
  }

  renderSpans(text, hl, wordBg, tokens, t) {
    if (!text) return div().child(" ");
    const hasHl = Boolean(hl && hl[1] > hl[0]);
    if (!tokens?.length && !hasHl) return div().child(text);

    const n = text.length;
    const cuts = [0, n];
    if (hasHl) cuts.push(Math.max(0, hl[0]), Math.min(n, hl[1]));
    const tokList = tokens ?? [];
    for (const tk of tokList) {
      if (tk.s > 0 && tk.s < n) cuts.push(tk.s);
      if (tk.e > 0 && tk.e < n) cuts.push(tk.e);
    }
    cuts.sort((a, b) => a - b);

    const children = [];
    let ti = 0;
    for (let i = 0; i + 1 < cuts.length; i++) {
      const a = cuts[i];
      const b = cuts[i + 1];
      if (b <= a) continue;
      while (ti < tokList.length && tokList[ti].e <= a) ti++;
      const kind = ti < tokList.length && tokList[ti].s <= a && tokList[ti].e >= b ? tokList[ti].k : null;
      const fg = kind ? tokenColor(kind, t) : null;
      const inHl = hasHl && a >= hl[0] && b <= hl[1];
      let el = div().child(text.slice(a, b));
      if (fg) el = el.text_color(fg);
      if (inHl) el = el.bg(wordBg).rounded(2);
      children.push(el);
    }
    return h_flex().children(children);
  }

  renderDiscussionCard(disc, t, { compact = false, idPrefix = "mrv-disc" } = {}) {
    const pos = disc.position;
    const fileLabel = pos ? `${pos.newPath || pos.oldPath}${pos.newLine ? `:${pos.newLine}` : pos.oldLine ? `:${pos.oldLine}` : ""}` : "";
    const isReplying = this.replyingTo === disc.id;
    const isResolving = this.resolvingId === disc.id;

    return v_flex()
      .id(`${idPrefix}-${disc.id}`)
      .flex_none()
      .rounded(6)
      .bg(compact ? "#191c1d" : "#1a1c1d")
      .border_1()
      .border_color(disc.resolvable && !disc.resolved ? "#fe801966" : t.border)
      .overflow_hidden()
      // Thread header (when it has file position or is resolvable)
      .when(Boolean(fileLabel || disc.resolvable), (el) =>
        el.child(
          h_flex()
            .px(10)
            .py(6)
            .gap(6)
            .items_center()
            .bg("#161819")
            .border_b(1)
            .border_color(t.border)
            .when(Boolean(fileLabel), (fl) =>
              fl.child(
                h_flex()
                  .id(`${idPrefix}-jump-${disc.id}`)
                  .max_w(420)
                  .px(6)
                  .h(19)
                  .gap(4)
                  .items_center()
                  .rounded(4)
                  .bg(t.surface)
                  .cursor_pointer()
                  .hover((s) => s.bg(t.raised))
                  .on_click((_e, cx) => {
                    this.selectedPath = pos.newPath || pos.oldPath;
                    this.view = "diffs";
                    cx.notify();
                  })
                  .tooltip("View file in Diffs tab")
                  .child(svg(I("file")).size(10).flex_none().text_color(t.accent))
                  .child(
                    div()
                      .truncate()
                      .font_family(settings().font_family || "JetBrains Mono")
                      .text_size(10.5)
                      .text_color("#83a598")
                      .child(fileLabel)
                  )
              )
            )
            .child(div().flex_1())
            .when(disc.resolvable, (rs) =>
              rs.child(
                h_flex()
                  .id(`${idPrefix}-res-${disc.id}`)
                  .h(20)
                  .px(7)
                  .gap(4)
                  .flex_none()
                  .items_center()
                  .rounded(4)
                  .cursor_pointer()
                  .bg(disc.resolved ? "#b8bb261c" : "#fe801920")
                  .border_1()
                  .border_color(disc.resolved ? "#b8bb2655" : "#fe801966")
                  .hover((s) => s.bg(disc.resolved ? "#b8bb2630" : "#fe801934"))
                  .on_click((_e, cx) => this.doSetResolved(disc.id, !disc.resolved, cx))
                  .when(isResolving, (s) => s.child(svg(I("spinner")).size(9).text_color(t.accent).spin(900)))
                  .when(!isResolving && disc.resolved, (s) => s.child(svg(I("check")).size(9).text_color("#b8bb26")))
                  .child(
                    div()
                      .text_size(10)
                      .font_semibold()
                      .text_color(disc.resolved ? "#b8bb26" : "#fe8019")
                      .child(disc.resolved ? "Resolved" : "Resolve thread")
                  )
              )
            )
        )
      )
      // Notes inside the thread
      .children(
        disc.notes.map((n, ni) =>
          v_flex()
            .id(`${idPrefix}-note-${n.id || ni}`)
            .flex_none()
            .px(11)
            .py(8)
            .gap(5)
            .when(ni > 0, (e) => e.border_t(1).border_color("#282828"))
            .child(
              h_flex()
                .items_center()
                .gap(6)
                .child(
                  div()
                    .text_size(11.5)
                    .font_semibold()
                    .text_color(n.system ? t.dim : "#ebdbb2")
                    .child(n.author?.name || "Unknown")
                )
                .when(Boolean(n.author?.username), (u) =>
                  u.child(div().text_size(10.5).text_color(t.dim).child(`@${n.author.username}`))
                )
                .when(n.system, (u) =>
                  u.child(
                    div()
                      .px(4)
                      .h(14)
                      .flex()
                      .items_center()
                      .rounded(3)
                      .bg(t.surface)
                      .text_size(9)
                      .text_color(t.dim)
                      .child("system")
                  )
                )
                .child(div().flex_1())
                .child(div().text_size(10).text_color(t.dim).child(GL.formatIsoDate(n.createdAt)))
            )
            .child(
              n.system
                ? div().text_size(11.5).text_color(t.muted).child(n.body)
                : div()
                    .w_full()
                    .text_size(12)
                    .text_color(t.foreground)
                    .child(
                      TextView.markdown(`${idPrefix}-md-${n.id || ni}`, n.body || "")
                        .selectable(true)
                        .raw_html(false)
                        .on_link_click((url) => GL.openUrlInBrowser(url))
                    )
            )
        )
      )
      // Reply toggle / inline reply composer (for non-system threads)
      .when(!disc.systemOnly, (el) =>
        el.child(
          v_flex()
            .px(11)
            .py(6)
            .gap(6)
            .border_t(1)
            .border_color("#262626")
            .when(!isReplying, (r) =>
              r.child(
                h_flex()
                  .justify_start()
                  .child(
                    div()
                      .id(`${idPrefix}-reply-open-${disc.id}`)
                      .px(6)
                      .py(2)
                      .rounded(4)
                      .cursor_pointer()
                      .text_size(10.5)
                      .text_color(t.dim)
                      .hover((s) => s.bg(t.surface).text_color(t.foreground))
                      .on_click((_e, cx) => {
                        this.replyingTo = disc.id;
                        this.replyDraft = "";
                        this.replyInput.set_value("");
                        this.replyInput.focus();
                        cx.notify();
                      })
                      .child("Reply…")
                  )
              )
            )
            .when(isReplying, (r) =>
              r
                .child(
                  div()
                    .id(`${idPrefix}-reply-box-${disc.id}`)
                    .w_full()
                    .min_h(48)
                    .px(8)
                    .py(6)
                    .rounded(5)
                    .bg(t.surface)
                    .border_1()
                    .border_color(this.focusedField === "reply" ? t.accent : t.input)
                    .cursor_text()
                    .on_mouse_down("left", (_e, cx) => {
                      cx.stop_propagation();
                      this.replyInput.focus();
                    })
                    .child(Textarea.new(this.replyInput).w_full().text_size(11.5).text_color(t.foreground))
                )
                .child(
                  h_flex()
                    .gap(6)
                    .justify_end()
                    .child(
                      h_flex()
                        .id(`${idPrefix}-reply-cancel-${disc.id}`)
                        .h(23)
                        .px(9)
                        .items_center()
                        .rounded(4)
                        .cursor_pointer()
                        .bg(t.surface)
                        .border_1()
                        .border_color(t.border)
                        .hover((s) => s.bg(t.raised))
                        .on_click((_e, cx) => {
                          this.replyingTo = null;
                          this.replyDraft = "";
                          this.replyInput.set_value("");
                          cx.notify();
                        })
                        .child(div().text_size(11).text_color(t.muted).child("Cancel"))
                    )
                    .child(
                      h_flex()
                        .id(`${idPrefix}-reply-send-${disc.id}`)
                        .h(23)
                        .px(10)
                        .gap(5)
                        .items_center()
                        .rounded(4)
                        .cursor_pointer()
                        .bg("#83a59826")
                        .border_1()
                        .border_color("#83a59877")
                        .hover((s) => s.bg("#83a5983a"))
                        .on_click((_e, cx) => this.doReply(disc.id, cx))
                        .when(this.replySubmitting, (s) =>
                          s.child(svg(I("spinner")).size(10).text_color("#83a598").spin(900))
                        )
                        .child(
                          div()
                            .text_size(11)
                            .font_semibold()
                            .text_color("#83a598")
                            .child(this.replySubmitting ? "Sending…" : "Send Reply")
                        )
                    )
                )
            )
        )
      );
  }

  renderOverview(mr, detail, t) {
    const approvals = detail?.approvals ?? mr?.approvals ?? null;
    const apprInfo = GL.approvalSummaryInfo(approvals);
    const mergeInfo = GL.mergeReadinessInfo(mr);
    const pipeInfo = mr?.headPipeline ? GL.pipelineStyle(mr.headPipeline.status) : null;
    const allDisc = detail?.discussions ?? [];

    const humanDisc = allDisc.filter((d) => !d.systemOnly);
    const unresolvedCount = humanDisc.filter((d) => d.resolvable && !d.resolved).length;
    const shownDisc = allDisc.filter((d) => {
      if (!this.showSystemNotes && d.systemOnly) return false;
      if (this.unresolvedOnly && !(d.resolvable && !d.resolved)) return false;
      return true;
    });

    const metaRow = (label, value, color = t.foreground) =>
      v_flex()
        .flex_none()
        .gap(2)
        .child(div().text_size(10).font_semibold().text_color(t.dim).child(label))
        .child(div().text_size(11.5).text_color(color).truncate().child(value || "—"));

    const checkItem = (ok, label, detailTxt, color = null) =>
      h_flex()
        .flex_none()
        .gap(6)
        .items_center()
        .child(
          div()
            .w(7)
            .h(7)
            .rounded(4)
            .flex_none()
            .bg(color || (ok ? "#b8bb26" : "#fb4934"))
        )
        .child(div().text_size(11).text_color(t.muted).child(label))
        .child(div().flex_1())
        .child(
          div()
            .text_size(11)
            .font_medium()
            .text_color(color || (ok ? "#b8bb26" : "#fb4934"))
            .child(detailTxt)
        );

    return div()
      .flex()
      .flex_row()
      .items_stretch()
      .flex_1()
      .w_full()
      .min_h(0)
      .on_mouse_down("left", stop)
      // Left Column: Description + Discussions
      .child(
        div()
          .flex_1()
          .h_full()
          .min_w(0)
          .min_h(0)
          .relative()
          .child(
            v_flex()
              .id("mrv-ov-scroll")
              .absolute()
              .inset_0()
              .p(16)
              .gap(16)
              .overflow_y_scroll()
              // Description Card
              .child(
                v_flex()
                  .flex_none()
                  .gap(6)
                  .child(div().text_size(10).font_semibold().text_color(t.dim).child("DESCRIPTION"))
                  .child(
                    div()
                      .w_full()
                      .p(12)
                      .rounded(6)
                      .bg("#1a1c1d")
                      .border_1()
                      .border_color(t.border)
                      .text_size(12.5)
                      .text_color(t.foreground)
                      .child(
                        mr?.description?.trim()
                          ? TextView.markdown(`mrv-desc-${this.key}-${detail?.at ?? 0}`, mr.description)
                              .selectable(true)
                              .raw_html(false)
                              .on_link_click((url) => GL.openUrlInBrowser(url))
                          : div().text_size(12).text_color(t.dim).child("No description provided.")
                      )
                  )
              )
              // Comments & Discussions Section
              .child(
                v_flex()
                  .flex_none()
                  .gap(10)
                  .child(
                    h_flex()
                      .items_center()
                      .gap(8)
                      .child(
                        div()
                          .text_size(10)
                          .font_semibold()
                          .text_color(t.dim)
                          .child(`COMMENTS & DISCUSSIONS (${humanDisc.length})`)
                      )
                      .when(unresolvedCount > 0, (el) =>
                        el.child(
                          div()
                            .px(6)
                            .h(16)
                            .flex()
                            .items_center()
                            .rounded(4)
                            .bg("#fe801922")
                            .border_1()
                            .border_color("#fe801966")
                            .text_size(9.5)
                            .font_semibold()
                            .text_color("#fe8019")
                            .child(`${unresolvedCount} unresolved`)
                        )
                      )
                      .child(div().flex_1())
                      .child(
                        h_flex()
                          .id("mrv-flt-unres")
                          .h(21)
                          .px(7)
                          .items_center()
                          .rounded(4)
                          .cursor_pointer()
                          .bg(this.unresolvedOnly ? "#fe801924" : t.surface)
                          .border_1()
                          .border_color(this.unresolvedOnly ? "#fe801966" : t.border)
                          .hover((s) => s.bg(t.raised))
                          .on_click((_e, cx) => {
                            this.unresolvedOnly = !this.unresolvedOnly;
                            cx.notify();
                          })
                          .child(
                            div()
                              .text_size(10.5)
                              .text_color(this.unresolvedOnly ? "#fe8019" : t.muted)
                              .child("Unresolved only")
                          )
                      )
                      .child(
                        h_flex()
                          .id("mrv-flt-sys")
                          .h(21)
                          .px(7)
                          .items_center()
                          .rounded(4)
                          .cursor_pointer()
                          .bg(this.showSystemNotes ? t.selected : t.surface)
                          .border_1()
                          .border_color(this.showSystemNotes ? "#504945" : t.border)
                          .hover((s) => s.bg(t.raised))
                          .on_click((_e, cx) => {
                            this.showSystemNotes = !this.showSystemNotes;
                            cx.notify();
                          })
                          .child(
                            div()
                              .text_size(10.5)
                              .text_color(this.showSystemNotes ? t.foreground : t.muted)
                              .child(this.showSystemNotes ? "Hide system" : "Show system")
                          )
                      )
                  )
                  // New Comment Composer
                  .child(
                    v_flex()
                      .flex_none()
                      .gap(6)
                      .child(
                        div()
                          .id("mrv-new-comment-box")
                          .w_full()
                          .min_h(58)
                          .px(10)
                          .py(8)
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
                      .when(Boolean(this.commentDraft.trim()), (el) =>
                        el.child(
                          h_flex()
                            .justify_end()
                            .child(
                              h_flex()
                                .id("mrv-post-comment")
                                .h(26)
                                .px(12)
                                .gap(6)
                                .items_center()
                                .rounded(5)
                                .cursor_pointer()
                                .bg("#83a59826")
                                .border_1()
                                .border_color("#83a59877")
                                .hover((s) => s.bg("#83a5983a"))
                                .on_click((_e, cx) => this.doPostComment(cx))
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
                  // Discussion list
                  .when(detail?.loading && shownDisc.length === 0, (el) =>
                    el.child(
                      h_flex()
                        .py(12)
                        .gap(6)
                        .items_center()
                        .child(svg(I("spinner")).size(12).text_color(t.accent).spin(900))
                        .child(div().text_size(11.5).text_color(t.dim).child("Loading comments & discussions…"))
                    )
                  )
                  .when(!detail?.loading && shownDisc.length === 0, (el) =>
                    el.child(
                      div()
                        .py(8)
                        .text_size(11.5)
                        .text_color(t.dim)
                        .child(this.unresolvedOnly ? "No unresolved discussions." : "No comments yet.")
                    )
                  )
                  .children(shownDisc.map((d) => this.renderDiscussionCard(d, t)))
              )
          )
          .child(Scrollbar.vertical("mrv-ov-scroll").absolute().inset_0())
      )
      // Right Metadata & Status Sidebar (276px)
      .child(
        div()
          .w(276)
          .h_full()
          .flex_none()
          .min_h(0)
          .border_l(1)
          .border_color(t.border)
          .bg("#181a1b")
          .relative()
          .child(
            v_flex()
              .id("mrv-side-scroll")
              .absolute()
              .inset_0()
              .p(14)
              .gap(14)
              .overflow_y_scroll()
              // Approvals Block
              .child(
                v_flex()
                  .flex_none()
                  .p(10)
                  .gap(8)
                  .rounded(6)
                  .bg("#1d2021")
                  .border_1()
                  .border_color(apprInfo?.border || t.border)
                  .child(
                    h_flex()
                      .items_center()
                      .justify_between()
                      .child(div().text_size(10).font_semibold().text_color(t.dim).child("APPROVAL STATUS"))
                      .when(Boolean(apprInfo), (el) =>
                        el.child(
                          div()
                            .px(6)
                            .h(17)
                            .flex()
                            .items_center()
                            .rounded(4)
                            .bg(apprInfo.bg)
                            .border_1()
                            .border_color(apprInfo.border)
                            .text_size(10)
                            .font_semibold()
                            .text_color(apprInfo.fg)
                            .child(apprInfo.label)
                        )
                      )
                  )
                  .when(!approvals, (el) =>
                    el.child(div().text_size(11).text_color(t.dim).child(detail?.loading ? "Loading approvals…" : "Unavailable"))
                  )
                  .when(Boolean(approvals?.approvedBy?.length), (el) =>
                    el.child(
                      v_flex()
                        .gap(4)
                        .children(
                          approvals.approvedBy.map((ab, idx) =>
                            h_flex()
                              .id(`mrv-appr-${idx}`)
                              .gap(6)
                              .items_center()
                              .child(svg(I("check")).size(11).flex_none().text_color("#b8bb26"))
                              .child(
                                div()
                                  .flex_1()
                                  .min_w(0)
                                  .truncate()
                                  .text_size(11.5)
                                  .text_color("#ebdbb2")
                                  .child(ab.user.name)
                              )
                              .child(div().flex_none().text_size(10).text_color(t.dim).child(`@${ab.user.username}`))
                          )
                        )
                    )
                  )
                  .when(Boolean(approvals?.rulesLeft?.length), (el) =>
                    el.child(
                      div()
                        .text_size(10.5)
                        .text_color("#fabd2f")
                        .child(`Waiting on: ${approvals.rulesLeft.join(", ")}`)
                    )
                  )
                  .when(Boolean(mr?.state === "opened" && approvals && (approvals.userCanApprove || approvals.userHasApproved)), (el) =>
                    el.child(
                      h_flex()
                        .id("mrv-side-approve-btn")
                        .mt(2)
                        .h(26)
                        .px(10)
                        .gap(6)
                        .items_center()
                        .justify_center()
                        .rounded(5)
                        .cursor_pointer()
                        .bg(approvals.userHasApproved ? "#fb493420" : "#b8bb2626")
                        .border_1()
                        .border_color(approvals.userHasApproved ? "#fb493466" : "#b8bb2677")
                        .hover((s) => s.bg(approvals.userHasApproved ? "#fb493434" : "#b8bb263c"))
                        .on_click((_e, cx) => this.doToggleApprove(!approvals.userHasApproved, cx))
                        .when(this.approving, (s) =>
                          s.child(svg(I("spinner")).size(11).text_color(t.accent).spin(900))
                        )
                        .when(!this.approving && !approvals.userHasApproved, (s) =>
                          s.child(svg(I("check")).size(11).text_color("#b8bb26"))
                        )
                        .child(
                          div()
                            .text_size(11)
                            .font_semibold()
                            .text_color(approvals.userHasApproved ? "#fb4934" : "#b8bb26")
                            .child(
                              this.approving
                                ? "Updating…"
                                : approvals.userHasApproved
                                ? "Revoke Approval"
                                : "Approve MR"
                            )
                        )
                    )
                  )
              )
              // Merge Status Checklist Block
              .child(
                v_flex()
                  .flex_none()
                  .p(10)
                  .gap(7)
                  .rounded(6)
                  .bg("#1d2021")
                  .border_1()
                  .border_color(mergeInfo.border)
                  .child(
                    h_flex()
                      .items_center()
                      .justify_between()
                      .child(div().text_size(10).font_semibold().text_color(t.dim).child("MERGE STATUS"))
                      .child(
                        div()
                          .px(6)
                          .h(17)
                          .flex()
                          .items_center()
                          .rounded(4)
                          .bg(mergeInfo.bg)
                          .border_1()
                          .border_color(mergeInfo.border)
                          .text_size(10)
                          .font_semibold()
                          .text_color(mergeInfo.fg)
                          .child(mergeInfo.label)
                      )
                  )
                  .child(checkItem(!mr?.hasConflicts, "Conflicts", mr?.hasConflicts ? "Has conflicts" : "None"))
                  .child(
                    checkItem(
                      mr?.blockingDiscussionsResolved !== false,
                      "Threads",
                      mr?.blockingDiscussionsResolved !== false ? "All resolved" : `${unresolvedCount || "Some"} open`,
                      mr?.blockingDiscussionsResolved !== false ? "#b8bb26" : "#fe8019"
                    )
                  )
                  .when(Boolean(pipeInfo), (el) =>
                    el.child(
                      h_flex()
                        .id("mrv-side-pipe")
                        .gap(6)
                        .items_center()
                        .cursor_pointer()
                        .hover((s) => s.opacity(0.85))
                        .on_click(() => mr?.headPipeline?.webUrl && GL.openUrlInBrowser(mr.headPipeline.webUrl))
                        .tooltip("Open pipeline in GitLab")
                        .child(div().w(7).h(7).rounded(4).flex_none().bg(pipeInfo.fg))
                        .child(div().text_size(11).text_color(t.muted).child("Pipeline"))
                        .child(div().flex_1())
                        .child(div().text_size(11).font_medium().text_color(pipeInfo.fg).child(pipeInfo.label.replace(/^Pipeline /, "")))
                        .child(svg(I("external-link")).size(9.5).text_color(pipeInfo.fg))
                    )
                  )
                  .when(Boolean(mr?.mergeError), (el) =>
                    el.child(div().text_size(10.5).text_color("#fb4934").child(mr.mergeError))
                  )
              )
              // People & Labels
              .child(metaRow("AUTHOR", mr?.author ? `${mr.author.name} (@${mr.author.username})` : "—", "#ebdbb2"))
              .child(
                metaRow(
                  "REVIEWERS",
                  mr?.reviewers?.length ? mr.reviewers.map((u) => u.name).join(", ") : "None",
                  mr?.reviewers?.length ? t.foreground : t.dim
                )
              )
              .child(
                metaRow(
                  "ASSIGNEES",
                  mr?.assignees?.length ? mr.assignees.map((u) => u.name).join(", ") : "Unassigned",
                  mr?.assignees?.length ? t.foreground : t.dim
                )
              )
              .when(Boolean(mr?.labels?.length), (el) =>
                el.child(
                  v_flex()
                    .flex_none()
                    .gap(5)
                    .child(div().text_size(10).font_semibold().text_color(t.dim).child("LABELS"))
                    .child(
                      h_flex()
                        .gap(4)
                        .flex_wrap()
                        .children(
                          mr.labels.map((lbl) =>
                            div()
                              .px(6)
                              .h(19)
                              .flex()
                              .items_center()
                              .rounded(4)
                              .bg("#3c3836")
                              .text_size(10.5)
                              .text_color(t.foreground)
                              .child(lbl)
                          )
                        )
                    )
                )
              )
              .child(div().flex_none().h(1).bg(t.border))
              .child(metaRow("REPOSITORY", mr?.repoPath || "—", "#83a598"))
              .child(metaRow("CREATED", GL.formatIsoDate(mr?.createdAt), t.muted))
              .child(metaRow("UPDATED", GL.formatIsoDate(mr?.updatedAt), t.muted))
              .when(Boolean(mr?.mergedAt), (el) =>
                el.child(
                  metaRow(
                    "MERGED",
                    `${GL.formatIsoDate(mr.mergedAt)}${mr.mergedBy ? ` by ${mr.mergedBy.name}` : ""}`,
                    "#d3869b"
                  )
                )
              )
          )
          .child(Scrollbar.vertical("mrv-side-scroll").absolute().inset_0())
      );
  }

  renderDiffs(mr, detail, t) {
    const allDiffs = detail?.diffs ?? [];
    const allDisc = detail?.discussions ?? [];

    // Group inline diff discussions by file path and line number.
    const fileCommentCounts = new Map();
    const fileLineThreads = new Map(); // path -> Map(lineKey -> [disc])
    const fileGeneralThreads = new Map(); // path -> [disc]

    for (const d of allDisc) {
      if (d.systemOnly || !d.position) continue;
      const fp = d.position.newPath || d.position.oldPath;
      if (!fp) continue;
      fileCommentCounts.set(fp, (fileCommentCounts.get(fp) ?? 0) + 1);
      const lk = d.position.newLine != null ? `n:${d.position.newLine}` : d.position.oldLine != null ? `o:${d.position.oldLine}` : null;
      if (lk) {
        if (!fileLineThreads.has(fp)) fileLineThreads.set(fp, new Map());
        const m = fileLineThreads.get(fp);
        if (!m.has(lk)) m.set(lk, []);
        m.get(lk).push(d);
      } else {
        if (!fileGeneralThreads.has(fp)) fileGeneralThreads.set(fp, []);
        fileGeneralThreads.get(fp).push(d);
      }
    }

    const q = this.fileFilter.trim().toLowerCase();
    const filteredFiles = q
      ? allDiffs.filter((f) => f.path.toLowerCase().includes(q) || f.oldPath.toLowerCase().includes(q))
      : allDiffs;

    let selectedFile =
      filteredFiles.find((f) => f.path === this.selectedPath) ??
      allDiffs.find((f) => f.path === this.selectedPath) ??
      filteredFiles[0] ??
      null;
    if (selectedFile && this.selectedPath !== selectedFile.path) {
      this.selectedPath = selectedFile.path;
    }

    const totalAdd = allDiffs.reduce((s, f) => s + f.add, 0);
    const totalDel = allDiffs.reduce((s, f) => s + f.del, 0);

    // Build / retrieve cached syntax-highlighted diff rows for the active file.
    let diffRows = [];
    if (selectedFile) {
      const ck = `${selectedFile.path}::${detail?.at ?? 0}`;
      if (!this.diffRowCache.has(ck)) {
        this.diffRowCache.set(ck, buildHighlightedDiffRows(selectedFile));
      }
      diffRows = this.diffRowCache.get(ck);
    }

    const monoFont = settings().font_family || "JetBrains Mono";
    const lineMap = selectedFile ? fileLineThreads.get(selectedFile.path) ?? null : null;
    const generalThreads = selectedFile ? fileGeneralThreads.get(selectedFile.path) ?? [] : [];
    const shownThreadIds = new Set();

    const diffElements = [];
    for (let idx = 0; idx < diffRows.length; idx++) {
      const r = diffRows[idx];
      if (r.k === "hunk") {
        diffElements.push(
          h_flex()
            .id(`mrv-dh-${idx}`)
            .flex_none()
            .w_full()
            .px(10)
            .py(4)
            .bg("#1f2428")
            .border_t(1)
            .border_b(1)
            .border_color(t.border)
            .font_family(monoFont)
            .text_size(11.5)
            .text_color("#83a598")
            .child(r.text)
        );
        continue;
      }

      const bg = r.k === "del" ? "#cc241d22" : r.k === "add" ? "#98971a22" : null;
      const gbg = r.k === "del" ? "#cc241d34" : r.k === "add" ? "#98971a34" : null;
      const wordBg = r.k === "del" ? "#fb493458" : "#b8bb264c";
      const gutterFg = r.k === "del" ? "#fb4934" : r.k === "add" ? "#b8bb26" : t.dim;

      diffElements.push(
        h_flex()
          .flex_none()
          .w_full()
          .min_h(19)
          .items_start()
          .font_family(monoFont)
          .text_size(12)
          .when(Boolean(bg), (e) => e.bg(bg))
          .child(
            div()
              .w(44)
              .flex_none()
              .pr(6)
              .text_right()
              .when(Boolean(gbg), (e) => e.bg(gbg))
              .text_color(gutterFg)
              .child(r.a != null ? String(r.a) : "")
          )
          .child(
            div()
              .w(44)
              .flex_none()
              .pr(6)
              .text_right()
              .when(Boolean(gbg), (e) => e.bg(gbg))
              .text_color(gutterFg)
              .child(r.b != null ? String(r.b) : "")
          )
          .child(
            div()
              .w(18)
              .flex_none()
              .text_center()
              .text_color(gutterFg)
              .child(r.k === "del" ? "−" : r.k === "add" ? "+" : " ")
          )
          .child(
            div()
              .flex_1()
              .min_w(0)
              .pr(10)
              .text_color(t.foreground)
              .child(this.renderSpans(r.text, r.hl, wordBg, r.tokens, t))
          )
      );

      // Embed any inline review threads anchored to this exact old/new line!
      if (lineMap) {
        const matched = [];
        if (r.b != null && lineMap.has(`n:${r.b}`)) matched.push(...lineMap.get(`n:${r.b}`));
        if (r.a != null && lineMap.has(`o:${r.a}`)) matched.push(...lineMap.get(`o:${r.a}`));
        for (const th of matched) {
          if (shownThreadIds.has(th.id)) continue;
          shownThreadIds.add(th.id);
          diffElements.push(
            div()
              .flex_none()
              .px(24)
              .py(6)
              .bg("#161819")
              .border_t(1)
              .border_b(1)
              .border_color(t.border)
              .child(this.renderDiscussionCard(th, t, { compact: true, idPrefix: "mrv-inline" }))
          );
        }
      }
    }

    // Any remaining file-level or unanchored threads on this file
    if (lineMap) {
      for (const list of lineMap.values()) {
        for (const th of list) {
          if (!shownThreadIds.has(th.id)) {
            shownThreadIds.add(th.id);
            generalThreads.push(th);
          }
        }
      }
    }

    return div()
      .flex()
      .flex_row()
      .items_stretch()
      .flex_1()
      .w_full()
      .min_h(0)
      .on_mouse_down("left", stop)
      // Left Sidebar: Changed Files List (280px)
      .child(
        v_flex()
          .w(280)
          .h_full()
          .flex_none()
          .min_h(0)
          .border_r(1)
          .border_color(t.border)
          .bg("#181a1b")
          .child(
            v_flex()
              .flex_none()
              .p(8)
              .gap(6)
              .border_b(1)
              .border_color(t.border)
              .child(
                h_flex()
                  .items_center()
                  .gap(6)
                  .child(
                    div()
                      .text_size(10)
                      .font_semibold()
                      .text_color(t.dim)
                      .child(`${allDiffs.length} CHANGED FILE${allDiffs.length === 1 ? "" : "S"}`)
                  )
                  .child(div().flex_1())
                  .when(totalAdd > 0, (e) => e.child(div().text_size(10.5).text_color("#b8bb26").child(`+${totalAdd}`)))
                  .when(totalDel > 0, (e) => e.child(div().text_size(10.5).text_color("#fb4934").child(`-${totalDel}`)))
              )
              .child(
                h_flex()
                  .id("mrv-file-filter")
                  .h(25)
                  .px(7)
                  .gap(5)
                  .items_center()
                  .rounded(5)
                  .bg(t.surface)
                  .border_1()
                  .border_color(this.focusedField === "fileFilter" ? t.accent : t.border)
                  .cursor_text()
                  .on_mouse_down("left", (_e, cx) => {
                    cx.stop_propagation();
                    this.fileFilterInput.focus();
                  })
                  .child(svg(I("search")).size(11).flex_none().text_color(t.dim))
                  .child(
                    div()
                      .flex_1()
                      .min_w(0)
                      .child(Input.new(this.fileFilterInput).w_full().text_size(11).text_color(t.foreground))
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
                  .id("mrv-files-scroll")
                  .absolute()
                  .inset_0()
                  .p(6)
                  .gap(2)
                  .overflow_y_scroll()
                  .when(detail?.loading && allDiffs.length === 0, (el) =>
                    el.child(
                      h_flex()
                        .p(12)
                        .gap(6)
                        .items_center()
                        .child(svg(I("spinner")).size(12).text_color(t.accent).spin(900))
                        .child(div().text_size(11.5).text_color(t.dim).child("Loading diffs…"))
                    )
                  )
                  .when(!detail?.loading && filteredFiles.length === 0, (el) =>
                    el.child(div().p(10).text_size(11.5).text_color(t.dim).child("No changed files."))
                  )
                  .children(
                    filteredFiles.map((f, fi) => {
                      const active = selectedFile?.path === f.path;
                      const parts = f.path.split("/");
                      const name = parts.pop();
                      const dir = parts.join("/");
                      const cmCount = fileCommentCounts.get(f.path) ?? 0;

                      return h_flex()
                        .id(`mrv-f-${fi}`)
                        .w_full()
                        .h(28)
                        .px(7)
                        .gap(6)
                        .flex_none()
                        .items_center()
                        .rounded(5)
                        .cursor_pointer()
                        .bg(active ? t.selected : "#00000000")
                        .when(!active, (e) => e.hover((s) => s.bg(t.hover)))
                        .on_click((_e, cx) => {
                          this.selectedPath = f.path;
                          cx.notify();
                        })
                        .tooltip(f.path)
                        .child(
                          div()
                            .w(15)
                            .h(15)
                            .flex_none()
                            .flex()
                            .items_center()
                            .justify_center()
                            .rounded(3)
                            .bg("#141617")
                            .text_size(9.5)
                            .font_semibold()
                            .text_color(letterColor(f.letter, t))
                            .child(f.letter)
                        )
                        .child(
                          div()
                            .flex_initial()
                            .min_w(0)
                            .truncate()
                            .text_size(11.5)
                            .text_color(active ? "#fbf1c7" : t.foreground)
                            .when(active, (e) => e.font_medium())
                            .child(name)
                        )
                        .when(Boolean(dir), (e) =>
                          e.child(div().flex_1().min_w(0).truncate().text_size(10.5).text_color(t.dim).child(dir))
                        )
                        .when(!dir, (e) => e.child(div().flex_1().min_w(0)))
                        .when(cmCount > 0, (e) =>
                          e.child(
                            h_flex()
                              .px(4)
                              .h(15)
                              .gap(2)
                              .flex_none()
                              .items_center()
                              .rounded(3)
                              .bg("#fe801924")
                              .child(svg(I("message")).size(8.5).text_color("#fe8019"))
                              .child(div().text_size(9).font_semibold().text_color("#fe8019").child(String(cmCount)))
                          )
                        )
                        .when(f.add > 0, (e) => e.child(div().flex_none().text_size(10).text_color("#b8bb26").child(`+${f.add}`)))
                        .when(f.del > 0, (e) => e.child(div().flex_none().text_size(10).text_color("#fb4934").child(`-${f.del}`)));
                    })
                  )
              )
              .child(Scrollbar.vertical("mrv-files-scroll").absolute().inset_0())
          )
      )
      // Right Main Pane: Selected File Diff
      .child(
        v_flex()
          .flex_1()
          .h_full()
          .min_w(0)
          .min_h(0)
          .bg(t.background)
          .when(Boolean(selectedFile), (el) =>
            el
              .child(
                h_flex()
                  .flex_none()
                  .h(34)
                  .px(12)
                  .gap(8)
                  .items_center()
                  .bg("#1a1c1d")
                  .border_b(1)
                  .border_color(t.border)
                  .child(
                    div()
                      .px(5)
                      .h(16)
                      .flex()
                      .items_center()
                      .rounded(3)
                      .bg("#141617")
                      .text_size(10)
                      .font_semibold()
                      .text_color(letterColor(selectedFile.letter, t))
                      .child(selectedFile.letter)
                  )
                  .child(
                    div()
                      .id("mrv-copy-path")
                      .flex_1()
                      .min_w(0)
                      .truncate()
                      .cursor_pointer()
                      .font_family(monoFont)
                      .text_size(11.5)
                      .text_color("#fbf1c7")
                      .on_click(() => GL.copyText(selectedFile.path, "Copied File Path"))
                      .tooltip("Click to copy file path")
                      .child(
                        selectedFile.renamedFile && selectedFile.oldPath !== selectedFile.newPath
                          ? `${selectedFile.oldPath} → ${selectedFile.newPath}`
                          : selectedFile.path
                      )
                  )
                  .when(selectedFile.add > 0, (e) =>
                    e.child(div().flex_none().text_size(11).font_semibold().text_color("#b8bb26").child(`+${selectedFile.add}`))
                  )
                  .when(selectedFile.del > 0, (e) =>
                    e.child(div().flex_none().text_size(11).font_semibold().text_color("#fb4934").child(`-${selectedFile.del}`))
                  )
              )
              .child(
                div()
                  .flex_1()
                  .min_h(0)
                  .relative()
                  .child(
                    v_flex()
                      .id("mrv-diff-scroll")
                      .absolute()
                      .inset_0()
                      .overflow_y_scroll()
                      .when(generalThreads.length > 0, (g) =>
                        g.child(
                          v_flex()
                            .flex_none()
                            .p(10)
                            .gap(8)
                            .border_b(1)
                            .border_color(t.border)
                            .bg("#161819")
                            .children(
                              generalThreads.map((th) =>
                                this.renderDiscussionCard(th, t, { compact: true, idPrefix: "mrv-fgen" })
                              )
                            )
                        )
                      )
                      .when(selectedFile.tooLarge, (x) =>
                        x.child(
                          v_flex()
                            .p(20)
                            .gap(8)
                            .items_center()
                            .child(div().text_size(12.5).text_color("#fabd2f").child("Diff too large to display inline from GitLab API."))
                            .when(Boolean(mr?.webUrl), (b) =>
                              b.child(
                                div()
                                  .id("mrv-large-open")
                                  .px(10)
                                  .py(5)
                                  .rounded(5)
                                  .cursor_pointer()
                                  .bg(t.surface)
                                  .border_1()
                                  .border_color(t.border)
                                  .text_size(11.5)
                                  .text_color(t.accent)
                                  .hover((s) => s.bg(t.raised))
                                  .on_click(() => GL.openUrlInBrowser(`${mr.webUrl}/diffs`))
                                  .child("Open Diffs in GitLab")
                              )
                            )
                        )
                      )
                      .when(!selectedFile.tooLarge && diffElements.length === 0, (x) =>
                        x.child(
                          div()
                            .p(20)
                            .text_size(12)
                            .text_color(t.dim)
                            .child(
                              selectedFile.renamedFile
                                ? "File renamed without content changes."
                                : selectedFile.binary
                                ? "Binary file or empty diff."
                                : "No diff lines available."
                            )
                        )
                      )
                      .when(!selectedFile.tooLarge && diffElements.length > 0, (x) => x.children(diffElements))
                  )
                  .child(Scrollbar.vertical("mrv-diff-scroll").absolute().inset_0())
              )
          )
          .when(!selectedFile, (el) =>
            el.child(
              v_flex()
                .flex_1()
                .items_center()
                .justify_center()
                .p(24)
                .child(
                  div()
                    .text_size(12)
                    .text_color(t.dim)
                    .child(detail?.loading ? "Loading MR diffs…" : "Select a file on the left to inspect its diff.")
                )
            )
          )
      );
  }

  render(cx) {
    shared("cockpit.gitRev");
    const t = theme();
    const detail = GL.gitStore.details.get(this.key);
    const mr = detail?.mr ?? GL.findCachedMr(this.key);
    const approvals = detail?.approvals ?? mr?.approvals ?? null;
    const loading = Boolean(detail?.loading);

    const stBadge = GL.mrStateBadge(mr);
    const mergeInfo = GL.mergeReadinessInfo(mr);
    const apprInfo = GL.approvalSummaryInfo(approvals);
    const pipeInfo = mr?.headPipeline ? GL.pipelineStyle(mr.headPipeline.status) : null;

    const humanComments = (detail?.discussions ?? []).filter((d) => !d.systemOnly).length;
    const diffCount = detail?.diffs?.length ?? (mr?.changesCount ? Number(mr.changesCount) || 0 : 0);
    const totalAdd = (detail?.diffs ?? []).reduce((s, f) => s + f.add, 0);
    const totalDel = (detail?.diffs ?? []).reduce((s, f) => s + f.del, 0);

    const viewTab = (id, label, badge = null, extra = null) => {
      const on = this.view === id;
      return h_flex()
        .id(`mrv-tab-${id}`)
        .h(28)
        .px(11)
        .gap(6)
        .items_center()
        .rounded(5)
        .cursor_pointer()
        .bg(on ? t.selected : "#00000000")
        .when(on, (e) => e.border_1().border_color("#504945"))
        .when(!on, (e) => e.hover((s) => s.bg(t.surface)))
        .on_click((_e, cx) => {
          this.view = id;
          cx.notify();
        })
        .child(
          div()
            .text_size(12)
            .when(on, (e) => e.font_semibold())
            .text_color(on ? "#fbf1c7" : t.muted)
            .child(label)
        )
        .when(badge != null, (e) =>
          e.child(
            div()
              .px(5)
              .h(16)
              .flex()
              .items_center()
              .rounded(4)
              .bg("#1d2021")
              .text_size(10)
              .font_semibold()
              .text_color(on ? t.accent : t.dim)
              .child(String(badge))
          )
        )
        .when(Boolean(extra), (e) => e.child(extra));
    };

    return v_flex()
      .id("cockpit-mr-viewer")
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
        }
      })
      // 1. Draggable Titlebar
      .child(
        h_flex()
          .id("mrv-titlebar")
          .flex_none()
          .w_full()
          .h(42)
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
          .child(
            div()
              .flex_none()
              .px(6)
              .h(18)
              .flex()
              .items_center()
              .rounded(4)
              .bg(stBadge.bg)
              .border_1()
              .border_color(stBadge.border)
              .text_size(10)
              .font_semibold()
              .text_color(stBadge.fg)
              .child(stBadge.label)
          )
          .child(
            div()
              .id("mrv-ref-copy")
              .flex_none()
              .px(7)
              .py(2)
              .rounded(4)
              .bg(t.surface)
              .cursor_pointer()
              .text_size(12)
              .font_semibold()
              .text_color(t.accent)
              .hover((s) => s.bg(t.raised))
              .on_mouse_down("left", stop)
              .on_click(() => GL.copyText(mr?.fullReference || `!${this.iid}`, "Copied MR Reference"))
              .tooltip("Click to copy MR reference")
              .child(`!${this.iid}`)
          )
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .text_size(13.5)
              .font_semibold()
              .text_color("#fbf1c7")
              .child(mr?.title || "Loading Merge Request…")
          )
          .when(loading, (el) =>
            el.child(
              h_flex()
                .flex_none()
                .gap(5)
                .items_center()
                .child(svg(I("spinner")).size(11).text_color(t.accent).spin(900))
                .child(div().text_size(10.5).text_color(t.dim).child("Syncing…"))
            )
          )
          .child(
            h_flex()
              .id("mrv-refresh")
              .h(26)
              .px(8)
              .gap(5)
              .flex_none()
              .items_center()
              .rounded(5)
              .cursor_pointer()
              .bg(t.surface)
              .border_1()
              .border_color(t.border)
              .hover((s) => s.bg(t.raised))
              .on_mouse_down("left", stop)
              .on_click((_e, cx) => this.loadFresh(cx))
              .tooltip("Reload MR from GitLab")
              .child(
                svg(I(loading ? "spinner" : "refresh"))
                  .size(12)
                  .text_color(t.muted)
                  .when(loading, (s) => s.spin(900))
              )
              .child(div().text_size(11).text_color(t.foreground).child("Refresh"))
          )
          .when(Boolean(mr?.webUrl), (el) =>
            el.child(
              h_flex()
                .id("mrv-browser")
                .h(26)
                .px(9)
                .gap(5)
                .flex_none()
                .items_center()
                .rounded(5)
                .cursor_pointer()
                .bg(t.surface)
                .border_1()
                .border_color(t.border)
                .hover((s) => s.bg(t.raised))
                .on_mouse_down("left", stop)
                .on_click(() => GL.openUrlInBrowser(mr.webUrl))
                .tooltip("Open MR in GitLab")
                .child(svg(I("external-link")).size(12).text_color(t.accent))
                .child(div().text_size(11).font_medium().text_color(t.foreground).child("Open in GitLab"))
            )
          )
          .child(
            h_flex()
              .id("mrv-close")
              .w(26)
              .h(26)
              .flex_none()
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
      // 2. Status & View Tabs Bar
      .child(
        h_flex()
          .flex_none()
          .w_full()
          .h(38)
          .px(14)
          .gap(8)
          .items_center()
          .bg("#181a1b")
          .border_b(1)
          .border_color(t.border)
          .on_mouse_down("left", stop)
          .child(viewTab("overview", "Overview & Comments", humanComments))
          .child(
            viewTab(
              "diffs",
              "Diffs",
              diffCount,
              totalAdd > 0 || totalDel > 0
                ? h_flex()
                    .gap(4)
                    .when(totalAdd > 0, (a) => a.child(div().text_size(10.5).text_color("#b8bb26").child(`+${totalAdd}`)))
                    .when(totalDel > 0, (a) => a.child(div().text_size(10.5).text_color("#fb4934").child(`-${totalDel}`)))
                : null
            )
          )
          .child(div().w(1).h(16).bg(t.border))
          // Branch flow pill
          .when(Boolean(mr?.sourceBranch), (el) =>
            el.child(
              h_flex()
                .id("mrv-branch-copy")
                .max_w(320)
                .h(22)
                .px(7)
                .gap(4)
                .items_center()
                .rounded(4)
                .bg(t.surface)
                .cursor_pointer()
                .hover((s) => s.bg(t.raised))
                .on_click(() => GL.copyText(mr.sourceBranch, "Copied Source Branch"))
                .tooltip(`Click to copy: ${mr.sourceBranch} → ${mr.targetBranch}`)
                .child(svg(I("branch")).size(10.5).flex_none().text_color(t.accent))
                .child(
                  div()
                    .truncate()
                    .text_size(10.5)
                    .text_color(t.foreground)
                    .child(`${mr.sourceBranch} → ${mr.targetBranch}`)
                )
            )
          )
          .child(div().flex_1())
          // Quick Status Pills (Approval + Merge + Pipeline)
          .when(Boolean(apprInfo), (el) =>
            el.child(
              h_flex()
                .h(22)
                .px(7)
                .gap(4)
                .flex_none()
                .items_center()
                .rounded(4)
                .bg(apprInfo.bg)
                .border_1()
                .border_color(apprInfo.border)
                .when(apprInfo.ok, (c) => c.child(svg(I("check")).size(10).text_color(apprInfo.fg)))
                .child(div().text_size(10.5).font_semibold().text_color(apprInfo.fg).child(apprInfo.label))
            )
          )
          .child(
            div()
              .h(22)
              .px(7)
              .flex_none()
              .flex()
              .items_center()
              .rounded(4)
              .bg(mergeInfo.bg)
              .border_1()
              .border_color(mergeInfo.border)
              .text_size(10.5)
              .font_semibold()
              .text_color(mergeInfo.fg)
              .child(mergeInfo.label)
          )
          .when(Boolean(pipeInfo), (el) =>
            el.child(
              h_flex()
                .id("mrv-top-pipe")
                .h(22)
                .px(7)
                .gap(4)
                .flex_none()
                .items_center()
                .rounded(4)
                .cursor_pointer()
                .bg(pipeInfo.bg)
                .border_1()
                .border_color(pipeInfo.border)
                .hover((s) => s.opacity(0.85))
                .on_click(() => mr?.headPipeline?.webUrl && GL.openUrlInBrowser(mr.headPipeline.webUrl))
                .tooltip("Open pipeline in GitLab")
                .child(div().w(6).h(6).rounded(3).bg(pipeInfo.fg))
                .child(div().text_size(10.5).font_semibold().text_color(pipeInfo.fg).child(pipeInfo.label))
            )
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
                .id("mrv-err-dismiss")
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
      // 3. Active View Body
      .child(
        this.view === "diffs"
          ? this.renderDiffs(mr, detail, t)
          : this.renderOverview(mr, detail, t)
      );
  }
}
