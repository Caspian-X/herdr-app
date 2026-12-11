// Shared pure utilities for Gruvbox Cockpit.
import { div, svg, image } from "gpui-kit";
import { home, layout, spaces, panes, agents, run, settings } from "herdr";

export const I = (name) => `mods/cockpit/icons/${name}.svg`;
export const stop = (_e, cx) => cx.stop_propagation();

// Track live Herdr window dimensions in window pixels from full-width/full-height layout panels.
const winMetrics = { widthPx: 1400, bodyHeightPx: 820 };

export function recordWindowWidth(rawPx) {
  if (rawPx > 0) winMetrics.widthPx = rawPx;
}

export function recordBodyHeight(rawPx) {
  if (rawPx > 0) winMetrics.bodyHeightPx = rawPx;
}

export function getWindowBoundsPx() {
  const z = settings()?.zoom || 1;
  const statusHidden = layoutNode("statusbar")?.hidden === true;
  const chromePx = (44 + 6 + (statusHidden ? 0 : 26)) * z;
  return {
    width: Math.max(400 * z, winMetrics.widthPx),
    height: Math.max(300 * z, winMetrics.bodyHeightPx + chromePx),
    zoom: z,
  };
}

export const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };

export const cleanTitle = (s) =>
  (s ?? "")
    .replace(/^(?:\[ [!.] \] |[✋⏳]\uFE0F?(?=\s)|(?!(?:\p{Emoji}\uFE0F|[#*]\u20E3))[^\p{L}\p{N}\p{Ps}\p{Pi}\p{Emoji_Presentation}])+/u, "")
    .trim();

export function leadPanes(all) {
  const leads = new Map();
  for (const p of all) {
    if (!p.terminal) continue;
    const cur = leads.get(p.tab);
    if (!cur || (!cur.program?.agent && (p.program?.agent || (!cur.focused && p.focused)))) leads.set(p.tab, p);
  }
  return leads;
}

export function tabLabel(tab, lead) {
  const prog = lead?.program?.name;
  const base = tab.named ? tab.name : prog ?? "Terminal";
  if (!lead?.program?.agent) return base;
  const live = cleanTitle(lead.title);
  const isPath = /^[~/]|^[A-Za-z]:\\/.test((lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling =
    live &&
    live !== lead.terminal &&
    live !== prog &&
    !isPath &&
    !live.includes("@") &&
    live.toLowerCase() !== lead.program.key;
  const pretty = (s) => s.replace(/^(?:OC|CC|CX)\s*\|\s*/i, "").trim();
  return (tab.name === prog || !tab.named) && telling ? pretty(live) : pretty(base);
}

export function agentDisplayTitle(a) {
  if (a.pane_name) return a.pane_name;
  const prog = a.program?.name;
  const live = cleanTitle(a.title);
  const isPath = /^[~/]|^[A-Za-z]:\\/.test((a.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling =
    live &&
    live !== a.address &&
    live !== prog &&
    !isPath &&
    !live.includes("@") &&
    live.toLowerCase() !== a.program?.key;
  // Strip noisy "OC | " prefix when present so titles stay crisp.
  const pretty = (s) => s.replace(/^(?:OC|CC|CX)\s*\|\s*/i, "").trim();
  if (telling) return pretty(live);
  if (a.tab_name && !/^\d+$/.test(a.tab_name) && a.tab_name !== prog) return pretty(a.tab_name);
  return prog || "Agent";
}

export function shortCwd(cwd) {
  if (!cwd) return "";
  const h = home();
  if (cwd === h) return "~";
  return cwd.startsWith(h + "/") ? "~" + cwd.slice(h.length) : cwd;
}

export function duration(ms) {
  if (!ms || ms < 0) return "";
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

export function relTime(ts) {
  if (!ts) return "";
  const d = Date.now() - ts;
  if (d < 60000) return "just now";
  return `${duration(d)} ago`;
}

export function progIcon(p, size, color) {
  if (!p?.icon) return svg(I(p?.agent ? "bot" : "terminal")).size(size).flex_none().text_color(color);
  return p.tint
    ? svg(p.icon).size(size).flex_none().text_color(color)
    : image(p.icon).w(size).h(size).flex_none();
}

export function findNode(node, id) {
  if (!node) return null;
  if (node.id === id) return node;
  for (const child of node.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
}

export function layoutNode(id) {
  return findNode(layout(), id);
}

export function activeRightTab() {
  const insp = layoutNode("inspector");
  if (!insp || insp.hidden) return null;
  return layoutNode("right-stack")?.active ?? "inspector-panel";
}

export function openRightTab(child) {
  run("layout.select", { stack: "right-stack", child });
  run("layout.show", { id: "inspector" });
}

export function toggleRightTab(child) {
  const cur = activeRightTab();
  if (cur === child) {
    run("layout.hide", { id: "inspector" });
  } else {
    run("layout.select", { stack: "right-stack", child });
    if (!cur) run("layout.show", { id: "inspector" });
  }
}

export function activeSpace() {
  return spaces().find((s) => s.active) ?? null;
}

export function agentLocation(a) {
  const sp = spaces().find((s) => s.id === a.space);
  const pane = panes().find((p) => p.pane === a.pane || p.terminal === a.address);
  const cwd = pane?.cwd || sp?.folder || home();
  const on = sp?.machine ?? null;
  const branch = pane?.branch || sp?.branch || null;
  return { cwd, on, branch, spaceName: sp?.name || a.space_name || "" };
}

export function activeTarget() {
  const allAgents = agents();
  const focusedAgent = allAgents.find((a) => a.focused);
  if (focusedAgent) {
    const loc = agentLocation(focusedAgent);
    return { kind: "agent", agent: focusedAgent, key: focusedAgent.address, ...loc };
  }
  const sp = activeSpace();
  if (!sp) return null;
  const activeTab = sp.tabs.find((t) => t.active);
  const paneList = panes();
  const tabAgent = activeTab && allAgents.find((a) => a.tab === activeTab.id);
  if (tabAgent) {
    const loc = agentLocation(tabAgent);
    return { kind: "agent", agent: tabAgent, key: tabAgent.address, ...loc };
  }
  const lead = activeTab && paneList.find((p) => p.tab === activeTab.id && p.focused) || (activeTab && paneList.find((p) => p.tab === activeTab.id));
  return {
    kind: "space",
    agent: null,
    key: sp.id,
    cwd: lead?.cwd || sp.folder || home(),
    on: sp.machine ?? null,
    branch: lead?.branch || sp.branch || null,
    spaceName: sp.name,
  };
}

export function statusColor(status, t) {
  if (status === "blocked") return t.blocked;
  if (status === "working") return t.working;
  if (status === "done") return t.done;
  return t.idle;
}

export function letterColor(letter, t) {
  switch (letter) {
    case "A":
    case "U":
      return t.ansi10;
    case "D":
      return t.ansi9;
    case "!":
      return t.ansi13;
    case "R":
    case "C":
      return t.ansi14;
    default:
      return t.ansi11;
  }
}

export function formatDelta(added, deleted) {
  const parts = [];
  if (added > 0) parts.push(`+${added}`);
  if (deleted > 0) parts.push(`-${deleted}`);
  return parts.join(" ");
}

export function chip(text, fg, bg, border = null) {
  return div()
    .flex_none()
    .px(6)
    .h(18)
    .flex()
    .items_center()
    .rounded(4)
    .bg(bg)
    .when(Boolean(border), (e) => e.border_1().border_color(border))
    .text_size(10.5)
    .font_semibold()
    .text_color(fg)
    .child(text);
}
