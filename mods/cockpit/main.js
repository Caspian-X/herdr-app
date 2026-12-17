// Gruvbox Cockpit: unified mod dispatching on props.part
// (topbar, agents, inspector, tickets, ticketfilter, ticketeditor, git, mrviewer, pane, status, newmenu, agentmenu, confirm, repomenu).
import { View, div } from "gpui-kit";
import { props, nextCommand, checking } from "herdr";
import { Topbar } from "./topbar.js";
import { AgentsPanel } from "./agents.js";
import { Inspector } from "./inspector.js";
import { TicketsPanel, TicketFilterMenu } from "./tickets.js";
import { TicketEditor } from "./ticket_editor.js";
import { GitPanel, GitSourceMenu } from "./git_panel.js";
import { MrViewer } from "./mr_viewer.js";
import { PaneHeader } from "./pane.js";
import { WorkspaceHeader } from "./workspace_header.js";
import { StatusBar } from "./status.js";
import { NewMenu, AgentMenu, ConfirmDialog, RepoMenu } from "./overlays.js";

const PARTS = {
  topbar: Topbar,
  agents: AgentsPanel,
  inspector: Inspector,
  tickets: TicketsPanel,
  ticketfilter: TicketFilterMenu,
  ticketeditor: TicketEditor,
  git: GitPanel,
  gitsourcemenu: GitSourceMenu,
  mrviewer: MrViewer,
  pane: PaneHeader,
  workspaceheader: WorkspaceHeader,
  status: StatusBar,
  newmenu: NewMenu,
  agentmenu: AgentMenu,
  confirm: ConfirmDialog,
  repomenu: RepoMenu,
};

export default class GruvboxCockpit extends View {
  init(p, cx) {
    const key = (p ?? props())?.part;
    const Part = PARTS[key];
    this.part = Part ? new Part() : null;
    this.part?.init?.(p, cx);
    if (checking() || !this.part?.command) return;
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        this.part.command(c, cx);
        cx.notify();
      }
    });
  }

  render(cx) {
    return this.part ? this.part.render(cx) : div().child(`cockpit: unknown part ${props()?.part ?? "(none)"}`);
  }

  async close(cx) {
    await this.part?.close?.(cx);
  }
}
