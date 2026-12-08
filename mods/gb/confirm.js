// Destructive-action dialog for the Gruvbox Code layout.
// props: { title, detail, confirm, action: { kind: "discard", root, on, files } }
// Enter confirms, Esc cancels.
import { div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { props, closeOverlay, theme, checking } from "herdr";
import * as G from "./git.js";

export class Confirm {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    if (!checking()) this.handle.focus();
  }

  yes() {
    const p = props() ?? {};
    closeOverlay(p.overlay);
    const a = p.action;
    if (a?.kind === "discard") G.discard(a.root, a.on, a.files);
  }

  render() {
    const t = theme(), p = props() ?? {};
    const button = (id, label, bg, fg, onClick) => h_flex().id(id).h(28).px(14).items_center().rounded(3).bg(bg).text_color(fg)
      .cursor_pointer().hover((s) => s.opacity(0.88)).on_click(onClick).child(label);
    return v_flex().id("gb-confirm").track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "enter") this.yes();
        else if (e.key === "escape") closeOverlay(props().overlay);
        else return;
        cx.stop_propagation();
      })
      .size_full().p(18).gap(12).bg(t.popover).text_size(13).text_color(t.foreground)
      .child(h_flex().gap(10).items_start()
        .child(svg("mods/gb/icons/trash.svg").size(20).flex_none().text_color(t.ansi9))
        .child(v_flex().flex_1().gap(6)
          .child(div().text_size(14).font_semibold().child(p.title ?? "Are you sure?"))
          .child(div().text_color(t.muted).child(p.detail ?? ""))))
      .child(div().flex_1())
      .child(h_flex().justify_end().gap(8).text_size(12.5)
        .child(button("no", "Cancel", t.selected, t.foreground, () => closeOverlay(props().overlay)))
        .child(button("yes", p.confirm ?? "Confirm", t.ansi1, "#fbf1c7", () => this.yes())));
  }
}
