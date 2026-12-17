# Local setup notes

## Gruvbox Code layout (`layouts/gruvbox-code.json`)

The person's main layout: a VS Code-style workbench in Gruvbox Dark Hard
(`themes/gruvbox-dark-hard.json`). Herdr spaces = projects (folders).

- Title bar: project tabs (spaces) + Open Folder (`pickFolder` → `space.new {folder}`).
- Activity bar → sidebar stack `sidebar` with children `scm` | `explorer` (gb part `explorer`) | `agents` (column:
  `chats` = gb part `chats` (heading "SPACE CHATS"), only the active project's tabs with an agent (plain terminal tabs excluded), named by `chatName()` ("OC | Fix login" → "Fix login"), on top;
  `agents-list` = `mods/all-agents` (clone of shipped `agents`, heading renamed "All Agents"; Herdr never updates it) below; 50/50 weights).
- View rules (activity.js `applyView`, run when the active sidebar view changes):
  Agents → hide `editor`, show `terminal-panel` (full height); Source Control / Explorer → show `editor`, hide `terminal-panel`.
  ⌃` still toggles the panel by hand. `editor`/`terminal-panel` use weight sizes (2/1) so either one fills the column alone;
  a px-sized panel leaves dead space when its sibling hides.
- Explorer opens files in the main editor: `gb.open` with `group: "file"` → read-only `EditorState` tab in diff.js
  (EditorState must be created in a spawn/handler, never in render). File tabs reload only when their own git mark changes.
- Editor tabs belong to the active project root: the repo root, else the space folder (non-git projects too).
- Gotcha: after a hot reload the old copy's `nextCommand()` loop still handles ONE more command, so keyboard
  commands must be idempotent (`show`, not `toggle`), or they run twice.
- Center column `main-col`: `editor` (diff editor) over `terminal-panel` (header + `{tab: "active"}` block).
- Status bar: branch, sync, changes, agents, folder.

All custom UI is ONE mod, `mods/gb/`, dispatching on `props.part`
(`titlebar`, `activity`, `scm`, `diff`, `panel`, `status`, `confirm`).
Reason: mods cannot import files from other mod folders
(`herdr-app check` fails with "resolves outside the application directory").

- Shared state contract: `gb.repo` (published by scm: root, on, branch, upstream, ahead/behind, sig, count),
  `gb.open` (scm → diff: {root,on,path,group,letter,untracked,pin,at}), `gb.tick` (bump after git ops),
  `gb.busy` (one git op at a time; status bar shows it).
- Git ops live in `mods/gb/git.js` (`op()` notifies on failure and bumps `gb.tick`).
- Diff: `git diff [--cached] -U100000` parsed into side-by-side/inline rows, hard-wrapped by
  measured width, word highlights via common prefix/suffix, unchanged runs folded (CTX=3).
  Virtual list rows can't take handlers: fold clicks go through `on_item_click`.
- `herdr-app check mods/gb` only renders the fallback (no props). To check a part, copy the
  folder to a temp dir and hard-code `PARTS["<part>"]` in main.js, then check that copy.
- Keys in `keys.json` section `layout:gruvbox-code` (⇧⌘G/E/A views, ⌃` / ⌘J terminal,
  ⌘O open folder, ⌥F5 / ⇧⌥F5 next/prev change, ⌥⌘S diff mode). keys.json is now user-owned:
  new Herdr default shortcuts must be added by hand.

## Gruvbox Cockpit layout (`layouts/gruvbox-cockpit.json`)

Agent-first cockpit in Gruvbox Dark Hard (`themes/gruvbox-obsidian.json`, `#141617` obsidian chrome
framing `#1d2021` rounded sheets).

- Single mod `mods/cockpit/` dispatching on `props.part` (`topbar`, `agents`, `inspector`, `tickets`,
  `ticketfilter`, `ticketeditor`, `git`, `gitsourcemenu`, `mrviewer`, `pane`, `workspaceheader`, `status`,
  `newmenu`, `agentmenu`, `confirm`, `repomenu`).
- Workspace sticky request header (`workspace_header.js`, `pane.js`, `fswatch.js`, `tracker.js`): `workspace`
  is a `column` with `workspace-header` above `main` (`pane.lone: false` so lone panes render their 30px
  pane bar inside `workspace-header` with zero duplication, while split panes keep per-pane `pane.js`
  headers). Reads exact user-initiated requests from local OpenCode `opencode.db` (`session_message` where
  `type = 'user'`, `parent_id IS NULL`, two-pass claimed-session matching so same-directory OpenCode tabs
  never collide). Shows a 28px single-line sticky bar by default (auto-hides to 0px when no request exists),
  expands inline via `layout.resize` (`68–182px` scrollable card with copy + `‹ 1/N ›` session prompt
  history stepper), and supports tucking into a compact pane-header `Request` pill (`cockpit.requestBar.tucked`).
- Right drawer (`inspector` column) holds a mutually-exclusive `stack` (`right-stack`) switching between
  `inspector-panel` (Changes), `tickets-panel` (Jira Tickets), and `git-panel` (Git Merge Requests) via
  topbar pills (`toggleRightTab` / `openRightTab` in `helpers.js`). Clicking any tab closes the others;
  clicking the active tab hides the drawer.
- Git Merge Requests drawer (`gitlab.js`, `git_panel.js`, `mr_viewer.js`): powered by `glab api` CLI
  (manual refresh + on-open/after-action fetches only; no background polling). Supports multiple saved
  per-device Git sources (provider selector, optional alias, host/group/project URL auto-probed via
  `projects/` vs `groups/` API) stored strictly in untracked `localStorage` (`cockpit.git.config`) +
  `shared.json` (`cockpit.gitConfig`) with instant swapping via header `gitsourcemenu` popup or settings
  list and per-source cached tabs (`tabsBySource`). Includes `My MRs`, `Reviews`, and `Team`/`All Mine`
  tabs, `Open`/`Merged`/`Closed`/`All` state filter, search, cached approval enrichment, and a nearly
  full-window draggable `kind: "window"` MR viewer (`mrviewer`, opened on double-click, 4-edge clamped)
  with Markdown description (`TextView.markdown`), approval status + Approve/Revoke, merge readiness &
  pipeline status, threaded discussions (Reply/Resolve/Post), and Gruvbox syntax-highlighted file diffs
  with inline line-anchored review threads.
- Jira Tickets drawer (`jira.js`, `tickets.js`, `ticket_editor.js`): powered by `acli` CLI (manual refresh +
  on-open/after-edit fetches only; no background polling). Per-device Board URL / board ID / project key is
  stored strictly in untracked `localStorage` (`cockpit.jira.config`) + `shared.json` (`cockpit.jiraConfig`)
  so zero personal or org identifiers are ever committed to git. Includes `My Tickets` (grouped by sprint),
  `Created` (recent by me), and `Team` (board sprints) tabs, purple clickable Epic pills (enriched via
  cached `workitem view --fields parent`), full board teammate directory (`fetchBoardDirectory`), multi-select
  filter popups (`ticketfilter` for People, Status, Sprint, Priority & Type), and a draggable floating
  `kind: "window"` editor (`ticketeditor`, opened on double-click, 4-edge clamped on open/drop) with
  Markdown↔ADF round-tripping for Description & Comments plus Summary, Status transitions, Assignee, Labels,
  and Browser link. `acli` gotcha: `sprint list-workitems --json` emits concatenated JSON objects (one per
  30-item page) — parse with `parseJsonStream()` instead of bare `JSON.parse()`.
- `topbar.js` drives the single read-only git + per-request snapshot tracker (`tracker.js`, `git.js`),
  publishing `cockpit.rev` when repo/request deltas change, and updates window title + macOS Dock badge.
  Top terminal tabs are strictly manually ordered: drag-to-reorder via `on_window_mouse_move` /
  `on_window_mouse_up` + `tab.move` (with 2px accent drop indicator), and `ensureNewTabsAtEnd()` moves
  any newly created tab to the last position once (`knownTabsBySpace`) without ever auto-moving existing
  tabs; `agents.js` remains auto-ordered by urgency/space.
- Supports single git repos, depth-1 multi-repo workspaces (e.g. `services-team`), non-git folders,
  AND outside-repo system edits (`fswatch.js`: read-only OpenCode `opencode.db` `session_part` patch reader +
  shallow folder snapshots + `terminalRows` fallback for all agents). Outside-repo edits merge into request
  deltas and appear under `OUTSIDE REPO` in Working Tree with an `EXT` badge.
- Multi-repo workspaces expose a clickable `<N repos ▾>` / `<repoName ▾>` header pill (`repomenu` popup)
  that scopes Requests, Working Tree, and Commits to a single child repo or all repos (`cockpit.repoFilter`).
- Inspector file lists use the `relative` + `absolute inset_0 overflow_y_scroll()` + `Scrollbar.vertical`
  pattern with a draggable resize handle (`cockpit.inspector.fileListHeight` in `localStorage`).
  Gotcha: in `kind: "popup"` overlays, give the root explicit `.w(W).h(H)` (a `size_full()` root with
  only `absolute` children collapses to 0px height), open positioned popups from `on_mouse_down("left")`
  (`ClickEvent` has no `.position`, only `MouseButtonEvent` does), and never put `relative`+`absolute inset_0`
  scroll columns inside `h_flex()` (`h_flex` sets `items_center()`, collapsing them to 0px height — use
  `div().flex().flex_row().items_stretch()` with `.h_full()` on each column instead).
- Per-request tracking: keeps a warm read-only baseline at rest (including dirty-file content drift checks
  via `git.js` `baselineHasFileDrift`), triggers immediate tracker ticks from `topbar.js` on agent `working`
  transitions, captures a fresh baseline when caught within 2s of prompt start (excluding pre-prompt manual
  edits from the next request snapshot; reuses warm `restBaseline` unconditionally when caught ≥ 2s late),
  live-diffs files & commits during the run, seals completed requests into per-agent history (preserving
  changed requests ahead of empty ones), always keeps & auto-selects the latest request (even with 0 changes,
  auto-jumping when a new request starts), and folds only older 0-change requests behind a `+N unchanged`
  toggle pill.
  Sleep/wake gotcha: `tracker.js` uses 20s TTL locks (`tickingToken`/`tickingAt` + `inFlight` Map) and
  `topbar.js` skips idle background ticks when `window()?.visible === false` (preventing macOS DarkWake
  subprocess stalls from deadlocking module-scope locks) while self-healing stalled timers on visibility
  return/render.
- Diff viewer (`inspector.js` + `syntax.js`): lightweight pure-JS Gruvbox syntax highlighter cached per
  `diffModel` and composited with word-level diff highlights; file rows prioritize full single-line filenames
  (`flex_initial().min_w(0).truncate()`) over directory paths.
- `+` quick-launch menu (`overlays.js` `NewMenu`): `WORKSPACE` above `LAUNCH AGENT`, pre-populated from
  `shared("new-menu.agents")` cache so the dropdown does not jump while refreshing `knownAgents()`.
- Shell gotcha: Kiro CLI shell hooks in `~/.zprofile` and `~/.zshrc` are disabled (`kiro-cli-term` renamed
  shells to `zsh (kiro-cli-term)` and dropped `-c` positional args so agent launches like `pi` fell back to
  a plain shell); `~/.zprofile` explicitly adds `~/.local/bin` to `PATH` so `pi`, `hermes`, `herdr-app`, and
  `hc` resolve.
- Agent cards place the vertical colored status bar just outside the left card border; pane header actions
  stay mounted (dimmed at rest, full opacity on hover) so the inline changes pill never shifts on hover.
- Keys in `keys.json` section `layout:gruvbox-cockpit` (⌘I Changes drawer, ⇧⌘J Tickets drawer, ⇧⌘M Git MR drawer, ⌘B sidebar,
  ⌘O open folder, ⇧⌘R/G/H Request/Tree/Commits views, ⇧⌘K manual baseline snapshot, ⇧⌘E wide/standard drawer,
  ⇧⌘U expand/collapse sticky request header).

## Config Git Repo

`~/.config/herdr-app` is a git repo using an allowlist `.gitignore` (`*` + explicit `!` entries for
personal config, `layouts/gruvbox-*`, `themes/gruvbox-*`, and `mods/{cockpit,gb,all-agents}`).
When adding new personal layouts, themes, or mods, add their `!` allowlist line to `.gitignore`.
