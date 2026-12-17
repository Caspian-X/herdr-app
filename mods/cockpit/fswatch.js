// Non-git & outside-repo file change tracking for Gruvbox Cockpit:
// 1. OpenCode SQLite session_part reader (exact patches for edits/writes anywhere on disk).
// 2. Agent terminalRows file-edit detector (fallback for Claude Code / Codex / remote agents).
// 3. Shallow folder snapshot for non-git project folders (not ~).
import { exec, readTextFile, terminalRows, home } from "herdr";
import { fnv, computeLineDiff } from "./git.js";

const MAX_FILES = 120;
const MAX_BYTES = 180_000;
const MAX_LINES = 40_000;

const IGNORE_RE = /(?:^|\/)(?:\.git|node_modules|target|build|dist|\.next|\.nuxt|\.cache|\.venv|venv|__pycache__|Library|\.Trash|\.DS_Store)(?:\/|$)/;
const BINARY_EXT_RE = /\.(?:png|jpe?g|gif|webp|ico|pdf|zip|tar|gz|dmg|woff2?|ttf|otf|mp3|mp4|mov|sqlite|db|sock|lock|log|bin|o|a|dylib|so|class|jar)$/i;

export function isIgnoredPath(p) {
  if (!p) return true;
  if (IGNORE_RE.test(p)) return true;
  if (BINARY_EXT_RE.test(p)) return true;
  return false;
}

export function isHomeOrRoot(cwd, on) {
  if (!cwd) return true;
  const clean = cwd.replace(/\/+$/, "") || "/";
  if (clean === "/") return true;
  if (!on && clean === home().replace(/\/+$/, "")) return true;
  return false;
}

export function normalizeAbsPath(raw, cwd) {
  if (!raw) return null;
  let p = String(raw).trim().replace(/^['"`]|['"`]$/g, "");
  if (!p || p.startsWith("http://") || p.startsWith("https://") || p.startsWith("-")) return null;
  const h = home().replace(/\/+$/, "");
  if (p === "~") p = h;
  else if (p.startsWith("~/")) p = h + p.slice(1);
  else if (!p.startsWith("/")) {
    const base = (cwd || h).replace(/\/+$/, "");
    p = `${base}/${p.replace(/^\.\//, "")}`;
  }
  const parts = [];
  for (const seg of p.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return "/" + parts.join("/");
}

export function isUnderRoot(abs, root) {
  if (!abs || !root) return false;
  const cleanRoot = root.replace(/\/+$/, "") || "/";
  if (cleanRoot === "/") return false;
  return abs === cleanRoot || abs.startsWith(cleanRoot + "/");
}

// Fast shallow file list for a non-git folder (not ~ or /).
export async function scanFolderFiles(root, on) {
  if (isHomeOrRoot(root, on)) return [];
  const r = await exec(
    "find",
    [
      ".",
      "-maxdepth", "3",
      "(",
      "-name", ".git", "-o",
      "-name", "node_modules", "-o",
      "-name", "target", "-o",
      "-name", "build", "-o",
      "-name", "dist", "-o",
      "-name", ".cache", "-o",
      "-name", ".venv", "-o",
      "-name", "Library",
      ")",
      "-prune", "-o",
      "-type", "f",
      "-size", "-180k",
      "-print",
    ],
    { cwd: root, on, timeout: 6000 }
  ).catch(() => null);
  if (!r || r.code !== 0 || !r.stdout.trim()) return [];
  return r.stdout
    .trim()
    .split("\n")
    .map((s) => s.replace(/^\.\//, ""))
    .filter((p) => p && !isIgnoredPath(p))
    .sort()
    .slice(0, MAX_FILES);
}

// Snapshot text contents of a non-git folder.
export async function captureFolderBaseline(root, on, extraPaths = []) {
  const files = new Map();
  const relList = await scanFolderFiles(root, on);
  const base = root.replace(/\/+$/, "");

  const targets = relList.map((rel) => ({ key: rel, abs: `${base}/${rel}` }));
  const seen = new Set(targets.map((t) => t.abs));
  for (const abs of extraPaths) {
    if (!abs || seen.has(abs) || isIgnoredPath(abs)) continue;
    seen.add(abs);
    targets.push({ key: displayPath(abs, root), abs });
  }

  await Promise.all(
    targets.slice(0, MAX_FILES).map(async (item) => {
      const text = await readTextFile(item.abs, { on }).catch(() => null);
      if (text === null || text.includes("\0") || text.length > MAX_BYTES) return;
      files.set(item.key, {
        abs: item.abs,
        hash: fnv(text),
        content: text,
      });
    })
  );

  return {
    root: base,
    on,
    isNonGit: true,
    at: Date.now(),
    files,
  };
}

export function displayPath(abs, root) {
  const cleanRoot = (root || "").replace(/\/+$/, "");
  if (cleanRoot && abs.startsWith(cleanRoot + "/")) return abs.slice(cleanRoot.length + 1);
  const h = home().replace(/\/+$/, "");
  if (h && abs.startsWith(h + "/")) return "~/" + abs.slice(h.length + 1);
  return abs;
}

// Extract edited/written file paths from an agent's live terminal output!
const EDIT_PATTERNS = [
  /[←→●✎#]\s+(?:Edit|Write|Patch|Create|Update|Wrote)\s+([^\s"'`<>()]+)/g,
  /\b(?:Edit|Write|Update|Create|MultiEdit)\(([^)\s"'`]+)\)/g,
  /\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+([^\s"'`]+)/g,
  /(?:Edited|Created file successfully:|Wrote file|Wrote|Saved)\s+([^\s"'`()]+)/g,
];

function resolvePath(raw, cwd) {
  if (!raw) return null;
  const cleaned = raw.replace(/[,:;.)]+$/, "").replace(/^['"`]|['"`]$/g, "");
  if (!cleaned || cleaned.startsWith("http://") || cleaned.startsWith("https://") || cleaned.startsWith("-")) return null;
  if (!cleaned.includes("/") && !cleaned.includes(".")) return null;
  const p = normalizeAbsPath(cleaned, cwd);
  if (!p || isIgnoredPath(p)) return null;
  return p;
}

export function extractEditedPathsFromTerminal(address, cwd) {
  if (!address) return [];
  const peek = terminalRows(address, 0, 1);
  if (!peek || !peek.total) return [];
  const count = Math.min(128, peek.total);
  const from = Math.max(0, peek.total - count);
  const data = terminalRows(address, from, count);
  if (!data?.rows?.length) return [];

  // Reconstruct logical lines (joining soft-wrapped rows).
  const lines = [];
  let cur = "";
  for (const row of data.rows) {
    const txt = row.cells.map((c) => c.text || " ").join("").trimEnd();
    cur += txt;
    if (!row.wrapped) {
      if (cur.trim()) lines.push(cur);
      cur = "";
    }
  }
  if (cur.trim()) lines.push(cur);

  const found = [];
  const seen = new Set();
  for (const line of lines) {
    for (const re of EDIT_PATTERNS) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(line)) !== null) {
        const abs = resolvePath(m[1], cwd);
        if (abs && !seen.has(abs)) {
          seen.add(abs);
          found.push(abs);
        }
      }
    }
  }
  return found.slice(-40);
}

// --- OpenCode SQLite Session Reader (local only, read-only) ---
const ocSessionListCache = { at: 0, sessions: [], unavailableUntil: 0 };
const ocPartsCache = new Map();   // sessionId -> { timeUpdated, edits }
const ocPromptsCache = new Map(); // sessionId -> { timeUpdated, prompts }

function sqlEscape(s) {
  return String(s ?? "").replace(/'/g, "''");
}

function opencodeDbPath() {
  return `${home().replace(/\/+$/, "")}/.local/share/opencode/opencode.db`;
}

export async function listOpenCodeSessions(force = false) {
  const now = Date.now();
  if (now < ocSessionListCache.unavailableUntil) return [];
  if (!force && now >= ocSessionListCache.at && now - ocSessionListCache.at < 2500) return ocSessionListCache.sessions;
  const r = await exec(
    "sqlite3",
    [
      "-readonly",
      "-json",
      opencodeDbPath(),
      "SELECT id, directory, title, time_updated FROM session_v2 WHERE time_archived IS NULL AND parent_id IS NULL ORDER BY time_updated DESC LIMIT 80;",
    ],
    { cwd: home(), timeout: 3000 }
  ).catch(() => null);
  if (!r || r.code !== 0) {
    if (r?.stderr?.includes("unable to open") || r?.stderr?.includes("no such table")) {
      ocSessionListCache.unavailableUntil = Date.now() + 60_000;
    }
    return ocSessionListCache.sessions;
  }
  ocSessionListCache.unavailableUntil = 0;
  try {
    ocSessionListCache.sessions = r.stdout.trim() ? JSON.parse(r.stdout) : [];
    ocSessionListCache.at = Date.now();
  } catch {
    // keep previous
  }
  return ocSessionListCache.sessions;
}

export function isGenericAgentTitle(title) {
  const cleanTitle = (title || "").trim().toLowerCase();
  return !cleanTitle || cleanTitle === "opencode" || cleanTitle === "agent" || cleanTitle === "new session";
}

export function matchOpenCodeSession(sessions, cwd, title, { excludeIds = null, allowGenericFallback = true, isWorking = false } = {}) {
  if (!sessions.length) return null;
  const cleanCwd = (cwd || "").replace(/\/+$/, "");
  const cleanTitle = (title || "").trim().toLowerCase();
  const isGeneric = isGenericAgentTitle(title);

  const inDir = cleanCwd ? sessions.filter((s) => (s.directory || "").replace(/\/+$/, "") === cleanCwd) : sessions;
  if (!isGeneric) {
    const exactInDir = inDir.find((s) => (s.title || "").trim().toLowerCase() === cleanTitle);
    if (exactInDir) return exactInDir;
    const exactAny = sessions.find((s) => (s.title || "").trim().toLowerCase() === cleanTitle);
    if (exactAny) return exactAny;
    const prefixInDir = inDir.find((s) => {
      const st = (s.title || "").trim().toLowerCase();
      return st && (st.startsWith(cleanTitle) || cleanTitle.startsWith(st));
    });
    if (prefixInDir) return prefixInDir;
    const prefixAny = sessions.find((s) => {
      const st = (s.title || "").trim().toLowerCase();
      return st && (st.startsWith(cleanTitle) || cleanTitle.startsWith(st));
    });
    if (prefixAny) return prefixAny;
  }
  if (!allowGenericFallback) return null;
  const candidates = excludeIds ? inDir.filter((s) => !excludeIds.has(s.id)) : inDir;
  if (!candidates.length) return null;
  if (isGeneric) {
    const now = Date.now();
    // Avoid attaching an old unrelated titled session to a brand-new empty OpenCode tab.
    const untitled = candidates.find((s) => isGenericAgentTitle(s.title));
    if (untitled) return untitled;
    const activeRecent = candidates.find((s) => isWorking && Number(s.time_updated) > 0 && now - Number(s.time_updated) < 20_000);
    if (activeRecent) return activeRecent;
    return null;
  }
  return candidates[0] ?? null;
}

function isUserInitiatedPromptText(raw) {
  const txt = String(raw ?? "").trim();
  if (!txt) return false;
  if (/^<(?:background-result|system-update|conversation-checkpoint)\b/i.test(txt)) return false;
  return true;
}

export async function queryOpenCodeUserPrompts(cwd, title, on, force = false, opts = {}) {
  if (on) return null;
  const sessions = await listOpenCodeSessions(force);
  const sess = matchOpenCodeSession(sessions, cwd, title, opts);
  if (!sess) return null;

  const cached = ocPromptsCache.get(sess.id);
  if (!force && cached && cached.timeUpdated === sess.time_updated) {
    return { sessionId: sess.id, title: sess.title || "", prompts: cached.prompts };
  }

  const sql = `SELECT m.id, m.seq, m.time_created AS at, json_extract(m.data, '$.text') AS text FROM session_message m WHERE m.session_id = '${sqlEscape(sess.id)}' AND m.type = 'user' AND COALESCE(trim(json_extract(m.data, '$.text')), '') != '' ORDER BY m.seq DESC LIMIT 200;`;
  const r = await exec("sqlite3", ["-readonly", "-json", opencodeDbPath(), sql], { cwd: home(), timeout: 3000 }).catch(() => null);
  if (!r || r.code !== 0) {
    return cached ? { sessionId: sess.id, title: sess.title || "", prompts: cached.prompts } : null;
  }

  let rows = [];
  try {
    rows = r.stdout.trim() ? JSON.parse(r.stdout) : [];
  } catch {
    return cached ? { sessionId: sess.id, title: sess.title || "", prompts: cached.prompts } : null;
  }

  const prompts = [];
  for (const row of rows) {
    const text = String(row.text ?? "").trim();
    if (!isUserInitiatedPromptText(text)) continue;
    prompts.push({
      id: row.id || `seq-${row.seq}`,
      seq: Number(row.seq) || 0,
      at: Number(row.at) || 0,
      text,
    });
  }

  ocPromptsCache.set(sess.id, { timeUpdated: sess.time_updated, prompts });
  return { sessionId: sess.id, title: sess.title || "", prompts };
}

export async function queryOpenCodeSessionEdits(cwd, title, on, force = false) {
  if (on) return [];
  const sessions = await listOpenCodeSessions(force);
  const sess = matchOpenCodeSession(sessions, cwd, title);
  if (!sess) return [];

  const cached = ocPartsCache.get(sess.id);
  if (!force && cached && cached.timeUpdated === sess.time_updated) {
    return cached.edits;
  }

  // Keep payload small: fetch file metadata/patches for edits, and only line counts for writes (file text read lazily).
  const sql = `SELECT p.time_created AS ts, p.time_updated AS tu, json_extract(p.data, '$.name') AS tool, COALESCE(json_extract(p.data, '$.state.input.path'), json_extract(p.data, '$.state.input.filePath')) AS path, json_extract(p.data, '$.state.metadata.files') AS files, CASE WHEN json_extract(p.data, '$.name') = 'write' THEN (length(COALESCE(json_extract(p.data, '$.state.input.content'), '')) - length(replace(COALESCE(json_extract(p.data, '$.state.input.content'), ''), char(10), '')) + 1) ELSE 0 END AS write_lines FROM session_part p WHERE p.session_id = '${sqlEscape(sess.id)}' AND p.type = 'tool' AND json_extract(p.data, '$.name') IN ('edit','write','apply_patch','patch','multiedit') AND json_extract(p.data, '$.state.status') = 'completed' ORDER BY p.time_updated ASC;`;

  const r = await exec("sqlite3", ["-readonly", "-json", opencodeDbPath(), sql], { cwd: home(), timeout: 4000 }).catch(() => null);
  if (!r || r.code !== 0) return cached?.edits ?? [];

  let rows = [];
  try {
    rows = r.stdout.trim() ? JSON.parse(r.stdout) : [];
  } catch {
    return cached?.edits ?? [];
  }

  const edits = [];
  const dir = sess.directory || cwd;
  for (const row of rows) {
    const tu = Number(row.tu || row.ts || 0);
    if (row.files) {
      let fileArr = [];
      try {
        fileArr = typeof row.files === "string" ? JSON.parse(row.files) : row.files;
      } catch {
        fileArr = [];
      }
      if (Array.isArray(fileArr) && fileArr.length > 0) {
        for (const f of fileArr) {
          const abs = normalizeAbsPath(f.file || row.path, dir);
          if (!abs || isIgnoredPath(abs)) continue;
          const add = Number(f.additions) || 0;
          const del = Number(f.deletions) || 0;
          const letter = f.status === "added" || f.status === "created" ? "A" : f.status === "deleted" ? "D" : "M";
          edits.push({ abs, tu, tool: row.tool, letter, add, del, binary: false, patch: typeof f.patch === "string" ? f.patch : null });
        }
        continue;
      }
    }
    const abs = normalizeAbsPath(row.path, dir);
    if (!abs || isIgnoredPath(abs)) continue;
    if (row.tool === "write") {
      edits.push({ abs, tu, tool: "write", letter: "A", add: Number(row.write_lines) || 0, del: 0, binary: false, patch: null });
    } else {
      edits.push({ abs, tu, tool: row.tool, letter: "M", add: 0, del: 0, binary: false, patch: null });
    }
  }

  ocPartsCache.set(sess.id, { timeUpdated: sess.time_updated, edits });
  return edits;
}

// Aggregate OpenCode edit records into unified file entries (patches parsed lazily when file diff is opened!).
export async function collectOpenCodeFiles(edits, root, on, { sinceTs = 0, untilTs = Infinity, outsideOnly = false } = {}) {
  const byAbs = new Map();
  for (const e of edits ?? []) {
    if (!e?.abs || isIgnoredPath(e.abs)) continue;
    if (sinceTs && e.tu < sinceTs) continue;
    if (untilTs < Infinity && e.tu > untilTs) continue;
    if (outsideOnly && isUnderRoot(e.abs, root)) continue;

    const prev = byAbs.get(e.abs);
    if (!prev) {
      byAbs.set(e.abs, {
        abs: e.abs,
        letter: e.letter || "M",
        add: e.add || 0,
        del: e.del || 0,
        binary: !!e.binary,
        patches: e.patch ? [e.patch] : [],
        updatedAt: e.tu,
      });
    } else {
      if (e.patch) prev.patches.push(e.patch);
      prev.add += e.add || 0;
      prev.del += e.del || 0;
      if (prev.letter !== "A") prev.letter = e.letter || prev.letter;
      prev.binary = prev.binary || !!e.binary;
      prev.updatedAt = Math.max(prev.updatedAt, e.tu);
    }
  }

  const out = [];
  for (const item of byAbs.values()) {
    out.push({
      path: displayPath(item.abs, root),
      absPath: item.abs,
      letter: item.letter,
      add: item.add,
      del: item.del,
      binary: item.binary,
      untracked: false,
      group: "external",
      source: "opencode",
      external: outsideOnly || !isUnderRoot(item.abs, root),
      patches: item.patches,
      updatedAt: item.updatedAt,
    });
  }
  out.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.path.localeCompare(b.path));
  return out;
}

// Compute outside-repo file changes (OpenCode DB + terminal-detected paths) for git repos & workspaces!
export async function computeExternalDelta(root, on, openCodeEdits = [], terminalAbsPaths = [], sessionExtMap = null, { sinceTs = 0, untilTs = Infinity } = {}) {
  const ocFiles = await collectOpenCodeFiles(openCodeEdits, root, on, { sinceTs, untilTs, outsideOnly: true });
  const byAbs = new Map();
  for (const f of ocFiles) {
    byAbs.set(f.absPath, f);
    if (sessionExtMap) sessionExtMap.set(f.absPath, f);
  }

  // Also include any outside-repo paths detected from terminal output (Claude Code / Codex / shell).
  const extraTerm = terminalAbsPaths.filter((abs) => abs && !isIgnoredPath(abs) && !isUnderRoot(abs, root) && !byAbs.has(abs));
  await Promise.all(
    extraTerm.map(async (abs) => {
      const nowText = await readTextFile(abs, { on }).catch(() => null);
      if (nowText === null || nowText.includes("\0") || nowText.length > MAX_BYTES) return;
      const nowHash = fnv(nowText);
      const prev = sessionExtMap?.get(abs);
      if (prev && prev.hash && prev.hash !== nowHash && prev.content != null) {
        const diffLines = computeLineDiff(prev.content, nowText);
        let add = 0, del = 0;
        for (const l of diffLines) {
          if (l.t === "add") add++;
          else if (l.t === "del") del++;
        }
        const entry = {
          path: displayPath(abs, root),
          absPath: abs,
          letter: "M",
          add,
          del,
          binary: false,
          group: "external",
          source: "snapshot",
          external: true,
          lines: diffLines.slice(0, MAX_LINES),
          hash: nowHash,
          content: nowText,
          updatedAt: Date.now(),
        };
        byAbs.set(abs, entry);
        sessionExtMap?.set(abs, entry);
      } else if (!prev) {
        const ls = nowText ? nowText.replace(/\n$/, "").split("\n").slice(0, MAX_LINES) : [];
        const lines = [{ t: "hunk", text: "" }, ...ls.map((s, i) => ({ t: "add", b: i + 1, text: s }))];
        const entry = {
          path: displayPath(abs, root),
          absPath: abs,
          letter: "M",
          add: ls.length,
          del: 0,
          binary: false,
          group: "external",
          source: "snapshot",
          external: true,
          lines,
          hash: nowHash,
          content: nowText,
          updatedAt: Date.now(),
        };
        byAbs.set(abs, entry);
        sessionExtMap?.set(abs, entry);
      } else if (sinceTs === 0) {
        byAbs.set(abs, prev);
      }
    })
  );

  const files = Array.from(byAbs.values()).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.path.localeCompare(b.path));
  let totalAdd = 0, totalDel = 0;
  for (const f of files) {
    totalAdd += f.add;
    totalDel += f.del;
  }
  return { files, totalAdd, totalDel };
}

// Compute file diffs against a non-git baseline (supports folder scan, OpenCode DB, AND terminal-detected paths!).
export async function computeNonGitDelta(baseline, candidateAbsPaths = [], sessionFilesMap = null, openCodeEdits = [], { sinceTs = 0, untilTs = Infinity } = {}) {
  const { root, on } = baseline;
  const relList = await scanFolderFiles(root, on);
  const base = root.replace(/\/+$/, "");

  // Prefer exact unified patches from OpenCode session DB when available!
  const ocFiles = await collectOpenCodeFiles(openCodeEdits, root, on, { sinceTs, untilTs, outsideOnly: false });
  const ocByAbs = new Map(ocFiles.map((f) => [f.absPath, f]));

  const currentSet = new Map(); // displayKey -> absPath
  for (const rel of relList) {
    currentSet.set(rel, `${base}/${rel}`);
  }
  for (const abs of candidateAbsPaths) {
    if (!abs || isIgnoredPath(abs)) continue;
    currentSet.set(displayPath(abs, root), abs);
  }
  for (const f of ocFiles) {
    currentSet.set(f.path, f.absPath);
  }
  // Also re-check files that were in baseline
  for (const [k, b] of baseline.files.entries()) {
    if (!currentSet.has(k)) currentSet.set(k, b.abs);
  }

  const changed = [];

  await Promise.all(
    Array.from(currentSet.entries()).map(async ([key, abs]) => {
      const before = baseline.files.get(key);
      const ocHit = ocByAbs.get(abs);
      const nowText = await readTextFile(abs, { on }).catch(() => null);

      if (nowText === null) {
        if (before) {
          const lines = before.content
            ? before.content.replace(/\n$/, "").split("\n").slice(0, MAX_LINES).map((s, i) => ({ t: "del", a: i + 1, text: s }))
            : [];
          changed.push({
            path: key,
            absPath: abs,
            letter: "D",
            add: 0,
            del: lines.length,
            binary: false,
            source: "snapshot",
            external: !isUnderRoot(abs, root),
            lines,
          });
        }
        return;
      }

      if (nowText.includes("\0") || nowText.length > MAX_BYTES) return;
      const nowHash = fnv(nowText);
      const prevSession = sessionFilesMap?.get(abs);

      if (before) {
        if (before.hash === nowHash) return; // unchanged since baseline!
        const diffLines = computeLineDiff(before.content, nowText);
        let add = 0;
        let del = 0;
        for (const l of diffLines) {
          if (l.t === "add") add++;
          else if (l.t === "del") del++;
        }
        if (add === 0 && del === 0) return;
        changed.push({
          path: key,
          absPath: abs,
          letter: "M",
          add,
          del,
          binary: false,
          source: "snapshot",
          external: !isUnderRoot(abs, root),
          lines: diffLines.slice(0, MAX_LINES),
        });
        sessionFilesMap?.set(abs, { abs, key, hash: nowHash, content: nowText, letter: "M", add, del, lines: diffLines.slice(0, MAX_LINES), updatedAt: Date.now() });
        return;
      }

      if (ocHit) {
        changed.push(ocHit);
        sessionFilesMap?.set(abs, {
          abs,
          key: ocHit.path,
          hash: nowHash,
          content: nowText,
          letter: ocHit.letter,
          add: ocHit.add,
          del: ocHit.del,
          source: ocHit.source,
          patches: ocHit.patches,
          lines: ocHit.lines,
          updatedAt: ocHit.updatedAt || Date.now(),
        });
        return;
      }

      // Not in baseline: either newly created in watched folder, OR detected via agent terminal in ~!
      const fromFolderScan = !isHomeOrRoot(root, on) && abs.startsWith(base + "/");
      const fromTerminal = candidateAbsPaths.includes(abs);
      if (!fromFolderScan && !fromTerminal) return;

      if (prevSession && prevSession.hash !== nowHash) {
        const diffLines = computeLineDiff(prevSession.content, nowText);
        let add = 0;
        let del = 0;
        for (const l of diffLines) {
          if (l.t === "add") add++;
          else if (l.t === "del") del++;
        }
        changed.push({
          path: key,
          absPath: abs,
          letter: "M",
          add,
          del,
          binary: false,
          source: "snapshot",
          external: !isUnderRoot(abs, root),
          lines: diffLines.slice(0, MAX_LINES),
        });
        sessionFilesMap?.set(abs, { abs, key, hash: nowHash, content: nowText, letter: "M", add, del, lines: diffLines.slice(0, MAX_LINES), updatedAt: Date.now() });
      } else {
        const ls = nowText ? nowText.replace(/\n$/, "").split("\n").slice(0, MAX_LINES) : [];
        const lines = ls.map((s, i) => ({ t: "add", b: i + 1, text: s }));
        const letter = fromFolderScan ? "A" : "M";
        changed.push({
          path: key,
          absPath: abs,
          letter,
          add: lines.length,
          del: 0,
          binary: false,
          source: "snapshot",
          external: !isUnderRoot(abs, root),
          lines,
        });
        if (!prevSession) {
          sessionFilesMap?.set(abs, { abs, key, hash: nowHash, content: nowText, letter, add: lines.length, del: 0, lines, updatedAt: Date.now() });
        }
      }
    })
  );

  changed.sort((a, b) => (b.add + b.del) - (a.add + a.del) || a.path.localeCompare(b.path));
  let totalAdd = 0;
  let totalDel = 0;
  for (const f of changed) {
    totalAdd += f.add;
    totalDel += f.del;
  }
  return { files: changed, totalAdd, totalDel };
}
