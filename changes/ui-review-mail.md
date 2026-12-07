### Changed
- **Deleting forever is asked the same way everywhere**: one question for a message, a selection or a conversation in Trash, and "Delete forever" is the word for it (folders included).
- "Delete all junk" is now **"Move all junk to Trash"**, says how many moved and has Undo.
- The read/unread button in a message switches between "Mark as read" and "Mark as unread"; `u` and `Shift I` keep the message open, like the button.
- Snooze is the same list of times everywhere, the phone's More menu included; the times show as plain text, not as keys.
- Moves from the sidebar are worded like moves from the list ("Archived 3 messages", "Moved 1 message to Clients/Acme"), and toasts count what they did ("Snoozed 2 messages until …").
- Naming a saved search asks in a dialog; the label or saved search being shown is marked in the sidebar, and `label:` is in the search tips.
- Settings are named the same way in every hint: "Settings › Work › Encryption".
- Shortcut hints are written as in the keyboard help ("⌘ Enter", "Ctrl S", "Shift I"); the toolbar's Snooze and Move to show theirs too.
- Empty and loading lists and messages use the same empty and loading look as the rest of the app.
- "Save to Nextcloud…" and "Attach files" are proper buttons that can be reached with the keyboard.

### Fixed
- Deleting a saved search could not be undone and failed silently; it now says so, with Undo.
- A message that could not be sent offered "Dismiss" next to the toast's own Dismiss, but deleted the message: it is now "Discard…" and asks first.
- The composer's trash button deleted a saved draft without asking.
- Pressing `c` without a mail account opened an empty composer.
- Label chips in a light colour had unreadable white text.
- Failing to mark or star a message now says why.
