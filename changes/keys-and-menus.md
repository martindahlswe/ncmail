### Added
- **Right-click menus in Calendar and Contacts** (desktop app): open, join, edit, email the attendees or delete an event,
  a new event at the time you click, and write to, find messages from, copy, edit or delete a contact.
- **Talk meetings for events:** "Add Talk meeting" in the event editor makes a Nextcloud Talk conversation that guests
  can join from its link and puts the link in the event (for new events and your own, when your Nextcloud has Talk).
- **More shortcuts:** `Shift+I` marks as read, `v` opens Move to, `b` Snooze, and `⌘S` / `Ctrl+S` saves the draft. In
  the desktop app, Calendar has `t`, `j`/`k`, `d`/`w`/`m`/`a`, `c` and Delete, and Contacts has `/`, `c`, `e` and Enter.
- **Shift+F10** opens the right-click menu of whatever has the focus, so menus work from the keyboard on a Mac too.
- Right-click menus on the people a message went to, "Find messages from…" on a message, "Find messages to…" and "Copy
  name and address" on people, and "Refresh all folders" and "Account settings" on the account's name.

### Changed
- The keyboard shortcuts list is grouped by where the keys work, shows ⌘ or Ctrl for your system, and lists the keys
  it was missing (`g j`, Delete, the editor's lists and quotes).
- `c` in Calendar and Contacts makes an event or a contact instead of a message, and `g` then a letter there goes to
  that mail folder.

### Fixed
- ⌘C (and ⌘A, ⌘F, ⌘R) in a message opened a new message, a reply or a forward instead of copying or selecting.
- With messages checked, the message keys did nothing or acted only on the open message; they now act on the selection.
- After clicking a message's checkbox, no shortcut worked until you clicked somewhere else.
- The Mac's delete key did nothing in the message list.
- "g a" with a message open also replied to all, and "g s" also starred it.
- ⌘S / Ctrl+S in the composer opened the browser's "Save page" dialog.
