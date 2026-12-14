// Read/write Git Merge Request integration via `glab` CLI (GitLab provider; extensible for future providers).
// Supports multiple per-device Git sources (different hosts, groups, or repos) with instant switching.
// Fetches strictly on manual refresh, source save, opening an MR, or after interactive actions.
// Zero personal or organization identifiers are stored in source; per-device config lives only in
// untracked localStorage + shared state.
import { exec, home, shared, setShared, notify } from "herdr";

const CONFIG_STORAGE_KEY = "cockpit.git.config";
const CONFIG_SHARED_KEY = "cockpit.gitConfig";
const REV_KEY = "cockpit.gitRev";

export const GIT_PROVIDERS = [
  { id: "gitlab", label: "GitLab", cli: "glab", supported: true },
];

const EMPTY_SOURCE = {
  id: "",
  label: "",
  provider: "gitlab",
  url: "",
  hostname: "",
  scopeKind: "instance", // "instance" | "group" | "project"
  scopePath: "",
  scopeName: "",
};

function makeEmptyTabs(state = "opened") {
  return {
    my: { items: [], at: 0, loading: false, error: null, state, reqId: 0 },
    reviews: { items: [], at: 0, loading: false, error: null, state, reqId: 0 },
    all: { items: [], at: 0, loading: false, error: null, state, reqId: 0 },
  };
}

export const gitStore = {
  rev: 0,
  authByHost: new Map(), // hostname -> { checked, authenticated, hostname, username, name, error }
  auth: { checked: false, authenticated: false, hostname: "", username: "", name: "", error: null },
  storeConfig: null,     // { sources: [...], activeSourceId: string | null }
  stateFilter: "opened", // "opened" | "merged" | "closed" | "all"
  tabsBySource: new Map(), // sourceId -> { my, reviews, all }
  details: new Map(),      // mrKey ("host::pid#iid") -> { mr, approvals, discussions, diffs, at, loading, error }
  approvals: new Map(),    // mrKey -> { approved, required, left, approvedBy, userHasApproved, userCanApprove }
  approvalInFlight: new Set(),
  viewerOverlayId: null,
  viewerPos: null,
  viewerDrafts: new Map(), // mrKey -> { commentDraft, replyDraft }
};

export function mrKey(mr) {
  if (!mr) return "";
  const host = mr.hostname || getGitConfig().hostname || "gitlab.com";
  return `${host}::${mr.projectId}#${mr.iid}`;
}

export function bumpGit() {
  gitStore.rev += 1;
  setShared(REV_KEY, gitStore.rev);
}

// --- Multi-Source Per-Device Config (localStorage + shared state; never committed to git) ---

function normalizeStoreConfig(raw) {
  if (!raw || typeof raw !== "object") {
    return { sources: [], activeSourceId: null };
  }
  // Migrate legacy single-source config shape automatically.
  if (!Array.isArray(raw.sources)) {
    if (raw.url || raw.hostname) {
      const migrated = {
        ...EMPTY_SOURCE,
        ...raw,
        id: "src-1",
        label: raw.label || "",
      };
      return { sources: [migrated], activeSourceId: migrated.id };
    }
    return { sources: [], activeSourceId: null };
  }

  const sources = raw.sources
    .filter((s) => s && typeof s === "object" && (s.url || s.hostname))
    .map((s, idx) => ({
      ...EMPTY_SOURCE,
      ...s,
      id: s.id || `src-${idx + 1}`,
      label: s.label || "",
    }));

  const activeSourceId =
    sources.some((s) => s.id === raw.activeSourceId)
      ? raw.activeSourceId
      : sources[0]?.id ?? null;

  return { sources, activeSourceId };
}

function loadStoreConfig() {
  if (gitStore.storeConfig) return gitStore.storeConfig;
  const fromShared = shared(CONFIG_SHARED_KEY);
  if (fromShared && typeof fromShared === "object") {
    gitStore.storeConfig = normalizeStoreConfig(fromShared);
    return gitStore.storeConfig;
  }
  try {
    const raw = localStorage.getItem(CONFIG_STORAGE_KEY);
    if (raw) {
      gitStore.storeConfig = normalizeStoreConfig(JSON.parse(raw));
      setShared(CONFIG_SHARED_KEY, gitStore.storeConfig);
      return gitStore.storeConfig;
    }
  } catch {
    // ignore storage errors
  }
  gitStore.storeConfig = { sources: [], activeSourceId: null };
  return gitStore.storeConfig;
}

function persistStoreConfig(next) {
  const clean = normalizeStoreConfig(next);
  gitStore.storeConfig = clean;
  try {
    localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(clean));
  } catch {
    // ignore
  }
  setShared(CONFIG_SHARED_KEY, clean);
  bumpGit();
  return clean;
}

export function getGitSources() {
  const sc = loadStoreConfig();
  const active = sc.sources.find((s) => s.id === sc.activeSourceId) ?? null;
  return { sources: sc.sources, activeSourceId: sc.activeSourceId, active };
}

export function getGitConfig() {
  const { active } = getGitSources();
  return active ?? { ...EMPTY_SOURCE };
}

export function sourceDisplayName(src) {
  if (!src) return "Add Source";
  return src.label || src.scopeName || src.hostname || "Git Source";
}

export function sourceSubtitle(src) {
  if (!src) return "";
  if (src.scopePath) return `${src.hostname}/${src.scopePath}`;
  return src.hostname || src.url || "";
}

export function getTabsForSource(sourceId) {
  const key = sourceId || "__default__";
  let slot = gitStore.tabsBySource.get(key);
  if (!slot) {
    slot = makeEmptyTabs(gitStore.stateFilter);
    gitStore.tabsBySource.set(key, slot);
  }
  return slot;
}

export function getActiveTabs() {
  const { activeSourceId } = getGitSources();
  return getTabsForSource(activeSourceId);
}

export function getActiveMyMrCount() {
  const { activeSourceId } = getGitSources();
  if (!activeSourceId) return 0;
  return gitStore.tabsBySource.get(activeSourceId)?.my?.items?.length ?? 0;
}

export function selectGitSource(id) {
  const sc = loadStoreConfig();
  if (!sc.sources.some((s) => s.id === id)) return null;
  if (sc.activeSourceId === id) return getGitConfig();
  persistStoreConfig({ sources: sc.sources, activeSourceId: id });
  const active = getGitConfig();
  const cachedAuth = gitStore.authByHost.get(active.hostname || "");
  if (cachedAuth) gitStore.auth = cachedAuth;
  return active;
}

export function removeGitSource(id) {
  const sc = loadStoreConfig();
  const remaining = sc.sources.filter((s) => s.id !== id);
  gitStore.tabsBySource.delete(id);
  const nextActive =
    sc.activeSourceId === id ? remaining[0]?.id ?? null : sc.activeSourceId;
  persistStoreConfig({ sources: remaining, activeSourceId: nextActive });
}

export function clearGitConfig() {
  gitStore.tabsBySource.clear();
  gitStore.details.clear();
  gitStore.approvals.clear();
  gitStore.authByHost.clear();
  gitStore.auth = { checked: false, authenticated: false, hostname: "", username: "", name: "", error: null };
  gitStore.storeConfig = { sources: [], activeSourceId: null };
  try {
    localStorage.removeItem(CONFIG_STORAGE_KEY);
  } catch {
    // ignore
  }
  setShared(CONFIG_SHARED_KEY, gitStore.storeConfig);
  bumpGit();
}

export function setStateFilter(next) {
  if (!["opened", "merged", "closed", "all"].includes(next)) return;
  if (gitStore.stateFilter === next) return;
  gitStore.stateFilter = next;
  bumpGit();
}

// --- URL Parsing ---

export function parseGitLabUrl(rawInput) {
  const raw = String(rawInput ?? "").trim();
  if (!raw) {
    return { url: "", hostname: "", scopeKind: "instance", scopePath: "", hint: "instance" };
  }

  // Handle git@host:path/to/repo.git
  const sshMatch = raw.match(/^git@([^:\s]+):(.+)$/i);
  if (sshMatch) {
    const hostname = sshMatch[1].toLowerCase();
    const path = sshMatch[2].replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "");
    return {
      url: raw,
      hostname,
      scopeKind: path ? "project" : "instance",
      scopePath: path,
      hint: path ? "project" : "instance",
    };
  }

  let normalized = raw;
  if (!/^https?:\/\//i.test(normalized)) {
    normalized = `https://${normalized}`;
  }

  const m = normalized.match(/^https?:\/\/([^/\s?#]+)(\/[^?#]*)?/i);
  if (!m) {
    return { url: raw, hostname: "", scopeKind: "instance", scopePath: "", hint: "instance" };
  }

  const hostname = m[1].toLowerCase();
  let pathname = (m[2] || "").replace(/^\/+|\/+$/g, "");
  if (!pathname) {
    return { url: raw, hostname, scopeKind: "instance", scopePath: "", hint: "instance" };
  }

  let hint = "auto"; // "group" | "project" | "auto"
  if (/^groups\//i.test(pathname)) {
    hint = "group";
    pathname = pathname.replace(/^groups\//i, "");
  }

  // Strip GitLab UI subpaths like /-/merge_requests, /-/issues, /-/tree/main, etc.
  const dashIdx = pathname.indexOf("/-/");
  if (dashIdx >= 0) {
    if (hint === "auto") hint = "project";
    pathname = pathname.slice(0, dashIdx);
  }
  pathname = pathname.replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "");

  // Handle dashboard URLs like /dashboard/merge_requests -> treat as instance-wide
  if (/^(dashboard|explore)(\/|$)/i.test(pathname)) {
    return { url: raw, hostname, scopeKind: "instance", scopePath: "", hint: "instance" };
  }

  const segments = pathname.split("/").filter(Boolean);
  if (segments.length === 0) {
    return { url: raw, hostname, scopeKind: "instance", scopePath: "", hint: "instance" };
  }
  if (segments.length === 1 && hint === "auto") {
    hint = "group";
  }

  return {
    url: raw,
    hostname,
    scopeKind: hint === "group" ? "group" : hint === "project" ? "project" : "auto",
    scopePath: segments.join("/"),
    hint,
  };
}

// --- `glab` Runner ---

function parseJsonSafe(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  try {
    return JSON.parse(s);
  } catch {
    const startObj = s.indexOf("{");
    const startArr = s.indexOf("[");
    const start =
      startObj >= 0 && startArr >= 0 ? Math.min(startObj, startArr) : Math.max(startObj, startArr);
    if (start < 0) return null;
    const endObj = s.lastIndexOf("}");
    const endArr = s.lastIndexOf("]");
    const end = Math.max(endObj, endArr);
    if (end <= start) return null;
    try {
      return JSON.parse(s.slice(start, end + 1));
    } catch {
      return null;
    }
  }
}

async function runGlabApi(endpoint, { hostname = "", method = "GET", fields = [], timeout = 25000 } = {}) {
  const args = ["api"];
  const host = hostname || getGitConfig().hostname;
  if (host) args.push("--hostname", host);
  if (method && method !== "GET") args.push("--method", method);
  for (const f of fields) {
    args.push(f.raw ? "--raw-field" : "--field", `${f.key}=${f.value}`);
  }
  args.push(endpoint);

  const r = await exec("glab", args, { cwd: home(), timeout });
  if (r.code !== 0) {
    const msg = (r.stderr || r.stdout || `glab exited ${r.code}`)
      .split("\n")
      .filter((l) => !/^\[glab\]/i.test(l.trim()))
      .join(" ")
      .trim();
    throw new Error(msg || `glab exited ${r.code}`);
  }
  return parseJsonSafe(r.stdout);
}

// --- Auth & Source Resolution ---

export async function checkGitAuth(force = false, hostnameOverride = "") {
  const host = hostnameOverride || getGitConfig().hostname || "";
  const cached = gitStore.authByHost.get(host);
  if (cached && cached.checked && cached.authenticated && !force) {
    gitStore.auth = cached;
    return cached;
  }
  try {
    const u = await runGlabApi("user", { hostname: host, timeout: 12000 });
    if (!u?.username) throw new Error("Could not verify GitLab user. Run `glab auth login` in a terminal.");
    const res = {
      checked: true,
      authenticated: true,
      hostname: host || "gitlab.com",
      username: u.username,
      name: u.name || u.username,
      error: null,
    };
    gitStore.authByHost.set(host, res);
    gitStore.authByHost.set(res.hostname, res);
    gitStore.auth = res;
  } catch (e) {
    const res = {
      checked: true,
      authenticated: false,
      hostname: host,
      username: "",
      name: "",
      error: String(e?.message ?? e),
    };
    gitStore.authByHost.set(host, res);
    gitStore.auth = res;
  }
  bumpGit();
  return gitStore.auth;
}

async function resolveGitLabSource(provider, rawUrl, customLabel = "") {
  if (provider !== "gitlab") {
    throw new Error(`Provider "${provider}" is not supported yet.`);
  }
  const parsed = parseGitLabUrl(rawUrl);
  const auth = await checkGitAuth(true, parsed.hostname);
  if (!auth.authenticated) {
    throw new Error(auth.error || "Not authenticated with GitLab via `glab`. Run `glab auth login`.");
  }

  let scopeKind = parsed.scopeKind;
  let scopePath = parsed.scopePath;
  let scopeName = "";
  const hostname = parsed.hostname || auth.hostname || "gitlab.com";

  if (scopePath) {
    const enc = encodeURIComponent(scopePath);
    if (scopeKind === "group") {
      const grp = await runGlabApi(`groups/${enc}`, { hostname, timeout: 15000 });
      scopeName = grp?.name || scopePath.split("/").pop();
      scopePath = grp?.full_path || scopePath;
    } else if (scopeKind === "project") {
      const proj = await runGlabApi(`projects/${enc}`, { hostname, timeout: 15000 });
      scopeName = proj?.name || scopePath.split("/").pop();
      scopePath = proj?.path_with_namespace || scopePath;
    } else {
      let resolved = false;
      try {
        const proj = await runGlabApi(`projects/${enc}`, { hostname, timeout: 15000 });
        if (proj?.id) {
          scopeKind = "project";
          scopeName = proj.name || scopePath.split("/").pop();
          scopePath = proj.path_with_namespace || scopePath;
          resolved = true;
        }
      } catch {
        // try group next
      }
      if (!resolved) {
        const grp = await runGlabApi(`groups/${enc}`, { hostname, timeout: 15000 });
        if (grp?.id) {
          scopeKind = "group";
          scopeName = grp.name || scopePath.split("/").pop();
          scopePath = grp.full_path || scopePath;
          resolved = true;
        }
      }
      if (!resolved) {
        throw new Error(`Could not find GitLab project or group "${scopePath}" on ${hostname}.`);
      }
    }
  } else {
    scopeKind = "instance";
    scopeName = hostname;
  }

  return {
    label: String(customLabel ?? "").trim(),
    provider: "gitlab",
    url: parsed.url || `https://${hostname}`,
    hostname,
    scopeKind,
    scopePath,
    scopeName,
  };
}

export async function saveGitSource({ editId = null, provider = "gitlab", rawUrl = "", label = "" }) {
  const resolved = await resolveGitLabSource(provider, rawUrl, label);
  const sc = loadStoreConfig();
  const sources = [...sc.sources];
  let targetId = editId;

  if (targetId) {
    const idx = sources.findIndex((s) => s.id === targetId);
    if (idx >= 0) {
      sources[idx] = { ...sources[idx], ...resolved, id: targetId };
      gitStore.tabsBySource.delete(targetId);
    } else {
      targetId = null;
    }
  }

  if (!targetId) {
    // If an identical provider + host + scopeKind + scopePath already exists, update & activate it.
    const dupIdx = sources.findIndex(
      (s) =>
        s.provider === resolved.provider &&
        s.hostname === resolved.hostname &&
        s.scopeKind === resolved.scopeKind &&
        s.scopePath === resolved.scopePath
    );
    if (dupIdx >= 0) {
      targetId = sources[dupIdx].id;
      sources[dupIdx] = {
        ...sources[dupIdx],
        ...resolved,
        label: resolved.label || sources[dupIdx].label,
        id: targetId,
      };
      gitStore.tabsBySource.delete(targetId);
    } else {
      targetId = `src-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
      sources.push({ ...resolved, id: targetId });
    }
  }

  persistStoreConfig({ sources, activeSourceId: targetId });
  return sources.find((s) => s.id === targetId);
}

// --- Normalization ---

function repoShortFromMr(raw) {
  const full = raw?.references?.full || "";
  const bang = full.indexOf("!");
  if (bang > 0) {
    const path = full.slice(0, bang);
    const parts = path.split("/");
    return { repoPath: path, repoName: parts[parts.length - 1] || path };
  }
  const web = raw?.web_url || "";
  const m = web.match(/^https?:\/\/[^/]+\/(.+?)\/-\/merge_requests\//i);
  if (m) {
    const path = m[1];
    const parts = path.split("/");
    return { repoPath: path, repoName: parts[parts.length - 1] || path };
  }
  return { repoPath: `project-${raw?.project_id ?? ""}`, repoName: `#${raw?.project_id ?? ""}` };
}

function normUser(u) {
  if (!u || typeof u !== "object") return null;
  return {
    id: u.id ?? null,
    username: u.username ?? "",
    name: u.name || u.username || "Unknown",
  };
}

export function normalizeMr(raw, hostname = "") {
  const { repoPath, repoName } = repoShortFromMr(raw);
  const projectId = Number(raw?.project_id);
  const iid = Number(raw?.iid);
  const host = hostname || getGitConfig().hostname || "gitlab.com";
  const k = `${host}::${projectId}#${iid}`;
  const cachedAppr = gitStore.approvals.get(k) ?? null;

  return {
    key: k,
    hostname: host,
    id: raw?.id ?? 0,
    iid,
    projectId,
    repoPath,
    repoName,
    title: raw?.title ?? "(Untitled MR)",
    description: raw?.description ?? "",
    state: raw?.state ?? "opened",
    draft: Boolean(raw?.draft || raw?.work_in_progress),
    sourceBranch: raw?.source_branch ?? "",
    targetBranch: raw?.target_branch ?? "",
    author: normUser(raw?.author),
    assignees: Array.isArray(raw?.assignees) ? raw.assignees.map(normUser).filter(Boolean) : [],
    reviewers: Array.isArray(raw?.reviewers) ? raw.reviewers.map(normUser).filter(Boolean) : [],
    labels: Array.isArray(raw?.labels) ? [...raw.labels] : [],
    mergeStatus: raw?.merge_status ?? "",
    detailedMergeStatus: raw?.detailed_merge_status ?? "",
    hasConflicts: Boolean(raw?.has_conflicts),
    blockingDiscussionsResolved: raw?.blocking_discussions_resolved !== false,
    userNotesCount: Number(raw?.user_notes_count ?? 0),
    changesCount: raw?.changes_count != null ? String(raw.changes_count) : null,
    mergeError: raw?.merge_error ?? null,
    headPipeline: raw?.head_pipeline
      ? {
          id: raw.head_pipeline.id,
          status: raw.head_pipeline.status ?? "",
          webUrl: raw.head_pipeline.web_url ?? "",
        }
      : null,
    webUrl: raw?.web_url ?? "",
    reference: raw?.references?.short || `!${iid}`,
    fullReference: raw?.references?.full || `${repoPath}!${iid}`,
    createdAt: raw?.created_at ?? null,
    updatedAt: raw?.updated_at ?? null,
    mergedAt: raw?.merged_at ?? null,
    mergedBy: normUser(raw?.merged_by),
    approvals: cachedAppr,
  };
}

export function normalizeApprovals(raw) {
  if (!raw || typeof raw !== "object") return null;
  const approvedBy = Array.isArray(raw.approved_by)
    ? raw.approved_by
        .map((x) => ({
          user: normUser(x?.user),
          approvedAt: x?.approved_at ?? null,
        }))
        .filter((x) => x.user)
    : [];
  const required = Number(raw.approvals_required ?? 0);
  const left = Number(raw.approvals_left ?? 0);
  const approved = Boolean(raw.approved) || (required > 0 && left === 0);
  return {
    approved,
    required,
    left,
    approvedBy,
    userHasApproved: Boolean(raw.user_has_approved),
    userCanApprove: Boolean(raw.user_can_approve),
    rulesLeft: Array.isArray(raw.approval_rules_left)
      ? raw.approval_rules_left.map((r) => r?.name).filter(Boolean)
      : [],
  };
}

// --- List Fetching (Manual Refresh Only) ---

function baseMrEndpoint(cfg) {
  if (cfg.scopeKind === "project" && cfg.scopePath) {
    return `projects/${encodeURIComponent(cfg.scopePath)}/merge_requests?`;
  }
  if (cfg.scopeKind === "group" && cfg.scopePath) {
    return `groups/${encodeURIComponent(cfg.scopePath)}/merge_requests?include_subgroups=true&`;
  }
  return "merge_requests?";
}

function dedupeAndSortMrs(lists, host) {
  const seen = new Map();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      if (!raw?.project_id || !raw?.iid) continue;
      const item = normalizeMr(raw, host);
      if (!seen.has(item.key)) seen.set(item.key, item);
    }
  }
  return Array.from(seen.values()).sort((a, b) =>
    String(b.updatedAt || "").localeCompare(String(a.updatedAt || ""))
  );
}

export async function refreshMrTab(tabKey, sourceIdOverride = null, { force = false } = {}) {
  const { sources, activeSourceId } = getGitSources();
  const targetId = sourceIdOverride || activeSourceId;
  const cfg = sources.find((s) => s.id === targetId) ?? { ...EMPTY_SOURCE };
  const tabs = getTabsForSource(targetId);
  const slot = tabs[tabKey];
  if (!slot) return;

  const st = gitStore.stateFilter || "opened";
  // If a fetch for the exact same state is already running (unless forced), don't duplicate it.
  if (!force && slot.loading && slot.state === st) return;

  const reqId = (slot.reqId = (slot.reqId || 0) + 1);
  if (slot.state !== st) {
    slot.items = [];
    slot.at = 0;
  }
  slot.state = st;
  slot.loading = true;
  slot.error = null;
  bumpGit();

  try {
    const auth = await checkGitAuth(false, cfg.hostname);
    if (slot.reqId !== reqId) return;
    if (!auth.authenticated) {
      throw new Error(auth.error || "Not authenticated with GitLab via `glab`. Run `glab auth login`.");
    }

    const base = baseMrEndpoint(cfg);
    const common = `state=${encodeURIComponent(st)}&per_page=50&order_by=updated_at&sort=desc`;
    const host = cfg.hostname || auth.hostname;

    let items = [];
    if (tabKey === "my") {
      const data = await runGlabApi(`${base}scope=created_by_me&${common}`, { hostname: host });
      items = dedupeAndSortMrs([data], host);
    } else if (tabKey === "reviews") {
      const [revList, asgList] = await Promise.all([
        runGlabApi(`${base}scope=all&reviewer_username=${encodeURIComponent(auth.username)}&${common}`, {
          hostname: host,
        }).catch(() => []),
        runGlabApi(`${base}scope=assigned_to_me&${common}`, { hostname: host }).catch(() => []),
      ]);
      items = dedupeAndSortMrs([revList, asgList], host);
    } else {
      if (cfg.scopeKind === "group" || cfg.scopeKind === "project") {
        const data = await runGlabApi(`${base}scope=all&${common}`, { hostname: host });
        items = dedupeAndSortMrs([data], host);
      } else {
        const [myList, revList, asgList] = await Promise.all([
          runGlabApi(`${base}scope=created_by_me&${common}`, { hostname: host }).catch(() => []),
          runGlabApi(`${base}scope=all&reviewer_username=${encodeURIComponent(auth.username)}&${common}`, {
            hostname: host,
          }).catch(() => []),
          runGlabApi(`${base}scope=assigned_to_me&${common}`, { hostname: host }).catch(() => []),
        ]);
        items = dedupeAndSortMrs([myList, revList, asgList], host);
      }
    }

    if (slot.reqId !== reqId) return;
    slot.items = items;
    slot.at = Date.now();
    slot.state = st;

    // Non-blocking approval status enrichment for open MRs so list cards show approval pills.
    enrichApprovalsForItems(items, host, 20);
  } catch (e) {
    if (slot.reqId !== reqId) return;
    slot.error = String(e?.message ?? e);
  } finally {
    if (slot.reqId === reqId) {
      slot.loading = false;
      bumpGit();
    }
  }
}

export async function enrichApprovalsForItems(items, hostname = "", limit = 20) {
  const host = hostname || getGitConfig().hostname || gitStore.auth.hostname;
  const todo = [];
  for (const it of items) {
    if (!it?.projectId || !it?.iid) continue;
    if (it.state !== "opened") continue;
    if (gitStore.approvals.has(it.key) || gitStore.approvalInFlight.has(it.key)) continue;
    todo.push(it);
    if (todo.length >= limit) break;
  }
  if (todo.length === 0) return;

  const CONCURRENCY = 5;
  let idx = 0;

  async function worker() {
    while (idx < todo.length) {
      const it = todo[idx++];
      gitStore.approvalInFlight.add(it.key);
      try {
        const raw = await runGlabApi(`projects/${it.projectId}/merge_requests/${it.iid}/approvals`, {
          hostname: it.hostname || host,
          timeout: 12000,
        });
        const appr = normalizeApprovals(raw);
        if (appr) {
          gitStore.approvals.set(it.key, appr);
          applyApprovalsToLists(it.key, appr);
        }
      } catch {
        // Non-fatal
      } finally {
        gitStore.approvalInFlight.delete(it.key);
      }
    }
  }

  const workers = [];
  for (let w = 0; w < Math.min(CONCURRENCY, todo.length); w++) workers.push(worker());
  await Promise.all(workers);
  bumpGit();
}

function applyApprovalsToLists(k, appr) {
  let changed = false;
  for (const tabs of gitStore.tabsBySource.values()) {
    for (const slot of Object.values(tabs)) {
      for (const it of slot.items) {
        if (it.key === k) {
          it.approvals = appr;
          changed = true;
        }
      }
    }
  }
  const det = gitStore.details.get(k);
  if (det) {
    det.approvals = appr;
    if (det.mr) det.mr.approvals = appr;
    changed = true;
  }
  if (changed) bumpGit();
}

export function findCachedMr(k) {
  const det = gitStore.details.get(k);
  if (det?.mr) return det.mr;
  for (const tabs of gitStore.tabsBySource.values()) {
    for (const slot of Object.values(tabs)) {
      const found = slot.items.find((it) => it.key === k);
      if (found) return found;
    }
  }
  return null;
}

function syncMrIntoLists(updated) {
  if (!updated?.key) return;
  for (const tabs of gitStore.tabsBySource.values()) {
    for (const slot of Object.values(tabs)) {
      for (let i = 0; i < slot.items.length; i++) {
        if (slot.items[i].key === updated.key) {
          slot.items[i] = { ...slot.items[i], ...updated };
        }
      }
    }
  }
}

// --- Full MR Detail (fetched when opening MR popup or after interactive actions) ---

async function fetchPaginated(endpointBase, host, maxPages = 3) {
  const all = [];
  for (let page = 1; page <= maxPages; page++) {
    const sep = endpointBase.includes("?") ? "&" : "?";
    const chunk = await runGlabApi(`${endpointBase}${sep}per_page=100&page=${page}`, {
      hostname: host,
      timeout: 25000,
    });
    if (!Array.isArray(chunk) || chunk.length === 0) break;
    all.push(...chunk);
    if (chunk.length < 100) break;
  }
  return all;
}

export async function fetchMrDetail(projectId, iid, hostname = "") {
  const host = hostname || getGitConfig().hostname || gitStore.auth.hostname || "gitlab.com";
  const k = `${host}::${projectId}#${iid}`;
  const prev = gitStore.details.get(k) ?? {
    mr: findCachedMr(k),
    approvals: gitStore.approvals.get(k) ?? null,
    discussions: [],
    diffs: [],
    at: 0,
    loading: false,
    error: null,
  };
  prev.loading = true;
  prev.error = null;
  gitStore.details.set(k, prev);
  bumpGit();

  try {
    await checkGitAuth(false, host);
    const base = `projects/${projectId}/merge_requests/${iid}`;

    const [mrRaw, apprRaw, discRaw, diffRaw] = await Promise.all([
      runGlabApi(base, { hostname: host, timeout: 25000 }),
      runGlabApi(`${base}/approvals`, { hostname: host, timeout: 15000 }).catch(() => null),
      fetchPaginated(`${base}/discussions`, host, 3).catch(() => []),
      fetchPaginated(`${base}/diffs`, host, 3).catch(() => []),
    ]);

    const approvals = normalizeApprovals(apprRaw);
    if (approvals) gitStore.approvals.set(k, approvals);

    const mr = normalizeMr(mrRaw, host);
    if (approvals) mr.approvals = approvals;

    const discussions = (Array.isArray(discRaw) ? discRaw : []).map((d) => {
      const notes = (Array.isArray(d.notes) ? d.notes : []).map((n) => ({
        id: n.id,
        author: normUser(n.author),
        body: n.body ?? "",
        system: Boolean(n.system),
        resolvable: Boolean(n.resolvable),
        resolved: Boolean(n.resolved),
        resolvedBy: normUser(n.resolved_by),
        createdAt: n.created_at ?? null,
        updatedAt: n.updated_at ?? null,
        position: n.position
          ? {
              oldPath: n.position.old_path ?? "",
              newPath: n.position.new_path ?? "",
              oldLine: n.position.old_line ?? null,
              newLine: n.position.new_line ?? null,
            }
          : null,
      }));
      const first = notes[0];
      const resolvable = notes.some((n) => n.resolvable);
      const resolved = resolvable && notes.filter((n) => n.resolvable).every((n) => n.resolved);
      return {
        id: String(d.id ?? ""),
        individual: Boolean(d.individual_note),
        systemOnly: notes.length > 0 && notes.every((n) => n.system),
        resolvable,
        resolved,
        position: first?.position ?? null,
        notes,
      };
    });

    const diffs = (Array.isArray(diffRaw) ? diffRaw : []).map((f) => {
      const parsed = parseGitLabDiff(f.diff || "");
      const letter = f.new_file ? "A" : f.deleted_file ? "D" : f.renamed_file ? "R" : "M";
      return {
        oldPath: f.old_path || f.new_path || "",
        newPath: f.new_path || f.old_path || "",
        path: f.new_path || f.old_path || "",
        letter,
        newFile: Boolean(f.new_file),
        deletedFile: Boolean(f.deleted_file),
        renamedFile: Boolean(f.renamed_file),
        tooLarge: Boolean(f.too_large),
        generated: Boolean(f.generated_file),
        binary: !f.diff && !f.too_large && !f.renamed_file,
        add: parsed.add,
        del: parsed.del,
        lines: parsed.lines,
      };
    });

    const detail = {
      mr,
      approvals,
      discussions,
      diffs,
      at: Date.now(),
      loading: false,
      error: null,
    };
    gitStore.details.set(k, detail);
    syncMrIntoLists(mr);
    bumpGit();
    return detail;
  } catch (e) {
    prev.loading = false;
    prev.error = String(e?.message ?? e);
    gitStore.details.set(k, prev);
    bumpGit();
    return prev;
  }
}

// --- Interactive MR Actions (Approve / Unapprove / Comment / Reply / Resolve) ---

export async function toggleApproveMr(projectId, iid, shouldApprove, hostname = "") {
  const host = hostname || getGitConfig().hostname || gitStore.auth.hostname;
  const action = shouldApprove ? "approve" : "unapprove";
  await runGlabApi(`projects/${projectId}/merge_requests/${iid}/${action}`, {
    hostname: host,
    method: "POST",
    timeout: 20000,
  });
  await fetchMrDetail(projectId, iid, host);
}

export async function postMrComment(projectId, iid, body, hostname = "") {
  const text = String(body ?? "").trim();
  if (!text) return;
  const host = hostname || getGitConfig().hostname || gitStore.auth.hostname;
  await runGlabApi(`projects/${projectId}/merge_requests/${iid}/notes`, {
    hostname: host,
    method: "POST",
    fields: [{ key: "body", value: text, raw: true }],
    timeout: 20000,
  });
  await fetchMrDetail(projectId, iid, host);
}

export async function replyMrDiscussion(projectId, iid, discussionId, body, hostname = "") {
  const text = String(body ?? "").trim();
  if (!text || !discussionId) return;
  const host = hostname || getGitConfig().hostname || gitStore.auth.hostname;
  await runGlabApi(
    `projects/${projectId}/merge_requests/${iid}/discussions/${encodeURIComponent(discussionId)}/notes`,
    {
      hostname: host,
      method: "POST",
      fields: [{ key: "body", value: text, raw: true }],
      timeout: 20000,
    }
  );
  await fetchMrDetail(projectId, iid, host);
}

export async function setDiscussionResolved(projectId, iid, discussionId, resolved, hostname = "") {
  if (!discussionId) return;
  const host = hostname || getGitConfig().hostname || gitStore.auth.hostname;
  await runGlabApi(
    `projects/${projectId}/merge_requests/${iid}/discussions/${encodeURIComponent(discussionId)}`,
    {
      hostname: host,
      method: "PUT",
      fields: [{ key: "resolved", value: resolved ? "true" : "false", raw: false }],
      timeout: 20000,
    }
  );
  await fetchMrDetail(projectId, iid, host);
}

export async function openUrlInBrowser(url) {
  if (!url) return;
  await exec("open", [url], { cwd: home(), timeout: 8000 }).catch(() => null);
}

export async function copyText(text, label = "Copied") {
  await exec("sh", ["-c", 'printf %s "$1" | pbcopy', "_", String(text ?? "")], {
    cwd: home(),
    timeout: 5000,
  }).catch(() => null);
  notify({ title: label, body: String(text ?? ""), level: "info", timeout: 1800 });
}

// --- Unified Diff Parser for GitLab MR File Diffs ---

export function parseGitLabDiff(diffText) {
  const lines = [];
  let add = 0;
  let del = 0;
  if (!diffText) return { lines, add, del };

  const rawLines = String(diffText).replace(/\r\n/g, "\n").split("\n");
  let a = 0;
  let b = 0;
  let inHunk = false;

  for (const l of rawLines) {
    if (l.startsWith("@@")) {
      const m = l.match(/@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
      if (m) {
        a = Number(m[1]);
        b = Number(m[2]);
        inHunk = true;
        lines.push({ t: "hunk", text: l });
      }
      continue;
    }
    if (!inHunk) continue;
    if (l.startsWith("\\ No newline")) continue;
    if (l.startsWith("+")) {
      lines.push({ t: "add", a: null, b: b++, text: l.slice(1) });
      add++;
    } else if (l.startsWith("-")) {
      lines.push({ t: "del", a: a++, b: null, text: l.slice(1) });
      del++;
    } else if (l.startsWith(" ")) {
      lines.push({ t: "ctx", a: a++, b: b++, text: l.slice(1) });
    }
  }

  return { lines, add, del };
}

// --- Display / Status Helpers (Gruvbox palette) ---

export function mrStateBadge(mr) {
  if (!mr) return { label: "OPEN", fg: "#b8bb26", bg: "#b8bb261f", border: "#b8bb2655" };
  if (mr.state === "merged") return { label: "MERGED", fg: "#d3869b", bg: "#d3869b22", border: "#d3869b66" };
  if (mr.state === "closed") return { label: "CLOSED", fg: "#fb4934", bg: "#fb493420", border: "#fb493455" };
  if (mr.draft) return { label: "DRAFT", fg: "#fabd2f", bg: "#fabd2f1e", border: "#fabd2f55" };
  return { label: "OPEN", fg: "#b8bb26", bg: "#b8bb261f", border: "#b8bb2655" };
}

export function mergeReadinessInfo(mr) {
  if (!mr) return { label: "Unknown", fg: "#928374", bg: "#3c3836", border: "#504945" };
  if (mr.state === "merged") return { label: "Merged", fg: "#d3869b", bg: "#d3869b1e", border: "#d3869b55" };
  if (mr.state === "closed") return { label: "Closed", fg: "#928374", bg: "#3c3836", border: "#504945" };

  const d = String(mr.detailedMergeStatus || "").toLowerCase();
  if (mr.hasConflicts || d === "conflict") {
    return { label: "Merge conflicts", fg: "#fb4934", bg: "#fb493422", border: "#fb493466" };
  }
  if (mr.draft || d === "draft_status") {
    return { label: "Draft (not ready)", fg: "#fabd2f", bg: "#fabd2f1e", border: "#fabd2f55" };
  }
  if (mr.blockingDiscussionsResolved === false || d === "discussions_not_resolved") {
    return { label: "Unresolved threads", fg: "#fe8019", bg: "#fe801922", border: "#fe801966" };
  }
  if (d === "not_approved") {
    return { label: "Needs approvals", fg: "#fabd2f", bg: "#fabd2f1e", border: "#fabd2f55" };
  }
  if (d === "ci_still_running") {
    return { label: "Pipeline running", fg: "#83a598", bg: "#83a59822", border: "#83a59866" };
  }
  if (d === "ci_must_pass") {
    return { label: "Pipeline must pass", fg: "#fb4934", bg: "#fb493422", border: "#fb493466" };
  }
  if (d === "need_rebase") {
    return { label: "Needs rebase", fg: "#fe8019", bg: "#fe801922", border: "#fe801966" };
  }
  if (d === "checking" || d === "unchecked" || d === "preparing") {
    return { label: "Checking mergeability…", fg: "#83a598", bg: "#83a59820", border: "#83a59855" };
  }
  if (d === "mergeable" || mr.mergeStatus === "can_be_merged") {
    return { label: "Ready to merge", fg: "#b8bb26", bg: "#b8bb2622", border: "#b8bb2666" };
  }
  const pretty = d ? d.replace(/_/g, " ") : mr.mergeStatus || "Unknown";
  return { label: pretty, fg: "#d5c4a1", bg: "#3c3836", border: "#504945" };
}

export function approvalSummaryInfo(appr) {
  if (!appr) return null;
  const count = appr.approvedBy.length;
  if (appr.approved || (appr.required === 0 && count > 0)) {
    const label = appr.required > 0 ? `Approved ${count}/${appr.required}` : `Approved (${count})`;
    return { label, fg: "#b8bb26", bg: "#b8bb2622", border: "#b8bb2666", ok: true };
  }
  if (appr.left > 0) {
    return {
      label: `Needs ${appr.left} approval${appr.left > 1 ? "s" : ""} (${count}/${appr.required})`,
      shortLabel: `${count}/${appr.required} appr`,
      fg: "#fabd2f",
      bg: "#fabd2f1e",
      border: "#fabd2f55",
      ok: false,
    };
  }
  return { label: "No approvals yet", shortLabel: "0 appr", fg: "#928374", bg: "#3c3836", border: "#504945", ok: false };
}

export function pipelineStyle(status) {
  const s = String(status || "").toLowerCase();
  if (s === "success") return { label: "Pipeline passed", fg: "#b8bb26", bg: "#b8bb2620", border: "#b8bb2655" };
  if (s === "failed") return { label: "Pipeline failed", fg: "#fb4934", bg: "#fb493420", border: "#fb493455" };
  if (s === "running" || s === "pending" || s === "created") {
    return { label: `Pipeline ${s}`, fg: "#83a598", bg: "#83a59820", border: "#83a59855" };
  }
  if (s === "canceled" || s === "skipped" || s === "manual") {
    return { label: `Pipeline ${s}`, fg: "#fabd2f", bg: "#fabd2f1e", border: "#fabd2f55" };
  }
  return { label: s || "No pipeline", fg: "#928374", bg: "#3c3836", border: "#504945" };
}

export function matchesMrSearch(mr, query) {
  const q = String(query ?? "").trim().toLowerCase();
  if (!q) return true;
  const hay = `!${mr.iid} ${mr.title} ${mr.repoName} ${mr.repoPath} ${mr.sourceBranch} ${mr.targetBranch} ${mr.author?.name ?? ""} ${mr.author?.username ?? ""} ${(mr.labels ?? []).join(" ")}`.toLowerCase();
  return hay.includes(q);
}

export function formatIsoDate(iso) {
  if (!iso) return "—";
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    return d.toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    return String(iso);
  }
}

export function shortRelIso(iso) {
  if (!iso) return "";
  try {
    const ms = Date.now() - new Date(iso).getTime();
    if (Number.isNaN(ms) || ms < 0) return "";
    const s = Math.floor(ms / 1000);
    if (s < 60) return "now";
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h}h`;
    const d = Math.floor(h / 24);
    if (d < 30) return `${d}d`;
    return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  } catch {
    return "";
  }
}
