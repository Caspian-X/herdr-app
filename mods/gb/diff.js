// Diff editor: VS Code–style tabs, side-by-side or inline diff with word highlights,
// soft wrap, collapsible unchanged regions and change navigation.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex, v_virtual_list, VirtualListScrollHandle, Scrollbar, Editor, EditorState } from "gpui-base";
import { theme, shared, setShared, settings, readTextFile, exec, run, openOverlay, checking } from "herdr";
import * as G from "./git.js";

const I = (name) => `mods/gb/icons/${name}.svg`;
const FONT = 13, LH = 19, CW = FONT * 0.605, CTX = 3, MAX_LINES = 60000;
const untab = (s) => s.replace(/[^\t]*\t/g, (m) => m.slice(0, -1).padEnd(m.length - 1 - ((m.length - 1) % 4) + 4));
const keyOf = (t) => `${t.root}\u0000${t.group}\u0000${t.path}`;
const GROUP = { staged: ["HEAD", "Index"], changes: ["Index", "Working Tree"], merge: ["", "Merge Conflict"], file: ["", ""] };
const LANG = { ts: "js", tsx: "js", mts: "js", cts: "js", jsx: "js", mjs: "js", cjs: "js", toml: "yaml", yml: "yaml", jsonc: "json", svelte: "html", vue: "html", kt: "java", gradle: "java", zsh: "bash", sh: "bash" };

// Unified diff text → line items.
function parseUnified(text) {
  const out = [];
  let a = 0, b = 0, started = false;
  for (const line of text.split("\n")) {
    const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (m) { a = +m[1]; b = +m[2]; started = true; out.push({ t: "hunk", text: line }); continue; }
    if (!started) { if (line.startsWith("Binary files")) return { binary: true }; continue; }
    const c = line[0], s = untab(line.slice(1));
    if (c === " ") out.push({ t: "ctx", a: a++, b: b++, text: s });
    else if (c === "-") out.push({ t: "del", a: a++, text: s });
    else if (c === "+") out.push({ t: "add", b: b++, text: s });
  }
  return { lines: out };
}

// Changed span between two versions of a line (common prefix/suffix trimmed).
function wordRange(x, y) {
  let p = 0;
  const n = Math.min(x.length, y.length);
  while (p < n && x[p] === y[p]) p++;
  let s = 0;
  while (s < n - p && x[x.length - 1 - s] === y[y.length - 1 - s]) s++;
  const hx = [p, x.length - s], hy = [p, y.length - s];
  // Mostly-different lines read better without an inner highlight.
  const share = (p + s) / Math.max(1, Math.max(x.length, y.length));
  return share < 0.2 ? [null, null] : [hx[1] > hx[0] ? hx : null, hy[1] > hy[0] ? hy : null];
}

// Line items → base rows for one mode, with hunks dropped (context is complete or folded).
function baseRows(lines, mode) {
  const rows = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (l.t === "hunk") { if (rows.length) rows.push({ k: "gap" }); i++; continue; }
    if (l.t === "ctx") { rows.push({ k: "ctx", l: { n: l.a, text: l.text }, r: { n: l.b, text: l.text } }); i++; continue; }
    const dels = [], adds = [];
    while (i < lines.length && lines[i].t === "del") dels.push(lines[i++]);
    while (i < lines.length && lines[i].t === "add") adds.push(lines[i++]);
    const pairs = Math.max(dels.length, adds.length);
    const hl = [];
    for (let j = 0; j < pairs; j++) hl.push(dels[j] && adds[j] ? wordRange(dels[j].text, adds[j].text) : [null, null]);
    if (mode === "split") {
      for (let j = 0; j < pairs; j++) rows.push({ k: "chg", start: j === 0,
        l: dels[j] ? { n: dels[j].a, text: dels[j].text, hl: hl[j][0] } : null,
        r: adds[j] ? { n: adds[j].b, text: adds[j].text, hl: hl[j][1] } : null });
    } else {
      dels.forEach((d, j) => rows.push({ k: "del", start: j === 0, l: { n: d.a, text: d.text, hl: hl[j][0] } }));
      adds.forEach((d, j) => rows.push({ k: "add", start: j === 0 && !dels.length, r: { n: d.b, text: d.text, hl: hl[j][1] } }));
    }
  }
  return rows;
}

// Hide long unchanged runs, keeping CTX lines around each change.
function foldRows(rows, expanded) {
  const out = [];
  let i = 0;
  while (i < rows.length) {
    if (rows[i].k !== "ctx") { out.push(rows[i++]); continue; }
    let j = i;
    while (j < rows.length && rows[j].k === "ctx") j++;
    const head = i === 0 ? 0 : CTX, tail = j === rows.length ? 0 : CTX;
    const hidden = j - i - head - tail;
    if (hidden > 2 && !expanded.has(i)) {
      out.push(...rows.slice(i, i + head));
      out.push({ k: "fold", id: i, n: hidden });
      out.push(...rows.slice(j - tail, j));
    } else out.push(...rows.slice(i, j));
    i = j;
  }
  return out;
}

function chunk(text, cols) {
  if (text.length <= cols) return [text];
  const out = [];
  for (let i = 0; i < text.length; i += cols) out.push(text.slice(i, i + cols));
  return out;
}

export class Diff {
  init(_props, cx) {
    this.tabs = [];
    this.active = {};
    this.data = {};
    this.expanded = {};
    this.mode = localStorage.getItem("gb.diff.mode") ?? "split";
    this.collapse = localStorage.getItem("gb.diff.collapse") !== "off";
    this.width = 900;
    this.cursor = -1;
    this.hoverTab = null;
    this.scroll = VirtualListScrollHandle.new();
    this.handle = cx.focus_handle();
    this.openAt = 0;
  }

  // --- tabs ---------------------------------------------------------------

  root() {
    const p = G.activeProject(), repo = shared("gb.repo");
    if (!p) return null;
    return repo?.space === p.space && repo.root ? repo.root : p.cwd;
  }
  visibleTabs() { const r = this.root(); return this.tabs.filter((t) => t.root === r); }
  current() { const r = this.root(); return this.tabs.find((t) => keyOf(t) === this.active[r]) ?? null; }

  openFrom(o) {
    const k = keyOf(o);
    let tab = this.tabs.find((t) => keyOf(t) === k);
    if (tab) { if (o.pin) tab.preview = false; tab.letter = o.letter; tab.untracked = o.untracked; }
    else {
      tab = { root: o.root, on: o.on, path: o.path, group: o.group, letter: o.letter, untracked: o.untracked, preview: !o.pin };
      const preview = this.tabs.findIndex((t) => t.root === o.root && t.preview);
      if (preview >= 0) { this.data[keyOf(this.tabs[preview])]?.editor?.release(); delete this.data[keyOf(this.tabs[preview])]; this.tabs[preview] = tab; }
      else this.tabs.push(tab);
    }
    this.select(tab);
    run("layout.show", { id: "editor" });
  }

  select(tab) { this.active[tab.root] = keyOf(tab); this.cursor = -1; this.scroll.scroll_to_item(0); }

  closeTab(tab) {
    const vis = this.visibleTabs(), idx = vis.indexOf(tab);
    this.tabs = this.tabs.filter((t) => t !== tab);
    this.data[keyOf(tab)]?.editor?.release();
    delete this.data[keyOf(tab)];
    if (this.active[tab.root] === keyOf(tab)) {
      const next = vis[idx + 1] ?? vis[idx - 1];
      if (next && next !== tab) this.select(next); else delete this.active[tab.root];
    }
  }

  // --- data ---------------------------------------------------------------

  ensure(tab, sig, cx) {
    const k = keyOf(tab);
    const d = this.data[k];
    if (d && (d.sig === sig || d.loading)) return d;
    const next = { sig, loading: true, lines: d?.lines, binary: false, error: null };
    this.data[k] = next;
    cx.spawn(async (cx) => {
      try {
        if (tab.group === "file") {
          const text = await readTextFile(`${tab.root}/${tab.path}`, { on: tab.on });
          if (text === null) next.error = "This file is no longer available.";
          else if (text.includes("\0")) next.binary = true;
          else {
            const t = theme(), ext = tab.path.includes(".") ? tab.path.split(".").pop().toLowerCase() : "txt";
            d?.editor?.release();
            next.editor = EditorState.new({ language: LANG[ext] ?? ext, readonly: true,
              value: text.length > 2000000 ? text.slice(0, 2000000) + "\n… (file truncated)" : text,
              syntax: { keyword: t.ansi9, string: t.ansi10, comment: t.dim, function: t.ansi12, type: t.ansi11, number: t.ansi13, constant: t.ansi13 } });
            next.lines = [];
          }
        } else Object.assign(next, await this.fetch(tab));
      } catch (e) { next.error = String(e.message ?? e); }
      next.loading = false;
      next.cache = null;
      cx.notify();
    });
    return next;
  }

  async fetch(tab) {
    const { root, on, path } = tab;
    if (tab.untracked || tab.group === "merge") {
      const text = await readTextFile(`${root}/${path}`, { on }).catch(() => null);
      if (text === null) return { binary: true, lines: [] };
      if (text.includes("\0")) return { binary: true, lines: [] };
      const ls = text.replace(/\n$/, "").split("\n").slice(0, MAX_LINES);
      if (tab.group === "merge") return { lines: ls.map((s, i) => ({ t: "ctx", a: i + 1, b: i + 1, text: untab(s) })) };
      return { lines: [{ t: "hunk", text: "" }, ...ls.map((s, i) => ({ t: "add", b: i + 1, text: untab(s) }))] };
    }
    const base = [...G.READ, "diff", ...(tab.group === "staged" ? ["--cached"] : []), "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames"];
    let r = await exec("git", [...base, "-U100000", "--", path], { cwd: root, on, timeout: 60000 });
    if (r.code !== 0) throw new Error(r.stderr.trim());
    if (r.stdout.length > 8_000_000) r = await exec("git", [...base, "-U3", "--", path], { cwd: root, on, timeout: 60000 });
    const p = parseUnified(r.stdout);
    if (p.binary) return { binary: true, lines: [] };
    return { lines: p.lines.slice(0, MAX_LINES) };
  }

  // Display model for the current mode / fold / width, cached per data version.
  model(tab, d) {
    const ek = this.expanded[keyOf(tab)] ??= new Set();
    const cacheKey = `${this.mode}|${this.collapse}|${ek.size}|${Math.round(this.width)}`;
    if (d.cache?.key === cacheKey) return d.cache;
    const lines = d.lines ?? [];
    let rows = baseRows(lines, this.mode);
    if (this.collapse && tab.group !== "merge") rows = foldRows(rows, ek);
    const maxN = lines.reduce((m, l) => Math.max(m, l.a ?? 0, l.b ?? 0), 0);
    const gw = Math.ceil(String(maxN).length * CW) + 26;
    const split = this.mode === "split";
    const avail = Math.max(120, this.width - 14);
    const cols = split
      ? Math.max(8, Math.floor((avail / 2 - gw - 12) / CW))
      : Math.max(8, Math.floor((avail - gw * 2 - 30) / CW));
    const heights = [], starts = [];
    let add = 0, del = 0;
    for (const l of lines) { if (l.t === "add") add++; else if (l.t === "del") del++; }
    rows.forEach((row, i) => {
      if (row.k === "fold") { heights.push(LH + 8); return; }
      if (row.k === "gap") { heights.push(LH); return; }
      row.lc = row.l ? chunk(row.l.text, cols) : null;
      row.rc = row.r ? chunk(row.r.text, cols) : null;
      const n = split ? Math.max(row.lc?.length ?? 1, row.rc?.length ?? 1) : (row.k === "del" ? row.lc : row.rc ?? row.lc).length;
      heights.push(n * LH);
      if (row.start) starts.push(i);
    });
    d.cache = { key: cacheKey, rows, heights, starts, gw, cols, add, del };
    return d.cache;
  }

  jump(dir) {
    const tab = this.current(), d = tab && this.data[keyOf(tab)];
    const m = d?.cache;
    if (!m?.starts.length) return;
    const s = m.starts;
    let idx = s.findIndex((x) => x > this.cursor);
    if (dir < 0) { const before = s.filter((x) => x < this.cursor); idx = before.length ? s.indexOf(before[before.length - 1]) : s.length - 1; }
    if (idx < 0) idx = 0;
    this.cursor = s[idx];
    this.scroll.scroll_to_item(this.cursor, "center");
  }

  command(c, cx) {
    if (c === "next-change") this.jump(1);
    else if (c === "prev-change") this.jump(-1);
    else if (c === "toggle-mode") this.setMode(this.mode === "split" ? "inline" : "split");
    else if (c === "toggle-collapse") this.setCollapse(!this.collapse);
    else if (c === "close-tab") { const t = this.current(); if (t) this.closeTab(t); }
  }
  setMode(m) { this.mode = m; localStorage.setItem("gb.diff.mode", m); }
  setCollapse(v) { this.collapse = v; localStorage.setItem("gb.diff.collapse", v ? "on" : "off"); }

  // --- view ---------------------------------------------------------------

  spans(text, start, hl, color, t) {
    if (!hl || hl[1] <= start || hl[0] >= start + text.length) return div().child(text || " ");
    const a = Math.max(0, hl[0] - start), b = Math.min(text.length, hl[1] - start);
    return h_flex()
      .when(a > 0, (e) => e.child(div().child(text.slice(0, a))))
      .child(div().bg(color).rounded(2).child(text.slice(a, b)))
      .when(b < text.length, (e) => e.child(div().child(text.slice(b))));
  }

  textCol(chunks, cell, word, t, cols) {
    return v_flex().flex_1().min_w(0).overflow_hidden().children(chunks.map((c, i) =>
      h_flex().h(LH).whitespace_nowrap().child(this.spans(c, i * cols, cell?.hl, word, t))));
  }

  sideCell(cell, chunks, kind, m, t, filler) {
    const C = this.colors(t);
    const bg = !cell ? filler : kind === "del" ? C.delBg : kind === "add" ? C.addBg : null;
    const gutterBg = !cell ? null : kind === "del" ? C.delGutter : kind === "add" ? C.addGutter : null;
    return h_flex().flex_1().min_w(0).h_full().items_start().when(Boolean(bg), (e) => e.bg(bg))
      .child(div().w(m.gw).h_full().flex_none().pr(12).text_right().when(Boolean(gutterBg), (e) => e.bg(gutterBg))
        .text_color(kind === "ctx" ? t.dim : kind === "del" ? C.delText : C.addText).child(cell ? String(cell.n) : ""))
      .child(div().w(8).flex_none())
      .when(Boolean(cell), (e) => e.child(this.textCol(chunks, cell, kind === "del" ? C.delWord : C.addWord, t, m.cols)));
  }

  colors(t) {
    return this._c?.src === t ? this._c : (this._c = {
      src: t,
      delBg: "#cc241d1f", addBg: "#98971a1f",
      delGutter: "#cc241d33", addGutter: "#98971a33",
      delWord: "#fb49345c", addWord: "#b8bb2650",
      delText: "#fb4934", addText: "#b8bb26",
      filler: "#141617",
    });
  }

  row(row, i, m, t) {
    const h = m.heights[i];
    const C = this.colors(t);
    if (row.k === "fold") {
      return h_flex().w_full().h(h).gap(8).items_center().justify_center().bg(t.surface).border_t(1).border_b(1).border_color(t.border)
        .text_color(t.muted).text_size(11.5).font_family("Geist")
        .child(svg(I("unfold")).size(13)).child(`${row.n.toLocaleString()} unchanged lines — click to expand`);
    }
    if (row.k === "gap") return div().w_full().h(h).bg(t.surface);
    const cur = i === this.cursor ? (e) => e.border_l(2).border_color(t.accent) : (e) => e;
    if (this.mode === "split") {
      const kind = row.k === "ctx" ? "ctx" : null;
      return h_flex().w_full().h(h).items_start()
        .child(this.sideCell(row.l, row.lc, kind ?? "del", m, t, C.filler))
        .child(div().w(1).h_full().bg(t.border))
        .child(this.sideCell(row.r, row.rc, kind ?? "add", m, t, C.filler));
    }
    const kind = row.k === "ctx" ? "ctx" : row.k;
    const cell = kind === "add" ? row.r : row.l;
    const chunks = kind === "add" ? row.rc : row.lc;
    const bg = kind === "del" ? C.delBg : kind === "add" ? C.addBg : null;
    const gbg = kind === "del" ? C.delGutter : kind === "add" ? C.addGutter : null;
    const num = (n) => div().w(m.gw).h_full().flex_none().pr(10).text_right().when(Boolean(gbg), (e) => e.bg(gbg))
      .text_color(kind === "ctx" ? t.dim : kind === "del" ? C.delText : C.addText).child(n == null ? "" : String(n));
    return h_flex().w_full().h(h).items_start().when(Boolean(bg), (e) => e.bg(bg))
      .child(num(kind === "add" ? null : row.l?.n))
      .child(num(kind === "del" ? null : row.r?.n))
      .child(div().w(22).flex_none().text_center().text_color(kind === "del" ? C.delText : kind === "add" ? C.addText : t.dim).child(kind === "del" ? "−" : kind === "add" ? "+" : ""))
      .child(this.textCol(chunks, cell, kind === "del" ? C.delWord : C.addWord, t, m.cols));
  }

  iconButton(id, icon, tip, onClick, t, { active = false, disabled = false } = {}) {
    return h_flex().id(id).w(26).h(26).flex_none().items_center().justify_center().rounded(4)
      .text_color(disabled ? t.dim : active ? t.accent : t.muted)
      .when(!disabled, (e) => e.cursor_pointer().hover((s) => s.bg(t.selected).text_color(t.foreground)))
      .tooltip(tip)
      .on_click((_e, cx) => { if (!disabled) { onClick(); cx.notify(); } })
      .child(svg(I(icon)).size(16));
  }

  tabBar(t, vis, cur) {
    const tabs = vis.map((tab) => {
      const k = keyOf(tab), on = cur === tab, hov = this.hoverTab === k;
      const name = tab.path.split("/").pop();
      const color = tab.letter ? G.letterColor(tab.letter, t) : t.muted;
      return h_flex().id(`tab-${k}`).h_full().flex_none().max_w(260).pl(12).pr(6).gap(6).items_center().cursor_pointer()
        .bg(on ? t.background : t.canvas).border_r(1).border_color(t.border)
        .when(on, (e) => e.border_t(2).border_color(t.accent))
        .on_hover((h, cx) => { this.hoverTab = h ? k : this.hoverTab === k ? null : this.hoverTab; cx.notify(); })
        .on_click((e, cx) => { if (e.click_count > 1) tab.preview = false; this.select(tab); cx.notify(); })
        .on_mouse_down("middle", (_e, cx) => { this.closeTab(tab); cx.notify(); })
        .child(svg(I("file")).size(14).flex_none().text_color(color))
        .child(div().truncate().text_size(12.5).text_color(on ? t.foreground : t.muted).when(tab.preview, (e) => e.italic()).child(name))
        .when(tab.group !== "file", (e) => e.child(div().flex_none().text_size(11).text_color(t.dim).child(`(${GROUP[tab.group][1]})`)))
        .child(h_flex().id(`close-${k}`).w(20).h(20).flex_none().items_center().justify_center().rounded(4)
          .when(on || hov, (e) => e.text_color(t.muted).hover((s) => s.bg(t.selected).text_color(t.foreground)))
          .when(!(on || hov), (e) => e.text_color("#00000000"))
          .tooltip("Close (middle-click)")
          .on_click((_e, cx) => { cx.stop_propagation(); this.closeTab(tab); cx.notify(); })
          .child(svg(I("x")).size(13)));
    });
    const repo = shared("gb.repo");
    const actions = cur?.group === "file" ? (cur.letter && cur.letter !== "D" ? [
      this.iconButton("open-changes", "columns", "Open Changes", () => this.openFrom({ ...cur, group: "changes", untracked: cur.letter === "U", pin: true, at: Date.now() }), t),
    ] : []) : cur ? [
      this.iconButton("prev", "arrow-up", "Previous Change (⇧⌥F5)", () => this.jump(-1), t),
      this.iconButton("next", "arrow-down", "Next Change (⌥F5)", () => this.jump(1), t),
      this.iconButton("fold", this.collapse ? "unfold" : "fold", this.collapse ? "Show All Unchanged Lines" : "Collapse Unchanged Regions", () => this.setCollapse(!this.collapse), t, { active: this.collapse }),
      this.iconButton("mode", this.mode === "split" ? "inline" : "columns", this.mode === "split" ? "Switch to Inline View" : "Switch to Side-by-Side View", () => this.setMode(this.mode === "split" ? "inline" : "split"), t),
      cur.group === "staged"
        ? this.iconButton("unstage", "minus", "Unstage File", () => G.unstage(cur.root, cur.on, [cur.path], !!repo?.oid), t)
        : this.iconButton("stage", "plus", "Stage File", () => G.stage(cur.root, cur.on, [cur.path]), t),
      ...(cur.group === "changes" ? [this.iconButton("discard", "discard", "Discard File Changes", () => openOverlay({ mod: "gb", kind: "dialog", width: 440, height: cur.untracked ? 200 : 180, props: {
        part: "confirm", title: `Discard changes in ${cur.path.split("/").pop()}?`,
        detail: cur.untracked ? "This untracked file will be DELETED. This is irreversible." : "Your changes will be lost. This is irreversible.",
        confirm: "Discard", action: { kind: "discard", root: cur.root, on: cur.on, files: [{ path: cur.path, untracked: cur.untracked }] } } }), t)] : []),
    ] : [];
    return h_flex().h(35).flex_none().bg(t.canvas).border_b(1).border_color(t.border)
      .child(h_flex().id("tabs-scroll").flex_1().min_w(0).h_full().overflow_x_scroll().children(tabs))
      .child(h_flex().px(6).gap(2).items_center().children(actions));
  }

  breadcrumb(t, cur, m, d) {
    const parts = cur.path.split("/");
    const [left, right] = GROUP[cur.group];
    const crumbs = [];
    parts.forEach((p, i) => {
      if (i) crumbs.push(svg(I("chevron-right")).size(12).text_color(t.dim));
      crumbs.push(div().text_color(i === parts.length - 1 ? t.foreground : t.muted).child(p));
    });
    return h_flex().h(24).flex_none().px(14).gap(4).items_center().text_size(12).bg(t.background)
      .child(h_flex().flex_1().min_w(0).gap(4).items_center().overflow_hidden().children(crumbs))
      .when(Boolean(m), (e) => e.child(div().text_color("#b8bb26").child(`+${m.add}`)).child(div().ml(6).text_color("#fb4934").child(`−${m.del}`)))
      .when(Boolean(left) && this.mode === "split" && !cur.untracked, (e) => e.child(div().ml(14).text_color(t.dim).child(`${left}  ↔  ${right}`)))
      .when(Boolean(d?.loading), (e) => e.child(svg(I("spinner")).ml(10).size(12).text_color(t.dim).spin(800)));
  }

  watermark(t) {
    const kbd = (k) => div().px(6).h(20).flex().items_center().rounded(3).bg(t.surface).border_1().border_color(t.border).text_size(11).text_color(t.muted).child(k);
    const line = (label, keys) => h_flex().gap(14).items_center()
      .child(div().w(190).text_right().text_color(t.dim).child(label))
      .child(h_flex().w(160).gap(4).children(keys.map(kbd)));
    const repo = shared("gb.repo");
    return v_flex().size_full().items_center().justify_center().gap(22).bg(t.background).text_size(12.5)
      .child(svg(I("scm")).size(110).text_color("#282828"))
      .child(div().text_color(t.dim).child(repo?.root ? (repo.count ? "Select a change in Source Control to view its diff" : "No changes — working tree clean") : "Open a folder to get started"))
      .child(v_flex().gap(9)
        .child(line("Show Source Control", ["⇧", "⌘", "G"]))
        .child(line("Show Explorer", ["⇧", "⌘", "E"]))
        .child(line("Toggle Terminal", ["⌃", "`"]))
        .child(line("Open Folder", ["⌘", "O"]))
        .child(line("Next / Previous Change", ["⌥F5", "⇧⌥F5"]))
        .child(line("Switch Layout", ["⇧", "⌘", "L"])));
  }

  render(cx) {
    const t = theme();
    const o = shared("gb.open");
    if (o && o.at !== this.openAt) { this.openAt = o.at; this.openFrom(o); }
    const repo = shared("gb.repo");
    const vis = this.visibleTabs(), cur = this.current();
    const root = v_flex().id("gb-diff").size_full().min_h(0).bg(t.background).text_color(t.foreground).track_focus(this.handle)
      .on_size_change((size, cx) => { const w = size.width / (settings().zoom ?? 1); if (Math.abs(w - this.width) > 1) { this.width = w; cx.notify(); } })
      .on_key_down((e, cx) => {
        if (e.keystroke === "alt-f5") this.jump(1);
        else if (e.keystroke === "alt-shift-f5") this.jump(-1);
        else return;
        cx.stop_propagation(); cx.notify();
      });
    if (!cur) return root.when(vis.length > 0, (e) => e.child(this.tabBar(t, vis, null))).child(this.watermark(t));

    const sig = repo?.root !== cur.root ? "" : cur.group === "file" ? `f:${repo.marks?.[cur.path] ?? ""}` : repo.sig;
    if (cur.group === "file") cur.letter = repo?.root === cur.root ? repo.marks?.[cur.path] ?? null : cur.letter;
    const d = this.ensure(cur, sig, cx);
    if (cur.group === "file") {
      const fbody = d.error ? div().p(16).text_color(t.ansi9).child(d.error)
        : d.binary ? div().p(16).text_color(t.dim).child("Binary file — can't display it.")
        : d.editor ? Editor.new(d.editor).font_family("JetBrains Mono").text_size(FONT).size_full()
        : div().p(16).text_color(t.dim).child("Loading…");
      return root.child(this.tabBar(t, vis, cur)).child(this.breadcrumb(t, cur, null, d)).child(v_flex().flex_1().min_h(0).child(fbody));
    }
    const ready = d.lines && !d.binary && !d.error;
    const m = ready ? this.model(cur, d) : null;
    let body;
    if (d.error) body = div().p(16).text_color(t.ansi9).child(d.error);
    else if (d.binary) body = div().p(16).text_color(t.dim).child("Binary file — no text diff to show.");
    else if (!m) body = div().p(16).text_color(t.dim).child("Loading diff…");
    else if (!m.rows.length) body = v_flex().p(18).gap(10).text_color(t.dim).text_size(12.5)
      .child(`No ${cur.group === "staged" ? "staged" : "unstaged"} changes in this file.`)
      .child(h_flex().id("swap-group").w(220).h(26).px(10).rounded(3).items_center().cursor_pointer().bg(t.selected).text_color(t.foreground).hover((s) => s.opacity(0.88))
        .on_click((_e, cx) => { this.openFrom({ ...cur, group: cur.group === "staged" ? "changes" : "staged", pin: true, at: Date.now() }); cx.notify(); })
        .child(cur.group === "staged" ? "Open Working Tree Changes" : "Open Staged Changes"));
    else {
      const k = keyOf(cur);
      body = div().flex_1().min_h(0).relative().font_family("JetBrains Mono").text_size(FONT)
        .child(v_virtual_list("diff-rows", m.rows.length, m.heights, (i) => (m.rows[i].k === "fold" ? `fold:${m.rows[i].id}` : `r:${i}`),
          (range) => m.rows.slice(range.start, range.end).map((row, j) => this.row(row, range.start + j, m, t)))
          .track_scroll(this.scroll).size_full()
          .on_item_click((key, cx) => {
            if (key.startsWith("fold:")) { (this.expanded[k] ??= new Set()).add(+key.slice(5)); d.cache = null; cx.notify(); }
          }))
        .child(Scrollbar.vertical("diff-rows").absolute().inset_0());
    }
    return root.child(this.tabBar(t, vis, cur)).child(this.breadcrumb(t, cur, m, d)).child(v_flex().flex_1().min_h(0).child(body));
  }
}
