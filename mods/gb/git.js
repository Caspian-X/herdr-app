// Git plumbing shared by the gb-* mods (Gruvbox Code layout).
import { exec, spaces, home, setShared, shared, notify } from "herdr";

// Reads write nothing under .git, so the folder watch doesn't wake itself.
export const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false", "-c", "core.quotepath=false"];

export function activeProject() {
  const space = spaces().find((s) => s.active);
  if (!space) return null;
  return { space: space.id, name: space.name, cwd: space.folder || home(), on: space.machine ?? null, branch: space.branch };
}

export async function git(root, on, args, timeout = 30000) {
  const r = await exec("git", args, { cwd: root, on, timeout });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout || `git ${args[0]} failed`).trim());
  return r.stdout;
}

export async function toplevel(cwd, on) {
  const r = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on });
  return r.code === 0 ? r.stdout.trim() : null;
}

// One entry per file in each group it belongs to.
export async function status(root, on) {
  const out = await git(root, on, [...READ, "status", "--porcelain=v2", "--branch", "-z", "--no-renames", "--untracked-files=all"]);
  const repo = { branch: null, oid: null, upstream: null, ahead: 0, behind: 0, merge: [], staged: [], changes: [] };
  for (const entry of out.split("\0")) {
    if (!entry) continue;
    if (entry.startsWith("# ")) {
      const [, key, ...rest] = entry.split(" ");
      const value = rest.join(" ");
      if (key === "branch.head") repo.branch = value === "(detached)" ? null : value;
      else if (key === "branch.oid") repo.oid = value === "(initial)" ? null : value;
      else if (key === "branch.upstream") repo.upstream = value;
      else if (key === "branch.ab") { const [a, b] = rest; repo.ahead = Math.abs(+a); repo.behind = Math.abs(+b); }
      continue;
    }
    const kind = entry[0];
    if (kind === "?") { repo.changes.push({ path: entry.slice(2), letter: "U", untracked: true }); continue; }
    const fields = entry.split(" ");
    const xy = fields[1];
    if (kind === "u") { repo.merge.push({ path: fields.slice(10).join(" "), letter: "!" }); continue; }
    if (kind !== "1") continue;
    const path = fields.slice(8).join(" ");
    const [x, y] = xy;
    if (x !== ".") repo.staged.push({ path, letter: letterOf(x) });
    if (y !== ".") repo.changes.push({ path, letter: letterOf(y) });
  }
  // A cheap content signature so open diffs reload when a file changes again.
  let numstat = "";
  try {
    const [a, b] = await Promise.all([
      exec("git", [...READ, "diff", "--numstat", "-z", "--no-renames"], { cwd: root, on }),
      exec("git", [...READ, "diff", "--cached", "--numstat", "-z", "--no-renames"], { cwd: root, on }),
    ]);
    numstat = a.stdout + "|" + b.stdout;
  } catch {}
  repo.sig = hash(out + "|" + numstat);
  return repo;
}

const letterOf = (c) => (c === "A" ? "A" : c === "D" ? "D" : c === "T" ? "T" : c === "R" ? "R" : c === "C" ? "C" : "M");

function hash(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36) + ":" + text.length;
}

// Gruvbox decoration colors, as VS Code's gruvbox theme tints changed files.
export function letterColor(letter, t) {
  switch (letter) {
    case "A": case "U": return t.ansi10;
    case "D": return t.ansi9;
    case "!": return t.ansi13;
    case "R": case "C": return t.ansi14;
    default: return t.ansi11;
  }
}

export const tick = () => setShared("gb.tick", Date.now());

// Runs one git operation for the whole layout: one at a time, shown in the status bar.
export async function op(label, root, on, steps, { quiet = false } = {}) {
  const busy = shared("gb.busy");
  if (busy && Date.now() - (busy.at ?? 0) < 600000) return false;
  setShared("gb.busy", { label, root, at: Date.now() });
  try {
    for (const args of steps) await git(root, on, args, 600000);
    if (!quiet) notify({ title: label.replace(/…$/, "") + " done", level: "success", timeout: 2500 });
    return true;
  } catch (e) {
    notify({ title: `Git: ${label.replace(/…$/, "")} failed`, body: String(e.message ?? e).slice(0, 600), level: "error", timeout: 9000 });
    return false;
  } finally {
    setShared("gb.busy", null);
    tick();
  }
}

export const stage = (root, on, paths) => op("Staging…", root, on, [["add", "-A", "--", ...paths]], { quiet: true });
export function unstage(root, on, paths, hasHead) {
  return op("Unstaging…", root, on, [hasHead ? ["restore", "--staged", "--", ...paths] : ["rm", "--cached", "-r", "-q", "--", ...paths]], { quiet: true });
}
export function discard(root, on, files) {
  const tracked = files.filter((f) => !f.untracked).map((f) => f.path);
  const fresh = files.filter((f) => f.untracked).map((f) => f.path);
  const steps = [];
  if (tracked.length) steps.push(["restore", "--worktree", "--", ...tracked]);
  if (fresh.length) steps.push(["clean", "-f", "-q", "--", ...fresh]);
  return op("Discarding…", root, on, steps, { quiet: true });
}
export function commit(root, on, message, all) {
  return op("Committing…", root, on, [...(all ? [["add", "-A"]] : []), ["commit", "-m", message]]);
}
export const pull = (root, on) => op("Pulling…", root, on, [["pull"]]);
export const fetch_ = (root, on) => op("Fetching…", root, on, [["fetch", "--prune"]]);
export const push = (root, on, repo) => op(repo?.upstream ? "Pushing…" : "Publishing branch…", root, on, [repo?.upstream ? ["push"] : ["push", "-u", "origin", "HEAD"]]);
export function sync(root, on, repo) {
  if (!repo?.upstream) return push(root, on, repo);
  if (!repo.ahead && !repo.behind) return fetch_(root, on);
  return op("Syncing…", root, on, [...(repo.behind ? [["pull"]] : []), ...(repo.ahead ? [["push"]] : [])]);
}
