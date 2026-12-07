### Changed
- **Readable text on the accent colour in every theme**: primary buttons, switches and badges in Dark, Indigo, Onyx and KDE use dark text on their light accent; with the desktop app's system accent, macOS, KDE and GNOME pick white or dark text from how light the accent is.
- KDE draws the main button (New message, Send, Join meeting) filled with the accent, like the other themes, and Send's arrow matches it.
- Menus and right-click menus follow the macOS and KDE looks; the entry under the pointer and the one reached with the arrow keys look the same.
- The keyboard focus is a solid ring, and field edges and switches that are off stand out more.
- A question that deletes or removes something has a red button and starts on Cancel.
- Success messages at the bottom of the window have their own colour; messages stay while the pointer or the focus is on them, and longer when they offer Undo.
- Keyboard help lists the message actions in the order of the toolbar.

### Fixed
- Error messages at the bottom of the window were hard to read in dark themes, and screen readers now announce them at once.
- Coloured status labels (Valid, Connected, Needs reconnecting) were too faint in some themes.
- In Automatic, dropdown lists and date pickers stayed light when the system was dark.
- Menus opened from a button can be used with the arrow keys, Home and End, and submenus of right-click menus from the keyboard; entries that are on or off say so to screen readers.
- Questions are announced with their title and text, and a password asked for in a question is hidden.
- The button to remove a saved search can be seen when it has the keyboard focus.
