import type { ListLayout, ReadingPane } from "./prefs.ts";

/** The four list layouts, in the order Settings and the list's View menu show them. */
export const LIST_LAYOUTS: { id: ListLayout; label: string; hint: string }[] = [
  { id: "comfortable", label: "Comfortable", hint: "Sender and subject on two lines." },
  { id: "compact", label: "Compact", hint: "One line per message; twice as many fit." },
  { id: "preview", label: "With preview", hint: "Adds the first lines of each message." },
  { id: "table", label: "Table", hint: "Columns you can sort by; best with the reading pane below." },
];

/** Where an opened message is shown, in the order Settings and the View menu show them. */
export const READING_PANES: { id: ReadingPane; label: string; menu: string }[] = [
  { id: "right", label: "Right", menu: "Reading pane on the right" },
  { id: "below", label: "Below", menu: "Reading pane below" },
  { id: "off", label: "Off", menu: "No reading pane" },
];

const svg = { width: 22, height: 16, viewBox: "0 0 22 16", fill: "none", stroke: "currentColor", strokeWidth: 1.6, "aria-hidden": true } as const;

/** A small drawing of a list layout (Settings and the View menu). */
export function LayoutIcon({ layout }: { layout: ListLayout }) {
  if (layout === "compact") return <svg {...svg}><path d="M1 2h20M1 6h20M1 10h20M1 14h20" /></svg>;
  if (layout === "preview") return <svg {...svg}><circle cx="3.5" cy="4" r="2.5" /><path d="M8 2h12M8 5h10M8 8h13M8 11h8" /></svg>;
  if (layout === "table") return <svg {...svg}><rect x="1" y="1" width="20" height="14" rx="1.5" /><path d="M1 5h20M8 1v14M15 1v14" /></svg>;
  return <svg {...svg}><circle cx="3.5" cy="4" r="2.5" /><path d="M8 3h12M8 6h9" /><circle cx="3.5" cy="12" r="2.5" /><path d="M8 11h12M8 14h9" /></svg>;
}

/** A small drawing of where the reading pane goes: the list as lines, the message as the filled part. */
export function PaneIcon({ pane }: { pane: ReadingPane }) {
  const fill = { fill: "currentColor", fillOpacity: 0.28, stroke: "none" } as const;
  if (pane === "below") return <svg {...svg}><rect x="1" y="1" width="20" height="14" rx="1.5" /><path d="M1 7h20M4 3.5h10" /><rect x="2" y="8" width="18" height="6" {...fill} /></svg>;
  if (pane === "off") return <svg {...svg}><rect x="1" y="1" width="20" height="14" rx="1.5" /><path d="M4 4.5h14M4 8h14M4 11.5h14" /></svg>;
  return <svg {...svg}><rect x="1" y="1" width="20" height="14" rx="1.5" /><path d="M9 1v14M3 4.5h4M3 8h4M3 11.5h4" /><rect x="10" y="2" width="10" height="12" {...fill} /></svg>;
}
