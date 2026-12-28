import { Fragment, useEffect } from "react";
import { IconButton } from "./ui.tsx";
import { MOD } from "./wording.ts";
import { ACT, COMMANDS, GO, MOVE, VIEW, WRITE, shortcutKeys } from "./shortcuts.ts";
import { useKeyMap } from "./commands.ts";

const K = ({ children }: { children: React.ReactNode }) => <kbd>{children}</kbd>;
type Group = { title: string; rows: [React.ReactNode, string][]; note?: string };

/** A command's shortcuts as keys: alternatives with "or" between them, a sequence as "g then i". */
export function Keys({ list }: { list: string[] }) {
  return <>{list.map((k, n) => (
    <Fragment key={k}>{n > 0 && <span className="keys-or">or</span>}{shortcutKeys(k).map((step, i) => <Fragment key={i}>{i > 0 && " then "}{step.map((x, j) => <Fragment key={j}>{j > 0 && " "}<K>{x}</K></Fragment>)}</Fragment>)}</Fragment>
  ))}</>;
}
// the groups, from the one list of commands (shortcuts.ts), with the keys as they are set now
const GROUPS = [MOVE, GO, ACT, VIEW, WRITE];
const NOTES: Record<string, string> = { [ACT]: "With messages selected, these act on the selection." };
const groupsOf = (map: Record<string, string[]>): Group[] => GROUPS.map((title) => ({
  title, note: NOTES[title],
  rows: COMMANDS.filter((d) => d.group === title && (map[d.id]?.length ?? 0) > 0).map((d): [React.ReactNode, string] => [<Keys list={map[d.id]!} />, d.label.replace(/…$/, "")]),
})).filter((g) => g.rows.length);
const MOUSE: Group = { title: "Mouse", rows: [
  [<>Right-click</>, "More actions for what you click"], [<><K>{MOD}</K> + click</>, "Add or remove a message from the selection"], [<><K>Shift</K> + click</>, "Select a range in the list"],
  [<>Drag</>, "Drop messages on a folder to move them; files into the composer to attach"],
] };

const Cols = ({ groups }: { groups: Group[] }) => (
  <div className="help-cols">
    {groups.map((g) => (
      <div key={g.title}>
        <h4>{g.title}</h4>
        <dl className="shortcuts">{g.rows.map(([k, d], i) => <Fragment key={i}><dt>{k}</dt><dd>{d}</dd></Fragment>)}</dl>
        {g.note && <p className="hint help-note">{g.note}</p>}
      </div>
    ))}
  </div>
);

/** The keyboard shortcuts, as they are set now (Settings › Appearance and keyboard can change them). */
export function Help({ onClose }: { onClose: () => void }) {
  const map = useKeyMap();
  useEffect(() => {
    const h = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } };
    window.addEventListener("keydown", h, true);
    return () => window.removeEventListener("keydown", h, true);
  }, [onClose]);
  const change = () => { onClose(); window.dispatchEvent(new CustomEvent("ncmail:open-settings", { detail: { kind: "look" } })); };
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal lg" role="dialog" aria-label="Keyboard shortcuts">
        <div className="modal-head"><b>Keyboard shortcuts</b><span style={{ flex: 1 }} /><IconButton icon="x" label="Close" hint="Esc" onClick={onClose} /></div>
        {/* the focus starts here (modalFocus.ts looks for [autofocus]), so the list opens at its top */}
        <p className="hint help-intro" tabIndex={-1} ref={(e) => e?.setAttribute("autofocus", "")}>
          {(map.palette?.length ?? 0) > 0 && <><Keys list={map.palette!.slice(0, 1)} /> finds any command, folder, label or person. </>}
          Right-click, the menu key or <kbd>Shift</kbd> <kbd>F10</kbd> opens more actions for whatever has the focus.
          {" "}<button type="button" className="btn link" onClick={change}>Change shortcuts…</button>
        </p>
        <Cols groups={[...groupsOf(map), MOUSE]} />
      </div>
    </div>
  );
}
