// Read/write Jira Cloud integration via `acli` CLI (manual refresh + on-open/edit only).
// Zero personal or company identifiers are stored in source; per-device board config lives in
// untracked localStorage + shared state.
import { exec, home, shared, setShared, notify } from "herdr";

const CONFIG_STORAGE_KEY = "cockpit.jira.config";
const CONFIG_SHARED_KEY = "cockpit.jiraConfig";
const REV_KEY = "cockpit.jiraRev";

const DEFAULT_CONFIG = {
  boardUrl: "",
  boardId: null,
  boardName: "",
  projectKey: "",
  site: "",
  scopeToProject: true,
};

export const DEFAULT_FILTERS = {
  people: [],     // displayName or "__unassigned__" or "__me__"
  statuses: [],   // status name
  sprints: [],    // String(sprintId) or "backlog"
  priorities: [], // priority name
  types: [],      // issueType name
};

// Shared in-memory store across all copies of the cockpit mod.
export const jiraStore = {
  rev: 0,
  auth: { checked: false, authenticated: false, site: "", email: "", error: null },
  config: null,
  sprints: [], // [{ id, name, state, startDate, endDate, goal }]
  sprintsAt: 0,
  boardPeopleAt: 0,
  tabs: {
    my: { items: [], groups: [], at: 0, loading: false, error: null },
    created: { items: [], groups: [], at: 0, loading: false, error: null },
    team: { items: [], groups: [], at: 0, loading: false, error: null },
  },
  details: new Map(),      // key -> { issue, rawDesc, plainDesc, hasComplexAdf, comments, at, loading, error }
  parentCache: new Map(),  // key -> { key, summary, issueType } | null
  parentInFlight: new Set(),
  editorOverlayId: null,
  editorPos: null,         // { x, y } clamped window pixel position
  editorDrafts: new Map(), // key -> unsaved draft snapshot
  facets: {
    people: new Map(),     // displayName -> { id, displayName, email, accountId }
    statuses: new Map(),   // name -> { name, category }
    priorities: new Set(),
    types: new Set(),
  },
  filters: {
    people: [],
    statuses: [],
    sprints: [],
    priorities: [],
    types: [],
  },
};

export function bumpJira() {
  jiraStore.rev += 1;
  setShared(REV_KEY, jiraStore.rev);
}

// Parse one OR multiple concatenated JSON objects/arrays (`acli jira sprint list-workitems --json`
// emits one JSON object per 30-item page back-to-back without wrapping in an array!).
export function parseJsonStream(raw) {
  const s = String(raw ?? "");
  const results = [];
  let i = 0;
  const n = s.length;

  while (i < n) {
    while (i < n && s[i] !== "{" && s[i] !== "[") i++;
    if (i >= n) break;
    const start = i;
    let depth = 0;
    let inStr = false;
    let esc = false;

    while (i < n) {
      const ch = s[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
      } else {
        if (ch === '"') inStr = true;
        else if (ch === "{" || ch === "[") depth++;
        else if (ch === "}" || ch === "]") {
          depth--;
          if (depth === 0) {
            i++;
            try {
              results.push(JSON.parse(s.slice(start, i)));
            } catch {
              // skip malformed chunk
            }
            break;
          }
        }
      }
      i++;
    }
    if (depth !== 0) break;
  }

  return results;
}

function parseJson(raw) {
  const items = parseJsonStream(raw);
  return items.length > 0 ? items[0] : null;
}

async function runAcli(args, timeout = 25000) {
  const r = await exec("acli", args, { cwd: home(), timeout });
  if (r.code !== 0) {
    const msg = (r.stderr || r.stdout || `acli exited ${r.code}`).trim().replace(/^✗\s*Error:\s*/i, "");
    throw new Error(msg);
  }
  return r.stdout ?? "";
}

// --- Per-device Config (localStorage + shared state; never in git) ---

export function getJiraConfig() {
  if (jiraStore.config) return jiraStore.config;
  const fromShared = shared(CONFIG_SHARED_KEY);
  if (fromShared && typeof fromShared === "object") {
    jiraStore.config = { ...DEFAULT_CONFIG, ...fromShared };
    return jiraStore.config;
  }
  try {
    const raw = localStorage.getItem(CONFIG_STORAGE_KEY);
    if (raw) {
      jiraStore.config = { ...DEFAULT_CONFIG, ...JSON.parse(raw) };
      setShared(CONFIG_SHARED_KEY, jiraStore.config);
      return jiraStore.config;
    }
  } catch {
    // ignore storage errors
  }
  jiraStore.config = { ...DEFAULT_CONFIG };
  return jiraStore.config;
}

export function saveJiraConfig(next) {
  const merged = { ...DEFAULT_CONFIG, ...getJiraConfig(), ...next };
  jiraStore.config = merged;
  try {
    localStorage.setItem(CONFIG_STORAGE_KEY, JSON.stringify(merged));
  } catch {
    // ignore storage errors
  }
  setShared(CONFIG_SHARED_KEY, merged);
  bumpJira();
  return merged;
}

export function clearJiraConfig() {
  jiraStore.config = { ...DEFAULT_CONFIG };
  jiraStore.sprints = [];
  jiraStore.sprintsAt = 0;
  jiraStore.boardPeopleAt = 0;
  for (const k of Object.keys(jiraStore.tabs)) {
    jiraStore.tabs[k] = { items: [], groups: [], at: 0, loading: false, error: null };
  }
  try {
    localStorage.removeItem(CONFIG_STORAGE_KEY);
  } catch {
    // ignore
  }
  setShared(CONFIG_SHARED_KEY, jiraStore.config);
  bumpJira();
}

export function parseBoardInput(input) {
  const raw = String(input ?? "").trim();
  if (!raw) return { boardUrl: "", site: "", boardId: null, projectKey: "" };

  let site = "";
  let boardId = null;
  let projectKey = "";

  const hostMatch = raw.match(/^https?:\/\/([^/\s?#]+)/i);
  if (hostMatch) site = hostMatch[1].toLowerCase();

  const boardMatch = raw.match(/\/boards\/(\d+)/i) || raw.match(/[?&]rapidView=(\d+)/i);
  if (boardMatch) boardId = Number(boardMatch[1]);

  const projMatch =
    raw.match(/\/projects\/([A-Za-z][A-Za-z0-9_]*)/i) ||
    raw.match(/[?&]projectKey=([A-Za-z][A-Za-z0-9_]*)/i);
  if (projMatch) projectKey = projMatch[1].toUpperCase();

  if (!boardId && /^\d+$/.test(raw)) {
    boardId = Number(raw);
  } else if (!boardId && !projectKey && /^[A-Za-z][A-Za-z0-9_]{1,15}$/.test(raw)) {
    projectKey = raw.toUpperCase();
  }

  return { boardUrl: raw, site, boardId, projectKey };
}

export async function checkAuth(force = false) {
  if (jiraStore.auth.checked && !force) return jiraStore.auth;
  try {
    const out = await runAcli(["jira", "auth", "status"], 10000);
    const siteMatch = out.match(/Site:\s*(\S+)/i);
    const emailMatch = out.match(/Email:\s*(\S+)/i);
    const ok = /Authenticated/i.test(out) && !/Not authenticated/i.test(out);
    jiraStore.auth = {
      checked: true,
      authenticated: ok,
      site: siteMatch?.[1]?.trim() ?? "",
      email: emailMatch?.[1]?.trim() ?? "",
      error: ok ? null : "Run `acli jira auth login` in a terminal to sign in.",
    };
  } catch (e) {
    jiraStore.auth = {
      checked: true,
      authenticated: false,
      site: "",
      email: "",
      error: String(e?.message ?? e),
    };
  }
  bumpJira();
  return jiraStore.auth;
}

export async function configureBoardFromInput(rawInput, scopeToProject = true) {
  const auth = await checkAuth(false);
  const parsed = parseBoardInput(rawInput);

  let boardId = parsed.boardId;
  let boardName = "";
  let projectKey = parsed.projectKey;
  let site = parsed.site || auth.site || getJiraConfig().site || "";

  if (!boardId && projectKey) {
    const out = await runAcli(["jira", "board", "search", "--project", projectKey, "--limit", "10", "--json"]);
    const data = parseJson(out);
    const values = data?.values ?? [];
    const pick = values.find((b) => b.type === "scrum") ?? values[0];
    if (pick) {
      boardId = Number(pick.id);
      boardName = pick.name ?? "";
    }
  } else if (boardId) {
    const out = await runAcli(["jira", "board", "get", "--id", String(boardId), "--json"]);
    const info = parseJson(out);
    if (info) {
      boardName = info.name ?? "";
      if (!projectKey && info.location) {
        const m = String(info.location).match(/\(([A-Za-z][A-Za-z0-9_]*)\)\s*$/);
        if (m) projectKey = m[1].toUpperCase();
      }
    }
  }

  const cfg = saveJiraConfig({
    boardUrl: parsed.boardUrl,
    boardId,
    boardName,
    projectKey,
    site,
    scopeToProject,
  });
  jiraStore.sprints = [];
  jiraStore.sprintsAt = 0;
  jiraStore.boardPeopleAt = 0;
  return cfg;
}

// --- Issue Normalization & Facet Collection ---

function normalizeUser(u) {
  if (!u || typeof u !== "object") return null;
  const displayName = u.displayName || u.emailAddress || u.accountId || "";
  if (!displayName) return null;
  return {
    accountId: u.accountId ?? "",
    displayName,
    email: u.emailAddress ?? "",
  };
}

function normalizeParent(p) {
  if (!p || typeof p !== "object" || !p.key) return null;
  return {
    key: p.key,
    summary: p.fields?.summary ?? p.key,
    issueType: p.fields?.issuetype?.name ?? "Epic",
  };
}

export function normalizeIssue(raw, sprintMeta = null) {
  const f = raw?.fields ?? {};
  const statusObj = f.status ?? {};
  const key = raw?.key ?? "";
  let epic = normalizeParent(f.parent);
  if (epic) {
    jiraStore.parentCache.set(key, epic);
  } else if (jiraStore.parentCache.has(key)) {
    epic = jiraStore.parentCache.get(key);
  }

  const issue = {
    key,
    id: raw?.id ?? "",
    summary: f.summary ?? "",
    status: statusObj.name ?? "Unknown",
    statusCategory: statusObj.statusCategory?.key ?? "new",
    assignee: normalizeUser(f.assignee),
    reporter: normalizeUser(f.reporter),
    priority: f.priority?.name ?? "",
    issueType: f.issuetype?.name ?? "",
    labels: Array.isArray(f.labels) ? [...f.labels] : [],
    created: f.created ?? null,
    updated: f.updated ?? null,
    epic,
    sprintId: sprintMeta?.id ?? null,
    sprintName: sprintMeta?.name ?? null,
    sprintState: sprintMeta?.state ?? null,
  };
  recordFacets(issue);
  return issue;
}

function recordPerson(u) {
  if (!u || !u.displayName) return;
  const k = u.displayName;
  const prev = jiraStore.facets.people.get(k);
  jiraStore.facets.people.set(k, {
    id: k,
    displayName: u.displayName,
    email: u.email || prev?.email || "",
    accountId: u.accountId || prev?.accountId || "",
  });
}

function recordFacets(issue) {
  if (issue.status) {
    jiraStore.facets.statuses.set(issue.status, {
      name: issue.status,
      category: issue.statusCategory || "new",
    });
  }
  if (issue.priority) jiraStore.facets.priorities.add(issue.priority);
  if (issue.issueType) jiraStore.facets.types.add(issue.issueType);
  if (issue.assignee) recordPerson(issue.assignee);
  if (issue.reporter) recordPerson(issue.reporter);
}

function parseIssueList(stdout, sprintMeta = null) {
  const chunks = parseJsonStream(stdout);
  const rawList = [];
  for (const data of chunks) {
    if (Array.isArray(data)) rawList.push(...data);
    else if (Array.isArray(data?.issues)) rawList.push(...data.issues);
  }
  return rawList.filter((x) => x?.key).map((x) => normalizeIssue(x, sprintMeta));
}

// --- Sprint, Board People, & Parent Epic Enrichment ---

export async function fetchBoardSprints(boardId) {
  if (!boardId) return [];
  const out = await runAcli([
    "jira",
    "board",
    "list-sprints",
    "--id",
    String(boardId),
    "--state",
    "active,future",
    "--json",
  ]);
  const data = parseJson(out);
  const list = Array.isArray(data?.sprints) ? data.sprints : Array.isArray(data) ? data : [];
  const active = list.filter((s) => s.state === "active");
  const future = list.filter((s) => s.state !== "active");
  const sorted = [...active, ...future];
  jiraStore.sprints = sorted;
  jiraStore.sprintsAt = Date.now();
  return sorted;
}

// Populate People & Status facets across the entire board/project so everyone on the board
// appears in the People dropdown even before loading the Team tab.
export async function fetchBoardDirectory(cfg) {
  if (!cfg?.projectKey) return;
  try {
    const out = await runAcli([
      "jira",
      "workitem",
      "search",
      "--jql",
      `project = ${cfg.projectKey} AND assignee is not EMPTY ORDER BY updated DESC`,
      "--fields",
      "assignee,status",
      "--limit",
      "100",
      "--json",
    ]);
    const chunks = parseJsonStream(out);
    for (const data of chunks) {
      const arr = Array.isArray(data) ? data : Array.isArray(data?.issues) ? data.issues : [];
      for (const raw of arr) {
        const u = normalizeUser(raw?.fields?.assignee);
        if (u) recordPerson(u);
        const st = raw?.fields?.status;
        if (st?.name) {
          jiraStore.facets.statuses.set(st.name, {
            name: st.name,
            category: st.statusCategory?.key ?? "new",
          });
        }
      }
    }
    jiraStore.boardPeopleAt = Date.now();
    bumpJira();
  } catch {
    // Non-fatal: tab tickets still populate facets
  }
}

// Enrich Epic/Parent names in parallel batches (since `acli` search/sprint list omits `parent`).
// Cached per ticket key so each ticket is fetched at most once per session.
export async function enrichParentsForItems(items, limit = 60) {
  const todo = [];
  const seen = new Set();
  for (const it of items) {
    if (!it?.key || seen.has(it.key)) continue;
    seen.add(it.key);
    if (jiraStore.parentCache.has(it.key) || jiraStore.parentInFlight.has(it.key)) continue;
    todo.push(it.key);
    if (todo.length >= limit) break;
  }
  if (todo.length === 0) return;

  const CONCURRENCY = 6;
  let idx = 0;

  async function worker() {
    while (idx < todo.length) {
      const key = todo[idx++];
      jiraStore.parentInFlight.add(key);
      try {
        const out = await runAcli(["jira", "workitem", "view", key, "--fields", "parent", "--json"], 12000);
        const raw = parseJson(out);
        const epic = normalizeParent(raw?.fields?.parent);
        jiraStore.parentCache.set(key, epic);
        if (epic) applyEpicToLists(key, epic);
      } catch {
        // Leave uncached so a later manual refresh can retry
      } finally {
        jiraStore.parentInFlight.delete(key);
      }
    }
  }

  const workers = [];
  for (let w = 0; w < Math.min(CONCURRENCY, todo.length); w++) {
    workers.push(worker());
  }
  await Promise.all(workers);
  bumpJira();
}

function applyEpicToLists(key, epic) {
  let changed = false;
  for (const slot of Object.values(jiraStore.tabs)) {
    for (const it of slot.items) {
      if (it.key === key && it.epic?.key !== epic?.key) {
        it.epic = epic;
        changed = true;
      }
    }
    for (const g of slot.groups) {
      for (const it of g.items) {
        if (it.key === key && it.epic?.key !== epic?.key) {
          it.epic = epic;
          changed = true;
        }
      }
    }
  }
  const det = jiraStore.details.get(key);
  if (det?.issue && det.issue.epic?.key !== epic?.key) {
    det.issue.epic = epic;
    changed = true;
  }
  if (changed) bumpJira();
}

function projectClause(cfg) {
  if (cfg.scopeToProject && cfg.projectKey) return `project = ${cfg.projectKey} AND `;
  return "";
}

export async function refreshTab(tabKey) {
  const slot = jiraStore.tabs[tabKey];
  if (!slot || slot.loading) return;

  slot.loading = true;
  slot.error = null;
  bumpJira();

  try {
    const auth = await checkAuth(false);
    if (!auth.authenticated) {
      throw new Error(auth.error || "Not authenticated with Jira via `acli`.");
    }
    const cfg = getJiraConfig();

    // Also pull full board teammate/status directory in parallel on manual refresh.
    const directoryTask = cfg.projectKey ? fetchBoardDirectory(cfg) : Promise.resolve();

    if (tabKey === "created") {
      const jql = `${projectClause(cfg)}reporter = currentUser() ORDER BY created DESC`;
      const out = await runAcli([
        "jira",
        "workitem",
        "search",
        "--jql",
        jql,
        "--limit",
        "50",
        "--json",
      ]);
      const items = parseIssueList(out, null);
      slot.items = items;
      slot.groups = [
        {
          id: "created",
          name: "Recently Created by Me",
          state: "recent",
          items,
        },
      ];
      slot.at = Date.now();
      await directoryTask;
      enrichParentsForItems(items, 50);
      return;
    }

    if (tabKey === "my") {
      if (cfg.boardId) {
        const sprints = await fetchBoardSprints(cfg.boardId);
        const targetSprints = sprints.slice(0, 6);
        const sprintResults = await Promise.all(
          targetSprints.map(async (sp) => {
            try {
              const out = await runAcli([
                "jira",
                "sprint",
                "list-workitems",
                "--board",
                String(cfg.boardId),
                "--sprint",
                String(sp.id),
                "--jql",
                "assignee = currentUser()",
                "--fields",
                "key,issuetype,summary,assignee,priority,status",
                "--limit",
                "100",
                "--json",
              ]);
              return { sprint: sp, items: parseIssueList(out, sp) };
            } catch {
              return { sprint: sp, items: [] };
            }
          })
        );

        let backlogItems = [];
        try {
          const jql = `${projectClause(cfg)}assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC`;
          const out = await runAcli([
            "jira",
            "workitem",
            "search",
            "--jql",
            jql,
            "--limit",
            "50",
            "--json",
          ]);
          backlogItems = parseIssueList(out, { id: "backlog", name: "Backlog / No Sprint", state: "backlog" });
        } catch {
          backlogItems = [];
        }

        const seen = new Set();
        const groups = [];
        const all = [];

        for (const { sprint, items } of sprintResults) {
          const deduped = [];
          for (const it of items) {
            if (seen.has(it.key)) continue;
            seen.add(it.key);
            deduped.push(it);
            all.push(it);
          }
          if (deduped.length > 0 || sprint.state === "active") {
            groups.push({
              id: String(sprint.id),
              name: sprint.name,
              state: sprint.state,
              startDate: sprint.startDate,
              endDate: sprint.endDate,
              items: deduped,
            });
          }
        }

        const remaining = [];
        for (const it of backlogItems) {
          if (seen.has(it.key)) continue;
          seen.add(it.key);
          remaining.push(it);
          all.push(it);
        }
        if (remaining.length > 0) {
          groups.push({
            id: "backlog",
            name: "Backlog / No Sprint",
            state: "backlog",
            items: remaining,
          });
        }

        slot.items = all;
        slot.groups = groups;
        slot.at = Date.now();
        await directoryTask;
        enrichParentsForItems(all, 60);
        return;
      }

      const jql = `${projectClause(cfg)}assignee = currentUser() ORDER BY updated DESC`;
      const out = await runAcli([
        "jira",
        "workitem",
        "search",
        "--jql",
        jql,
        "--limit",
        "50",
        "--json",
      ]);
      const items = parseIssueList(out, { id: "backlog", name: "Assigned to Me", state: "backlog" });
      slot.items = items;
      slot.groups = [
        {
          id: "backlog",
          name: "Assigned to Me",
          state: "backlog",
          items,
        },
      ];
      slot.at = Date.now();
      await directoryTask;
      enrichParentsForItems(items, 50);
      return;
    }

    if (tabKey === "team") {
      if (cfg.boardId) {
        const sprints = await fetchBoardSprints(cfg.boardId);
        const targetSprints = sprints.slice(0, 4);
        const sprintResults = await Promise.all(
          targetSprints.map(async (sp) => {
            try {
              const out = await runAcli(
                [
                  "jira",
                  "sprint",
                  "list-workitems",
                  "--board",
                  String(cfg.boardId),
                  "--sprint",
                  String(sp.id),
                  "--fields",
                  "key,issuetype,summary,assignee,priority,status",
                  "--limit",
                  "150",
                  "--paginate",
                  "--json",
                ],
                35000
              );
              return { sprint: sp, items: parseIssueList(out, sp) };
            } catch {
              return { sprint: sp, items: [] };
            }
          })
        );

        const seen = new Set();
        const groups = [];
        const all = [];
        for (const { sprint, items } of sprintResults) {
          const deduped = [];
          for (const it of items) {
            if (seen.has(it.key)) continue;
            seen.add(it.key);
            deduped.push(it);
            all.push(it);
          }
          groups.push({
            id: String(sprint.id),
            name: sprint.name,
            state: sprint.state,
            startDate: sprint.startDate,
            endDate: sprint.endDate,
            items: deduped,
          });
        }
        slot.items = all;
        slot.groups = groups;
        slot.at = Date.now();
        await directoryTask;
        // Enrich active sprint tickets first (up to 90 tickets) without blocking render.
        enrichParentsForItems(all, 90);
        return;
      }

      if (cfg.projectKey) {
        const out = await runAcli([
          "jira",
          "workitem",
          "search",
          "--jql",
          `project = ${cfg.projectKey} ORDER BY updated DESC`,
          "--limit",
          "60",
          "--json",
        ]);
        const items = parseIssueList(out, { id: "backlog", name: `${cfg.projectKey} Recent`, state: "backlog" });
        slot.items = items;
        slot.groups = [{ id: "backlog", name: `${cfg.projectKey} Recent`, state: "backlog", items }];
        slot.at = Date.now();
        await directoryTask;
        enrichParentsForItems(items, 60);
        return;
      }

      throw new Error("Paste a Jira Board URL in Board Settings to load sprint/team tickets.");
    }
  } catch (e) {
    slot.error = String(e?.message ?? e);
  } finally {
    slot.loading = false;
    bumpJira();
  }
}

// --- Full Ticket Detail (fetched when opening editor or after editing) ---

export async function fetchTicketDetail(key) {
  if (!key) return null;
  const prev = jiraStore.details.get(key) ?? {
    issue: findCachedIssue(key),
    rawDesc: null,
    plainDesc: "",
    hasComplexAdf: false,
    comments: [],
    at: 0,
    loading: false,
    error: null,
  };
  prev.loading = true;
  prev.error = null;
  jiraStore.details.set(key, prev);
  bumpJira();

  try {
    await checkAuth(false);
    const [viewOut, commentOut] = await Promise.all([
      runAcli([
        "jira",
        "workitem",
        "view",
        key,
        "--fields",
        "summary,status,assignee,reporter,priority,issuetype,created,updated,labels,parent,description",
        "--json",
      ]),
      runAcli(["jira", "workitem", "comment", "list", "--key", key, "--limit", "50", "--json"]).catch(() => ""),
    ]);

    const raw = parseJson(viewOut);
    if (!raw?.key) throw new Error(`Could not load ${key}`);
    const existing = findCachedIssue(key);
    const sprintMeta = existing?.sprintId
      ? { id: existing.sprintId, name: existing.sprintName, state: existing.sprintState }
      : null;
    const issue = normalizeIssue(raw, sprintMeta);
    const rawDesc = raw?.fields?.description ?? null;
    const plainDesc = adfToMarkdown(rawDesc);
    const hasComplexAdf = adfHasNonMarkdownBlocks(rawDesc);

    const parsedComments = parseJson(commentOut);
    const rawComments = Array.isArray(parsedComments?.comments)
      ? parsedComments.comments
      : Array.isArray(parsedComments)
      ? parsedComments
      : [];
    const comments = rawComments.map((c) => ({
      id: c.id ?? "",
      author: c.author?.displayName ?? c.author?.emailAddress ?? "Unknown",
      created: c.created ?? "",
      updated: c.updated ?? "",
      text: typeof c.body === "string" ? c.body : adfToMarkdown(c.body),
    }));

    const detail = {
      issue,
      rawDesc,
      plainDesc,
      hasComplexAdf,
      comments,
      at: Date.now(),
      loading: false,
      error: null,
    };
    jiraStore.details.set(key, detail);
    syncIssueIntoLists(issue);
    bumpJira();
    return detail;
  } catch (e) {
    prev.loading = false;
    prev.error = String(e?.message ?? e);
    jiraStore.details.set(key, prev);
    bumpJira();
    return prev;
  }
}

export function findCachedIssue(key) {
  for (const slot of Object.values(jiraStore.tabs)) {
    const found = slot.items.find((it) => it.key === key);
    if (found) return found;
  }
  return jiraStore.details.get(key)?.issue ?? null;
}

function syncIssueIntoLists(updated) {
  if (!updated?.key) return;
  for (const slot of Object.values(jiraStore.tabs)) {
    for (let i = 0; i < slot.items.length; i++) {
      if (slot.items[i].key === updated.key) {
        slot.items[i] = {
          ...slot.items[i],
          summary: updated.summary,
          status: updated.status,
          statusCategory: updated.statusCategory,
          assignee: updated.assignee,
          priority: updated.priority || slot.items[i].priority,
          issueType: updated.issueType || slot.items[i].issueType,
          labels: updated.labels,
          epic: updated.epic ?? slot.items[i].epic,
        };
      }
    }
    for (const g of slot.groups) {
      for (let i = 0; i < g.items.length; i++) {
        if (g.items[i].key === updated.key) {
          g.items[i] = {
            ...g.items[i],
            summary: updated.summary,
            status: updated.status,
            statusCategory: updated.statusCategory,
            assignee: updated.assignee,
            priority: updated.priority || g.items[i].priority,
            issueType: updated.issueType || g.items[i].issueType,
            labels: updated.labels,
            epic: updated.epic ?? g.items[i].epic,
          };
        }
      }
    }
  }
}

// --- Edit / Transition / Comment Actions ---

export async function editTicketFields(key, changes) {
  const args = ["jira", "workitem", "edit", "--key", key, "--yes"];
  let hasEdit = false;

  if (typeof changes.summary === "string") {
    args.push("--summary", changes.summary);
    hasEdit = true;
  }
  if (typeof changes.description === "string") {
    // Convert Markdown back into rich Jira ADF JSON so headings, bold, italic,
    // code blocks, inline code, links, lists, and blockquotes are preserved!
    const adf = markdownToAdf(changes.description);
    args.push("--description", JSON.stringify(adf));
    hasEdit = true;
  }
  if (changes.removeAssignee) {
    args.push("--remove-assignee");
    hasEdit = true;
  } else if (typeof changes.assignee === "string" && changes.assignee.trim()) {
    args.push("--assignee", changes.assignee.trim());
    hasEdit = true;
  }
  if (Array.isArray(changes.labelsToAdd) && changes.labelsToAdd.length > 0) {
    args.push("--labels", changes.labelsToAdd.join(","));
    hasEdit = true;
  }
  if (Array.isArray(changes.labelsToRemove) && changes.labelsToRemove.length > 0) {
    args.push("--remove-labels", changes.labelsToRemove.join(","));
    hasEdit = true;
  }

  if (!hasEdit) return;
  await runAcli(args, 25000);
  await fetchTicketDetail(key);
}

export async function transitionTicket(key, statusName) {
  await runAcli(["jira", "workitem", "transition", "--key", key, "--status", statusName, "--yes"], 25000);
  await fetchTicketDetail(key);
}

export async function addTicketComment(key, body) {
  const trimmed = String(body ?? "").trim();
  if (!trimmed) return;
  const adf = markdownToAdf(trimmed);
  await runAcli(["jira", "workitem", "comment", "create", "--key", key, "--body", JSON.stringify(adf)], 25000);
  await fetchTicketDetail(key);
}

export async function openTicketInBrowser(key) {
  const cfg = getJiraConfig();
  const site = cfg.site || jiraStore.auth.site;
  if (site) {
    const url = `https://${site.replace(/^https?:\/\//i, "").replace(/\/+$/, "")}/browse/${encodeURIComponent(key)}`;
    await exec("open", [url], { cwd: home(), timeout: 8000 }).catch(() => null);
    return;
  }
  await runAcli(["jira", "workitem", "view", key, "--web"], 10000).catch(() => null);
}

export async function copyText(text, label = "Copied") {
  await exec("sh", ["-c", 'printf %s "$1" | pbcopy', "_", String(text ?? "")], {
    cwd: home(),
    timeout: 5000,
  }).catch(() => null);
  notify({ title: label, body: String(text ?? ""), level: "info", timeout: 1800 });
}

// --- Multi-Select Filter State ---

export function toggleFilterValue(kind, val) {
  const cur = jiraStore.filters[kind] ?? [];
  const next = cur.includes(val) ? cur.filter((x) => x !== val) : [...cur, val];
  jiraStore.filters[kind] = next;
  bumpJira();
}

export function clearFilterKind(kind) {
  jiraStore.filters[kind] = [];
  bumpJira();
}

export function clearAllFilters() {
  jiraStore.filters = {
    people: [],
    statuses: [],
    sprints: [],
    priorities: [],
    types: [],
  };
  bumpJira();
}

export function activeFilterCount() {
  const f = jiraStore.filters;
  return (
    f.people.length +
    f.statuses.length +
    f.sprints.length +
    f.priorities.length +
    f.types.length
  );
}

export function matchesFilters(issue, searchQuery = "") {
  const f = jiraStore.filters;
  const q = String(searchQuery ?? "").trim().toLowerCase();
  if (q) {
    const hay = `${issue.key} ${issue.summary} ${issue.assignee?.displayName ?? ""} ${issue.status} ${issue.epic?.key ?? ""} ${issue.epic?.summary ?? ""}`.toLowerCase();
    if (!hay.includes(q)) return false;
  }

  if (f.people.length > 0) {
    const myEmail = (jiraStore.auth.email || "").toLowerCase();
    const isMe = Boolean(myEmail && issue.assignee?.email?.toLowerCase() === myEmail);
    const personOk = f.people.some((p) => {
      if (p === "__unassigned__") return !issue.assignee;
      if (p === "__me__") return isMe;
      return issue.assignee?.displayName === p;
    });
    if (!personOk) return false;
  }

  if (f.statuses.length > 0 && !f.statuses.includes(issue.status)) return false;

  if (f.sprints.length > 0) {
    const spKey = issue.sprintId != null ? String(issue.sprintId) : "backlog";
    if (!f.sprints.includes(spKey)) return false;
  }

  if (f.priorities.length > 0 && !f.priorities.includes(issue.priority)) return false;
  if (f.types.length > 0 && !f.types.includes(issue.issueType)) return false;

  return true;
}

// --- ADF (Atlassian Document Format) <-> Markdown Converters ---

// Returns true ONLY for Jira-specific structural widgets that Markdown cannot faithfully round-trip.
export function adfHasNonMarkdownBlocks(node) {
  if (!node || typeof node !== "object") return false;
  const complexTypes = new Set([
    "table",
    "panel",
    "expand",
    "nestedExpand",
    "media",
    "mediaGroup",
    "mediaSingle",
    "layoutSection",
    "decisionList",
    "taskList",
  ]);
  if (complexTypes.has(node.type)) return true;
  if (Array.isArray(node.content)) {
    return node.content.some((c) => adfHasNonMarkdownBlocks(c));
  }
  return false;
}

export function adfToMarkdown(node) {
  if (!node) return "";
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(adfToMarkdown).filter(Boolean).join("\n");

  const children = Array.isArray(node.content) ? node.content : [];
  switch (node.type) {
    case "doc":
      return children.map(adfToMarkdown).filter((s) => s !== "").join("\n\n").trim();
    case "paragraph":
      return children.map(adfInlineToMd).join("");
    case "heading": {
      const lvl = Math.min(6, Math.max(1, Number(node.attrs?.level) || 2));
      return `${"#".repeat(lvl)} ${children.map(adfInlineToMd).join("")}`;
    }
    case "bulletList":
      return children
        .map((li) => {
          const txt = adfToMarkdown(li).replace(/\n/g, "\n  ");
          return `- ${txt}`;
        })
        .join("\n");
    case "orderedList":
      return children
        .map((li, i) => {
          const txt = adfToMarkdown(li).replace(/\n/g, "\n   ");
          return `${i + 1}. ${txt}`;
        })
        .join("\n");
    case "listItem":
      return children.map(adfToMarkdown).filter(Boolean).join("\n");
    case "blockquote":
      return children
        .map(adfToMarkdown)
        .filter(Boolean)
        .join("\n")
        .split("\n")
        .map((l) => `> ${l}`)
        .join("\n");
    case "codeBlock": {
      const lang = node.attrs?.language ?? "";
      const body = children.map((c) => c.text ?? "").join("");
      return `\`\`\`${lang}\n${body}\n\`\`\``;
    }
    case "panel": {
      const kind = (node.attrs?.panelType ?? "info").toUpperCase();
      return `[${kind}]\n${children.map(adfToMarkdown).filter(Boolean).join("\n")}`;
    }
    case "expand":
    case "nestedExpand": {
      const title = node.attrs?.title ? `▸ ${node.attrs.title}\n` : "";
      return `${title}${children.map(adfToMarkdown).filter(Boolean).join("\n")}`;
    }
    case "table":
      return children
        .map((row) =>
          (row.content ?? [])
            .map((cell) => adfToMarkdown(cell).replace(/\n+/g, " ").trim())
            .join(" | ")
        )
        .join("\n");
    case "tableRow":
    case "tableCell":
    case "tableHeader":
      return children.map(adfToMarkdown).filter(Boolean).join("\n");
    case "rule":
      return "---";
    default:
      return children.map(adfInlineToMd).join("");
  }
}

function adfInlineToMd(node) {
  if (!node) return "";
  if (typeof node === "string") return node;
  switch (node.type) {
    case "text": {
      let txt = node.text ?? "";
      const marks = Array.isArray(node.marks) ? node.marks : [];
      const hasCode = marks.some((m) => m.type === "code");
      const hasStrong = marks.some((m) => m.type === "strong");
      const hasEm = marks.some((m) => m.type === "em");
      const hasStrike = marks.some((m) => m.type === "strike");
      const link = marks.find((m) => m.type === "link");

      if (hasCode) {
        txt = `\`${txt}\``;
      } else {
        if (hasStrong) txt = `**${txt}**`;
        if (hasEm) txt = `*${txt}*`;
        if (hasStrike) txt = `~~${txt}~~`;
      }
      if (link?.attrs?.href) {
        if (link.attrs.href === node.text) txt = link.attrs.href;
        else txt = `[${txt}](${link.attrs.href})`;
      }
      return txt;
    }
    case "hardBreak":
      return "\n";
    case "mention":
      return node.attrs?.text ?? "@user";
    case "emoji":
      return node.attrs?.text ?? node.attrs?.shortName ?? "";
    case "inlineCard":
    case "blockCard":
      return node.attrs?.url ?? "";
    case "status":
      return `[${node.attrs?.text ?? ""}]`;
    case "date":
      return node.attrs?.timestamp ? new Date(Number(node.attrs.timestamp)).toISOString().slice(0, 10) : "";
    default:
      return Array.isArray(node.content) ? node.content.map(adfInlineToMd).join("") : adfToMarkdown(node);
  }
}

function parseInlineMarkdownToAdf(text) {
  const nodes = [];
  let i = 0;
  const s = String(text ?? "");

  function pushText(t, marks = []) {
    if (!t) return;
    const node = { type: "text", text: t };
    if (marks.length > 0) node.marks = marks;
    nodes.push(node);
  }

  const pattern =
    /(`[^`\n]+`)|(\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\))|(\*\*([^*\n]+)\*\*)|(~~([^~\n]+)~~)|(\*([^*\n]+)\*)|(https?:\/\/[^\s<>()]+[^\s<>().,;:!?"'])/g;
  let m;
  while ((m = pattern.exec(s)) !== null) {
    if (m.index > i) pushText(s.slice(i, m.index));
    if (m[1]) {
      pushText(m[1].slice(1, -1), [{ type: "code" }]);
    } else if (m[2]) {
      pushText(m[3], [{ type: "link", attrs: { href: m[4] } }]);
    } else if (m[5]) {
      pushText(m[6], [{ type: "strong" }]);
    } else if (m[7]) {
      pushText(m[8], [{ type: "strike" }]);
    } else if (m[9]) {
      pushText(m[10], [{ type: "em" }]);
    } else if (m[11]) {
      pushText(m[11], [{ type: "link", attrs: { href: m[11] } }]);
    }
    i = m.index + m[0].length;
  }
  if (i < s.length) pushText(s.slice(i));
  return nodes;
}

function linesToParagraphContent(lines) {
  const content = [];
  for (let idx = 0; idx < lines.length; idx++) {
    if (idx > 0) content.push({ type: "hardBreak" });
    content.push(...parseInlineMarkdownToAdf(lines[idx]));
  }
  return content;
}

export function markdownToAdf(md) {
  const lines = String(md ?? "").replace(/\r\n/g, "\n").split("\n");
  const content = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Blank line
    if (!line.trim()) {
      i++;
      continue;
    }

    // Fenced code block
    const fence = line.match(/^```([A-Za-z0-9_+-]*)\s*$/);
    if (fence) {
      const lang = fence[1] || undefined;
      i++;
      const codeLines = [];
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      const block = {
        type: "codeBlock",
        content: [{ type: "text", text: codeLines.join("\n") }],
      };
      if (lang) block.attrs = { language: lang };
      content.push(block);
      continue;
    }

    // Horizontal rule
    if (/^(?:---+|\*\*\*+|___+)\s*$/.test(line.trim())) {
      content.push({ type: "rule" });
      i++;
      continue;
    }

    // Heading
    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    if (heading) {
      content.push({
        type: "heading",
        attrs: { level: heading[1].length },
        content: parseInlineMarkdownToAdf(heading[2].trim()),
      });
      i++;
      continue;
    }

    // Blockquote
    if (/^>\s?/.test(line)) {
      const quoteLines = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^>\s?/, ""));
        i++;
      }
      content.push({
        type: "blockquote",
        content: [{ type: "paragraph", content: linesToParagraphContent(quoteLines) }],
      });
      continue;
    }

    // Bullet list
    if (/^\s*[-*•]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i])) {
        const itemText = lines[i].replace(/^\s*[-*•]\s+/, "");
        items.push({
          type: "listItem",
          content: [{ type: "paragraph", content: parseInlineMarkdownToAdf(itemText) }],
        });
        i++;
      }
      content.push({ type: "bulletList", content: items });
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const itemText = lines[i].replace(/^\s*\d+\.\s+/, "");
        items.push({
          type: "listItem",
          content: [{ type: "paragraph", content: parseInlineMarkdownToAdf(itemText) }],
        });
        i++;
      }
      content.push({ type: "orderedList", content: items });
      continue;
    }

    // Plain paragraph (accumulate contiguous non-block lines)
    const paraLines = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^```/.test(lines[i]) &&
      !/^(#{1,6})\s+/.test(lines[i]) &&
      !/^>\s?/.test(lines[i]) &&
      !/^\s*[-*•]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^(?:---+|\*\*\*+|___+)\s*$/.test(lines[i].trim())
    ) {
      paraLines.push(lines[i]);
      i++;
    }
    const pContent = linesToParagraphContent(paraLines);
    if (pContent.length > 0) {
      content.push({ type: "paragraph", content: pContent });
    }
  }

  return {
    version: 1,
    type: "doc",
    content: content.length > 0 ? content : [{ type: "paragraph", content: [] }],
  };
}

// --- Display Styling Helpers (Gruvbox palette) ---

export function statusColors(category, statusName = "") {
  const low = String(statusName).toLowerCase();
  if (category === "done" || low.includes("done") || low.includes("closed") || low.includes("passed qa") || low.includes("released")) {
    return { fg: "#b8bb26", bg: "#b8bb261f", border: "#b8bb2655" };
  }
  if (low.includes("block") || low.includes("hold")) {
    return { fg: "#fb4934", bg: "#fb493422", border: "#fb493455" };
  }
  if (category === "indeterminate" || low.includes("progress") || low.includes("review") || low.includes("qa") || low.includes("dev")) {
    return { fg: "#83a598", bg: "#83a59822", border: "#83a59855" };
  }
  return { fg: "#d5c4a1", bg: "#3c3836", border: "#504945" };
}

export function priorityColor(priority) {
  const low = String(priority ?? "").toLowerCase();
  if (low.includes("highest") || low.includes("blocker") || low.includes("critical")) return "#fb4934";
  if (low.includes("high")) return "#fe8019";
  if (low.includes("medium")) return "#fabd2f";
  if (low.includes("low")) return "#83a598";
  return "#928374";
}

export function issueTypeColor(type) {
  const low = String(type ?? "").toLowerCase();
  if (low.includes("bug") || low.includes("defect")) return "#fb4934";
  if (low.includes("story")) return "#b8bb26";
  if (low.includes("epic")) return "#d3869b";
  if (low.includes("sub")) return "#8ec07c";
  return "#83a598";
}

export function shortIsoDate(iso) {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso).slice(0, 10);
    return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  } catch {
    return String(iso).slice(0, 10);
  }
}

export function fullIsoDate(iso) {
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
