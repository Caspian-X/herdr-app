// Explorer: the project's file tree. Opening a file shows it in the main editor (gb-diff),
// not in the sidebar. Git decorations come from shared "gb.repo".marks.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar } from "gpui-base";
import { theme, shared, setShared, exec, watchFolder, window, checking, pickFolder, run } from "herdr";
import * as G from "./git.js";

const I = (name) => `mods/gb/icons/${name}.svg`;
const PER_FOLDER = 1000;
const join = (a, b) => (a ? `${a}/${b}` : b);

// Extension tints for file icons (Gruvbox palette).
const EXT = {
  js: "ansi11", mjs: "ansi11", cjs: "ansi11", jsx: "ansi12", ts: "ansi12", tsx: "ansi12", json: "ansi11",
  java: "ansi9", kt: "ansi13", gradle: "ansi14", xml: "ansi9", html: "ansi9", css: "ansi12", scss: "ansi13",
  md: "ansi12", yml: "ansi13", yaml: "ansi13", toml: "ansi13", sh: "ansi10", zsh: "ansi10", py: "ansi12",
  go: "ansi14", rs: "ansi9", sql: "ansi11", tf: "ansi13", lock: "dim", txt: "muted",
};

async function list(dir, on) {
  const script = 'for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ]; then k=d; else k=f; fi; printf "%s\\0%s\\0" "$k" "$name"; done';
  const r = await exec("sh", ["-c", script, "ls", dir], { on });
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const f = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < f.length; i += 2) out.push({ name: f[i + 1], dir: f[i] === "d" });
  out.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  return out.slice(0, PER_FOLDER);
}

export class Explorer {
  init(_p, cx) {
    this.ctx = null; this.hover = null; this.saved = new Map(); this.sectionOpen = true;
    if (checking()) return;
    cx.timer.every(400, (cx) => this.tickCheck(cx));
  }

  where() {
    const p = G.activeProject(), repo = shared("gb.repo");
    if (!p) return null;
    // The repo root when the project is a repo, so paths line up with git decorations.
    const root = repo?.space === p.space && repo.root ? repo.root : p.cwd;
    return { space: p.space, name: p.name, root, on: p.on };
  }

  tickCheck(cx) {
    const w = this.where();
    const key = w ? JSON.stringify([w.space, w.root, w.on]) : "";
    if (key !== this.ctx?.key) return this.visit(w, key, cx);
    const c = this.ctx;
    if (c.dirty && Date.now() - c.dirty > 300 && !this.loading) { c.dirty = 0; this.reload(cx); }
    else if (c.on && window()?.active !== false && Date.now() - c.last > 10000 && !this.loading) this.reload(cx);
  }

  visit(w, key, cx) {
    if (this.ctx) { this.saved.set(this.ctx.key, this.ctx.open); this.ctx.watch?.cancel?.(); }
    const c = { key, w, on: w?.on ?? null, open: this.saved.get(key) ?? new Set(), entries: new Map(), last: 0, dirty: 0 };
    this.ctx = c; this.error = null;
    if (!w) { cx.notify(); return; }
    this.reload(cx);
    if (!c.on) cx.spawn(async (cx) => {
      while (this.ctx === c) {
        try { c.watch = watchFolder(w.root); const p = await c.watch; if (this.ctx === c && p.length) c.dirty = Date.now(); }
        catch { await cx.sleep(5000); }
      }
    });
  }

  reload(cx) {
    const c = this.ctx;
    this.loading = true;
    cx.spawn(async (cx) => {
      try {
        for (const path of ["", ...c.open]) {
          if (this.ctx !== c) return;
          try { c.entries.set(path, await list(path ? `${c.w.root}/${path}` : c.w.root, c.on)); }
          catch (e) { if (!path) throw e; c.open.delete(path); c.entries.delete(path); }
        }
        this.error = null;
      } catch (e) { if (this.ctx === c) this.error = String(e.message ?? e); }
      finally { if (this.ctx === c) { this.loading = false; c.last = Date.now(); } cx.notify(); }
    });
  }

  toggle(path, cx) {
    const c = this.ctx;
    if (c.open.has(path)) {
      for (const p of [...c.open]) if (p === path || p.startsWith(path + "/")) { c.open.delete(p); c.entries.delete(p); }
      cx.notify();
      return;
    }
    c.open.add(path);
    cx.spawn(async (cx) => {
      try { c.entries.set(path, await list(`${c.w.root}/${path}`, c.on)); }
      catch (e) { this.error = String(e.message ?? e); c.open.delete(path); }
      cx.notify();
    });
    cx.notify();
  }

  collapseAll(cx) { this.ctx.open.clear(); for (const k of [...this.ctx.entries.keys()]) if (k) this.ctx.entries.delete(k); cx.notify(); }

  openFile(path, pin) {
    const c = this.ctx, marks = shared("gb.repo")?.marks ?? {};
    setShared("gb.open", { root: c.w.root, on: c.on, path, group: "file", letter: marks[path] ?? null, untracked: false, pin: !!pin, at: Date.now() });
  }

  command(c, cx) {
    if (c === "collapse-all" && this.ctx) this.collapseAll(cx);
  }

  rows(prefix, depth, out, t, marks, dirty, selected) {
    for (const e of this.ctx.entries.get(prefix) ?? []) {
      const path = join(prefix, e.name), open = this.ctx.open.has(path);
      const mark = e.dir ? null : marks[path];
      const changedDir = e.dir && dirty.has(path);
      const color = mark ? G.letterColor(mark, t) : changedDir ? t.ansi11 : t.foreground;
      const ext = e.name.includes(".") ? e.name.split(".").pop().toLowerCase() : "";
      const sel = !e.dir && selected === path;
      const guides = [];
      for (let d = 0; d < depth; d++) guides.push(div().absolute().top(0).bottom(0).left(16 + d * 14).w(1).bg(t.border));
      out.push(h_flex().id(`x-${path}`).h(22).flex_none().relative().pl(8 + depth * 14).pr(10).gap(5).items_center().cursor_pointer()
        .when(sel, (r) => r.bg(t.selected))
        .when(!sel, (r) => r.hover((s) => s.bg(t.hover)))
        .on_click((ev, cx) => { if (e.dir) this.toggle(path, cx); else { this.openFile(path, ev.click_count > 1); cx.notify(); } })
        .children(guides)
        .child(e.dir ? svg(I(open ? "chevron-down" : "chevron-right")).size(14).flex_none().text_color(t.muted) : div().w(14).flex_none())
        .when(!e.dir, (r) => r.child(svg(I("file")).size(14).flex_none().text_color(t[EXT[ext]] ?? t.muted)))
        .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(color).when(mark === "D", (s) => s.line_through()).child(e.name))
        .when(Boolean(mark), (r) => r.child(div().w(12).flex_none().text_right().text_size(11).font_semibold().text_color(color).child(mark)))
        .when(changedDir, (r) => r.child(svg(I("dot")).size(8).flex_none().text_color(t.ansi11))));
      if (e.dir && open) this.rows(path, depth + 1, out, t, marks, dirty, selected);
      if (out.length > 5000) break;
    }
    return out;
  }

  iconButton(id, icon, tip, onClick, t) {
    return h_flex().id(id).w(22).h(22).flex_none().items_center().justify_center().rounded(4).cursor_pointer()
      .text_color(t.muted).hover((s) => s.bg(t.selected).text_color(t.foreground)).tooltip(tip)
      .on_click((_e, cx) => { onClick(cx); cx.notify(); }).child(svg(I(icon)).size(15));
  }

  render() {
    const t = theme(), c = this.ctx;
    const repo = shared("gb.repo"), open = shared("gb.open");
    const marks = repo?.root && c?.w?.root === repo.root ? repo.marks ?? {} : {};
    const dirty = new Set();
    for (const p of Object.keys(marks)) { const parts = p.split("/"); for (let i = 1; i < parts.length; i++) dirty.add(parts.slice(0, i).join("/")); }
    const selected = open && c?.w && open.root === c.w.root ? open.path : null;
    const head = h_flex().h(35).flex_none().pl(20).pr(8).gap(2).items_center()
      .child(div().flex_1().text_size(11).text_color(t.muted).child("EXPLORER"))
      .when(Boolean(c?.w), (e) => e
        .child(this.iconButton("x-refresh", "refresh", "Refresh Explorer", (cx) => this.reload(cx), t))
        .child(this.iconButton("x-collapse", "fold", "Collapse Folders in Explorer", (cx) => this.collapseAll(cx), t)));
    const root = v_flex().id("gb-explorer").size_full().min_h(0).bg(t.chrome).text_color(t.foreground).child(head);
    if (!c?.w) return root.child(div().p(14).text_size(12.5).text_color(t.muted).child("No project open."));
    const rows = this.sectionOpen ? this.rows("", 0, [], t, marks, dirty, selected) : [];
    return root
      .child(h_flex().id("x-section").h(22).flex_none().pl(4).gap(2).items_center().cursor_pointer().hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => { this.sectionOpen = !this.sectionOpen; cx.notify(); })
        .tooltip(c.w.root)
        .child(svg(I(this.sectionOpen ? "chevron-down" : "chevron-right")).size(14).text_color(t.muted))
        .child(div().text_size(11).font_semibold().child(c.w.name.toUpperCase())))
      .child(div().flex_1().min_h(0).relative()
        .child(v_flex().id("x-list").absolute().inset_0().overflow_y_scroll().pb(10).children(rows)
          .when(Boolean(this.error) || (this.sectionOpen && !rows.length), (e) => e.child(div().px(22).py(6).text_size(12).text_color(this.error ? t.ansi9 : t.dim)
            .child(this.error || (this.loading ? "Loading…" : "This folder is empty.")))))
        .child(Scrollbar.vertical("x-list").absolute().inset_0()));
  }

  close() { this.ctx?.watch?.cancel?.(); }
}
