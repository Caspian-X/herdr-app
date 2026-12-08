// Source Control view for the Gruvbox Code layout: the active project's repo,
// staged / unstaged groups, commit box and sync. Publishes shared "gb.repo"
// and opens diffs through shared "gb.open" (drawn by gb-diff).
import { div, svg } from "gpui-kit";
import { v_flex, h_flex, TextareaState, Textarea, Scrollbar } from "gpui-base";
import { theme, shared, setShared, run, window, watchFolder, openOverlay, pickFolder, checking } from "herdr";
import * as G from "./git.js";

const I = (name) => `mods/gb/icons/${name}.svg`;
const MAX_ROWS = 400;

// path → decoration letter for the Explorer (unstaged wins, as VS Code shows it).
function marksOf(repo) {
  const marks = {};
  let n = 0;
  for (const f of [...repo.staged, ...repo.changes, ...repo.merge]) {
    if (n++ > 3000) break;
    marks[f.path] = f.letter;
  }
  return marks;
}

export class SourceControl {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.ctx = null;
    this.repo = null;
    this.folded = {};
    this.hover = null;
    this.message = "";
    this.input = TextareaState.new({ placeholder: "Message (⌘⏎ to commit)" });
    this.input.set_auto_grow(1, 8);
    this.input.on("change", (_e, cx) => {
      const had = Boolean(this.message.trim());
      this.message = this.input.value();
      if (had !== Boolean(this.message.trim())) cx.notify();
    });
    this.input.on("submit", (e, cx) => { if (e.secondary) this.commit(cx); });
    this.input.on("focus", (_e, cx) => { this.typing = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.typing = false; cx.notify(); });
    if (checking()) return;
    cx.timer.every(400, (cx) => this.tickCheck(cx));
  }

  // --- data -------------------------------------------------------------

  tickCheck(cx) {
    const p = G.activeProject();
    const key = p ? JSON.stringify([p.space, p.cwd, p.on]) : "";
    if (key !== this.ctx?.key) return this.visit(p, key, cx);
    const c = this.ctx, now = Date.now();
    if (!c.root || this.loading) return;
    const active = window()?.active !== false;
    const tickNow = shared("gb.tick");
    if (tickNow !== c.tick) { c.tick = tickNow; return this.refresh(cx); }
    if (c.dirty && now - c.dirty > 250) return this.refresh(cx);
    if (active && now - c.last > (c.on ? 8000 : 5000)) this.refresh(cx);
  }

  visit(p, key, cx) {
    this.ctx?.watch?.cancel?.();
    const c = { key, project: p, root: null, on: p?.on ?? null, last: 0, dirty: 0, tick: shared("gb.tick") };
    this.ctx = c; this.repo = null; this.error = null; this.loading = !!p;
    cx.notify();
    if (!p) return;
    cx.spawn(async (cx) => {
      const root = await G.toplevel(p.cwd, p.on).catch(() => null);
      if (this.ctx !== c) return;
      c.root = root;
      this.loading = false;
      if (!root) { this.publish(null); cx.notify(); return; }
      this.refresh(cx);
      if (!c.on) this.watchLoop(c, cx);
    });
  }

  watchLoop(c, cx) {
    cx.spawn(async (cx) => {
      while (this.ctx === c) {
        try {
          c.watch = watchFolder(c.root);
          const paths = await c.watch;
          if (this.ctx !== c) return;
          if (paths.length) c.dirty = Date.now();
        } catch { await cx.sleep(5000); }
      }
    });
  }

  refresh(cx) {
    const c = this.ctx;
    if (!c?.root || this.loading) return;
    this.loading = true; c.dirty = 0;
    cx.spawn(async (cx) => {
      try {
        const repo = await G.status(c.root, c.on);
        if (this.ctx !== c) return;
        this.error = null;
        const changed = repo.sig !== this.repo?.sig || repo.ahead !== this.repo?.ahead || repo.behind !== this.repo?.behind;
        this.repo = repo;
        if (changed) this.publish(repo);
      } catch (e) {
        if (this.ctx === c) this.error = String(e.message ?? e);
      } finally {
        if (this.ctx === c) { this.loading = false; c.last = Date.now(); }
        cx.notify();
      }
    });
  }

  publish(repo) {
    const c = this.ctx;
    setShared("gb.repo", repo && c ? {
      space: c.project.space, root: c.root, on: c.on, branch: repo.branch, oid: repo.oid,
      upstream: repo.upstream, ahead: repo.ahead, behind: repo.behind, sig: repo.sig,
      count: repo.staged.length + repo.changes.length + repo.merge.length,
      marks: marksOf(repo),
    } : c?.project ? { space: c.project.space, root: null, on: c.on } : null);
  }

  // --- actions ----------------------------------------------------------

  open(file, group, pin) {
    const c = this.ctx;
    setShared("gb.open", { root: c.root, on: c.on, path: file.path, group, letter: file.letter, untracked: !!file.untracked, pin: !!pin, at: Date.now() });
  }

  commit(cx) {
    const c = this.ctx, repo = this.repo;
    if (!c?.root || !repo || shared("gb.busy")) return;
    const message = this.message.trim();
    if (!message) { this.input.focus(); this.nudge = true; cx.notify(); return; }
    const all = repo.staged.length === 0;
    if (all && repo.changes.length === 0) return;
    cx.spawn(async (cx) => {
      const ok = await G.commit(c.root, c.on, message, all);
      if (ok) { this.message = ""; this.input.set_value(""); }
      cx.notify();
    });
  }

  confirmDiscard(files) {
    const c = this.ctx;
    const many = files.length > 1;
    const fresh = files.filter((f) => f.untracked).length;
    openOverlay({
      mod: "gb", kind: "dialog", width: 440, height: fresh ? 200 : 180,
      props: {
        part: "confirm",
        title: many ? `Discard all ${files.length} changes?` : `Discard changes in ${files[0].path.split("/").pop()}?`,
        detail: fresh
          ? `${fresh === files.length ? "This" : `${fresh} untracked file${fresh > 1 ? "s" : ""}`} will be DELETED. This is irreversible.`
          : "Your changes will be lost. This is irreversible.",
        confirm: many ? "Discard All" : "Discard",
        action: { kind: "discard", root: c.root, on: c.on, files: files.map((f) => ({ path: f.path, untracked: !!f.untracked })) },
      },
    });
  }

  primary(cx) {
    const c = this.ctx, repo = this.repo;
    if (!repo) return;
    const dirty = repo.staged.length + repo.changes.length > 0;
    if (dirty || this.message.trim()) return this.commit(cx);
    G.sync(c.root, c.on, repo);
  }

  async openFolder() {
    const folder = await pickFolder({ prompt: "Open Folder" });
    if (folder) run("space.new", { folder });
  }

  // --- view -------------------------------------------------------------

  iconButton(id, icon, tip, onClick, t, { size = 16, disabled = false } = {}) {
    return h_flex().id(id).w(22).h(22).flex_none().items_center().justify_center().rounded(4)
      .text_color(disabled ? t.dim : t.muted)
      .when(!disabled, (e) => e.cursor_pointer().hover((s) => s.bg(t.selected).text_color(t.foreground)))
      .tooltip(tip)
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((e, cx) => { cx.stop_propagation(); if (!disabled) onClick(e, cx); })
      .child(svg(I(icon)).size(size));
  }

  groupHeader(id, label, files, t, actions) {
    const folded = this.folded[id];
    const hovered = this.hover === `g:${id}`;
    return h_flex().id(`gh-${id}`).h(22).flex_none().pl(4).pr(8).gap(2).items_center().cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_hover((h, cx) => { this.hover = h ? `g:${id}` : this.hover === `g:${id}` ? null : this.hover; cx.notify(); })
      .on_click((_e, cx) => { this.folded[id] = !folded; cx.notify(); })
      .child(svg(I(folded ? "chevron-right" : "chevron-down")).size(14).text_color(t.muted))
      .child(div().flex_1().text_size(11).font_semibold().text_color(t.foreground).child(label))
      .when(hovered, (e) => e.children(actions))
      .child(div().ml(4).px(6).h(16).min_w(18).flex().items_center().justify_center().rounded(8).bg(t.selected).text_size(10).font_semibold().text_color(t.foreground).child(String(files.length)));
  }

  fileRow(f, group, t, open) {
    const key = `${group}:${f.path}`;
    const parts = f.path.split("/"), name = parts.pop(), dir = parts.join("/");
    const hovered = this.hover === key;
    const selected = open && open.path === f.path && open.group === group;
    const color = G.letterColor(f.letter, t);
    const c = this.ctx, repo = this.repo;
    const actions = group === "staged"
      ? [this.iconButton(`un-${key}`, "minus", "Unstage Changes", () => G.unstage(c.root, c.on, [f.path], !!repo.oid), t)]
      : group === "changes"
        ? [this.iconButton(`dc-${key}`, "discard", "Discard Changes", () => this.confirmDiscard([f]), t),
           this.iconButton(`st-${key}`, "plus", "Stage Changes", () => G.stage(c.root, c.on, [f.path]), t)]
        : [this.iconButton(`st-${key}`, "plus", "Stage (mark resolved)", () => G.stage(c.root, c.on, [f.path]), t)];
    return h_flex().id(`r-${key}`).h(22).flex_none().pl(22).pr(8).gap(6).items_center().cursor_pointer()
      .when(selected, (e) => e.bg(t.selected))
      .when(!selected, (e) => e.hover((s) => s.bg(t.hover)))
      .on_hover((h, cx) => { if (h) this.hover = key; else if (this.hover === key) this.hover = null; cx.notify(); })
      .on_click((e, cx) => { this.open(f, group, e.click_count > 1); cx.notify(); })
      .child(svg(I("file")).size(14).flex_none().text_color(color))
      .child(h_flex().flex_1().min_w(0).gap(6).items_baseline()
        .child(div().flex_none().max_w(220).truncate().text_size(13).text_color(color).when(f.letter === "D", (e) => e.line_through()).child(name))
        .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(dir)))
      .when(hovered, (e) => e.child(h_flex().gap(1).children(actions)))
      .child(div().w(12).flex_none().text_right().text_size(11).font_semibold().text_color(color).child(f.letter));
  }

  group(id, label, files, t, actions, open) {
    if (!files.length) return [];
    const out = [this.groupHeader(id, label, files, t, actions)];
    if (!this.folded[id]) {
      out.push(...files.slice(0, MAX_ROWS).map((f) => this.fileRow(f, id, t, open)));
      if (files.length > MAX_ROWS) out.push(div().pl(28).h(22).flex_none().text_size(11).text_color(t.dim).child(`…and ${files.length - MAX_ROWS} more`));
    }
    return out;
  }

  emptyState(t) {
    const c = this.ctx;
    const notRepo = c?.project && !this.loading && !c.root;
    return v_flex().p(14).gap(12).text_size(12.5).text_color(t.muted)
      .child(div().child(notRepo
        ? `The folder of “${c.project.name}” isn't a git repository.`
        : this.loading ? "Scanning repository…" : "Open a folder to see its changes."))
      .when(notRepo, (e) => e.child(div().text_color(t.dim).text_size(11.5).child(c.project.cwd)))
      .child(this.button("open-folder", "Open Folder…", "folder-open", () => this.openFolder(), t, true))
      .when(notRepo, (e) => e.child(this.button("init-repo", "Initialize Repository", "scm",
        () => G.op("Initializing…", c.project.cwd, c.on, [["init"]]).then(() => { this.ctx = null; }), t, false)));
  }

  button(id, label, icon, onClick, t, primary, disabled = false) {
    return h_flex().id(id).h(28).w_full().gap(6).items_center().justify_center().rounded(3).text_size(12.5)
      .bg(disabled ? t.raised : primary ? t.solid : t.selected)
      .text_color(disabled ? t.dim : primary ? t.solid_foreground : t.foreground)
      .when(!disabled, (e) => e.cursor_pointer().hover((s) => s.opacity(0.88)))
      .on_click((_e, cx) => { if (!disabled) onClick(cx); })
      .when(Boolean(icon), (e) => e.child(icon === "spinner" ? svg(I("spinner")).size(13).spin(800) : svg(I(icon)).size(14)))
      .child(label);
  }

  render(cx) {
    const t = theme();
    if (checking() && !this.ctx) this.ctx = { key: "", project: G.activeProject() };
    const repo = this.repo, c = this.ctx, busy = shared("gb.busy"), open = shared("gb.open");
    const openHere = open && open.root === c?.root ? open : null;
    const dirty = repo ? repo.staged.length + repo.changes.length + repo.merge.length > 0 : false;

    let primary = null;
    if (repo) {
      if (busy) primary = this.button("primary", busy.label, "spinner", () => {}, t, true, true);
      else if (dirty || this.message.trim()) primary = this.button("primary", repo.staged.length || !dirty ? "Commit" : "Commit All", "check", (cx) => this.primary(cx), t, true, !dirty);
      else if (!repo.upstream && repo.oid && repo.branch) primary = this.button("primary", "Publish Branch", "cloud-up", (cx) => this.primary(cx), t, true);
      else if (repo.ahead || repo.behind) primary = this.button("primary", `Sync Changes ${repo.behind ? repo.behind + "↓ " : ""}${repo.ahead ? repo.ahead + "↑" : ""}`.trim(), "sync", (cx) => this.primary(cx), t, true);
      else primary = this.button("primary", "Commit", "check", () => {}, t, true, true);
    }

    const head = h_flex().h(35).flex_none().pl(20).pr(8).gap(2).items_center()
      .child(div().flex_1().text_size(11).text_color(t.muted).child("SOURCE CONTROL"))
      .when(Boolean(repo), (e) => e
        .child(this.iconButton("h-commit", "check", "Commit (⌘⏎)", (_e, cx) => this.commit(cx), t, { disabled: !dirty }))
        .child(this.iconButton("h-refresh", "refresh", "Refresh", (_e, cx) => this.refresh(cx), t, { size: 14 }))
        .child(this.iconButton("h-pull", "pull", "Pull", () => G.pull(c.root, c.on), t, { disabled: !repo.upstream }))
        .child(this.iconButton("h-push", "push", repo.upstream ? "Push" : "Publish Branch", () => G.push(c.root, c.on, repo), t))
        .child(this.iconButton("h-fetch", "sync", "Fetch", () => G.fetch_(c.root, c.on), t, { size: 14, disabled: !repo.upstream })));

    if (!repo) {
      return v_flex().id("gb-scm").size_full().bg(t.chrome).text_color(t.foreground).child(head)
        .child(this.error ? div().p(14).text_size(12).text_color(t.ansi9).child(this.error) : this.emptyState(t));
    }

    const stageAll = () => G.stage(c.root, c.on, ["."]);
    const rows = [
      ...this.group("merge", "Merge Changes", repo.merge, t, [], openHere),
      ...this.group("staged", "Staged Changes", repo.staged, t,
        [this.iconButton("g-unstage-all", "minus", "Unstage All Changes", () => G.unstage(c.root, c.on, ["."], !!repo.oid), t)], openHere),
      ...this.group("changes", "Changes", repo.changes, t, [
        this.iconButton("g-discard-all", "discard", "Discard All Changes", () => this.confirmDiscard(repo.changes), t),
        this.iconButton("g-stage-all", "plus", "Stage All Changes", stageAll, t),
      ], openHere),
    ];

    const branchLine = h_flex().px(20).pb(6).gap(6).items_center().text_size(11.5).text_color(t.dim)
      .child(svg(I("branch")).size(12))
      .child(div().truncate().child(repo.branch ?? (repo.oid ? `detached ${repo.oid.slice(0, 7)}` : "no commits yet")))
      .when(Boolean(repo.upstream), (e) => e.child(div().text_color(t.dim).child(`→ ${repo.upstream}`)));

    const box = v_flex().px(12).pr(10).gap(6).pb(10)
      .child(div().id("commit-box").w_full().px(8).py(5).rounded(3).bg(t.surface).border_1()
        .border_color(this.typing ? t.accent : this.nudge ? t.ansi9 : t.input).cursor_text()
        .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.nudge = false; this.input.focus(); })
        .child(Textarea.new(this.input).w_full().text_size(12.5).text_color(t.foreground)))
      .child(primary);

    return v_flex().id("gb-scm").size_full().min_h(0).bg(t.chrome).text_color(t.foreground).track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.keystroke === "escape" && this.typing) { this.input.blur(); cx.stop_propagation(); }
        else if (e.keystroke === "cmd-enter") { this.commit(cx); cx.stop_propagation(); }
      })
      .child(head).child(branchLine).child(box)
      .child(div().flex_1().min_h(0).relative()
        .child(v_flex().id("scm-list").absolute().inset_0().overflow_y_scroll().pb(8).children(rows)
          .when(!rows.length, (e) => e.child(h_flex().px(20).py(6).gap(8).items_center().text_size(12).text_color(t.dim)
            .child(svg(I("check")).size(14).text_color(t.ansi10))
            .child(repo.ahead || repo.behind ? "Working tree clean — sync to update the remote." : "No changes. Working tree clean."))))
        .child(Scrollbar.vertical("scm-list").absolute().inset_0()));
  }

  command(c, cx) {
    if (c === "focus" || c === "scm-focus") this.input.focus();
    else if (c === "commit") this.commit(cx);
    else if (c === "refresh") this.refresh(cx);
  }

  close() { this.ctx?.watch?.cancel?.(); }
}
