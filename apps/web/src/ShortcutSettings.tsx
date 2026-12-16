import { Fragment, useEffect, useRef, useState } from "react";
import { customShortcuts, resetAllShortcuts, setShortcuts, useKeyMap } from "./commands.ts";
import { CUSTOMIZABLE, GROUPS, allConflicts, comboFromEvent, conflictsOf, describeConflict } from "./shortcuts.ts";
import { Keys } from "./Help.tsx";
import { useDialog } from "./ui.tsx";
import { useSaved } from "./settingsKit.tsx";
import { usePref } from "./prefs.ts";

/** How long to wait for the second key of a sequence ("g", then "i"). */
const NEXT_KEY = 900;

/**
 * Settings › Appearance and keyboard › Keyboard shortcuts: every command with its shortcuts. Change records new keys (a
 * sequence too: press them one after the other), which replace the command's; clashes are shown under the command; Reset
 * puts one or all back. Kept in this browser, like the theme (prefs.ts), and used at once by the keys, the command palette
 * and the list of shortcuts.
 */
export function ShortcutSettings() {
  const map = useKeyMap();
  usePref("shortcuts"); // (re-render when changed in another tab)
  const custom = customShortcuts();
  const dialog = useDialog();
  const saved = useSaved();
  const [recording, setRecording] = useState<string | null>(null);
  const [adding, setAdding] = useState(false); // Add: the keys pressed are one more shortcut, not the only one
  const [pressed, setPressed] = useState<string[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const all = allConflicts(map);

  const stop = () => { clearTimeout(timer.current); setRecording(null); setPressed([]); };
  const finish = (id: string, keys: string[] | null) => {
    stop();
    setShortcuts(id, keys);
    saved(keys === null ? "Shortcut reset" : "Saved");
  };

  useEffect(() => {
    if (!recording) return;
    let seq: string[] = [];
    const h = (e: KeyboardEvent) => {
      if (e.key === "Tab") { stop(); return; } // (the focus moves on)
      e.preventDefault(); e.stopImmediatePropagation();
      if (e.key === "Escape" && !seq.length && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) { stop(); return; }
      const combo = comboFromEvent(e);
      if (!combo) return; // a modifier on its own: wait for the key
      seq = [...seq, combo];
      setPressed(seq);
      clearTimeout(timer.current);
      // with a modifier it is one key; otherwise wait a moment for a second one ("g i")
      const done = () => { const k = seq.join(" "); finish(recording, adding ? [...(map[recording] ?? []).filter((x) => x !== k), k] : [k]); };
      if (seq.length >= 2 || /^(Mod|Alt)\+/.test(combo)) done();
      else timer.current = setTimeout(done, NEXT_KEY);
    };
    // (capture, before the dialog's own Esc and the app's keys)
    window.addEventListener("keydown", h, true);
    return () => { window.removeEventListener("keydown", h, true); clearTimeout(timer.current); };
  }, [recording, adding, map]);

  const resetAll = async () => {
    const ok = await dialog.confirm({ title: "Reset every shortcut?", message: "All commands get their original shortcuts back.", confirmLabel: "Reset all" });
    if (ok) { resetAllShortcuts(); saved("Shortcuts reset"); }
  };

  return (
    <div className="shortcut-settings">
      {all.length > 0 && <div className="note warning" role="status">{all.length === 1 ? "One shortcut clashes with another or is kept by the browser: change it." : `${all.length} shortcuts clash with another or are kept by the browser: change them.`}</div>}
      {GROUPS.map((g) => (
        <div key={g} className="sc-group" role="group" aria-label={g}>
          <h4>{g}</h4>
          <ul className="sc-list">
            {CUSTOMIZABLE.filter((d) => d.group === g).map((d) => {
              const keys = map[d.id] ?? [];
              const rec = recording === d.id;
              const clashes = conflictsOf(d.id, map);
              return (
                <li key={d.id} className={`sc-row${rec ? " recording" : ""}`} data-command={d.id}>
                  <span className="sc-label">{d.label}{custom[d.id] && <span className="hint"> (changed)</span>}</span>
                  <span className="sc-keys" aria-live={rec ? "polite" : undefined}>
                    {rec ? (pressed.length ? <Keys list={[pressed.join(" ")]} /> : <span className="hint">Press the new shortcut… (Esc to cancel)</span>)
                      : keys.length ? <Keys list={keys} /> : <span className="hint">No shortcut</span>}
                  </span>
                  <span className="sc-actions">
                    {rec ? <>
                      <button type="button" className="btn sm" onClick={() => finish(d.id, [])}>No shortcut</button>
                      <button type="button" className="btn sm ghost" onClick={stop}>Cancel</button>
                    </> : <>
                      <button type="button" className="btn sm" aria-label={`Change the shortcut for ${d.label}`} onClick={() => { setPressed([]); setAdding(false); setRecording(d.id); }}>Change</button>
                      {keys.length > 0 && <button type="button" className="btn sm ghost" aria-label={`Add a shortcut for ${d.label}`} onClick={() => { setPressed([]); setAdding(true); setRecording(d.id); }}>Add</button>}
                      {custom[d.id] && <button type="button" className="btn sm ghost" aria-label={`Reset the shortcut for ${d.label}`} onClick={() => finish(d.id, null)}>Reset</button>}
                    </>}
                  </span>
                  {clashes.length > 0 && !rec && (
                    <span className="sc-clash" role="note">{clashes.map((x, i) => <Fragment key={i}>{i > 0 && " "}{describeConflict(x)}</Fragment>)}</span>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      ))}
      <p className="hint">The composer's own keys (such as <Keys list={["Mod+Enter"]} /> to send, and <Keys list={["Mod+k"]} /> there to insert a link) stay as they are.{(map.help?.length ?? 0) > 0 && <> <Keys list={map.help!.slice(0, 1)} /> shows every shortcut.</>}</p>
      <div><button type="button" className="btn" disabled={!Object.keys(custom).length} onClick={resetAll}>Reset all…</button></div>
    </div>
  );
}
