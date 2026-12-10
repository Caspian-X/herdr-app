// Read-only safe Git plumbing + per-request snapshot diffing for Gruvbox Cockpit.
import { exec, readTextFile, notify, setShared, shared, home } from "herdr";

export const READ = [
  "--no-optional-locks",
  "-c", "core.fsmonitor=false",
  "-c", "diff.autoRefreshIndex=false",
  "-c", "core.quotepath=false",
];

const MAX_SNAP_FILES = 100;
const MAX_SNAP_BYTES = 200_000;
const MAX_DIFF_LINES = 50_000;

export function fnv(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36) + ":" + text.length;
}

export async function git(root, on, args, timeout = 30000) {
  const r = await exec("git", args, { cwd: root, on, timeout });
  if (r.code !== 0) throw new Error((r.stderr || r.stdout || `git ${args[0]} failed`).trim());
  return r.stdout;
}

export async function toplevel(cwd, on) {
  if (!cwd) return null;
  const r = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on, timeout: 8000 }).catch(() => null);
  return r && r.code === 0 ? r.stdout.trim() : null;
}

// Discover immediate child git repos inside a multi-repo workspace folder (e.g. ~/code/services-team).
export async function findChildRepos(cwd, on) {
  if (!cwd || cwd === "/" || (!on && cwd === home())) return [];
  const r = await exec(
    "sh",
    ["-c", 'for d in */.git; do [ -e "$d" ] && printf "%s\\n" "${d%/.git}"; done'],
    { cwd, on, timeout: 6000 }
  ).catch(() => null);
  if (!r || r.code !== 0 || !r.stdout.trim()) return [];
  const base = cwd.replace(/\/+$/, "");
  return r.stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .sort()
    .slice(0, 30)
    .map((name) => ({ name, root: `${base}/${name}` }));
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function workspaceSummary(wsRoot, on, childRepos) {
  const summaries = await mapLimit(childRepos, 6, async (c) => {
    try {
      const s = await repoSummary(c.root, on);
      return { child: c, summary: s };
    } catch {
      return { child: c, summary: null };
    }
  });

  const repo = {
    root: wsRoot,
    on,
    isWorkspace: true,
    childCount: childRepos.length,
    childRepos,
    childMeta: [],
    dirtyRepos: [],
    branch: `${childRepos.length} repos`,
    oid: "",
    childOids: {},
    upstream: null,
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: [],
    merge: [],
    files: [],
    totalAdd: 0,
    totalDel: 0,
    sig: "",
  };

  const sigParts = [];
  const oidParts = [];

  for (const { child, summary } of summaries) {
    if (!summary) {
      repo.childMeta.push({ name: child.name, root: child.root, branch: null, count: 0, add: 0, del: 0 });
      continue;
    }
    repo.childOids[child.root] = summary.oid ?? "";
    oidParts.push(`${child.name}:${summary.oid ?? ""}`);
    sigParts.push(`${child.name}:${summary.sig}`);
    repo.ahead += summary.ahead;
    repo.behind += summary.behind;
    const meta = {
      name: child.name,
      root: child.root,
      branch: summary.branch,
      count: summary.files.length,
      add: summary.totalAdd,
      del: summary.totalDel,
    };
    repo.childMeta.push(meta);
    if (summary.files.length > 0) {
      repo.dirtyRepos.push(meta);
    }
    const wrap = (f) => ({
      ...f,
      path: `${child.name}/${f.path}`,
      relPath: f.path,
      repoRoot: child.root,
      repoName: child.name,
      repoOid: summary.oid,
    });
    for (const f of summary.staged) repo.staged.push(wrap(f));
    for (const f of summary.unstaged) repo.unstaged.push(wrap(f));
    for (const f of summary.merge) repo.merge.push(wrap(f));
    for (const f of summary.files) repo.files.push(wrap(f));
    repo.totalAdd += summary.totalAdd;
    repo.totalDel += summary.totalDel;
  }

  repo.oid = fnv(oidParts.join("|"));
  repo.sig = fnv(sigParts.join("|"));
  return repo;
}

const letterOf = (c) => (c === "A" ? "A" : c === "D" ? "D" : c === "T" ? "T" : c === "R" ? "R" : c === "C" ? "C" : "M");

function parseNumstat(stdout) {
  const map = new Map();
  if (!stdout) return map;
  // Format with -z: "<add>\t<del>\t<path>\0"
  const parts = stdout.split("\0");
  for (const entry of parts) {
    if (!entry) continue;
    const t1 = entry.indexOf("\t");
    if (t1 < 0) continue;
    const t2 = entry.indexOf("\t", t1 + 1);
    if (t2 < 0) continue;
    const aStr = entry.slice(0, t1);
    const dStr = entry.slice(t1 + 1, t2);
    const path = entry.slice(t2 + 1);
    if (!path) continue;
    const binary = aStr === "-" || dStr === "-";
    const add = binary ? 0 : parseInt(aStr, 10) || 0;
    const del = binary ? 0 : parseInt(dStr, 10) || 0;
    const prev = map.get(path);
    map.set(path, {
      add: (prev?.add ?? 0) + add,
      del: (prev?.del ?? 0) + del,
      binary: (prev?.binary ?? false) || binary,
    });
  }
  return map;
}

// Fast repo status + per-file +ins/-del counts (staged, unstaged, untracked).
export async function repoSummary(root, on) {
  const [stOut, diffWork, diffStaged] = await Promise.all([
    git(root, on, [...READ, "status", "--porcelain=v2", "--branch", "-z", "--no-renames", "--untracked-files=all"], 15000),
    exec("git", [...READ, "diff", "--numstat", "-z", "--no-renames"], { cwd: root, on, timeout: 15000 }).catch(() => ({ stdout: "" })),
    exec("git", [...READ, "diff", "--cached", "--numstat", "-z", "--no-renames"], { cwd: root, on, timeout: 15000 }).catch(() => ({ stdout: "" })),
  ]);

  const workStat = parseNumstat(diffWork.stdout);
  const stagedStat = parseNumstat(diffStaged.stdout);

  const repo = {
    root,
    on,
    branch: null,
    oid: null,
    upstream: null,
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: [],
    merge: [],
    files: [], // unified per-path list for quick totals
    totalAdd: 0,
    totalDel: 0,
    sig: "",
  };

  const unified = new Map();

  for (const entry of stOut.split("\0")) {
    if (!entry) continue;
    if (entry.startsWith("# ")) {
      const [, key, ...rest] = entry.split(" ");
      const value = rest.join(" ");
      if (key === "branch.head") repo.branch = value === "(detached)" ? null : value;
      else if (key === "branch.oid") repo.oid = value === "(initial)" ? null : value;
      else if (key === "branch.upstream") repo.upstream = value;
      else if (key === "branch.ab") {
        const [a, b] = rest;
        repo.ahead = Math.abs(+a || 0);
        repo.behind = Math.abs(+b || 0);
      }
      continue;
    }
    const kind = entry[0];
    if (kind === "?") {
      const path = entry.slice(2);
      const item = { path, letter: "U", untracked: true, group: "unstaged", add: 0, del: 0, binary: false };
      repo.unstaged.push(item);
      unified.set(path, { ...item });
      continue;
    }
    const fields = entry.split(" ");
    const xy = fields[1];
    if (kind === "u") {
      const path = fields.slice(10).join(" ");
      const item = { path, letter: "!", untracked: false, group: "merge", add: 0, del: 0, binary: false };
      repo.merge.push(item);
      unified.set(path, { ...item });
      continue;
    }
    if (kind !== "1") continue;
    const path = fields.slice(8).join(" ");
    const [x, y] = xy;
    if (x !== ".") {
      const st = stagedStat.get(path) ?? { add: 0, del: 0, binary: false };
      const item = { path, letter: letterOf(x), untracked: false, group: "staged", ...st };
      repo.staged.push(item);
      const prev = unified.get(path);
      unified.set(path, {
        path,
        letter: item.letter,
        untracked: false,
        staged: true,
        unstaged: prev?.unstaged ?? false,
        add: (prev?.add ?? 0) + st.add,
        del: (prev?.del ?? 0) + st.del,
        binary: (prev?.binary ?? false) || st.binary,
      });
    }
    if (y !== ".") {
      const st = workStat.get(path) ?? { add: 0, del: 0, binary: false };
      const item = { path, letter: letterOf(y), untracked: false, group: "unstaged", ...st };
      repo.unstaged.push(item);
      const prev = unified.get(path);
      unified.set(path, {
        path,
        letter: item.letter,
        untracked: false,
        staged: prev?.staged ?? false,
        unstaged: true,
        add: (prev?.add ?? 0) + st.add,
        del: (prev?.del ?? 0) + st.del,
        binary: (prev?.binary ?? false) || st.binary,
      });
    }
  }

  // Count lines for a small number of untracked files so +ins reflects new files too.
  const untrackedList = repo.unstaged.filter((f) => f.untracked).slice(0, 20);
  if (untrackedList.length) {
    await Promise.all(
      untrackedList.map(async (f) => {
        const text = await readTextFile(`${root}/${f.path}`, { on }).catch(() => null);
        if (text === null) return;
        if (text.includes("\0")) {
          f.binary = true;
        } else {
          const lines = text ? text.replace(/\n$/, "").split("\n").length : 0;
          f.add = lines;
        }
        const u = unified.get(f.path);
        if (u) {
          u.add = f.add;
          u.binary = f.binary;
        }
      })
    );
  }

  repo.files = Array.from(unified.values());
  for (const f of repo.files) {
    repo.totalAdd += f.add;
    repo.totalDel += f.del;
  }
  repo.sig = fnv(stOut + "|" + diffWork.stdout + "|" + diffStaged.stdout + "|" + repo.totalAdd + "|" + (repo.oid ?? ""));
  return repo;
}

// Captures a lightweight read-only baseline snapshot of the repo (or multi-repo workspace) before a request runs.
export async function captureBaseline(root, on, summary = null) {
  const repo = summary ?? (await repoSummary(root, on));
  const files = new Map();
  // Capture exact content + hash of currently dirty files (up to MAX_SNAP_FILES)
  // so even edits to already-dirty files can be isolated per request!
  const dirty = repo.files.slice(0, MAX_SNAP_FILES);
  await Promise.all(
    dirty.map(async (f) => {
      const fRoot = f.repoRoot || root;
      const fRel = f.relPath || f.path;
      if (f.letter === "D") {
        files.set(f.path, { existed: false, letter: "D", hash: "deleted", content: null, add: f.add, del: f.del, repoRoot: f.repoRoot, relPath: f.relPath, repoName: f.repoName });
        return;
      }
      const text = await readTextFile(`${fRoot}/${fRel}`, { on }).catch(() => null);
      if (text === null) {
        files.set(f.path, { existed: false, letter: f.letter, hash: "missing", content: null, add: f.add, del: f.del, repoRoot: f.repoRoot, relPath: f.relPath, repoName: f.repoName });
        return;
      }
      const binary = text.includes("\0");
      files.set(f.path, {
        existed: true,
        letter: f.letter,
        untracked: f.untracked,
        binary,
        hash: fnv(text),
        content: !binary && text.length <= MAX_SNAP_BYTES ? text : null,
        add: f.add,
        del: f.del,
        repoRoot: f.repoRoot,
        relPath: f.relPath,
        repoName: f.repoName,
      });
    })
  );
  return {
    root,
    on,
    isWorkspace: !!repo.isWorkspace,
    oid: repo.oid,
    childOids: repo.childOids ? { ...repo.childOids } : null,
    childRepos: repo.childRepos ?? null,
    branch: repo.branch,
    sig: repo.sig,
    at: Date.now(),
    files,
  };
}

// Check if any already-dirty file in `summary` changed on disk since `baseline`
// (catches manual edits that keep the same git +/- line counts so repo.sig stays equal).
export async function baselineHasFileDrift(baseline, summary) {
  if (!baseline?.files || !summary?.files?.length) return false;
  const { root, on } = baseline;
  const dirty = summary.files.slice(0, MAX_SNAP_FILES);
  if (dirty.length !== baseline.files.size) return true;
  const checks = await Promise.all(
    dirty.map(async (f) => {
      const base = baseline.files.get(f.path);
      if (!base) return true;
      if (f.letter === "D") return base.hash !== "deleted";
      const fRoot = f.repoRoot || root;
      const fRel = f.relPath || f.path;
      const text = await readTextFile(`${fRoot}/${fRel}`, { on }).catch(() => null);
      if (text === null) return base.hash !== "missing";
      return fnv(text) !== base.hash;
    })
  );
  return checks.some(Boolean);
}

// Pure-JS LCS line diff for comparing pre-request dirty file vs post-request file!
// Returns unified-diff-like line items: { t: "ctx" | "del" | "add", a?, b?, text }.
export function computeLineDiff(beforeText, afterText) {
  const A = beforeText === "" ? [] : beforeText.replace(/\n$/, "").split("\n");
  const B = afterText === "" ? [] : afterText.replace(/\n$/, "").split("\n");
  // Trim common prefix & suffix first for speed on large files.
  let p = 0;
  const minLen = Math.min(A.length, B.length);
  while (p < minLen && A[p] === B[p]) p++;
  let s = 0;
  while (s < minLen - p && A[A.length - 1 - s] === B[B.length - 1 - s]) s++;

  const midA = A.slice(p, A.length - s);
  const midB = B.slice(p, B.length - s);

  const out = [];
  for (let i = 0; i < p; i++) out.push({ t: "ctx", a: i + 1, b: i + 1, text: A[i] });

  if (midA.length * midB.length > 900_000) {
    // Fallback for gigantic edits: emit deleted block then added block.
    midA.forEach((line, idx) => out.push({ t: "del", a: p + idx + 1, text: line }));
    midB.forEach((line, idx) => out.push({ t: "add", b: p + idx + 1, text: line }));
  } else {
    const m = midA.length, n = midB.length;
    const dp = new Int32Array((m + 1) * (n + 1));
    const W = n + 1;
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (midA[i] === midB[j]) dp[i * W + j] = dp[(i + 1) * W + (j + 1)] + 1;
        else dp[i * W + j] = dp[(i + 1) * W + j] >= dp[i * W + (j + 1)] ? dp[(i + 1) * W + j] : dp[i * W + (j + 1)];
      }
    }
    let i = 0, j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        out.push({ t: "ctx", a: p + i + 1, b: p + j + 1, text: midA[i] });
        i++; j++;
      } else if (dp[(i + 1) * W + j] >= dp[i * W + (j + 1)]) {
        out.push({ t: "del", a: p + i + 1, text: midA[i] });
        i++;
      } else {
        out.push({ t: "add", b: p + j + 1, text: midB[j] });
        j++;
      }
    }
    while (i < m) { out.push({ t: "del", a: p + i + 1, text: midA[i] }); i++; }
    while (j < n) { out.push({ t: "add", b: p + j + 1, text: midB[j] }); j++; }
  }

  for (let k = 0; k < s; k++) {
    const idxA = A.length - s + k;
    const idxB = B.length - s + k;
    out.push({ t: "ctx", a: idxA + 1, b: idxB + 1, text: A[idxA] });
  }
  return out;
}

// Compute files changed since `baseline` (including commits if HEAD moved, single-repo or multi-repo!).
export async function computeRequestDelta(baseline, currentSummary) {
  const { root, on } = baseline;
  const changed = new Map();

  // Helper to scan committed range for one repo root.
  const scanCommitRange = async (rRoot, prefix, fromOid, toOid) => {
    if (!fromOid || !toOid || fromOid === toOid) return;
    const [nsRes, stRes] = await Promise.all([
      exec("git", [...READ, "diff", "--numstat", "-z", "--no-renames", fromOid, toOid], { cwd: rRoot, on, timeout: 15000 }).catch(() => ({ stdout: "" })),
      exec("git", [...READ, "diff", "--name-status", "-z", "--no-renames", fromOid, toOid], { cwd: rRoot, on, timeout: 15000 }).catch(() => ({ stdout: "" })),
    ]);
    const ns = parseNumstat(nsRes.stdout);
    const parts = (stRes.stdout || "").split("\0");
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const status = parts[i];
      const rel = parts[i + 1];
      if (!status || !rel) continue;
      const fullPath = prefix ? `${prefix}/${rel}` : rel;
      const st = ns.get(rel) ?? { add: 0, del: 0, binary: false };
      changed.set(fullPath, {
        path: fullPath,
        relPath: prefix ? rel : undefined,
        repoRoot: prefix ? rRoot : undefined,
        repoName: prefix || undefined,
        letter: letterOf(status[0]),
        add: st.add,
        del: st.del,
        binary: st.binary,
        source: "commit-range",
        fromOid,
        toOid,
      });
    }
  };

  // 1. If HEAD moved during this request (agent committed!), capture committed changes!
  if (baseline.isWorkspace && baseline.childOids && currentSummary.childOids) {
    for (const c of currentSummary.childRepos ?? []) {
      await scanCommitRange(c.root, c.name, baseline.childOids[c.root], currentSummary.childOids[c.root]);
    }
  } else if (baseline.oid && currentSummary.oid && baseline.oid !== currentSummary.oid) {
    await scanCommitRange(root, null, baseline.oid, currentSummary.oid);
  }

  // 2. Check current dirty files against baseline!
  const checks = currentSummary.files.slice(0, MAX_SNAP_FILES).map(async (f) => {
    const fRoot = f.repoRoot || root;
    const fRel = f.relPath || f.path;
    const baseOid = baseline.isWorkspace ? baseline.childOids?.[fRoot] : baseline.oid;
    const curOid = baseline.isWorkspace ? currentSummary.childOids?.[fRoot] : currentSummary.oid;
    const base = baseline.files.get(f.path);
    if (!base) {
      const prev = changed.get(f.path);
      changed.set(f.path, {
        path: f.path,
        relPath: f.relPath,
        repoRoot: f.repoRoot,
        repoName: f.repoName,
        letter: f.letter,
        untracked: f.untracked,
        add: prev ? prev.add + f.add : f.add,
        del: prev ? prev.del + f.del : f.del,
        binary: f.binary || prev?.binary || false,
        source: baseOid && curOid && baseOid !== curOid ? "since-oid" : f.untracked ? "untracked" : "head",
        fromOid: baseOid,
      });
      return;
    }

    // File was ALREADY dirty at baseline. Check if its content changed since baseline!
    if (f.letter === "D") {
      if (base.hash !== "deleted") {
        changed.set(f.path, {
          path: f.path,
          relPath: f.relPath,
          repoRoot: f.repoRoot,
          repoName: f.repoName,
          letter: "D",
          add: 0,
          del: base.content ? base.content.split("\n").length : f.del,
          binary: base.binary,
          source: "snapshot",
          beforeText: base.content,
          afterText: "",
        });
      }
      return;
    }

    const nowText = await readTextFile(`${fRoot}/${fRel}`, { on }).catch(() => null);
    if (nowText === null) return;
    const nowHash = fnv(nowText);
    if (nowHash === base.hash) return;

    const binary = nowText.includes("\0") || base.binary;
    if (!binary && base.content !== null && nowText.length <= MAX_SNAP_BYTES) {
      const diffLines = computeLineDiff(base.content, nowText);
      let add = 0, del = 0;
      for (const l of diffLines) {
        if (l.t === "add") add++;
        else if (l.t === "del") del++;
      }
      if (add === 0 && del === 0) return;
      changed.set(f.path, {
        path: f.path,
        relPath: f.relPath,
        repoRoot: f.repoRoot,
        repoName: f.repoName,
        letter: f.letter,
        untracked: f.untracked,
        add,
        del,
        binary: false,
        source: "snapshot",
        lines: diffLines.slice(0, MAX_DIFF_LINES),
      });
    } else {
      changed.set(f.path, {
        path: f.path,
        relPath: f.relPath,
        repoRoot: f.repoRoot,
        repoName: f.repoName,
        letter: f.letter,
        untracked: f.untracked,
        add: Math.max(0, f.add - (base.add ?? 0)) || f.add,
        del: Math.max(0, f.del - (base.del ?? 0)) || f.del,
        binary,
        source: f.untracked ? "untracked" : "head",
      });
    }
  });

  await Promise.all(checks);

  // 3. Also detect files that WERE dirty at baseline and were reverted/cleaned during the request.
  const currentPaths = new Set(currentSummary.files.map((f) => f.path));
  for (const [path, base] of baseline.files.entries()) {
    if (!currentPaths.has(path) && !changed.has(path) && base.existed && !base.binary && base.content !== null) {
      const fRoot = base.repoRoot || root;
      const fRel = base.relPath || path;
      const nowText = await readTextFile(`${fRoot}/${fRel}`, { on }).catch(() => null);
      if (nowText !== null && fnv(nowText) !== base.hash) {
        const diffLines = computeLineDiff(base.content, nowText);
        let add = 0, del = 0;
        for (const l of diffLines) {
          if (l.t === "add") add++;
          else if (l.t === "del") del++;
        }
        if (add > 0 || del > 0) {
          changed.set(path, {
            path,
            relPath: base.relPath,
            repoRoot: base.repoRoot,
            repoName: base.repoName,
            letter: "M",
            add,
            del,
            binary: false,
            source: "snapshot",
            lines: diffLines.slice(0, MAX_DIFF_LINES),
          });
        }
      }
    }
  }

  const files = Array.from(changed.values()).sort((a, b) => (b.add + b.del) - (a.add + a.del) || a.path.localeCompare(b.path));
  let totalAdd = 0, totalDel = 0;
  for (const f of files) {
    totalAdd += f.add;
    totalDel += f.del;
  }
  return { files, totalAdd, totalDel, headAfter: currentSummary.oid };
}

// Parse unified diff stdout into structured line objects.
const untab = (s) => s.replace(/[^\t]*\t/g, (m) => m.slice(0, -1).padEnd(m.length - 1 - ((m.length - 1) % 4) + 4));

export function parseUnified(text) {
  const out = [];
  let a = 0, b = 0, started = false;
  for (const line of text.split("\n")) {
    const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(line);
    if (m) {
      a = +m[1];
      b = +m[2];
      started = true;
      out.push({ t: "hunk", text: line });
      continue;
    }
    if (!started) {
      if (line.startsWith("Binary files")) return { binary: true, lines: [] };
      continue;
    }
    const c = line[0];
    const s = untab(line.slice(1));
    if (c === " ") out.push({ t: "ctx", a: a++, b: b++, text: s });
    else if (c === "-") out.push({ t: "del", a: a++, text: s });
    else if (c === "+") out.push({ t: "add", b: b++, text: s });
  }
  return { binary: false, lines: out.slice(0, MAX_DIFF_LINES) };
}

export async function fetchFileDiff(root, on, file, mode = "head") {
  const fRoot = file.repoRoot || root;
  const fRel = file.relPath || file.path;
  // Lazy-parse OpenCode session patches (only parsed when this file is viewed!)
  if (file.source === "opencode") {
    if (file.patches && file.patches.length > 0) {
      const lines = [];
      let binary = false;
      for (const patch of file.patches) {
        const parsed = parseUnified(patch);
        if (parsed.binary) binary = true;
        else lines.push(...parsed.lines);
        if (lines.length >= MAX_DIFF_LINES) break;
      }
      if (binary || lines.length > 0) return { binary, lines: lines.slice(0, MAX_DIFF_LINES) };
    }
    const targetPath = file.absPath || `${fRoot}/${fRel}`;
    const text = await readTextFile(targetPath, { on }).catch(() => null);
    if (text === null || text.includes("\0")) return { binary: text !== null, lines: [] };
    const ls = text.replace(/\n$/, "").split("\n").slice(0, MAX_DIFF_LINES);
    return { binary: false, lines: [{ t: "hunk", text: "" }, ...ls.map((s, i) => ({ t: "add", b: i + 1, text: untab(s) }))] };
  }
  // Pre-computed snapshot diff (exact per-request line diff!)
  if (file.source === "snapshot" && file.lines) {
    return { binary: false, lines: file.lines };
  }
  if (file.untracked || file.source === "untracked") {
    const text = await readTextFile(`${fRoot}/${fRel}`, { on }).catch(() => null);
    if (text === null || text.includes("\0")) return { binary: true, lines: [] };
    const ls = text.replace(/\n$/, "").split("\n").slice(0, MAX_DIFF_LINES);
    return { binary: false, lines: [{ t: "hunk", text: "" }, ...ls.map((s, i) => ({ t: "add", b: i + 1, text: untab(s) }))] };
  }
  let diffArgs;
  if (file.source === "commit-range" && file.fromOid && file.toOid) {
    diffArgs = [...READ, "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "-U100000", file.fromOid, file.toOid, "--", fRel];
  } else if (file.source === "since-oid" && file.fromOid) {
    diffArgs = [...READ, "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "-U100000", file.fromOid, "--", fRel];
  } else if (mode === "staged") {
    diffArgs = [...READ, "diff", "--cached", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "-U100000", "--", fRel];
  } else if (mode === "unstaged") {
    diffArgs = [...READ, "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "-U100000", "--", fRel];
  } else {
    diffArgs = [...READ, "diff", "HEAD", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "-U100000", "--", fRel];
  }
  let r = await exec("git", diffArgs, { cwd: fRoot, on, timeout: 30000 });
  if (r.code !== 0 && mode === "head") {
    r = await exec("git", [...READ, "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "-U3", "--", fRel], { cwd: fRoot, on, timeout: 30000 });
  }
  if (r.stdout.length > 6_000_000) {
    const compactArgs = diffArgs.map((a) => (a === "-U100000" ? "-U3" : a));
    r = await exec("git", compactArgs, { cwd: fRoot, on, timeout: 30000 });
  }
  return parseUnified(r.stdout);
}

// Recent git commits (for Commits tab in Inspector; supports multi-repo workspaces too!).
export async function recentCommits(root, on, count = 14, childRepos = null) {
  if (childRepos && childRepos.length > 0) {
    const perRepo = Math.max(2, Math.min(4, Math.ceil(count / Math.min(childRepos.length, 6))));
    const all = await mapLimit(childRepos, 6, async (c) => {
      const out = await git(
        c.root,
        on,
        [...READ, "log", `-n${perRepo}`, "--format=%ct%x1f%H%x1f%h%x1f%s%x1f%ar%x1f%an%x1e"],
        10000
      ).catch(() => "");
      const list = [];
      for (const rec of out.split("\x1e")) {
        const s = rec.trim();
        if (!s) continue;
        const [ts, hash, short, subject, rel, author] = s.split("\x1f");
        if (!hash) continue;
        list.push({ ts: +ts || 0, hash, short, subject: subject || "(no message)", rel: rel || "", author: author || "", repoName: c.name, repoRoot: c.root });
      }
      return list;
    });
    return all.flat().sort((a, b) => b.ts - a.ts).slice(0, count);
  }
  const out = await git(
    root,
    on,
    [...READ, "log", `-n${count}`, "--format=%H%x1f%h%x1f%s%x1f%ar%x1f%an%x1e"],
    15000
  ).catch(() => "");
  const commits = [];
  for (const rec of out.split("\x1e")) {
    const s = rec.trim();
    if (!s) continue;
    const [hash, short, subject, rel, author] = s.split("\x1f");
    if (!hash) continue;
    commits.push({ hash, short, subject: subject || "(no message)", rel: rel || "", author: author || "", repoRoot: root });
  }
  return commits;
}

export async function commitFiles(root, on, hash) {
  const [nsRes, stRes] = await Promise.all([
    exec("git", [...READ, "show", "--numstat", "--format=", "-z", "--no-renames", hash], { cwd: root, on, timeout: 15000 }).catch(() => ({ stdout: "" })),
    exec("git", [...READ, "show", "--name-status", "--format=", "-z", "--no-renames", hash], { cwd: root, on, timeout: 15000 }).catch(() => ({ stdout: "" })),
  ]);
  const ns = parseNumstat(nsRes.stdout);
  const parts = (stRes.stdout || "").split("\0");
  const files = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i];
    const path = parts[i + 1];
    if (!status || !path) continue;
    const st = ns.get(path) ?? { add: 0, del: 0, binary: false };
    files.push({ path, letter: letterOf(status[0]), ...st, commitHash: hash });
  }
  return files;
}

export async function commitFileDiff(root, on, hash, path) {
  const r = await exec(
    "git",
    [...READ, "show", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--format=", "-U100000", hash, "--", path],
    { cwd: root, on, timeout: 30000 }
  );
  if (r.code !== 0) return { binary: false, lines: [] };
  return parseUnified(r.stdout);
}

// Git write actions (stage / unstage / discard).
async function runOp(label, root, on, steps, { quiet = false } = {}) {
  const busy = shared("cockpit.busy");
  if (busy && Date.now() - (busy.at ?? 0) < 120_000) return false;
  setShared("cockpit.busy", { label, at: Date.now() });
  try {
    for (const args of steps) await git(root, on, args, 120_000);
    if (!quiet) notify({ title: `${label} done`, level: "success", timeout: 2200 });
    return true;
  } catch (e) {
    notify({ title: `Git: ${label} failed`, body: String(e.message ?? e).slice(0, 400), level: "error", timeout: 8000 });
    return false;
  } finally {
    setShared("cockpit.busy", null);
    setShared("cockpit.gitTick", Date.now());
  }
}

export const stageFile = (root, on, file) =>
  runOp("Stage", file.repoRoot || root, on, [["add", "-A", "--", file.relPath || file.path]], { quiet: true });
export const unstageFile = (root, on, file, hasHead) =>
  runOp(
    "Unstage",
    file.repoRoot || root,
    on,
    [hasHead ? ["restore", "--staged", "--", file.relPath || file.path] : ["rm", "--cached", "-q", "--", file.relPath || file.path]],
    { quiet: true }
  );
export const discardFile = (root, on, file) =>
  runOp(
    "Discard",
    file.repoRoot || root,
    on,
    [file.untracked ? ["clean", "-f", "-q", "--", file.relPath || file.path] : ["restore", "--worktree", "--", file.relPath || file.path]],
    { quiet: true }
  );
