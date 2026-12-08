### Fixed
- **Mark all as read** failed in a folder with more than 20,000 messages ("Too many messages at once (limit 20000)"),
  even when only a few hundred were unread. It now changes only the unread ones, and marking messages read or unread,
  starring and labelling have no limit at all. Moving, copying or deleting more than 20,000 messages at once still
  is not possible, and now says so in plain words.
