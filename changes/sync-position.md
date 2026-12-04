### Fixed
- **Mail that arrived while a folder was syncing could be skipped.** When new messages came in during a sync, the sync
  could record them as already fetched, so they did not show up until the folder was synced again from scratch. A sync
  now records only as far as it actually looked.
- Answering an invitation from the message, and reading your answer back, also recognises your email address in
  Nextcloud, not only your mail accounts' sender addresses.
