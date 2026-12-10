// Per-Request Changes & Diff Inspector for Gruvbox Cockpit.
// Modes: Requests (per-request change timeline) | Working Tree (git status) | Commits (git log).
import { div, svg } from "gpui-kit";
import { v_flex, h_flex, v_virtual_list, VirtualListScrollHandle, Scrollbar } from "gpui-base";
import {
  agents,
  run,
  theme,
  shared,
  setShared,
  settings,
  openOverlay,
  notify,
  checking,
} from "herdr";
import * as G from "./git.js";
import { langFromPath, tokenizeLine, tokenColor } from "./syntax.js";
import {
  I,
  stop,
  agentDisplayTitle,
  agentLocation,
  activeTarget,
  progIcon,
  letterColor,
  duration,
  relTime,
  layoutNode,
} from "./helpers.js";
import {
  getRootFor,
  getRepo,
  repoKey,
  getAgentRequests,
  getAgentExternalFiles,
  captureManualCheckpoint,
  dismissCheckpoint,
  forceRefreshAll,
} from "./tracker.js";

const FONT = 12.5;
const LH = 18;
const CW = FONT * 0.605;
const CTX = 3;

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

function buildInlineRows(lines) {
  const rows = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (l.t === "hunk") {
      if (rows.length) rows.push({ k: "gap" });
      i++;
      continue;
    }
    if (l.t === "ctx") {
      rows.push({ k: "ctx", l: { n: l.a, text: l.text }, r: { n: l.b, text: l.text } });
      i++;
      continue;
    }
    const dels = [];
    const adds = [];
    while (i < lines.length && lines[i].t === "del") dels.push(lines[i++]);
    while (i < lines.length && lines[i].t === "add") adds.push(lines[i++]);
    const pairs = Math.max(dels.length, adds.length);
    const hl = [];
    for (let j = 0; j < pairs; j++) {
      hl.push(dels[j] && adds[j] ? wordRange(dels[j].text, adds[j].text) : [null, null]);
    }
    dels.forEach((d, j) => rows.push({ k: "del", start: j === 0, l: { n: d.a, text: d.text, hl: hl[j][0] } }));
    adds.forEach((d, j) => rows.push({ k: "add", start: j === 0 && !dels.length, r: { n: d.b, text: d.text, hl: hl[j][1] } }));
  }
  return rows;
}

function foldRows(rows, expanded) {
  const out = [];
  let i = 0;
  while (i < rows.length) {
    if (rows[i].k !== "ctx") {
      out.push(rows[i++]);
      continue;
    }
    let j = i;
    while (j < rows.length && rows[j].k === "ctx") j++;
    const head = i === 0 ? 0 : CTX;
    const tail = j === rows.length ? 0 : CTX;
    const hidden = j - i - head - tail;
    if (hidden > 2 && !expanded.has(i)) {
      out.push(...rows.slice(i, i + head));
      out.push({ k: "fold", id: i, n: hidden });
      out.push(...rows.slice(j - tail, j));
    } else {
      out.push(...rows.slice(i, j));
    }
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

export class Inspector {
  init(_p, cx) {
    this.mode = localStorage.getItem("cockpit.inspector.mode") ?? "request"; // request | tree | commits
    this.selectedReqId = null;
    this.lastSeenTopSeq = new Map(); // targetKey -> highest seen request seq id
    this.selectedFile = null; // { key, file, diffMode }
    this.selectedCommit = null;
    this.commitsCache = new Map(); // repoKey -> { at, list, loading }
    this.commitFilesCache = new Map(); // hash -> { files, loading }
    this.diffCache = new Map(); // cacheKey -> { sig, loading, binary, error, lines, cache }
    this.expandedFolds = new Map(); // cacheKey -> Set
    this.collapse = true;
    this.diffExpanded = false; // collapses file list for full-height diff review
    this.showEmptyReqs = false; // consolidates 0-change requests by default
    const savedH = Number(localStorage.getItem("cockpit.inspector.fileListHeight"));
    this.fileListHeight = Number.isFinite(savedH) && savedH >= 72 && savedH <= 560 ? savedH : 196;
    this.resizingFiles = false;
    this.resizeStartY = 0;
    this.resizeStartH = this.fileListHeight;
    this.hoverResize = false;
    this.width = 420;
    this.cursor = -1;
    this.lastInspectAt = 0;
    this.hoverFile = null;
    this.scroll = VirtualListScrollHandle.new();
  }

  setMode(m, cx) {
    this.mode = m;
    this.cursor = -1;
    localStorage.setItem("cockpit.inspector.mode", m);
    cx?.notify?.();
  }

  command(c, cx) {
    if (c === "view-request") {
      this.setMode("request", cx);
      run("layout.show", { id: "inspector" });
    } else if (c === "view-tree") {
      this.setMode("tree", cx);
      run("layout.show", { id: "inspector" });
    } else if (c === "view-commits") {
      this.setMode("commits", cx);
      run("layout.show", { id: "inspector" });
    } else if (c === "snapshot") {
      this.doSnapshot(cx);
    } else if (c === "expand-inspector") {
      this.toggleWidth();
    }
  }

  toggleWidth() {
    const node = layoutNode("inspector");
    const w = node?.size?.px ?? this.width;
    run("layout.resize", { id: "inspector", px: w >= 600 ? 420 : 720 });
  }

  resolveTarget() {
    const req = shared("cockpit.inspect");
    if (req && req.at !== this.lastInspectAt) {
      this.lastInspectAt = req.at;
      if (req.mode) this.mode = req.mode;
      this.selectedReqId = req.reqId ?? null;
      this.selectedFile = null;
      this.cursor = -1;
    }
    return activeTarget();
  }

  doSnapshot(cx) {
    const target = activeTarget();
    if (!target) return;
    const root = getRootFor(target.cwd, target.on);
    if (!root) {
      notify({ title: "Not a git repository", body: "Open a git project to snapshot request changes.", level: "warning", timeout: 3000 });
      return;
    }
    const title = target.agent ? agentDisplayTitle(target.agent) : target.spaceName;
    cx.spawn(async (cx) => {
      const created = await captureManualCheckpoint(target.key, title, root, target.on);
      if (created) {
        this.mode = "request";
        this.selectedReqId = created.id;
        this.selectedFile = null;
        notify({ title: `Baseline Checkpoint #${created.num} captured`, body: "Future edits will appear here.", level: "success", timeout: 2400 });
      }
      cx.notify();
    });
  }

  ensureCommits(root, on, sig, childRepos, filterKey, cx) {
    const k = `${on ?? ""}::${root}::${filterKey ?? ""}`;
    const entry = this.commitsCache.get(k);
    if (entry && (entry.loading || (entry.sig === sig && Date.now() - entry.at < 20_000))) return entry;
    const next = { sig, at: Date.now(), list: entry?.list ?? [], loading: true };
    this.commitsCache.set(k, next);
    if (checking()) return next;
    cx.spawn(async (cx) => {
      try {
        next.list = await G.recentCommits(root, on, 14, childRepos);
      } finally {
        next.loading = false;
        next.at = Date.now();
        cx.notify();
      }
    });
    return next;
  }

  openRepoPicker(root, on, repo, e) {
    const pos = e?.position;
    const repos = repo?.childMeta ?? (repo?.childRepos ?? []).map((c) => ({ ...c, branch: null, count: 0, add: 0, del: 0 }));
    const dirtyCount = repos.filter((r) => r.count > 0).length;
    const cleanCount = repos.length - dirtyCount;
    const sectionHeaders = (dirtyCount > 0 ? 28 : 0) + (cleanCount > 0 ? 28 : 0);
    const h = Math.max(120, Math.min(440, 74 + sectionHeaders + repos.length * 32));
    openOverlay({
      mod: "cockpit",
      kind: "popup",
      width: 330,
      height: h,
      at: pos ? { x: Math.max(8, pos.x - 200), y: pos.y + 18 } : "pointer",
      props: { part: "repomenu", root, on, height: h, repos },
    });
  }

  renderResizeHandle(t) {
    const active = this.resizingFiles || this.hoverResize;
    return h_flex()
      .id("insp-files-resize")
      .w_full()
      .h(8)
      .flex_none()
      .items_center()
      .justify_center()
      .cursor_row_resize()
      .bg(active ? "#fabd2f18" : t.background)
      .border_t(1)
      .border_b(1)
      .border_color(active ? "#fabd2f66" : t.border)
      .tooltip("Drag to resize file list height")
      .on_hover((h, cx) => {
        if (this.hoverResize !== h) {
          this.hoverResize = h;
          cx.notify();
        }
      })
      .on_mouse_down("left", (e, cx) => {
        cx.stop_propagation();
        this.resizingFiles = true;
        this.resizeStartY = e.position.y;
        this.resizeStartH = this.fileListHeight;
        cx.notify();
      })
      .child(
        div()
          .w(36)
          .h(3)
          .rounded(2)
          .bg(active ? t.accent : "#504945")
      );
  }

  ensureCommitFiles(root, on, hash, cx) {
    const k = `${on ?? ""}::${root}::${hash}`;
    const entry = this.commitFilesCache.get(k);
    if (entry) return entry;
    const next = { files: [], loading: true };
    this.commitFilesCache.set(k, next);
    if (checking()) return next;
    cx.spawn(async (cx) => {
      try {
        next.files = await G.commitFiles(root, on, hash);
      } finally {
        next.loading = false;
        cx.notify();
      }
    });
    return next;
  }

  ensureDiff(cacheKey, sig, loader, cx) {
    const existing = this.diffCache.get(cacheKey);
    if (existing && (existing.sig === sig || existing.loading)) return existing;
    const next = { sig, loading: true, lines: existing?.lines ?? null, binary: false, error: null, cache: null };
    this.diffCache.set(cacheKey, next);
    if (checking()) return next;
    cx.spawn(async (cx) => {
      try {
        const res = await loader();
        next.binary = !!res.binary;
        next.lines = res.lines ?? [];
      } catch (e) {
        next.error = String(e.message ?? e);
      } finally {
        next.loading = false;
        next.cache = null;
        cx.notify();
      }
    });
    return next;
  }

  diffModel(cacheKey, d, filePath = "") {
    let ek = this.expandedFolds.get(cacheKey);
    if (!ek) {
      ek = new Set();
      this.expandedFolds.set(cacheKey, ek);
    }
    const lang = langFromPath(filePath);
    const ck = `${this.collapse}|${ek.size}|${Math.round(this.width)}|${lang ?? ""}`;
    if (d.cache?.key === ck) return d.cache;
    const lines = d.lines ?? [];
    let rows = buildInlineRows(lines);
    if (lang) {
      let inLeft = false;
      let inRight = false;
      for (const row of rows) {
        if (row.k === "gap") {
          inLeft = false;
          inRight = false;
          continue;
        }
        if (row.k === "ctx") {
          const res = tokenizeLine(row.l.text, lang, inLeft || inRight);
          row.lt = res.tokens;
          row.rt = res.tokens;
          inLeft = res.inBlock;
          inRight = res.inBlock;
        } else if (row.k === "del") {
          const res = tokenizeLine(row.l.text, lang, inLeft);
          row.lt = res.tokens;
          inLeft = res.inBlock;
        } else if (row.k === "add") {
          const res = tokenizeLine(row.r.text, lang, inRight);
          row.rt = res.tokens;
          inRight = res.inBlock;
        }
      }
    }
    if (this.collapse) rows = foldRows(rows, ek);
    const maxN = lines.reduce((m, l) => Math.max(m, l.a ?? 0, l.b ?? 0), 0);
    const gw = Math.max(26, Math.ceil(String(maxN).length * CW) + 12);
    const avail = Math.max(120, this.width - 14);
    const cols = Math.max(16, Math.floor((avail - gw * 2 - 24) / CW));
    const heights = [];
    const starts = [];
    let add = 0;
    let del = 0;
    for (const l of lines) {
      if (l.t === "add") add++;
      else if (l.t === "del") del++;
    }
    rows.forEach((row, idx) => {
      if (row.k === "fold") {
        heights.push(LH + 8);
        return;
      }
      if (row.k === "gap") {
        heights.push(LH - 4);
        return;
      }
      row.lc = row.l ? chunk(row.l.text, cols) : null;
      row.rc = row.r ? chunk(row.r.text, cols) : null;
      const n = (row.k === "del" ? row.lc : row.rc ?? row.lc)?.length ?? 1;
      heights.push(n * LH);
      if (row.start) starts.push(idx);
    });
    d.cache = { key: ck, rows, heights, starts, gw, cols, add, del };
    return d.cache;
  }

  jumpChange(dir, model) {
    if (!model?.starts?.length) return;
    const s = model.starts;
    let idx = s.findIndex((x) => x > this.cursor);
    if (dir < 0) {
      const before = s.filter((x) => x < this.cursor);
      idx = before.length ? s.indexOf(before[before.length - 1]) : s.length - 1;
    }
    if (idx < 0) idx = 0;
    this.cursor = s[idx];
    this.scroll.scroll_to_item(this.cursor, "center");
  }

  // --- Diff Row Rendering ---
  renderSpans(text, start, hl, wordBg, tokens, t) {
    if (!text) return div().child(" ");
    const end = start + text.length;
    const hasHl = hl && hl[1] > start && hl[0] < end;
    const hlA = hasHl ? Math.max(start, hl[0]) : -1;
    const hlB = hasHl ? Math.min(end, hl[1]) : -1;

    if (!tokens || !tokens.length) {
      if (!hasHl) return div().child(text);
      const a = hlA - start;
      const b = hlB - start;
      return h_flex()
        .when(a > 0, (e) => e.child(div().child(text.slice(0, a))))
        .child(div().bg(wordBg).rounded(2).child(text.slice(a, b)))
        .when(b < text.length, (e) => e.child(div().child(text.slice(b))));
    }

    // Build contiguous segments within [start, end], splitting at both token & word-diff boundaries.
    const cuts = [start, end];
    if (hasHl) {
      if (hlA > start && hlA < end) cuts.push(hlA);
      if (hlB > start && hlB < end) cuts.push(hlB);
    }
    const overlap = [];
    for (const tok of tokens) {
      if (tok.e <= start) continue;
      if (tok.s >= end) break;
      const ts = Math.max(start, tok.s);
      const te = Math.min(end, tok.e);
      overlap.push({ s: ts, e: te, k: tok.k });
      if (ts > start) cuts.push(ts);
      if (te < end) cuts.push(te);
    }
    if (overlap.length === 0 && !hasHl) return div().child(text);

    cuts.sort((x, y) => x - y);
    const children = [];
    let ti = 0;
    for (let i = 0; i + 1 < cuts.length; i++) {
      const a = cuts[i];
      const b = cuts[i + 1];
      if (b <= a) continue;
      while (ti < overlap.length && overlap[ti].e <= a) ti++;
      const kind = ti < overlap.length && overlap[ti].s <= a && overlap[ti].e >= b ? overlap[ti].k : null;
      const fg = kind ? tokenColor(kind, t) : null;
      const inHl = hasHl && a >= hlA && b <= hlB;
      let el = div().child(text.slice(a - start, b - start));
      if (fg) el = el.text_color(fg);
      if (inHl) el = el.bg(wordBg).rounded(2);
      children.push(el);
    }
    return h_flex().children(children);
  }

  renderDiffRow(row, idx, m, t) {
    const h = m.heights[idx];
    if (row.k === "fold") {
      return h_flex()
        .w_full()
        .h(h)
        .gap(6)
        .items_center()
        .justify_center()
        .bg(t.surface)
        .border_t(1)
        .border_b(1)
        .border_color(t.border)
        .text_color(t.muted)
        .text_size(11)
        .font_family("Geist")
        .child(svg(I("unfold")).size(12))
        .child(`${row.n.toLocaleString()} unchanged lines — click to expand`);
    }
    if (row.k === "gap") return div().w_full().h(h).bg(t.surface);

    const kind = row.k === "ctx" ? "ctx" : row.k;
    const cell = kind === "add" ? row.r : row.l;
    const chunks = kind === "add" ? row.rc : row.lc;
    const tokens = kind === "add" ? row.rt : row.lt;
    const bg = kind === "del" ? "#cc241d22" : kind === "add" ? "#98971a22" : null;
    const gbg = kind === "del" ? "#cc241d34" : kind === "add" ? "#98971a34" : null;
    const wordBg = kind === "del" ? "#fb493458" : "#b8bb264c";
    const gutterText = kind === "del" ? "#fb4934" : kind === "add" ? "#b8bb26" : t.dim;
    const isCur = idx === this.cursor;

    const num = (n) =>
      div()
        .w(m.gw)
        .h_full()
        .flex_none()
        .pr(6)
        .text_right()
        .when(Boolean(gbg), (e) => e.bg(gbg))
        .text_color(gutterText)
        .child(n == null ? "" : String(n));

    return h_flex()
      .w_full()
      .h(h)
      .items_start()
      .when(Boolean(bg), (e) => e.bg(bg))
      .when(isCur, (e) => e.border_l(2).border_color(t.accent))
      .child(num(kind === "add" ? null : row.l?.n))
      .child(num(kind === "del" ? null : row.r?.n))
      .child(
        div()
          .w(18)
          .flex_none()
          .text_center()
          .text_color(gutterText)
          .child(kind === "del" ? "−" : kind === "add" ? "+" : "")
      )
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .overflow_hidden()
          .children(
            (chunks ?? [""]).map((c, ci) =>
              h_flex()
                .h(LH)
                .whitespace_nowrap()
                .text_color(t.foreground)
                .child(this.renderSpans(c, ci * m.cols, cell?.hl, wordBg, tokens, t))
            )
          )
      );
  }

  iconBtn(id, icon, tip, onClick, t, { active = false, color = null } = {}) {
    return h_flex()
      .id(id)
      .w(24)
      .h(24)
      .flex_none()
      .items_center()
      .justify_center()
      .rounded(5)
      .cursor_pointer()
      .text_color(color ?? (active ? t.accent : t.dim))
      .when(active, (e) => e.bg(t.selected))
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(tip)
      .on_mouse_down("left", stop)
      .on_click((e, cx) => {
        cx.stop_propagation();
        onClick(e, cx);
      })
      .child(svg(I(icon)).size(13));
  }

  renderFileRow(f, selectedKey, key, onSelect, t, actions = null) {
    const parts = f.path.split("/");
    const name = parts.pop();
    const dir = parts.join("/");
    const active = selectedKey === key;
    const hov = this.hoverFile === key;

    return h_flex()
      .id(`cf-${key}`)
      .w_full()
      .h(26)
      .px(8)
      .gap(6)
      .flex_none()
      .items_center()
      .rounded(5)
      .cursor_pointer()
      .bg(active ? t.selected : "#00000000")
      .when(!active, (e) => e.hover((s) => s.bg(t.hover)))
      .on_hover((h, cx) => {
        this.hoverFile = h ? key : this.hoverFile === key ? null : this.hoverFile;
        cx.notify();
      })
      .on_click((_e, cx) => onSelect(cx))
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
          .text_size(10)
          .font_semibold()
          .text_color(letterColor(f.letter, t))
          .child(f.letter || "M")
      )
      .child(
        div()
          .flex_initial()
          .min_w(0)
          .truncate()
          .text_size(12)
          .text_color(active ? "#fbf1c7" : t.foreground)
          .when(active, (e) => e.font_medium())
          .child(name)
      )
      .when(Boolean(f.external), (e) =>
        e.child(
          div()
            .flex_none()
            .px(4)
            .h(14)
            .flex()
            .items_center()
            .rounded(3)
            .bg("#83a59822")
            .text_size(9.5)
            .font_semibold()
            .text_color("#83a598")
            .child("EXT")
        )
      )
      .when(Boolean(dir), (e) =>
        e.child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(dir))
      )
      .when(!dir, (e) => e.child(div().flex_1().min_w(0)))
      .when(hov && Boolean(actions), (e) => e.children(actions))
      .when(!hov || !actions, (e) =>
        e
          .when(f.binary, (b) => b.child(div().flex_none().text_size(10).text_color(t.dim).child("bin")))
          .when(!f.binary && f.add > 0, (b) => b.child(div().flex_none().text_size(10.5).text_color("#b8bb26").child(`+${f.add}`)))
          .when(!f.binary && f.del > 0, (b) => b.child(div().flex_none().text_size(10.5).text_color("#fb4934").child(`-${f.del}`)))
      );
  }

  render(cx) {
    shared("cockpit.rev");
    const t = theme();
    const target = this.resolveTarget();
    const root = target ? getRootFor(target.cwd, target.on) : null;
    const repo = root ? getRepo(root, target.on) : null;
    const rawRequests = target ? getAgentRequests(target.key) : [];
    const extFiles = !repo?.isNonGit && target?.agent ? getAgentExternalFiles(target.agent.address) : [];

    // Multi-repo workspace filter (Option A)
    const wsKey = root ? repoKey(root, target.on) : "";
    const repoFilters = shared("cockpit.repoFilter") ?? {};
    const rawRepoFilter = repo?.isWorkspace ? repoFilters[wsKey] ?? null : null;
    const selectedChild = rawRepoFilter ? (repo?.childRepos ?? []).find((c) => c.name === rawRepoFilter) ?? null : null;
    const activeRepoFilter = selectedChild?.name ?? null;

    // Scope requests to selected child repo when filtered
    const requests = activeRepoFilter
      ? rawRequests.map((r) => {
          const files = (r.files ?? []).filter((f) => f.repoName === activeRepoFilter);
          let totalAdd = 0, totalDel = 0;
          for (const f of files) {
            totalAdd += f.add ?? 0;
            totalDel += f.del ?? 0;
          }
          return { ...r, files, totalAdd, totalDel };
        })
      : rawRequests;

    const latestReq = requests[0] ?? null;
    if (target?.key && latestReq) {
      const curSeq = Number(String(latestReq.id ?? "").replace(/^req-/, "")) || 0;
      const prevSeq = this.lastSeenTopSeq.get(target.key);
      if (prevSeq !== undefined && curSeq > prevSeq) {
        this.selectedReqId = latestReq.id;
        this.selectedFile = null;
        this.cursor = -1;
      }
      this.lastSeenTopSeq.set(target.key, Math.max(prevSeq ?? 0, curSeq));
    }

    // Always keep the latest request (index 0) visible even with 0 changes;
    // fold only older 0-change requests behind "+N unchanged".
    const meaningfulReqs = requests.filter((r, idx) => idx === 0 || r.live || (r.files?.length ?? 0) > 0);
    const emptyReqs = requests.filter((r, idx) => idx > 0 && !r.live && (r.files?.length ?? 0) === 0);
    const hasMeaningfulReqs = meaningfulReqs.length > 0;

    const nodeW = layoutNode("inspector")?.size?.px ?? this.width;
    const isWide = nodeW >= 600;
    const listH = Math.max(72, Math.min(560, this.fileListHeight));

    const container = v_flex()
      .id("cockpit-inspector")
      .size_full()
      .min_h(0)
      .bg(t.background)
      .text_color(t.foreground)
      .on_size_change((size, cx) => {
        const w = size.width / (settings().zoom ?? 1);
        if (Math.abs(w - this.width) > 2) {
          this.width = w;
          cx.notify();
        }
      })
      .on_window_mouse_move((e, cx) => {
        if (!this.resizingFiles) return;
        if (e.pressed_button !== "left") {
          this.resizingFiles = false;
          localStorage.setItem("cockpit.inspector.fileListHeight", String(this.fileListHeight));
          cx.notify();
          return;
        }
        const zoom = settings().zoom ?? 1;
        const dy = (e.position.y - this.resizeStartY) / zoom;
        const nextH = Math.max(72, Math.min(560, Math.round(this.resizeStartH + dy)));
        if (nextH !== this.fileListHeight) {
          this.fileListHeight = nextH;
          cx.notify();
        }
      })
      .on_window_mouse_up("left", (_e, cx) => {
        if (!this.resizingFiles) return;
        this.resizingFiles = false;
        localStorage.setItem("cockpit.inspector.fileListHeight", String(this.fileListHeight));
        cx.notify();
      });

    // Top Header
    const titleText = target?.agent ? agentDisplayTitle(target.agent) : target?.spaceName || "No Workspace";
    const header = h_flex()
      .h(36)
      .flex_none()
      .px(10)
      .gap(6)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .child(
        target?.agent
          ? progIcon(target.agent.program, 14, t.accent)
          : svg(I("diff")).size(14).text_color(t.accent)
      )
      .child(
        div()
          .flex_1()
          .min_w(0)
          .truncate()
          .text_size(12)
          .font_semibold()
          .text_color(t.foreground)
          .child(titleText)
      )
      .when(Boolean(repo?.isWorkspace), (e) =>
        e.child(
          h_flex()
            .id("insp-repo-picker")
            .flex_none()
            .max_w(168)
            .px(6)
            .h(20)
            .gap(4)
            .items_center()
            .rounded(4)
            .cursor_pointer()
            .bg(activeRepoFilter ? "#fabd2f1e" : t.surface)
            .border_1()
            .border_color(activeRepoFilter ? "#fabd2f77" : t.border)
            .hover((s) => s.bg(activeRepoFilter ? "#fabd2f2e" : t.hover))
            .on_mouse_down("left", (ev, cx) => {
              cx.stop_propagation();
              this.openRepoPicker(root, target.on, repo, ev);
            })
            .tooltip(
              activeRepoFilter
                ? `Scoped to ${activeRepoFilter} — click to switch repository`
                : `Showing all ${repo.childCount} repositories — click to filter`
            )
            .child(svg(I("branch")).size(10).flex_none().text_color(activeRepoFilter ? t.accent : t.dim))
            .child(
              div()
                .truncate()
                .text_size(10.5)
                .when(Boolean(activeRepoFilter), (x) => x.font_semibold())
                .text_color(activeRepoFilter ? t.accent : t.muted)
                .child(activeRepoFilter ?? repo.branch)
            )
            .child(svg(I("chevron-down")).size(10).flex_none().text_color(activeRepoFilter ? t.accent : t.dim))
            .when(Boolean(activeRepoFilter), (x) =>
              x.child(
                h_flex()
                  .id("insp-repo-clear")
                  .w(14)
                  .h(14)
                  .flex_none()
                  .items_center()
                  .justify_center()
                  .rounded(3)
                  .text_color(t.accent)
                  .hover((s) => s.bg("#fabd2f33"))
                  .on_mouse_down("left", stop)
                  .on_click((_ev, cx) => {
                    cx.stop_propagation();
                    const prev = shared("cockpit.repoFilter") ?? {};
                    setShared("cockpit.repoFilter", { ...prev, [wsKey]: null });
                    this.selectedFile = null;
                    this.selectedCommit = null;
                    cx.notify();
                  })
                  .tooltip("Show all repositories")
                  .child(svg(I("x")).size(9))
              )
            )
        )
      )
      .when(Boolean(repo?.branch && !repo?.isWorkspace), (e) =>
        e.child(
          h_flex()
            .flex_none()
            .max_w(115)
            .px(6)
            .h(18)
            .gap(3)
            .items_center()
            .rounded(4)
            .bg(t.surface)
            .child(svg(I(repo.isNonGit ? "folder" : "branch")).size(10).flex_none().text_color(t.dim))
            .child(div().truncate().text_size(10.5).text_color(t.muted).child(repo.branch))
        )
      )
      .child(
        this.iconBtn("insp-snap", "camera", "Capture Baseline Snapshot (⌘⇧K)", (_e, cx) => this.doSnapshot(cx), t)
      )
      .child(
        this.iconBtn(
          "insp-refresh",
          "refresh",
          "Refresh Changes",
          (_e, cx) => {
            cx.spawn(async (cx) => {
              await forceRefreshAll();
              cx.notify();
            });
          },
          t
        )
      )
      .child(
        this.iconBtn(
          "insp-wide",
          isWide ? "shrink" : "expand",
          isWide ? "Standard Width (⌘⇧E)" : "Wide Diff View (⌘⇧E)",
          () => this.toggleWidth(),
          t
        )
      )
      .child(
        this.iconBtn("insp-close", "x", "Hide Inspector (⌘I)", () => run("layout.hide", { id: "inspector" }), t)
      );

    // Not a git repo empty state
    if (!root) {
      return container.child(header).child(
        v_flex()
          .flex_1()
          .items_center()
          .justify_center()
          .p(24)
          .gap(10)
          .child(svg(I("diff")).size(28).text_color(t.dim))
          .child(
            div()
              .text_size(12.5)
              .font_medium()
              .text_color(t.muted)
              .child(root === undefined ? "Checking repository…" : "Not inside a Git repository")
          )
          .child(
            div()
              .w_full()
              .min_w(0)
              .text_center()
              .text_size(11.5)
              .text_color(t.dim)
              .child("Switch to an agent or space in a Git repo to inspect request diffs.")
          )
      );
    }

    const isNonGit = repo?.isNonGit === true;
    const effectiveMode = isNonGit && this.mode === "commits" ? "request" : this.mode;

    // Mode Tabs
    const tabPill = (id, label, count) => {
      const on = effectiveMode === id;
      return h_flex()
        .id(`imode-${id}`)
        .h(24)
        .px(8)
        .gap(5)
        .items_center()
        .rounded(5)
        .cursor_pointer()
        .bg(on ? t.selected : "#00000000")
        .when(on, (e) => e.border_1().border_color("#504945"))
        .when(!on, (e) => e.hover((s) => s.bg(t.hover)))
        .on_click((_e, cx) => this.setMode(id, cx))
        .child(
          div()
            .text_size(11.5)
            .text_color(on ? "#fbf1c7" : t.muted)
            .when(on, (e) => e.font_semibold())
            .child(label)
        )
        .when(count > 0, (e) =>
          e.child(
            div()
              .px(4)
              .h(15)
              .flex()
              .items_center()
              .rounded(4)
              .bg(on ? "#1d2021" : t.surface)
              .text_size(10)
              .font_semibold()
              .text_color(on ? t.accent : t.dim)
              .child(String(count))
          )
        );
    };

    const stagedAll = repo?.staged ?? [];
    const unstagedAll = repo?.unstaged ?? [];
    const scopedStaged = activeRepoFilter ? stagedAll.filter((f) => f.repoName === activeRepoFilter) : stagedAll;
    const scopedUnstaged = activeRepoFilter ? unstagedAll.filter((f) => f.repoName === activeRepoFilter) : unstagedAll;
    const scopedExternal = isNonGit || activeRepoFilter ? [] : extFiles;
    const wtCount = scopedStaged.length + scopedUnstaged.length + scopedExternal.length;
    const reqBadgeCount = hasMeaningfulReqs ? meaningfulReqs.length : requests.length;
    const modeBar = h_flex()
      .h(34)
      .flex_none()
      .px(8)
      .gap(4)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .child(tabPill("request", "Requests", reqBadgeCount))
      .child(tabPill("tree", isNonGit ? "Touched Files" : "Working Tree", wtCount))
      .when(!isNonGit, (e) => e.child(tabPill("commits", "Commits", 0)));

    // --- Gather active list + active diff loader for the chosen mode ---
    let topSection = null;
    let activeDiff = null; // { key, sig, path, letter, add, del, subtitle, loader }

    if (effectiveMode === "request") {
      // Consolidate 0-change requests unless user expands them (or all requests are empty)
      const visibleReqs = this.showEmptyReqs || !hasMeaningfulReqs ? requests : meaningfulReqs;
      let activeReq =
        visibleReqs.find((r) => r.id === this.selectedReqId) ??
        requests.find((r) => r.id === this.selectedReqId) ??
        visibleReqs[0] ??
        requests[0] ??
        null;

      if (!activeReq) {
        topSection = v_flex()
          .flex_1()
          .items_center()
          .justify_center()
          .p(20)
          .gap(10)
          .child(svg(I("sparkles")).size(26).text_color(t.accent))
          .child(div().text_size(13).font_semibold().text_color(t.foreground).child("Watching for next agent request"))
          .child(
            div()
              .w_full()
              .min_w(0)
              .text_center()
              .text_size(11.5)
              .text_color(t.dim)
              .child("Every time an agent starts working, Cockpit snapshots the repo and isolates the exact files & lines that request changed.")
          )
          .child(
            h_flex()
              .mt(6)
              .gap(8)
              .flex_wrap()
              .justify_center()
              .child(
                h_flex()
                  .id("req-empty-snap")
                  .h(28)
                  .px(11)
                  .gap(6)
                  .items_center()
                  .rounded(6)
                  .cursor_pointer()
                  .bg(t.selected)
                  .border_1()
                  .border_color("#504945")
                  .text_color(t.accent)
                  .text_size(11.5)
                  .font_medium()
                  .hover((s) => s.bg(t.input))
                  .on_click((_e, cx) => this.doSnapshot(cx))
                  .child(svg(I("camera")).size(12))
                  .child("Mark Baseline Now")
              )
              .when(wtCount > 0, (e) =>
                e.child(
                  h_flex()
                    .id("req-empty-wt")
                    .h(28)
                    .px(11)
                    .gap(6)
                    .items_center()
                    .rounded(6)
                    .cursor_pointer()
                    .bg(t.surface)
                    .border_1()
                    .border_color(t.border)
                    .text_color(t.foreground)
                    .text_size(11.5)
                    .hover((s) => s.bg(t.hover))
                    .on_click((_e, cx) => this.setMode("tree", cx))
                    .child(isNonGit ? `Touched Files (${wtCount})` : `View Working Tree (${wtCount})`)
                )
              )
          );
      } else {
        // Request timeline pill strip (consolidated when empty requests exist)
        const reqPills = visibleReqs.map((r) => {
          const on = r.id === activeReq.id;
          return h_flex()
            .id(`rp-${r.id}`)
            .h(24)
            .px(8)
            .gap(5)
            .flex_none()
            .items_center()
            .rounded(6)
            .cursor_pointer()
            .bg(on ? "#fabd2f20" : t.surface)
            .border_1()
            .border_color(on ? "#fabd2f88" : t.border)
            .hover((s) => s.bg(on ? "#fabd2f2a" : t.hover))
            .on_click((_e, cx) => {
              this.selectedReqId = r.id;
              this.selectedFile = null;
              this.cursor = -1;
              cx.notify();
            })
            .when(r.live && !r.manual, (e) => e.child(svg(I("spinner")).size(9).text_color(t.working).spin(900)))
            .when(r.live && r.manual, (e) => e.child(svg(I("camera")).size(10).text_color(t.accent)))
            .child(
              div()
                .text_size(11)
                .font_semibold()
                .text_color(on ? t.accent : t.foreground)
                .child(r.manual ? `Base #${r.num}` : `#${r.num}`)
            )
            .child(
              div()
                .text_size(10.5)
                .text_color(t.dim)
                .child(r.live ? (r.manual ? "watching" : "running") : relTime(r.endedAt || r.startedAt))
            )
            .when(r.files.length > 0, (e) =>
              e
                .child(div().text_size(10).text_color("#b8bb26").child(`+${r.totalAdd}`))
                .when(r.totalDel > 0, (d) => d.child(div().text_size(10).text_color("#fb4934").child(`-${r.totalDel}`)))
            );
        });

        if (hasMeaningfulReqs && emptyReqs.length > 0) {
          reqPills.push(
            h_flex()
              .id("rp-toggle-empty")
              .h(24)
              .px(8)
              .flex_none()
              .items_center()
              .rounded(6)
              .cursor_pointer()
              .bg(this.showEmptyReqs ? t.selected : "#00000000")
              .border_1()
              .border_color(t.border)
              .text_size(10.5)
              .text_color(this.showEmptyReqs ? t.foreground : t.dim)
              .hover((s) => s.bg(t.hover).text_color(t.foreground))
              .on_click((_e, cx) => {
                this.showEmptyReqs = !this.showEmptyReqs;
                if (!this.showEmptyReqs && activeReq && activeReq.id !== latestReq?.id && !activeReq.live && activeReq.files.length === 0) {
                  this.selectedReqId = latestReq?.id ?? null;
                  this.selectedFile = null;
                }
                cx.notify();
              })
              .tooltip(
                this.showEmptyReqs
                  ? `Hide ${emptyReqs.length} requests with no file changes`
                  : `Show ${emptyReqs.length} hidden requests with no file changes`
              )
              .child(
                this.showEmptyReqs
                  ? `Hide ${emptyReqs.length} unchanged`
                  : `+${emptyReqs.length} unchanged`
              )
          );
        }

        const dur = duration((activeReq.endedAt ?? Date.now()) - activeReq.startedAt);

        // Select first file automatically if none selected for this request
        const reqFiles = activeReq.files ?? [];
        const selKey = this.selectedFile?.reqId === activeReq.id ? this.selectedFile.key : null;
        let chosen = reqFiles.find((f) => `req:${activeReq.id}:${f.path}` === selKey) ?? reqFiles[0] ?? null;

        if (chosen) {
          const dk = `req:${activeReq.id}:${chosen.path}`;
          activeDiff = {
            key: dk,
            sig: `${activeReq.updatedAt}:${chosen.add}:${chosen.del}`,
            path: chosen.path,
            letter: chosen.letter,
            add: chosen.add,
            del: chosen.del,
            subtitle: `Request #${activeReq.num}${activeReq.live ? " (live)" : ""}`,
            loader: () => G.fetchFileDiff(activeReq.root, activeReq.on, chosen, "head"),
          };
        }

        topSection = v_flex()
          .w_full()
          .flex_none()
          // Timeline strip
          .child(
            h_flex()
              .id("req-pills-strip")
              .h(36)
              .px(8)
              .gap(5)
              .items_center()
              .overflow_x_scroll()
              .border_b(1)
              .border_color(t.border)
              .children(reqPills)
          )
          // Request summary banner
          .child(
            h_flex()
              .h(28)
              .px(10)
              .gap(6)
              .items_center()
              .bg(t.surface)
              .border_b(1)
              .border_color(t.border)
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .truncate()
                  .text_size(11.5)
                  .font_medium()
                  .text_color(t.foreground)
                  .child(activeReq.title || `Request #${activeReq.num}`)
              )
              .when(Boolean(dur), (e) => e.child(div().text_size(10.5).text_color(t.dim).child(dur)))
              .child(
                div()
                  .text_size(10.5)
                  .text_color(t.muted)
                  .child(`${reqFiles.length} ${reqFiles.length === 1 ? "file" : "files"}`)
              )
              .when(activeReq.totalAdd > 0, (e) =>
                e.child(div().text_size(10.5).font_semibold().text_color("#b8bb26").child(`+${activeReq.totalAdd}`))
              )
              .when(activeReq.totalDel > 0, (e) =>
                e.child(div().text_size(10.5).font_semibold().text_color("#fb4934").child(`-${activeReq.totalDel}`))
              )
              .child(
                h_flex()
                  .id(`req-clear-${activeReq.id}`)
                  .h(18)
                  .px(6)
                  .flex_none()
                  .items_center()
                  .rounded(4)
                  .cursor_pointer()
                  .bg(t.background)
                  .border_1()
                  .border_color(t.border)
                  .text_size(10)
                  .text_color(t.muted)
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .on_click((_ev, cx) => {
                    dismissCheckpoint(target.key, activeReq.id);
                    this.selectedReqId = null;
                    this.selectedFile = null;
                    cx.notify();
                  })
                  .tooltip("Remove this entry from memory")
                  .child("Clear")
              )
          )
          // Changed files list (unless diffExpanded) — bulletproof scroll wrapper + draggable resize handle!
          .when(!this.diffExpanded, (el) =>
            el
              .when(reqFiles.length === 0, (empty) =>
                empty.child(
                  v_flex()
                    .w_full()
                    .flex_none()
                    .min_w(0)
                    .py(12)
                    .px(12)
                    .gap(8)
                    .items_start()
                    .border_b(1)
                    .border_color(t.border)
                    .child(
                      div()
                        .w_full()
                        .min_w(0)
                        .text_size(11.5)
                        .text_color(t.dim)
                        .child(
                          activeRepoFilter
                            ? `No changes in ${activeRepoFilter} for this request.`
                            : activeReq.manual
                            ? "Baseline saved — edits made after this checkpoint will appear here."
                            : activeReq.live
                            ? "Agent running — file edits will appear here as they happen."
                            : "This request made no file changes."
                        )
                    )
                    .when(wtCount > 0, (b) =>
                      b.child(
                        h_flex()
                          .id("req-jump-wt")
                          .h(22)
                          .px(8)
                          .flex_none()
                          .items_center()
                          .rounded(4)
                          .cursor_pointer()
                          .bg(t.surface)
                          .border_1()
                          .border_color(t.border)
                          .text_size(11)
                          .text_color(t.accent)
                          .hover((s) => s.bg(t.selected))
                          .on_click((_e, cx) => this.setMode("tree", cx))
                          .child(isNonGit ? `Touched Files (${wtCount})` : `View Working Tree (${wtCount})`)
                      )
                    )
                )
              )
              .when(reqFiles.length > 0, (filled) =>
                filled
                  .child(
                    div()
                      .w_full()
                      .h(listH)
                      .flex_none()
                      .relative()
                      .child(
                        v_flex()
                          .id("req-files-list")
                          .absolute()
                          .inset_0()
                          .overflow_y_scroll()
                          .p(6)
                          .gap(2)
                          .children(
                            reqFiles.map((f) => {
                              const fk = `req:${activeReq.id}:${f.path}`;
                              return this.renderFileRow(
                                f,
                                activeDiff?.key,
                                fk,
                                (cx) => {
                                  this.selectedFile = { reqId: activeReq.id, key: fk };
                                  this.cursor = -1;
                                  this.scroll.scroll_to_item(0);
                                  cx.notify();
                                },
                                t
                              );
                            })
                          )
                      )
                      .child(Scrollbar.vertical("req-files-list").absolute().inset_0())
                  )
                  .child(this.renderResizeHandle(t))
              )
          );
      }
    } else if (effectiveMode === "tree") {
      const staged = scopedStaged;
      const unstaged = scopedUnstaged;
      const external = scopedExternal;
      const allEntries = [
        ...staged.map((f) => ({ ...f, diffMode: "staged", key: `wt:staged:${f.path}` })),
        ...unstaged.map((f) => ({ ...f, diffMode: "unstaged", key: `wt:unstaged:${f.path}` })),
        ...external.map((f) => ({ ...f, diffMode: "external", key: `wt:external:${f.absPath || f.path}` })),
      ];

      const chosen = allEntries.find((f) => f.key === this.selectedFile?.key) ?? allEntries[0] ?? null;
      if (chosen) {
        activeDiff = {
          key: chosen.key,
          sig:
            chosen.diffMode === "external"
              ? `${chosen.updatedAt ?? 0}:${chosen.add}:${chosen.del}`
              : `${repo?.sig ?? ""}:${chosen.diffMode}`,
          path: chosen.path,
          letter: chosen.letter,
          add: chosen.add,
          del: chosen.del,
          subtitle:
            chosen.diffMode === "external"
              ? "Outside Repo"
              : isNonGit
              ? "Session Edit"
              : chosen.diffMode === "staged"
              ? "Staged"
              : chosen.untracked
              ? "Untracked"
              : "Unstaged",
          loader: () => G.fetchFileDiff(root, target.on, chosen, chosen.diffMode),
        };
      }

      if (!allEntries.length) {
        topSection = v_flex()
          .flex_1()
          .items_center()
          .justify_center()
          .p(24)
          .gap(8)
          .child(svg(I("check")).size(24).text_color("#b8bb26"))
          .child(div().text_size(12.5).font_medium().text_color(t.foreground).child(isNonGit ? "No file edits detected yet" : "Working tree clean"))
          .child(
            div()
              .w_full()
              .min_w(0)
              .text_center()
              .text_size(11.5)
              .text_color(t.dim)
              .child(
                isNonGit
                  ? repo?.isHome
                    ? "Files edited by your agent will appear here automatically."
                    : "Files edited in this folder will appear here automatically."
                  : "No uncommitted changes in this repository."
              )
          );
      } else if (!this.diffExpanded) {
        const renderGroup = (title, items, diffMode) =>
          v_flex()
            .flex_none()
            .gap(2)
            .child(
              div()
                .flex_none()
                .px(6)
                .pt(4)
                .pb(2)
                .text_size(10)
                .font_semibold()
                .text_color(t.dim)
                .child(`${title} (${items.length})`)
            )
            .children(
              items.map((f) => {
                const fk = diffMode === "external" ? `wt:external:${f.absPath || f.path}` : `wt:${diffMode}:${f.path}`;
                const actions =
                  isNonGit || diffMode === "external"
                    ? null
                    : diffMode === "staged"
                    ? [
                        this.iconBtn(
                          `unstg-${fk}`,
                          "minus",
                          "Unstage File",
                          () => G.unstageFile(root, target.on, f, !!(f.repoOid ?? repo?.oid)),
                          t
                        ),
                      ]
                    : [
                        this.iconBtn(
                          `stg-${fk}`,
                          "plus",
                          "Stage File",
                          () => G.stageFile(root, target.on, f),
                          t
                        ),
                        this.iconBtn(
                          `disc-${fk}`,
                          "discard",
                          "Discard Changes",
                          () =>
                            openOverlay({
                              mod: "cockpit",
                              kind: "dialog",
                              width: 420,
                              height: 175,
                              props: {
                                part: "confirm",
                                title: `Discard changes in ${f.path.split("/").pop()}?`,
                                detail: f.untracked
                                  ? "This untracked file will be permanently deleted."
                                  : "Unstaged edits to this file will be lost.",
                                confirm: "Discard",
                                action: { kind: "discard", root, on: target.on, file: f },
                              },
                            }),
                          t,
                          { color: "#fb4934" }
                        ),
                      ];

                return this.renderFileRow(
                  f,
                  activeDiff?.key,
                  fk,
                  (cx) => {
                    this.selectedFile = { key: fk };
                    this.cursor = -1;
                    this.scroll.scroll_to_item(0);
                    cx.notify();
                  },
                  t,
                  actions
                );
              })
            );

        topSection = v_flex()
          .w_full()
          .flex_none()
          .child(
            div()
              .w_full()
              .h(listH)
              .flex_none()
              .relative()
              .child(
                v_flex()
                  .id("wt-files-list")
                  .absolute()
                  .inset_0()
                  .overflow_y_scroll()
                  .p(6)
                  .gap(4)
                  .when(staged.length > 0, (e) => e.child(renderGroup("STAGED", staged, "staged")))
                  .when(unstaged.length > 0, (e) => e.child(renderGroup(isNonGit ? "EDITED THIS SESSION" : "MODIFIED & UNTRACKED", unstaged, "unstaged")))
                  .when(external.length > 0, (e) => e.child(renderGroup("OUTSIDE REPO", external, "external")))
              )
              .child(Scrollbar.vertical("wt-files-list").absolute().inset_0())
          )
          .child(this.renderResizeHandle(t));
      }
    } else if (effectiveMode === "commits") {
      const commitRepos = selectedChild ? [selectedChild] : repo?.childRepos ?? null;
      const cData = this.ensureCommits(root, target.on, repo?.oid ?? "", commitRepos, activeRepoFilter, cx);
      const commits = cData.list ?? [];
      const curCommit = commits.find((c) => c.hash === this.selectedCommit) ?? commits[0] ?? null;
      const cRoot = curCommit?.repoRoot || root;
      const cfData = curCommit ? this.ensureCommitFiles(cRoot, target.on, curCommit.hash, cx) : null;
      const cFiles = cfData?.files ?? [];

      const chosen = cFiles.find((f) => `cm:${curCommit.hash}:${f.path}` === this.selectedFile?.key) ?? cFiles[0] ?? null;
      if (curCommit && chosen) {
        const dk = `cm:${curCommit.hash}:${chosen.path}`;
        activeDiff = {
          key: dk,
          sig: curCommit.hash,
          path: curCommit.repoName ? `${curCommit.repoName}/${chosen.path}` : chosen.path,
          letter: chosen.letter,
          add: chosen.add,
          del: chosen.del,
          subtitle: `${curCommit.short} · ${curCommit.rel}`,
          loader: () => G.commitFileDiff(cRoot, target.on, curCommit.hash, chosen.path),
        };
      }

      if (!commits.length) {
        topSection = v_flex()
          .flex_1()
          .items_center()
          .justify_center()
          .p(24)
          .child(div().text_size(12).text_color(t.dim).child(cData.loading ? "Loading commits…" : "No commits found."));
      } else if (!this.diffExpanded) {
        topSection = v_flex()
          .w_full()
          .flex_none()
          // Commit selector strip
          .child(
            div()
              .w_full()
              .h(118)
              .flex_none()
              .relative()
              .border_b(1)
              .border_color(t.border)
              .child(
                v_flex()
                  .id("commit-list")
                  .absolute()
                  .inset_0()
                  .overflow_y_scroll()
                  .p(6)
                  .gap(2)
                  .children(
                    commits.map((c) => {
                      const on = curCommit?.hash === c.hash;
                      return h_flex()
                        .id(`cm-${c.hash}`)
                        .h(24)
                        .px(7)
                        .gap(6)
                        .flex_none()
                        .items_center()
                        .rounded(5)
                        .cursor_pointer()
                        .bg(on ? t.selected : "#00000000")
                        .when(!on, (e) => e.hover((s) => s.bg(t.hover)))
                        .on_click((_e, cx) => {
                          this.selectedCommit = c.hash;
                          this.selectedFile = null;
                          this.cursor = -1;
                          cx.notify();
                        })
                        .child(svg(I("git-commit")).size(11).flex_none().text_color(on ? t.accent : t.dim))
                        .when(Boolean(c.repoName), (e) =>
                          e.child(
                            div()
                              .flex_none()
                              .px(4)
                              .h(15)
                              .flex()
                              .items_center()
                              .rounded(3)
                              .bg(t.surface)
                              .text_size(9.5)
                              .text_color(t.muted)
                              .child(c.repoName)
                          )
                        )
                        .child(div().flex_none().font_family("JetBrains Mono").text_size(10.5).text_color(t.accent).child(c.short))
                        .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(on ? "#fbf1c7" : t.foreground).child(c.subject))
                        .child(div().flex_none().text_size(10).text_color(t.dim).child(c.rel));
                    })
                  )
              )
              .child(Scrollbar.vertical("commit-list").absolute().inset_0())
          )
          // Files in selected commit
          .child(
            div()
              .w_full()
              .h(Math.max(84, listH - 80))
              .flex_none()
              .relative()
              .child(
                v_flex()
                  .id("commit-files")
                  .absolute()
                  .inset_0()
                  .overflow_y_scroll()
                  .p(6)
                  .gap(2)
                  .when(cfData?.loading, (e) => e.child(div().p(6).text_size(11).text_color(t.dim).child("Loading files…")))
                  .children(
                    cFiles.map((f) => {
                      const fk = `cm:${curCommit.hash}:${f.path}`;
                      return this.renderFileRow(
                        f,
                        activeDiff?.key,
                        fk,
                        (cx) => {
                          this.selectedFile = { key: fk };
                          this.cursor = -1;
                          this.scroll.scroll_to_item(0);
                          cx.notify();
                        },
                        t
                      );
                    })
                  )
              )
              .child(Scrollbar.vertical("commit-files").absolute().inset_0())
          )
          .child(this.renderResizeHandle(t));
      }
    }

    // --- Diff Viewer Pane (bottom flex_1) ---
    let diffPane = null;
    if (activeDiff) {
      const d = this.ensureDiff(activeDiff.key, activeDiff.sig, activeDiff.loader, cx);
      const ready = d.lines && !d.binary && !d.error;
      const m = ready ? this.diffModel(activeDiff.key, d, activeDiff.path) : null;

      const diffToolbar = h_flex()
        .h(30)
        .flex_none()
        .px(10)
        .gap(6)
        .items_center()
        .bg(t.surface)
        .border_b(1)
        .border_color(t.border)
        .child(
          div()
            .flex_1()
            .min_w(0)
            .truncate()
            .text_size(11.5)
            .font_medium()
            .text_color(t.foreground)
            .tooltip(activeDiff.path)
            .child(activeDiff.path)
        )
        .when(Boolean(m), (e) =>
          e
            .when(m.add > 0, (a) => a.child(div().text_size(10.5).font_semibold().text_color("#b8bb26").child(`+${m.add}`)))
            .when(m.del > 0, (a) => a.child(div().text_size(10.5).font_semibold().text_color("#fb4934").child(`-${m.del}`)))
        )
        .child(this.iconBtn("diff-prev", "arrow-up", "Previous Change", (_e, cx) => { this.jumpChange(-1, m); cx.notify(); }, t))
        .child(this.iconBtn("diff-next", "arrow-down", "Next Change", (_e, cx) => { this.jumpChange(1, m); cx.notify(); }, t))
        .child(
          this.iconBtn(
            "diff-fold",
            this.collapse ? "unfold" : "fold",
            this.collapse ? "Show All Unchanged Context" : "Fold Unchanged Context",
            (_e, cx) => {
              this.collapse = !this.collapse;
              cx.notify();
            },
            t,
            { active: this.collapse }
          )
        )
        .child(
          this.iconBtn(
            "diff-max",
            this.diffExpanded ? "chevron-down" : "chevron-right",
            this.diffExpanded ? "Show File List" : "Focus Diff Full-Height",
            (_e, cx) => {
              this.diffExpanded = !this.diffExpanded;
              cx.notify();
            },
            t,
            { active: this.diffExpanded }
          )
        );

      let diffBody;
      if (d.error) {
        diffBody = div().p(14).text_size(12).text_color("#fb4934").child(d.error);
      } else if (d.binary) {
        diffBody = div().p(14).text_size(12).text_color(t.dim).child("Binary file — no text diff available.");
      } else if (!m) {
        diffBody = h_flex().p(14).gap(8).items_center().text_size(12).text_color(t.dim)
          .child(svg(I("spinner")).size(12).spin(900))
          .child("Loading diff…");
      } else if (!m.rows.length) {
        diffBody = div().p(14).text_size(12).text_color(t.dim).child("No textual differences in this file.");
      } else {
        const dk = activeDiff.key;
        diffBody = div()
          .flex_1()
          .min_h(0)
          .relative()
          .font_family("JetBrains Mono")
          .text_size(FONT)
          .child(
            v_virtual_list(
              "cockpit-diff-rows",
              m.rows.length,
              m.heights,
              (i) => (m.rows[i].k === "fold" ? `fold:${m.rows[i].id}` : `r:${i}`),
              (range) => m.rows.slice(range.start, range.end).map((row, j) => this.renderDiffRow(row, range.start + j, m, t))
            )
              .track_scroll(this.scroll)
              .size_full()
              .on_item_click((key, cx) => {
                if (key.startsWith("fold:")) {
                  let set = this.expandedFolds.get(dk);
                  if (!set) {
                    set = new Set();
                    this.expandedFolds.set(dk, set);
                  }
                  set.add(+key.slice(5));
                  d.cache = null;
                  cx.notify();
                }
              })
          )
          .child(Scrollbar.vertical("cockpit-diff-rows").absolute().inset_0());
      }

      diffPane = v_flex().flex_1().min_h(0).child(diffToolbar).child(v_flex().flex_1().min_h(0).child(diffBody));
    }

    return container
      .child(header)
      .child(modeBar)
      .when(Boolean(topSection), (e) => e.child(topSection))
      .when(Boolean(diffPane), (e) => e.child(diffPane));
  }
}
