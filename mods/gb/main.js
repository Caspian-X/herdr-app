// Gruvbox Code: a VS Code–style workbench for Herdr. One mod, many parts
// (props.part): titlebar, activity, scm, diff, panel, status, confirm.
import { View, div } from "gpui-kit";
import { props, nextCommand, checking } from "herdr";
import { SourceControl } from "./scm.js";
import { Confirm } from "./confirm.js";
import { Diff } from "./diff.js";
import { Titlebar } from "./titlebar.js";
import { Activity } from "./activity.js";
import { Panel } from "./panel.js";
import { Status } from "./status.js";
import { Explorer } from "./explorer.js";
import { Chats } from "./chats.js";

const PARTS = { scm: SourceControl, confirm: Confirm, diff: Diff, titlebar: Titlebar, activity: Activity, panel: Panel, status: Status, explorer: Explorer, chats: Chats };

export default class GruvboxCode extends View {
  init(p, cx) {
    const Part = PARTS[(p ?? props())?.part];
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
    return this.part ? this.part.render(cx) : div().child(`gb: unknown part ${props()?.part}`);
  }

  async close(cx) { await this.part?.close?.(cx); }
}
