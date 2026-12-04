#!/usr/bin/env node
/**
 * Changelog fragments: each change adds a small file under changes/ instead of editing CHANGELOG.md, so pull requests made at
 * the same time never conflict over it. A release gathers them into CHANGELOG.md.
 *
 *   node scripts/changelog.mjs check              the fragments are well formed (CI)
 *   node scripts/changelog.mjs preview            the next release's section, as it would be written
 *   node scripts/changelog.mjs release 0.7.0      write it under "## [0.7.0] - today", update the compare links, remove the fragments
 *
 * A fragment (changes/<any-name>.md) holds one or more sections, each a "### Added" (Changed, Deprecated, Removed, Fixed,
 * Security) heading followed by list items, the same as in CHANGELOG.md. Entries still written under [Unreleased] in
 * CHANGELOG.md itself are kept and go first.
 */
import { readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";

const root = new URL("../", import.meta.url);
const ORDER = ["Added", "Changed", "Deprecated", "Removed", "Fixed", "Security"];
const REPO = "https://github.com/martindahlswe/ncmail";
const dir = new URL("changes/", root);
const fragments = () => readdirSync(dir).filter((f) => f.endsWith(".md") && f !== "README.md").sort();

/** Sections of a changelog text: heading -> its list items (each item with its continuation lines). */
function parse(text, where) {
  const out = new Map(), errors = [];
  let cur = null;
  for (const [i, line] of text.split("\n").entries()) {
    const h = /^### (.+?)\s*$/.exec(line);
    if (h) {
      if (!ORDER.includes(h[1])) errors.push(`${where}:${i + 1}: "### ${h[1]}" is not one of ${ORDER.join(", ")}`);
      cur = h[1]; if (!out.has(cur)) out.set(cur, []); continue;
    }
    if (!line.trim()) continue;
    if (!cur) { errors.push(`${where}:${i + 1}: text before the first "### Added" (or other) heading`); continue; }
    if (line.startsWith("- ")) out.get(cur).push(line);
    else if (/^\s+\S/.test(line) && out.get(cur).length) out.get(cur)[out.get(cur).length - 1] += `\n${line}`;
    else errors.push(`${where}:${i + 1}: expected a list item ("- ...") or its indented continuation`);
  }
  for (const [k, v] of out) if (!v.length) errors.push(`${where}: "### ${k}" has no list items`);
  return { sections: out, errors };
}

const changelog = () => readFileSync(new URL("CHANGELOG.md", root), "utf8");
/** The [Unreleased] block of CHANGELOG.md: [start, end) offsets of its body. */
function unreleased(text) {
  const head = text.indexOf("## [Unreleased]\n");
  if (head < 0) throw new Error('CHANGELOG.md has no "## [Unreleased]" heading');
  const start = head + "## [Unreleased]\n".length;
  const next = text.slice(start).search(/^## \[/m);
  return { start, end: next < 0 ? text.length : start + next };
}

function collect() {
  const text = changelog(), u = unreleased(text);
  const all = [parse(text.slice(u.start, u.end), "CHANGELOG.md [Unreleased]")];
  for (const f of fragments()) all.push(parse(readFileSync(new URL(f, dir), "utf8"), `changes/${f}`));
  const merged = new Map();
  for (const p of all) for (const [k, v] of p.sections) merged.set(k, [...(merged.get(k) ?? []), ...v]);
  return { text, u, merged, errors: all.flatMap((p) => p.errors) };
}
const render = (merged) => ORDER.filter((k) => merged.get(k)?.length).map((k) => `### ${k}\n${merged.get(k).join("\n")}\n`).join("\n");

const [cmd, version, date = new Date().toISOString().slice(0, 10)] = process.argv.slice(2);
const { text, u, merged, errors } = collect();
if (errors.length) { console.error(errors.join("\n")); process.exit(1); }
if (cmd === "check") {
  console.log(`${fragments().length} changelog fragment${fragments().length === 1 ? "" : "s"} waiting for the next release.`);
} else if (cmd === "preview") {
  console.log(render(merged) || "(nothing yet)");
} else if (cmd === "release") {
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version ?? "")) { console.error("Usage: node scripts/changelog.mjs release <major.minor.patch> [YYYY-MM-DD]"); process.exit(1); }
  if (!merged.size) { console.error("Nothing to release: no fragments under changes/ and nothing under [Unreleased]."); process.exit(1); }
  if (text.includes(`## [${version}]`)) { console.error(`CHANGELOG.md already has ${version}.`); process.exit(1); }
  const prev = /^\[Unreleased\]: .*\/compare\/v(.+?)\.\.\.HEAD$/m.exec(text)?.[1];
  if (!prev) { console.error("CHANGELOG.md has no [Unreleased] compare link to update."); process.exit(1); }
  let out = `${text.slice(0, u.start)}\n## [${version}] - ${date}\n\n${render(merged)}\n${text.slice(u.end)}`;
  out = out.replace(/^\[Unreleased\]: .*$/m, `[Unreleased]: ${REPO}/compare/v${version}...HEAD\n[${version}]: ${REPO}/compare/v${prev}...v${version}`);
  writeFileSync(new URL("CHANGELOG.md", root), out.replace(/\n{3,}/g, "\n\n"));
  for (const f of fragments()) unlinkSync(new URL(f, dir));
  console.log(`CHANGELOG.md: ${version} written from ${merged.size} section${merged.size === 1 ? "" : "s"}; the fragments are removed.`);
} else {
  console.error("Usage: node scripts/changelog.mjs check | preview | release <version> [date]");
  process.exit(1);
}
