# Changelog fragments

Describe your change in a new file here instead of editing `CHANGELOG.md`, so pull requests made at the same time never
conflict over it. Name it after the change (`changes/drag-recipients.md`); the name is not published.

A fragment uses the same headings and list items as `CHANGELOG.md`, one or more sections:

```markdown
### Added
- **Move recipients between To, Cc and Bcc** by dragging an address to another field.

### Fixed
- Saving a signature without "Fill from rich signature" kept the old plain-text one.
```

The headings are `Added`, `Changed`, `Deprecated`, `Removed`, `Fixed` and `Security`. CI checks the fragments
(`node scripts/changelog.mjs check`), and `node scripts/changelog.mjs preview` shows the next release's section.
A release gathers them into `CHANGELOG.md` and removes them (`pnpm changelog:release 0.7.0`, see CONTRIBUTING.md).
