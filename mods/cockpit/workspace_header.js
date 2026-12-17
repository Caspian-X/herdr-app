// Unified workspace header: lone-pane header bar + sleek collapsible/expandable
// sticky Last User Request banner at the top of terminal windows.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar } from "gpui-base";
import {
  panes,
  spaces,
  run,
  theme,
  shared,
  setShared,
  settings,
  layoutOptions,
  exec,
  home,
  checking,
} from "herdr";
import { I, stop, duration, layoutNode } from "./helpers.js";
import { getAgentPrompts } from "./tracker.js";
import { renderPaneHeaderRow } from "./pane.js";

const PANE_ROW_H = 30;
const COLLAPSED_REQ_H = 28;
const EXPANDED_HEAD_H = 26;
const EXPANDED_MIN_BODY_H = 42;
const EXPANDED_MAX_BODY_H = 152;
const TUCKED_KEY = "cockpit.requestBar.tucked";

function compactAge(ts) {
  if (!ts) return "";
  const d = Date.now() - ts;
  if (d < 45_000) return "now";
  return duration(d);
}

function singleLinePreview(raw) {
  const lines = String(raw ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length <= 1) return lines[0] ?? "";
  return lines.join("  ↵  ");
}

function estimateExpandedBodyHeight(text, widthPx) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  const usableW = Math.max(240, (widthPx || 780) - 40);
  const charsPerLine = Math.max(30, Math.floor(usableW / 6.9));
  let visualLines = 0;
  for (const line of lines) {
    if (!line.trim()) {
      visualLines += 0.55;
    } else {
      visualLines += Math.max(1, Math.ceil(line.length / charsPerLine));
    }
  }
  const raw = Math.round(visualLines * 17.5 + 16);
  return Math.max(EXPANDED_MIN_BODY_H, Math.min(EXPANDED_MAX_BODY_H, raw));
}

function statusAccent(status, t) {
  if (status === "working") return t.working;
  if (status === "blocked") return t.blocked;
  if (status === "done") return t.done;
  return t.accent;
}

export class WorkspaceHeader {
  init() {
    this.paneHovered = false;
    this.reqHovered = false;
    this.widthPx = 800;
    this.expandedByPane = new Map(); // paneId -> boolean
    this.offsetByPane = new Map();   // paneId -> number (0 = latest prompt)
    this.latestIdByPane = new Map(); // paneId -> last seen prompt id (auto-resets offset on new prompt)
    this.copiedKey = null;
    this.copiedAt = 0;
    this.lastCmdAt = 0;
    this.lastAppliedHeight = null;
    this.lastAppliedHidden = null;

    let tucked = false;
    try {
      tucked = localStorage.getItem(TUCKED_KEY) === "1";
    } catch {}
    if (!checking() && shared("cockpit.requestBarTucked") !== tucked) {
      setShared("cockpit.requestBarTucked", tucked);
    }
  }

  isTucked() {
    const s = shared("cockpit.requestBarTucked");
    if (typeof s === "boolean") return s;
    try {
      return localStorage.getItem(TUCKED_KEY) === "1";
    } catch {
      return false;
    }
  }

  setTucked(next) {
    try {
      localStorage.setItem(TUCKED_KEY, next ? "1" : "0");
    } catch {}
    setShared("cockpit.requestBarTucked", Boolean(next));
  }

  activeContext() {
    const allPanes = panes();
    const activeSp = spaces().find((s) => s.active);
    const activeTab = activeSp?.tabs?.find((tb) => tb.active);
    const tabPanes = activeTab ? allPanes.filter((x) => x.tab === activeTab.id) : [];
    const p = tabPanes.find((x) => x.focused) || tabPanes[0] || null;
    return { allPanes, tabPanes, p };
  }

  computeMetrics() {
    const tucked = this.isTucked();
    const opts = layoutOptions();
    const gapVal = opts?.pane_gaps === "6" ? 6 : opts?.pane_gaps === "10" ? 10 : 0;
    const { allPanes, tabPanes, p } = this.activeContext();
    const showPaneRow = Boolean(p) && tabPanes.length <= 1;
    const prompts = p?.terminal ? getAgentPrompts(p.terminal) : [];
    const hasRequest = prompts.length > 0;

    let offset = 0;
    if (p && hasRequest) {
      const latestId = prompts[0].id;
      if (this.latestIdByPane.get(p.pane) !== latestId) {
        this.latestIdByPane.set(p.pane, latestId);
        this.offsetByPane.set(p.pane, 0);
      }
      offset = Math.min(prompts.length - 1, Math.max(0, this.offsetByPane.get(p.pane) ?? 0));
    }

    const prompt = hasRequest ? prompts[offset] : null;
    const showReqStrip = Boolean(prompt) && !tucked;
    const expanded = Boolean(p && showReqStrip && this.expandedByPane.get(p.pane));

    let reqH = 0;
    if (showReqStrip) {
      reqH = expanded
        ? EXPANDED_HEAD_H + estimateExpandedBodyHeight(prompt.text, this.widthPx)
        : COLLAPSED_REQ_H;
    }

    const desiredHidden = !showPaneRow && !showReqStrip;
    const desiredHeight = (showPaneRow ? PANE_ROW_H : 0) + reqH + (gapVal > 0 ? gapVal : 0);
    return { tucked, gapVal, allPanes, tabPanes, p, showPaneRow, prompts, hasRequest, offset, prompt, showReqStrip, expanded, reqH, desiredHidden, desiredHeight };
  }

  syncNow() {
    const m = this.computeMetrics();
    this.syncBlockGeometry(m.desiredHidden, m.desiredHeight);
    return m;
  }

  command(c, cx) {
    if (c !== "toggle-request") return;
    const now = Date.now();
    if (now - this.lastCmdAt < 80) return;
    this.lastCmdAt = now;
    const { p } = this.activeContext();
    if (!p?.terminal) return;
    const prompts = getAgentPrompts(p.terminal);
    if (!prompts.length) return;
    if (this.isTucked()) {
      this.setTucked(false);
      this.expandedByPane.set(p.pane, true);
    } else {
      const cur = Boolean(this.expandedByPane.get(p.pane));
      this.expandedByPane.set(p.pane, !cur);
    }
    this.syncNow();
    cx.notify();
  }

  copyPrompt(text, key, cx) {
    cx.spawn(async (cx) => {
      try {
        await exec("sh", ["-c", 'printf %s "$1" | pbcopy', "_", String(text ?? "")], {
          cwd: home(),
          timeout: 3000,
        });
        this.copiedKey = key;
        this.copiedAt = Date.now();
        cx.notify();
        const stamp = this.copiedAt;
        cx.timer.after(1400, (cx) => {
          if (this.copiedAt === stamp) {
            this.copiedKey = null;
            cx.notify();
          }
        });
      } catch {}
    });
  }

  syncBlockGeometry(desiredHidden, desiredHeight) {
    if (checking()) return;
    const node = layoutNode("workspace-header");
    const actualHidden = node?.hidden === true;
    const actualHeight = node?.size?.px ?? null;

    if (desiredHidden) {
      if (!actualHidden && this.lastAppliedHidden !== true) {
        this.lastAppliedHidden = true;
        run("layout.hide", { id: "workspace-header" });
      }
      return;
    }

    if (actualHidden && this.lastAppliedHidden !== false) {
      this.lastAppliedHidden = false;
      run("layout.show", { id: "workspace-header" });
    } else if (!actualHidden) {
      this.lastAppliedHidden = false;
    }

    const h = Math.round(desiredHeight);
    if (h > 0 && h !== actualHeight && h !== this.lastAppliedHeight) {
      this.lastAppliedHeight = h;
      run("layout.resize", { id: "workspace-header", px: h });
    } else if (h === actualHeight) {
      this.lastAppliedHeight = h;
    }
  }

  render(cx) {
    shared("cockpit.rev");
    const t = theme();
    const {
      tucked,
      gapVal,
      allPanes,
      p,
      showPaneRow,
      prompts,
      hasRequest,
      offset,
      prompt,
      showReqStrip,
      expanded,
      reqH,
      desiredHidden,
      desiredHeight,
    } = this.syncNow();

    if (desiredHidden) return div().size_full().bg(gapVal > 0 ? t.chrome : t.background);

    const accent = statusAccent(p?.status, t);
    const copied = Boolean(prompt && this.copiedKey === `${p.pane}:${prompt.id}`);
    const toggleExpand = (evCx) => {
      if (!p) return;
      this.expandedByPane.set(p.pane, !expanded);
      this.syncNow();
      evCx.notify();
    };

    const rawLines = prompt ? String(prompt.text ?? "").replace(/\r\n?/g, "\n").split("\n") : [];
    const nonEmptyLineCount = rawLines.filter((l) => l.trim().length > 0).length;
    const preview = prompt ? singleLinePreview(prompt.text) : "";
    const age = prompt ? compactAge(prompt.at) : "";

    let reqEl = null;
    if (showReqStrip && prompt) {
      if (!expanded) {
        // Ultra-sleek 28px collapsed sticky bar
        reqEl = h_flex()
          .id(`wh-req-bar-${p.pane}`)
          .w_full()
          .h(COLLAPSED_REQ_H)
          .flex_none()
          .items_center()
          .bg("#232220")
          .border_b(1)
          .border_color(t.border)
          .cursor_pointer()
          .hover((s) => s.bg("#2a2826"))
          .on_hover((h, evCx) => {
            this.reqHovered = h;
            evCx.notify();
          })
          .on_mouse_down("left", stop)
          .on_click((_e, evCx) => toggleExpand(evCx))
          // Crisp 3px status-tinted left accent rail
          .child(div().w(3).h_full().flex_none().bg(accent))
          .child(
            h_flex()
              .flex_1()
              .min_w(0)
              .h_full()
              .px(10)
              .gap(8)
              .items_center()
              // Compact warm Request tag
              .child(
                h_flex()
                  .flex_none()
                  .h(17)
                  .px(5)
                  .gap(4)
                  .items_center()
                  .rounded(4)
                  .bg(accent + "1a")
                  .border_1()
                  .border_color(accent + "38")
                  .child(svg(I("message")).size(9.5).flex_none().text_color(accent))
                  .child(
                    div()
                      .text_size(9.5)
                      .font_semibold()
                      .text_color(accent)
                      .child(offset === 0 ? "LAST" : `#${prompts.length - offset}`)
                  )
              )
              // Single-line truncated prompt text
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .truncate()
                  .text_size(11.5)
                  .text_color(t.foreground)
                  .child(preview)
              )
              // Subtle multi-line badge when prompt has >1 line
              .when(nonEmptyLineCount > 1, (e) =>
                e.child(
                  div()
                    .flex_none()
                    .px(5)
                    .h(16)
                    .flex()
                    .items_center()
                    .rounded(4)
                    .bg("#32302f")
                    .text_size(9.5)
                    .text_color(t.dim)
                    .child(`${nonEmptyLineCount}L`)
                )
              )
              // Timestamp
              .when(Boolean(age), (e) =>
                e.child(div().flex_none().text_size(10.5).text_color(t.dim).child(age))
              )
              // Hover actions: Copy + Hide/Tuck
              .when(this.reqHovered || copied, (e) =>
                e.child(
                  h_flex()
                    .flex_none()
                    .items_center()
                    .gap(2)
                    .child(
                      h_flex()
                        .id(`wh-copy-c-${p.pane}`)
                        .w(20)
                        .h(20)
                        .items_center()
                        .justify_center()
                        .rounded(4)
                        .cursor_pointer()
                        .text_color(copied ? t.done : t.dim)
                        .hover((s) => s.bg(t.raised).text_color(copied ? t.done : t.foreground))
                        .tooltip(copied ? "Copied!" : "Copy request")
                        .on_mouse_down("left", stop)
                        .on_click((_e, evCx) => {
                          evCx.stop_propagation();
                          this.copyPrompt(prompt.text, `${p.pane}:${prompt.id}`, evCx);
                        })
                        .child(svg(I(copied ? "check" : "copy")).size(11))
                    )
                    .child(
                      h_flex()
                        .id(`wh-tuck-c-${p.pane}`)
                        .w(20)
                        .h(20)
                        .items_center()
                        .justify_center()
                        .rounded(4)
                        .cursor_pointer()
                        .text_color(t.dim)
                        .hover((s) => s.bg(t.raised).text_color(t.foreground))
                        .tooltip("Hide request bar")
                        .on_mouse_down("left", stop)
                        .on_click((_e, evCx) => {
                          evCx.stop_propagation();
                          this.setTucked(true);
                          this.syncNow();
                          evCx.notify();
                        })
                        .child(svg(I("minus")).size(11))
                    )
                )
              )
              // Expand chevron
              .child(
                h_flex()
                  .id(`wh-exp-btn-${p.pane}`)
                  .w(20)
                  .h(20)
                  .flex_none()
                  .items_center()
                  .justify_center()
                  .rounded(4)
                  .text_color(this.reqHovered ? t.foreground : t.dim)
                  .tooltip("Expand full request (⇧⌘U)")
                  .child(svg(I("chevron-down")).size(12))
              )
          );
      } else {
        // Expanded scrollable sticky card (uses flex_row + items_stretch so scroll area never collapses!)
        const canOlder = offset < prompts.length - 1;
        const canNewer = offset > 0;

        reqEl = div()
          .id(`wh-req-exp-${p.pane}`)
          .flex()
          .flex_row()
          .items_stretch()
          .w_full()
          .h(reqH)
          .flex_none()
          .bg("#232220")
          .border_b(1)
          .border_color(t.input)
          // Full-height 3px status-tinted accent rail
          .child(div().w(3).h_full().flex_none().bg(accent))
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .h_full()
              // Card header bar (click to collapse)
              .child(
                h_flex()
                  .id(`wh-req-exp-head-${p.pane}`)
                  .w_full()
                  .h(EXPANDED_HEAD_H)
                  .flex_none()
                  .px(10)
                  .gap(8)
                  .items_center()
                  .border_b(1)
                  .border_color("#2e2c2a")
                  .bg("#262422")
                  .cursor_pointer()
                  .hover((s) => s.bg("#2c2a27"))
                  .on_mouse_down("left", stop)
                  .on_click((_e, evCx) => toggleExpand(evCx))
                  .child(svg(I("message")).size(11).flex_none().text_color(accent))
                  .child(
                    div()
                      .flex_none()
                      .text_size(10)
                      .font_semibold()
                      .text_color(accent)
                      .child(offset === 0 ? "LAST REQUEST" : `REQUEST ${prompts.length - offset} OF ${prompts.length}`)
                  )
                  .when(Boolean(age), (e) =>
                    e.child(
                      div()
                        .flex_none()
                        .text_size(10.5)
                        .text_color(t.dim)
                        .child(age === "now" ? "just now" : `${age} ago`)
                    )
                  )
                  .child(div().flex_1().min_w(0))
                  // History stepper when session has multiple user prompts
                  .when(prompts.length > 1, (e) =>
                    e.child(
                      h_flex()
                        .flex_none()
                        .items_center()
                        .gap(2)
                        .px(4)
                        .h(19)
                        .rounded(4)
                        .bg("#1d2021")
                        .border_1()
                        .border_color(t.border)
                        .child(
                          h_flex()
                            .id(`wh-hist-prev-${p.pane}`)
                            .w(16)
                            .h(16)
                            .items_center()
                            .justify_center()
                            .rounded(3)
                            .when(canOlder, (b) => b.cursor_pointer().text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
                            .when(!canOlder, (b) => b.text_color(t.unknown))
                            .tooltip("Older request")
                            .on_mouse_down("left", stop)
                            .on_click((_e, evCx) => {
                              evCx.stop_propagation();
                              if (!canOlder) return;
                              this.offsetByPane.set(p.pane, offset + 1);
                              this.syncNow();
                              evCx.notify();
                            })
                            .child(svg(I("chevron-left")).size(10.5))
                        )
                        .child(
                          div()
                            .px(3)
                            .text_size(10)
                            .text_color(t.dim)
                            .child(`${prompts.length - offset}/${prompts.length}`)
                        )
                        .child(
                          h_flex()
                            .id(`wh-hist-next-${p.pane}`)
                            .w(16)
                            .h(16)
                            .items_center()
                            .justify_center()
                            .rounded(3)
                            .when(canNewer, (b) => b.cursor_pointer().text_color(t.muted).hover((s) => s.bg(t.hover).text_color(t.foreground)))
                            .when(!canNewer, (b) => b.text_color(t.unknown))
                            .tooltip("Newer request")
                            .on_mouse_down("left", stop)
                            .on_click((_e, evCx) => {
                              evCx.stop_propagation();
                              if (!canNewer) return;
                              this.offsetByPane.set(p.pane, offset - 1);
                              this.syncNow();
                              evCx.notify();
                            })
                            .child(svg(I("chevron-right")).size(10.5))
                        )
                    )
                  )
                  // Copy button
                  .child(
                    h_flex()
                      .id(`wh-copy-e-${p.pane}`)
                      .h(19)
                      .px(6)
                      .gap(4)
                      .flex_none()
                      .items_center()
                      .rounded(4)
                      .cursor_pointer()
                      .bg("#1d2021")
                      .border_1()
                      .border_color(copied ? t.done + "66" : t.border)
                      .text_color(copied ? t.done : t.muted)
                      .hover((s) => s.bg(t.raised).text_color(copied ? t.done : t.foreground))
                      .on_mouse_down("left", stop)
                      .on_click((_e, evCx) => {
                        evCx.stop_propagation();
                        this.copyPrompt(prompt.text, `${p.pane}:${prompt.id}`, evCx);
                      })
                      .child(svg(I(copied ? "check" : "copy")).size(10.5))
                      .child(div().text_size(10).child(copied ? "Copied" : "Copy"))
                  )
                  // Tuck/hide button
                  .child(
                    h_flex()
                      .id(`wh-tuck-e-${p.pane}`)
                      .w(20)
                      .h(19)
                      .flex_none()
                      .items_center()
                      .justify_center()
                      .rounded(4)
                      .cursor_pointer()
                      .text_color(t.dim)
                      .hover((s) => s.bg(t.raised).text_color(t.foreground))
                      .tooltip("Hide request bar")
                      .on_mouse_down("left", stop)
                      .on_click((_e, evCx) => {
                        evCx.stop_propagation();
                        this.expandedByPane.set(p.pane, false);
                        this.setTucked(true);
                        this.syncNow();
                        evCx.notify();
                      })
                      .child(svg(I("minus")).size(11))
                  )
                  // Collapse button
                  .child(
                    h_flex()
                      .id(`wh-col-btn-${p.pane}`)
                      .h(19)
                      .px(6)
                      .gap(3)
                      .flex_none()
                      .items_center()
                      .rounded(4)
                      .cursor_pointer()
                      .text_color(t.muted)
                      .hover((s) => s.bg(t.raised).text_color(t.foreground))
                      .tooltip("Collapse (⇧⌘U)")
                      .child(svg(I("chevron-up")).size(11.5))
                      .child(div().text_size(10).child("Collapse"))
                  )
              )
              // Scrollable full prompt body
              .child(
                div()
                  .flex_1()
                  .min_h(0)
                  .relative()
                  .w_full()
                  .child(
                    v_flex()
                      .id("wh-req-scroll")
                      .absolute()
                      .inset_0()
                      .overflow_y_scroll()
                      .px(12)
                      .py(7)
                      .gap(4)
                      .children(
                        rawLines.map((line, idx) =>
                          line.trim()
                            ? div()
                                .id(`wh-ln-${idx}`)
                                .w_full()
                                .text_size(12)
                                .text_color(t.foreground)
                                .child(line)
                            : div().id(`wh-sp-${idx}`).h(5).flex_none()
                        )
                      )
                  )
                  .child(Scrollbar.vertical("wh-req-scroll").absolute().inset_0())
              )
          );
      }
    }

    const inner = v_flex()
      .w_full()
      .flex_1()
      .min_h(0)
      .bg(t.background)
      .when(gapVal > 0, (e) => e.rounded(10).overflow_hidden().border_1().border_color(t.border))
      .when(showPaneRow, (e) =>
        e.child(
          renderPaneHeaderRow({
            p,
            all: allPanes,
            hovered: this.paneHovered,
            onHover: (h, evCx) => {
              this.paneHovered = h;
              evCx.notify();
            },
            idPrefix: "wh",
            height: PANE_ROW_H,
            useProgramBg: false,
            borderBottom: !showReqStrip,
            tuckedPrompt: tucked && hasRequest ? prompts[0] : null,
            onUntuck: (evCx) => {
              this.setTucked(false);
              this.syncNow();
              evCx.notify();
            },
          })
        )
      )
      .when(Boolean(reqEl), (e) => e.child(reqEl));

    return v_flex()
      .id("wh-root")
      .size_full()
      .bg(gapVal > 0 ? t.chrome : t.background)
      .when(gapVal > 0, (e) => e.pb(gapVal))
      .on_size_change((size, evCx) => {
        const z = settings()?.zoom || 1;
        const nextW = Math.round((size?.width ?? 0) / z);
        if (nextW > 100 && Math.abs(nextW - this.widthPx) > 12) {
          this.widthPx = nextW;
          if (expanded) evCx.notify();
        }
      })
      .child(inner);
  }
}
