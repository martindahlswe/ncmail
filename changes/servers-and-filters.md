### Security
- Stricter handling of mail server sign-ins: a password goes over an unencrypted connection only to a server on the local network, and the mail password is used only with the account's own mail server.
  **Accounts whose incoming, outgoing or filter server is on the internet with security "None" stop working until you choose SSL/TLS or STARTTLS** for it under Settings > the account; the error message says so.

### Added
- **New mail in other folders shows up at once**: besides the Inbox, up to two folders that got the most mail lately are watched. Settings > the account > Sync and search shows which, and can lower the number. `NCMAIL_WATCH_EXTRA` and `NCMAIL_WATCH_EXTRA_PER_SERVER` limit it for everyone.
- **Copy to folder** as an action in filters.
- **Notices from your mail server** (a mailbox that is almost full, maintenance) are shown, each once per account.
- Finding the mail servers for an address also uses the entry of the provider that takes the domain's mail, Microsoft autodiscover, and mail servers that answer at the usual names. Servers outside the domain, or that nobody published, are shown for you to check.
- Filters work with Sieve servers that only offer the LOGIN sign-in.

### Changed
- Before filters are saved, what your mail server's filters can't do is said in plain words. Warnings the server gives about saved filters are shown.
- A refused sign-in says why when the server does: the password expired, the mailbox is unavailable, an app password is needed, or its administrator must be asked.
- A mail server that is busy or has too many connections, or refuses the sign-in repeatedly, is left alone for 5 to 15 minutes before NCMail tries again by itself.
- Looking up mail servers never fills in unencrypted ones. Changing the address clears the servers that were found for the previous one and keeps those you entered.

### Fixed
- A move, copy, delete, snooze or undo that the mail server refused looked as if it had worked, and the message disappeared from the list. The message now stays, and the reason is shown.
- When a mail server renumbered a folder (after a restore, for example), an action could reach another message. Nothing is changed then, and the folder is read again.
- On mail servers without UIDPLUS, deleting or moving a message also removed messages another mail app had only marked as deleted.
- Folders of mail servers that leave out UIDVALIDITY or UIDNEXT sync correctly.
- On mail servers with all folders under "INBOX.", Snooze works, and folders shared with you are shown.
- Shared folders whose top folder has letters outside ASCII in its name are recognised, and sharing works on servers with the older (RFC 2086) rights.
- Mail written in Outlook no longer has a blank line between all lines: a message's own simple style rules are applied.
