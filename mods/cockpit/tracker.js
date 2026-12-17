// Live per-agent git telemetry + per-request change snapshot tracker.
// Driven by a single always-mounted part (Topbar) and read synchronously by all cockpit parts.
import { agents, spaces, panes, window, setShared, shared, checking } from "herdr";
import * as G from "./git.js";
import * as F from "./fswatch.js";
import { agentDisplayTitle, agentLocation } from "./helpers.js";

const MAX_HISTORY = 12;
const MAX_EMPTY_HISTORY = 6;
const STALE_TICK_MS = 20_000;
const STALE_INFLIGHT_MS = 20_000;

// Shared in-memory store for all copies of the cockpit mod in this source version.
export const store = {
  owner: null,
  rev: 0,
  roots: new Map(),         // `${on ?? ""}::${cwd}` -> { root: string|null, childRepos?: Array, isNonGit?: boolean, at: number }
  repos: new Map(),         // `${on ?? ""}::${root}` -> { summary, at, error }
  nonGitFiles: new Map(),   // `${on ?? ""}::${root}` -> Map<absPath, fileSnap>
  nonGitBase: new Map(),    // `${on ?? ""}::${root}` -> initial folder baseline
  agents: new Map(),        // address -> { status, seq, activeReq, history: [], restBaseline, externalMap, externalFiles, externalSig }
  prompts: new Map(),       // address -> { sessionId, title, prompts: [{ id, seq, at, text }], sig }
  inFlight: new Map(),      // dedup async work per key: key -> { tok, at }
  notedWorkStarts: new Map(), // address -> { at, since } observed by Topbar.render
  reqCounter: 0,
  lastGitTick: 0,
  tickingToken: null,
  tickingAt: 0,
  lastTickAt: 0,
  pendingTick: false,
};

function isFresh(at, ttlMs, now = Date.now()) {
  return Number.isFinite(at) && now >= at && now - at < ttlMs;
}

function acquireInFlight(key) {
  const cur = store.inFlight.get(key);
  if (cur && isFresh(cur.at, STALE_INFLIGHT_MS)) return null;
  const tok = Symbol(key);
  store.inFlight.set(key, { tok, at: Date.now() });
  return tok;
}

function releaseInFlight(key, tok) {
  if (store.inFlight.get(key)?.tok === tok) store.inFlight.delete(key);
}

export function takeTrackerOwnership(token) {
  store.owner = token;
  store.tickingToken = null;
  store.tickingAt = 0;
  store.pendingTick = false;
  store.inFlight.clear();
}

export function releaseTrackerOwnership(token) {
  if (store.owner !== token) return;
  store.owner = null;
  store.tickingToken = null;
  store.tickingAt = 0;
  store.pendingTick = false;
  store.inFlight.clear();
}

export function noteWorkStart(address, since = null) {
  if (!address) return;
  store.notedWorkStarts.set(address, { at: Date.now(), since });
}

export function hasActiveWork() {
  if (store.notedWorkStarts.size > 0) return true;
  for (const a of agents()) {
    if (a.status === "working") return true;
  }
  for (const rec of store.agents.values()) {
    if (rec.activeReq?.live) return true;
  }
  return false;
}

function trimHistory(rec) {
  const changed = [];
  const empty = [];
  for (const r of rec.history) {
    if (r.files?.length > 0) changed.push(r);
    else empty.push(r);
  }
  const keep = new Set([...changed.slice(0, MAX_HISTORY), ...empty.slice(0, MAX_EMPTY_HISTORY)]);
  rec.history = rec.history.filter((r) => keep.has(r));
}

export function getLatestMeaningfulReq(rec) {
  if (!rec) return null;
  if (rec.activeReq && (rec.activeReq.live || (rec.activeReq.files?.length ?? 0) > 0)) return rec.activeReq;
  const withFiles = rec.history?.find((r) => (r.files?.length ?? 0) > 0);
  return withFiles ?? rec.activeReq ?? rec.history?.[0] ?? null;
}

export function getAgentExternalFiles(address) {
  if (!address) return [];
  return store.agents.get(address)?.externalFiles ?? [];
}

export function getAgentPrompts(address) {
  if (!address) return [];
  return store.prompts.get(address)?.prompts ?? [];
}

export function getLastUserRequest(address) {
  return getAgentPrompts(address)[0] ?? null;
}

function isOpenCodeAgent(a) {
  const k = (a?.program?.key || a?.app || "").toLowerCase();
  const n = (a?.program?.name || "").toLowerCase();
  return k.includes("opencode") || n.includes("opencode");
}

async function refreshAgentPrompts(list, forceSet = null) {
  const live = new Set();
  const ocAgents = [];
  for (const a of list) {
    live.add(a.address);
    if (isOpenCodeAgent(a)) {
      const loc = agentLocation(a);
      if (!loc.on) {
        const title = agentDisplayTitle(a);
        ocAgents.push({ a, loc, title, generic: F.isGenericAgentTitle(title) });
      }
    }
  }

  let changed = false;
  for (const addr of [...store.prompts.keys()]) {
    if (!live.has(addr)) {
      store.prompts.delete(addr);
      changed = true;
    }
  }

  if (ocAgents.length) {
    // Two-pass session resolution: titled tabs claim their exact sessions first so
    // generic/fresh tabs in the same directory never collide with them.
    const claimedIds = new Set();
    const ordered = [...ocAgents.filter((x) => !x.generic), ...ocAgents.filter((x) => x.generic)];
    for (const item of ordered) {
      const force = forceSet === true || (forceSet instanceof Set && forceSet.has(item.a.address));
      const res = await F.queryOpenCodeUserPrompts(item.loc.cwd, item.title, item.loc.on, force, {
        excludeIds: item.generic ? claimedIds : null,
        isWorking: item.a.status === "working",
      });
      if (res?.sessionId) claimedIds.add(res.sessionId);
      const prompts = res?.prompts ?? [];
      const sig = `${res?.sessionId ?? ""}:${prompts[0]?.id ?? ""}:${prompts.length}`;
      const prev = store.prompts.get(item.a.address);
      if (!prev || prev.sig !== sig) {
        store.prompts.set(item.a.address, {
          sessionId: res?.sessionId ?? null,
          title: res?.title ?? "",
          prompts,
          sig,
        });
        changed = true;
      }
    }
  }

  if (changed) bump();
}

function bump() {
  store.rev += 1;
  if (!checking()) setShared("cockpit.rev", store.rev);
}

export const repoKey = (root, on) => `${on ?? ""}::${root}`;
export const cwdKey = (cwd, on) => `${on ?? ""}::${cwd}`;

export function getRootFor(cwd, on) {
  if (!cwd) return null;
  const hit = store.roots.get(cwdKey(cwd, on));
  return hit ? hit.root : undefined; // undefined = unknown yet, null = not a git repo
}

export function getRepo(root, on) {
  if (!root) return null;
  return store.repos.get(repoKey(root, on))?.summary ?? null;
}

export function getAgentRecord(address) {
  if (!address) return null;
  return store.agents.get(address) ?? null;
}

export function getAgentRequests(address) {
  const rec = store.agents.get(address);
  if (!rec) return [];
  return rec.activeReq ? [rec.activeReq, ...rec.history] : rec.history;
}

// Summary badge info for an agent card or pane header.
export function getAgentDelta(a) {
  const loc = agentLocation(a);
  const root = getRootFor(loc.cwd, loc.on);
  const repo = root ? getRepo(root, loc.on) : null;
  const rec = store.agents.get(a.address);
  const latestReq = getLatestMeaningfulReq(rec);
  const externalFiles = rec?.externalFiles ?? [];
  return {
    root: root ?? null,
    on: loc.on,
    branch: repo?.branch || loc.branch,
    ahead: repo?.ahead ?? 0,
    behind: repo?.behind ?? 0,
    repo,
    latestReq,
    externalFiles,
    reqCount: (rec?.activeReq ? 1 : 0) + (rec?.history?.length ?? 0),
  };
}

async function resolveRoot(cwd, on) {
  if (!cwd) return null;
  const k = cwdKey(cwd, on);
  const existing = store.roots.get(k);
  const now = Date.now();
  if (existing && isFresh(existing.at, 30_000, now)) return existing.root;
  const lock = acquireInFlight(`root:${k}`);
  if (!lock) return existing?.root ?? null;
  try {
    let root = await G.toplevel(cwd, on);
    let childRepos = null;
    let isNonGit = false;
    if (!root) {
      const children = await G.findChildRepos(cwd, on);
      if (children.length > 0) {
        root = cwd.replace(/\/+$/, "") || "/";
        childRepos = children;
      } else {
        root = cwd.replace(/\/+$/, "") || "/";
        isNonGit = true;
      }
    }
    store.roots.set(k, { root, childRepos, isNonGit, at: Date.now() });
    if (
      existing?.root !== root ||
      existing?.isNonGit !== isNonGit ||
      (existing?.childRepos?.length ?? 0) !== (childRepos?.length ?? 0)
    ) {
      bump();
    }
    return root;
  } finally {
    releaseInFlight(`root:${k}`, lock);
  }
}

function rootMetaFor(root, on) {
  for (const v of store.roots.values()) {
    if (v.root === root) return v;
  }
  return null;
}

function childReposFor(root, on) {
  return rootMetaFor(root, on)?.childRepos ?? null;
}

function isNonGitRoot(root, on) {
  return rootMetaFor(root, on)?.isNonGit === true;
}

function nonGitSessionMap(root, on) {
  const rk = repoKey(root, on);
  let map = store.nonGitFiles.get(rk);
  if (!map) {
    map = new Map();
    store.nonGitFiles.set(rk, map);
  }
  return map;
}

function buildNonGitSummary(root, on, sessionMap) {
  const list = Array.from(sessionMap.values())
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .map((f) => ({
      path: f.key,
      absPath: f.abs,
      letter: f.letter || "M",
      add: f.add ?? 0,
      del: f.del ?? 0,
      binary: false,
      untracked: false,
      group: "unstaged",
      source: f.source || "snapshot",
      patches: f.patches,
      lines: f.lines,
    }));
  let totalAdd = 0;
  let totalDel = 0;
  for (const f of list) {
    totalAdd += f.add;
    totalDel += f.del;
  }
  const isHome = F.isHomeOrRoot(root, on);
  const sig = list.map((f) => `${f.path}:${f.add}:${f.del}:${f.letter}`).join("|");
  return {
    root,
    on,
    isNonGit: true,
    isHome,
    branch: isHome ? "Agent Watch" : "Folder",
    oid: null,
    upstream: null,
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: list,
    merge: [],
    files: list,
    totalAdd,
    totalDel,
    sig: G.fnv(sig),
  };
}

export async function refreshRepo(root, on, force = false, candidatePaths = [], openCodeEdits = []) {
  if (!root) return null;
  const rk = repoKey(root, on);
  const cur = store.repos.get(rk);
  const now = Date.now();
  if (!force && cur && isFresh(cur.at, 2000, now)) return cur.summary;
  const lock = acquireInFlight(`repo:${rk}`);
  if (!lock) return cur?.summary ?? null;
  try {
    let summary;
    if (isNonGitRoot(root, on)) {
      const sessionMap = nonGitSessionMap(root, on);
      let base = store.nonGitBase.get(rk);
      if (!base) {
        base = await F.captureFolderBaseline(root, on, []);
        store.nonGitBase.set(rk, base);
      }
      await F.computeNonGitDelta(base, candidatePaths, sessionMap, openCodeEdits);
      summary = buildNonGitSummary(root, on, sessionMap);
    } else {
      const children = childReposFor(root, on);
      summary = children
        ? await G.workspaceSummary(root, on, children)
        : await G.repoSummary(root, on);
    }
    const changed = !cur || cur.summary?.sig !== summary.sig || cur.summary?.ahead !== summary.ahead || cur.summary?.behind !== summary.behind;
    store.repos.set(rk, { summary, at: Date.now(), error: null });
    if (changed) bump();
    return summary;
  } catch (e) {
    store.repos.set(rk, { summary: cur?.summary ?? null, at: Date.now(), error: String(e.message ?? e) });
    return cur?.summary ?? null;
  } finally {
    releaseInFlight(`repo:${rk}`, lock);
  }
}

async function ensureRestBaseline(rec, root, on, summary, extraPaths = []) {
  const rk = repoKey(root, on);
  if (rec.restBaseline && rec.restBaseline.sig === summary.sig && repoKey(rec.restBaseline.root, rec.restBaseline.on) === rk) {
    if (!summary.isNonGit) {
      if ((summary.files?.length ?? 0) === 0) return rec.restBaseline;
      if (isFresh(rec.restBaseline.at, 2500)) return rec.restBaseline;
      const drifted = await G.baselineHasFileDrift(rec.restBaseline, summary).catch(() => false);
      if (!drifted) {
        rec.restBaseline.at = Date.now();
        return rec.restBaseline;
      }
    } else if (isFresh(rec.restBaseline.at, 2500)) {
      return rec.restBaseline;
    }
  }
  const key = `base:${rec.address}`;
  const lock = acquireInFlight(key);
  if (!lock) return rec.restBaseline;
  try {
    if (summary.isNonGit) {
      const b = await F.captureFolderBaseline(root, on, extraPaths);
      b.sig = summary.sig;
      rec.restBaseline = b;
    } else {
      rec.restBaseline = await G.captureBaseline(root, on, summary);
    }
    return rec.restBaseline;
  } catch {
    return rec.restBaseline;
  } finally {
    releaseInFlight(key, lock);
  }
}

async function refreshAgentExternal(rec, root, on, summary, openCodeEdits = [], terminalPaths = []) {
  if (!rec || !root || summary?.isNonGit) return;
  if (!rec.externalMap) rec.externalMap = new Map();
  const ext = await F.computeExternalDelta(root, on, openCodeEdits, terminalPaths, rec.externalMap);
  const sig = ext.files.map((f) => `${f.absPath}:${f.add}:${f.del}:${f.updatedAt ?? 0}`).join("|");
  if (rec.externalSig !== sig) {
    rec.externalFiles = ext.files;
    rec.externalSig = sig;
    bump();
  }
}

async function updateRequestDelta(req, summary, candidatePaths = [], openCodeEdits = [], rec = null) {
  if (!req?.baseline || !summary) return;
  const k = `delta:${req.id}`;
  const lock = acquireInFlight(k);
  if (!lock) return;
  try {
    const sinceTs = Math.max(0, (req.startedAt ?? 0) - 2500);
    const untilTs = req.endedAt ? req.endedAt + 2500 : Infinity;
    let files;
    let totalAdd;
    let totalDel;
    let headAfter = null;

    if (req.baseline.isNonGit) {
      const delta = await F.computeNonGitDelta(
        req.baseline,
        candidatePaths,
        nonGitSessionMap(req.root, req.on),
        openCodeEdits,
        { sinceTs, untilTs }
      );
      files = delta.files;
      totalAdd = delta.totalAdd;
      totalDel = delta.totalDel;
    } else {
      const gitDelta = await G.computeRequestDelta(req.baseline, summary);
      const extDelta = await F.computeExternalDelta(
        req.root,
        req.on,
        openCodeEdits,
        candidatePaths,
        rec?.externalMap ?? null,
        { sinceTs, untilTs }
      );
      files = [...gitDelta.files, ...extDelta.files].sort(
        (a, b) => (b.add + b.del) - (a.add + a.del) || a.path.localeCompare(b.path)
      );
      totalAdd = gitDelta.totalAdd + extDelta.totalAdd;
      totalDel = gitDelta.totalDel + extDelta.totalDel;
      headAfter = gitDelta.headAfter ?? null;
    }

    const prevSig = `${req.files.length}:${req.totalAdd}:${req.totalDel}:${req.headAfter ?? ""}`;
    req.files = files;
    req.totalAdd = totalAdd;
    req.totalDel = totalDel;
    req.headAfter = headAfter;
    req.updatedAt = Date.now();
    const nextSig = `${req.files.length}:${req.totalAdd}:${req.totalDel}:${req.headAfter ?? ""}`;
    if (prevSig !== nextSig) bump();
  } finally {
    releaseInFlight(k, lock);
  }
}

// Manually start a new request checkpoint for an agent (or space key).
export async function captureManualCheckpoint(targetKey, title, root, on) {
  if (!root) return null;
  const summary = await refreshRepo(root, on, true);
  if (!summary) return null;
  const baseline = summary.isNonGit
    ? await F.captureFolderBaseline(root, on, Array.from(nonGitSessionMap(root, on).keys()))
    : await G.captureBaseline(root, on, summary);
  let rec = store.agents.get(targetKey);
  if (!rec) {
    rec = { address: targetKey, status: "idle", activeReq: null, history: [], restBaseline: baseline, seq: 0, externalMap: new Map(), externalFiles: [], externalSig: "" };
    store.agents.set(targetKey, rec);
  }
  if (rec.activeReq) {
    await updateRequestDelta(rec.activeReq, summary, [], [], rec);
    rec.activeReq.endedAt = Date.now();
    rec.activeReq.live = false;
    rec.history.unshift(rec.activeReq);
    trimHistory(rec);
  }
  rec.seq += 1;
  rec.restBaseline = baseline;
  rec.activeReq = {
    id: `req-${++store.reqCounter}`,
    num: rec.seq,
    address: targetKey,
    title: title || `Checkpoint #${rec.seq}`,
    root,
    on,
    branch: summary.branch,
    startedAt: Date.now(),
    endedAt: null,
    updatedAt: Date.now(),
    live: true,
    manual: true,
    baseline,
    files: [],
    totalAdd: 0,
    totalDel: 0,
    headAfter: summary.oid,
  };
  bump();
  return rec.activeReq;
}

export function dismissCheckpoint(targetKey, reqId) {
  const rec = store.agents.get(targetKey);
  if (!rec) return;
  let removed = false;
  if (rec.activeReq?.id === reqId) {
    rec.activeReq = null;
    removed = true;
  } else {
    const idx = rec.history.findIndex((r) => r.id === reqId);
    if (idx >= 0) {
      rec.history.splice(idx, 1);
      removed = true;
    }
  }
  if (!removed) return;
  // Reset sequence counter to the highest remaining request number (0 when empty).
  let maxNum = rec.activeReq?.num ?? 0;
  for (const r of rec.history) if (r.num > maxNum) maxNum = r.num;
  rec.seq = maxNum;
  bump();
}

export async function forceRefreshAll() {
  if (store.tickingToken !== null && !isFresh(store.tickingAt, STALE_TICK_MS)) {
    store.tickingToken = null;
    store.inFlight.clear();
  }
  const seenRepos = new Map();
  const agentPaths = new Map();
  const agentOcEdits = new Map();
  const list = agents();
  await refreshAgentPrompts(list, true);
  for (const a of list) {
    const loc = agentLocation(a);
    const root = await resolveRoot(loc.cwd, loc.on);
    if (!root) continue;
    const rk = repoKey(root, loc.on);
    const detected = F.extractEditedPathsFromTerminal(a.address, loc.cwd);
    const ocEdits = isOpenCodeAgent(a)
      ? await F.queryOpenCodeSessionEdits(loc.cwd, agentDisplayTitle(a), loc.on, true)
      : [];
    agentPaths.set(a.address, detected);
    agentOcEdits.set(a.address, ocEdits);
    const entry = seenRepos.get(rk) ?? { root, on: loc.on, paths: new Set(), ocEdits: [] };
    for (const p of detected) entry.paths.add(p);
    if (ocEdits.length) entry.ocEdits.push(...ocEdits);
    seenRepos.set(rk, entry);
  }
  for (const [, entry] of seenRepos) {
    await refreshRepo(entry.root, entry.on, true, Array.from(entry.paths), entry.ocEdits);
  }
  for (const a of list) {
    const loc = agentLocation(a);
    const root = getRootFor(loc.cwd, loc.on);
    if (!root) continue;
    const rec = store.agents.get(a.address);
    const summary = getRepo(root, loc.on);
    const detected = agentPaths.get(a.address) ?? [];
    const ocEdits = agentOcEdits.get(a.address) ?? [];
    if (rec && summary) {
      await refreshAgentExternal(rec, root, loc.on, summary, ocEdits, detected);
    }
    if (rec?.activeReq && summary && repoKey(rec.activeReq.root, rec.activeReq.on) === repoKey(root, loc.on)) {
      await updateRequestDelta(rec.activeReq, summary, detected, ocEdits, rec);
    }
  }
  // Also refresh active space even if it has no agent.
  const sp = spaces().find((s) => s.active);
  if (sp) {
    const activeTab = sp.tabs.find((t) => t.active);
    const p = activeTab && (panes().find((x) => x.tab === activeTab.id && x.focused) || panes().find((x) => x.tab === activeTab.id));
    const cwd = p?.cwd || sp.folder;
    const on = sp.machine ?? null;
    if (cwd) {
      const root = await resolveRoot(cwd, on);
      if (root && !seenRepos.has(repoKey(root, on))) {
        await refreshRepo(root, on, true);
      }
    }
  }
  bump();
}

// One tick of the tracker loop.
export async function tickTracker(ownerToken, allowHidden = false) {
  if (store.owner !== ownerToken) return;
  if (!allowHidden && window()?.visible === false) return;
  if (store.tickingToken !== null) {
    if (isFresh(store.tickingAt, STALE_TICK_MS)) {
      store.pendingTick = true;
      return;
    }
    // Recover from a tick stalled across macOS sleep/wake or a cancelled task.
    store.lastError = "tracker watchdog: recovered from stalled tick";
    store.tickingToken = null;
    store.inFlight.clear();
  }
  const runId = Symbol("tick");
  store.tickingToken = runId;
  store.tickingAt = Date.now();
  try {
    do {
      store.pendingTick = false;
      store.tickingAt = Date.now();
      await tickTrackerInner(ownerToken);
    } while (store.pendingTick && store.owner === ownerToken && store.tickingToken === runId);
  } catch (e) {
    store.lastError = String(e?.message ?? e);
  } finally {
    if (store.tickingToken === runId) {
      store.tickingToken = null;
      store.lastTickAt = Date.now();
    }
  }
}

async function tickTrackerInner(ownerToken) {
  if (store.owner !== ownerToken) return;
  const tickStart = Date.now();

  const gitTick = shared("cockpit.gitTick") ?? 0;
  const forceFromGit = gitTick !== store.lastGitTick;
  if (forceFromGit) store.lastGitTick = gitTick;

  const list = agents();
  const activeSpaces = spaces();
  const seenRepos = new Map(); // rk -> { root, on, hasWorking, needsFresh, isActive, paths: Set, ocEdits: [] }
  const agentPaths = new Map(); // address -> string[]
  const agentOcEdits = new Map(); // address -> Array
  const promptForceSet = new Set();

  // 1. Collect all agent repos + track status transitions!
  for (const a of list) {
    const loc = agentLocation(a);
    const root = await resolveRoot(loc.cwd, loc.on);
    let rec = store.agents.get(a.address);
    if (!rec) {
      rec = { address: a.address, status: null, activeReq: null, history: [], restBaseline: null, seq: 0, externalMap: new Map(), externalFiles: [], externalSig: "" };
      store.agents.set(a.address, rec);
    }
    const noted = store.notedWorkStarts.get(a.address);
    const startingWork = a.status === "working" && rec.status !== "working";
    const restartedWork =
      a.status === "working" &&
      rec.status === "working" &&
      Boolean(rec.activeReq && !rec.activeReq.manual && a.since && rec.activeReq.startedAt && a.since > rec.activeReq.startedAt + 1000);
    const finishing = rec.status === "working" && a.status !== "working";
    const fastFinished = Boolean(noted && a.status !== "working" && rec.status !== "working");
    if (forceFromGit || startingWork || restartedWork || finishing || fastFinished) {
      promptForceSet.add(a.address);
    }
    if (!root) {
      rec.status = a.status;
      store.notedWorkStarts.delete(a.address);
      continue;
    }

    const rk = repoKey(root, loc.on);
    const detected = F.extractEditedPathsFromTerminal(a.address, loc.cwd);
    const ocEdits = isOpenCodeAgent(a)
      ? await F.queryOpenCodeSessionEdits(loc.cwd, agentDisplayTitle(a), loc.on, forceFromGit || finishing || fastFinished)
      : [];
    agentPaths.set(a.address, detected);
    agentOcEdits.set(a.address, ocEdits);
    const prevSeen = seenRepos.get(rk);
    const paths = prevSeen?.paths ?? new Set();
    for (const p of detected) paths.add(p);
    const combinedOc = prevSeen?.ocEdits ?? [];
    if (ocEdits.length) combinedOc.push(...ocEdits);
    seenRepos.set(rk, {
      root,
      on: loc.on,
      hasWorking: (prevSeen?.hasWorking ?? false) || a.status === "working" || !!rec.activeReq?.live,
      needsFresh: (prevSeen?.needsFresh ?? false) || startingWork || restartedWork || finishing || fastFinished,
      isActive: (prevSeen?.isActive ?? false) || a.focused,
      paths,
      ocEdits: combinedOc,
    });
  }

  await refreshAgentPrompts(list, promptForceSet);

  // Also include the active space's repo even if no agent runs there.
  const sp = activeSpaces.find((s) => s.active);
  if (sp) {
    const activeTab = sp.tabs.find((t) => t.active);
    const p = activeTab && (panes().find((x) => x.tab === activeTab.id && x.focused) || panes().find((x) => x.tab === activeTab.id));
    const cwd = p?.cwd || sp.folder;
    const on = sp.machine ?? null;
    if (cwd) {
      const root = await resolveRoot(cwd, on);
      if (root) {
        const rk = repoKey(root, on);
        if (!seenRepos.has(rk)) seenRepos.set(rk, { root, on, hasWorking: false, needsFresh: false, isActive: true, paths: new Set(), ocEdits: [] });
        else seenRepos.get(rk).isActive = true;
      }
    }
  }

  // 2. Refresh due repos (fast when working/active, immediate on request start/finish).
  const now = Date.now();
  await Promise.all(
    Array.from(seenRepos.entries()).map(async ([rk, info]) => {
      const cur = store.repos.get(rk);
      const age = cur && now >= cur.at ? now - cur.at : Infinity;
      const interval = info.hasWorking ? 2400 : info.isActive ? 2000 : 10000;
      const mustForce = forceFromGit || info.needsFresh;
      if (mustForce || age >= interval) {
        await refreshRepo(info.root, info.on, mustForce, Array.from(info.paths), info.ocEdits);
      }
    })
  );

  // 3. Reconcile per-agent request lifecycle & outside-repo files!
  for (const a of list) {
    const loc = agentLocation(a);
    const root = getRootFor(loc.cwd, loc.on);
    const rec = store.agents.get(a.address);
    if (!rec || !root) continue;
    const summary = getRepo(root, loc.on);
    if (!summary) continue;

    const detected = agentPaths.get(a.address) ?? [];
    const ocEdits = agentOcEdits.get(a.address) ?? [];
    await refreshAgentExternal(rec, root, loc.on, summary, ocEdits, detected);

    const prevStatus = rec.status;
    const nextStatus = a.status;
    rec.status = nextStatus;

    const noted = store.notedWorkStarts.get(a.address);
    const restartedWork =
      nextStatus === "working" &&
      prevStatus === "working" &&
      Boolean(rec.activeReq && !rec.activeReq.manual && a.since && rec.activeReq.startedAt && a.since > rec.activeReq.startedAt + 1000);

    // Transition INTO working (or back-to-back working turn) -> open a new automatic Request!
    if ((nextStatus === "working" && prevStatus !== "working") || restartedWork) {
      store.notedWorkStarts.delete(a.address);
      if (rec.activeReq) {
        await updateRequestDelta(rec.activeReq, summary, detected, ocEdits, rec);
        rec.activeReq.endedAt = now;
        rec.activeReq.live = false;
        if (rec.activeReq.files.length > 0 || !rec.activeReq.manual) {
          rec.history.unshift(rec.activeReq);
          trimHistory(rec);
        }
        rec.activeReq = null;
      }
      const rk = repoKey(root, loc.on);
      const workingForMs = a.since ? Math.max(0, tickStart - a.since) : 0;
      // When caught right at prompt submission (< 2s), capture a fresh baseline so
      // manual edits made right before prompting are excluded. When caught late (>= 2s),
      // always reuse the warm restBaseline even if the agent already edited files.
      const canReuseRest =
        workingForMs >= 2000 &&
        rec.restBaseline &&
        repoKey(rec.restBaseline.root, rec.restBaseline.on) === rk;
      const baseline = canReuseRest
        ? rec.restBaseline
        : summary.isNonGit
        ? await F.captureFolderBaseline(root, loc.on, [])
        : await G.captureBaseline(root, loc.on, summary);
      rec.restBaseline = baseline;
      rec.seq += 1;
      rec.activeReq = {
        id: `req-${++store.reqCounter}`,
        num: rec.seq,
        address: a.address,
        title: agentDisplayTitle(a),
        root,
        on: loc.on,
        branch: summary.branch,
        startedAt: a.since ?? now,
        endedAt: null,
        updatedAt: now,
        live: true,
        manual: false,
        baseline,
        files: [],
        totalAdd: 0,
        totalDel: 0,
        headAfter: summary.oid,
      };
      bump();
      await updateRequestDelta(rec.activeReq, summary, detected, ocEdits, rec);
      continue;
    }

    // Fast request started & finished between two ticks (observed by Topbar.render).
    if (noted && nextStatus !== "working" && prevStatus !== "working") {
      store.notedWorkStarts.delete(a.address);
      const rk = repoKey(root, loc.on);
      if (rec.activeReq) {
        await updateRequestDelta(rec.activeReq, summary, detected, ocEdits, rec);
        rec.activeReq.endedAt = now;
        rec.activeReq.live = false;
        if (rec.activeReq.files.length > 0 || !rec.activeReq.manual) {
          rec.history.unshift(rec.activeReq);
          trimHistory(rec);
        }
        rec.activeReq = null;
      }
      const baseline =
        rec.restBaseline && repoKey(rec.restBaseline.root, rec.restBaseline.on) === rk
          ? rec.restBaseline
          : null;
      if (baseline) {
        rec.seq += 1;
        const req = {
          id: `req-${++store.reqCounter}`,
          num: rec.seq,
          address: a.address,
          title: agentDisplayTitle(a),
          root,
          on: loc.on,
          branch: summary.branch,
          startedAt: noted.since ?? noted.at,
          endedAt: now,
          updatedAt: now,
          live: false,
          manual: false,
          finalStatus: nextStatus,
          baseline,
          files: [],
          totalAdd: 0,
          totalDel: 0,
          headAfter: summary.oid,
        };
        await updateRequestDelta(req, summary, detected, ocEdits, rec);
        rec.history.unshift(req);
        trimHistory(rec);
        rec.restBaseline = summary.isNonGit
          ? await F.captureFolderBaseline(root, loc.on, detected)
          : await G.captureBaseline(root, loc.on, summary);
        bump();
        continue;
      }
    }

    // Continuing while working (or manual checkpoint) -> live-update delta!
    if (rec.activeReq && repoKey(rec.activeReq.root, rec.activeReq.on) === repoKey(root, loc.on)) {
      const freshTitle = agentDisplayTitle(a);
      if (freshTitle && freshTitle !== a.program?.name && freshTitle !== "Agent") {
        rec.activeReq.title = freshTitle;
      }
      await updateRequestDelta(rec.activeReq, summary, detected, ocEdits, rec);

      // Transition OUT of working (auto request finished!) -> seal into history!
      if (!rec.activeReq.manual && prevStatus === "working" && nextStatus !== "working") {
        rec.activeReq.endedAt = now;
        rec.activeReq.live = false;
        rec.activeReq.finalStatus = nextStatus;
        rec.history.unshift(rec.activeReq);
        trimHistory(rec);
        rec.activeReq = null;
        rec.restBaseline = summary.isNonGit
          ? await F.captureFolderBaseline(root, loc.on, detected)
          : await G.captureBaseline(root, loc.on, summary);
        bump();
      }
      continue;
    }

    // At rest (idle / done / blocked without active request) -> keep restBaseline warm!
    if (nextStatus !== "working") {
      await ensureRestBaseline(rec, root, loc.on, summary, detected);
    }
  }
}
