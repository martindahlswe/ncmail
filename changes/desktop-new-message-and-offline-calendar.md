### Fixed
- **File > New Message (Cmd+N / Ctrl+N) in a desktop app opens the composer.** The page ignored the desktop app's request
  for an empty new message, so only a `mailto:` link with an address opened one.
- **Calendar changes made offline are sent once the server can be reached again**, without opening Calendar. The
  background round that sends them failed in Postgres ("could not identify an equality operator for type json") and
  never sent anything.
