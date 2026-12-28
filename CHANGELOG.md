# Changelog

All notable changes to NCMail are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.14.1] - 2026-12-28

### Security
- Updated `imapflow` and `mailparser`, which talk to mail servers and read mail, to versions without known ways for a mail server or a crafted message to stall the mail service.
- Updated `nodemailer` to 11: a mail server can no longer stall the mail service while signing in to send, and an address that could be read in two ways is refused instead of guessed at.

## [0.14.0] - 2026-12-28

**Before you upgrade:**
- A mail or filter server on the internet with security "None" stops working until SSL/TLS or STARTTLS is chosen for it.
- When an account's mail server writes another name than its own address in its checks (as Gmail does), senders count as
  not confirmed until you accept the suggested **Mail server name** under Settings > (account), once.
- Each login can use up to 9 IMAP connections instead of 7. If your mail server allows fewer, lower `NCMAIL_WATCH_EXTRA`.

### Added
- **The next message opens** after the open one is deleted, archived, moved, snoozed, muted or reported as spam: the one
  below it in the list, or the one above when it was the last.
- **Sent and Drafts show who a message goes to** ("To: …") instead of your own name, also in searches and smart folders.
- **Contact photos** from your connected address books are shown as sender pictures in the list, the reader and the
  address suggestions.
- **Move a folder** by dragging it onto another one, or with **Move folder to** in its right-click menu, with Undo.
  Filters that file mail into it follow.
- **Conversations newest first**: choose the order above an open conversation or under Settings > Reading.
- **"Forwarded to you from …"** on mail another mailbox passed on to you, with the address your reply goes out from.
- **Invitations list who is invited** and what they answered, show the time in your own time zone, and offer **Apply
  update** when a change to an event was not confirmed to come from its organizer.
- The Inbox offers the split inbox once, with **Turn on** and **Not now**.
- **Revoked OpenPGP keys** are marked as revoked when the revocation is imported, found at the owner's mail provider or
  comes with their mail. They are no longer used to encrypt or sign, and an older copy does not undo it. Your own revoked
  key still opens old mail.
- **The real subject of mail that hides it**: the subject, recipients and date from inside an encrypted or validly signed
  message are shown, also in the message list once it was opened. Encrypted replies, forwards and drafts keep a hidden
  subject hidden.
- **Outbox**: messages that could not be sent are tried again by themselves for a day when the mail server can't be reached or asks to wait (after 1, 2, 5, 10 and 30 minutes, then every half hour). **Outbox** in the sidebar lists what was not sent, what is not sent yet and what is scheduled, with Try again, Send now, Cancel and Discard….
- **Save sent copies in**: each sender address can keep its sent mail in a folder of its own, such as a shared mailbox's Sent. If that folder can't take the copy, it goes to your own Sent and Mail says so.
- When you can read a shared mailbox, Settings > Sender addresses offers once to send from its address too. Replies to mail in a shared mailbox start from the address that keeps its sent mail there.
- Recipients without a key have an open lock in the composer, once encryption is in use.
- **New mail in other folders shows up at once**: besides the Inbox, up to two folders that got the most mail lately are watched. Settings > the account > Sync and search shows which, and can lower the number. `NCMAIL_WATCH_EXTRA` and `NCMAIL_WATCH_EXTRA_PER_SERVER` limit it for everyone.
- **Copy to folder** as an action in filters.
- **Notices from your mail server** (a mailbox that is almost full, maintenance) are shown, each once per account.
- Finding the mail servers for an address also uses the entry of the provider that takes the domain's mail, Microsoft autodiscover, and mail servers that answer at the usual names. Servers outside the domain, or that nobody published, are shown for you to check.
- Filters work with Sieve servers that only offer the LOGIN sign-in.
- **Search settings**: a field above the settings menu finds a setting by its name, its page or another word for it. Enter opens the first one found, scrolls to it and lights it up.
- **Message someone in Talk** from a person's right-click menu in a message, when they have an account on your Nextcloud. It opens your conversation with them, or starts one.
- **People's status from Nextcloud**: a dot on the sender's picture shows whether they are online, away, busy or don't want to be disturbed, with their status message. It can be switched off under Settings > Nextcloud.
- **Mail server name** under Settings > (account): the name your mail server writes when it checks a sender (SPF, DKIM, DMARC). Only results with that name are believed. Mail suggests the name when most of your recent mail shows it, and uses the incoming mail server's name by itself once recent mail confirms it. `NCMAIL_AUTHSERV_ID` still decides for everybody.
- A note above a message whose sender your mail server could not confirm.
- Links rewritten by Microsoft Defender Safe Links, Proofpoint, Barracuda, Cisco, Trellix and Google are checked by where they really go, which pointing at them shows. Nothing is looked up on the network.

### Changed
- **Folders with unread mail** are bold with a quiet number. A closed folder with unread mail in its subfolders has an
  outlined number that says where it is and opens the way to it. Junk and Trash stay quiet.
- **The conversation header** takes two lines: the subject, with an **External** tag instead of the mail server's mark in
  the subject, and the people in it.
- Folders on servers that keep everything under "INBOX." are shown at the top level, without the prefix, and the inbox is
  called Inbox everywhere.
- Wide messages are shrunk to fit the reading pane, down to 60%.
- The reader's toolbar adapts to the width of the reading pane, not only to the window's.
- Mail can only be dragged onto folders of its own account.
- Smart folders name the account on each row only when you have several accounts.
- The checkbox in rows without pictures is plain, and the list's header stays on one line.
- The split inbox's tabs have their own texts when empty, and the Screener no longer offers the list's filter and
  selection.
- Forwarding an encrypted message, also as an attachment, starts with encryption on, as replying already did.
- A key that only came with someone's mail no longer makes their signatures count as confirmed. Import the key, or look it
  up at their mail provider, to confirm it.
- A key that came with mail and is later found at the owner's mail provider counts as found there.
- A valid S/MIME signature says that whether the certificate was revoked since was not checked.
- When the mail server refuses one of the addresses, the message is sent to no one, and Mail names the address and the server's reason. Before, the others got it and nothing said that one did not.
- Errors when sending say in plain words what happened, and whether the message went to no one, to some, or maybe. If the connection breaks while the server is taking a message, Mail does not try again by itself, so nothing is sent twice.
- A message that could not be sent from the composer is saved in Drafts at once.
- A complete address typed in To, Cc or Bcc is added as typed with Enter or Tab. A suggestion is taken only when you choose it.
- Tooltips in the composer show the shortcuts of your platform.
- Long pasted texts go in without spell checking, so the composer stays quick.
- Before filters are saved, what your mail server's filters can't do is said in plain words. Warnings the server gives about saved filters are shown.
- A refused sign-in says why when the server does: the password expired, the mailbox is unavailable, an app password is needed, or its administrator must be asked.
- A mail server that is busy or has too many connections, or refuses the sign-in repeatedly, is left alone for 5 to 15 minutes before NCMail tries again by itself.
- Looking up mail servers never fills in unencrypted ones. Changing the address clears the servers that were found for the previous one and keeps those you entered.
- Settings has one subject on each page: Notifications, Privacy, Appearance and Keyboard are pages of their own.
- An account's name, address and mail servers are one form, with one bar to save or discard the changes. The port and security are folded away unless the connection isn't encrypted.
- The connection to the Sieve service is folded away as an advanced setting, and opens by itself when it isn't the usual one.
- **Share to Talk** puts your own conversation with the sender first, and starts it if there is none.
- The settings menu can be made wider or narrower, and remembers its width.
- Rename and Remove buttons in Settings tell screen readers which item they are for, and short lists take one line for each item.
- Links that may not go where you expect are numbered and open only from the warning above the message, after a question. A dismissed warning can be shown again.
- After the upgrade, an account whose mail server name is not known yet shows no sender as confirmed: images from trusted senders wait for a click, updates to invitations are not applied by themselves and one-click unsubscribe is not offered, until the name is confirmed by recent mail or set in Settings.
- Mail whose sender was not confirmed joins only the conversation it replies to.
- Mail with extremely nested formatting is shown as plain text.
- Address books that someone shares with you no longer count as people you know in the split inbox.

### Fixed
- Closing setup before adding an account left the page loading forever: it now says "No mail account yet" and offers to
  add one.
- Switching accounts quickly could show the folders of the account before.
- Mail forwarded by an Exchange inbox rule was counted as a notification in the split inbox.
- Right-clicking a message no longer selects a word of its row.
- Small questions on a phone are centred instead of filling the screen; the shortcut list opens at its top; icon-only
  menu buttons have names for screen readers; the search tips are no longer stops for the Tab key.
- A message the server had taken was reported as failed when its copy could not be saved in Sent, or when the account has no Sent folder. It now counts as sent, Mail says why there is no copy, and the draft stays as one.
- Messages sent later are dated when they go, not when they were written.
- Recipients whose name repeats their address or has a comma (`"Doe, Jane"`), as in drafts started in Outlook, can be sent to.
- Sending tries the mail server's other addresses when the first one can't be reached.
- Long file names keep their extension, attached messages have the line ends mail needs, long conversations no longer make a References header that grows without end, and attachments with an invalid type are sent as plain files.
- Unsubscribing by mail uses the subject the mailing list asks for.
- A move, copy, delete, snooze or undo that the mail server refused looked as if it had worked, and the message disappeared from the list. The message now stays, and the reason is shown.
- When a mail server renumbered a folder (after a restore, for example), an action could reach another message. Nothing is changed then, and the folder is read again.
- On mail servers without UIDPLUS, deleting or moving a message also removed messages another mail app had only marked as deleted.
- Folders of mail servers that leave out UIDVALIDITY or UIDNEXT sync correctly.
- On mail servers with all folders under "INBOX.", Snooze works, and folders shared with you are shown.
- Shared folders whose top folder has letters outside ASCII in its name are recognised, and sharing works on servers with the older (RFC 2086) rights.
- Mail written in Outlook no longer has a blank line between all lines: a message's own simple style rules are applied.
- A setting that couldn't be loaded was left out or looked empty. It now says what went wrong, with a Try again button, and the other settings on the page keep working.

### Security
- Updated `domutils`, which reads the formatting of mail, to a version without known problems with deeply nested documents.
- Stricter checks of signed and encrypted mail.
- Stricter handling of mail server sign-ins: a password goes over an unencrypted connection only to a server on the local network, and the mail password is used only with the account's own mail server.
  **Accounts whose incoming, outgoing or filter server is on the internet with security "None" stop working until you choose SSL/TLS or STARTTLS** for it under Settings > the account; the error message says so.
- **Stricter sender checks**, and stricter handling of links, names and formatting in mail.

## [0.13.1] - 2026-12-21

### Fixed
- Checking a mail server that uses STARTTLS (on the admin page, or the background server check) could crash the mail
  service: closing the connection after the TLS handshake made Node exit with a segmentation fault.

## [0.13.0] - 2026-12-16

### Added
- **Command palette** (`⌘K` / `Ctrl+K`): finds every command that can be done now, every folder of every account, labels, saved searches and people ("Write to …"), with each command's shortcut, by a few of its letters. Keyboard only, with recent choices first.
- **Shortcuts you can change** under Settings > Appearance and keyboard > Keyboard shortcuts: change, add or remove a command's keys (sequences like `g` then `i` too), reset one or all, with clashes and keys the browser keeps pointed out. The list of shortcuts (`?`), the palette, tooltips and menus show the keys as they are set.
- **More shortcuts**: `⌘/Ctrl+Shift+F` forward, `⌘/Ctrl+Backspace` delete, `⌘/Ctrl+Shift+U` read or unread, `⌘/Ctrl+Shift+L` star, `Shift+U` unread, `Shift+L` reply to list, `⌘/Ctrl+Z` undo, `⌘/Ctrl+/` the list of shortcuts, and `⌃⌘A` archive on a Mac. The existing ones are unchanged.
- **Open a message in a new window** from its ... menu, its right-click menu or `⌘O` / `Ctrl+O`, with the reader's actions. Inside Nextcloud the window is Nextcloud's page for the message, so it stays signed in.
- **Fonts, sizes, colours and alignment** in the composer's formatting bar, sent as inline styles so other mail programs show them too.
- **Plain text** in the composer: More > **Use plain text** writes the message as plain text, sent as `text/plain` only (asking first when formatting would be lost), and **Use rich text** switches back. Drafts keep the choice. Settings > Writing can make plain text the default, and can answer plain-text mail in plain text.
- **Encrypt when everyone can**: when you and every recipient have keys of the same kind, the composer offers **Encrypt**, and recipients you could encrypt to get a lock on their address.
- **Encrypt your mail**: Settings > (account) > Encryption makes an OpenPGP key for the account's addresses with one click, locked for its backup file with a passphrase you choose, and offers **Save backup file…**.
- **Publish your key** at your mail provider's key directory (Web Key Service), with the provider's check answered by itself when you open its message. A provider without a key directory is named as such.
- **Finding and sharing keys**, per account: **Encrypt automatically** when everyone can get encrypted mail, **Look up keys at mail providers** (Web Key Directory, off by default), **Keep keys that come with mail** (Autocrypt; such keys are marked unverified and never suggested) and **Send my key with my mail** (an Autocrypt header). Other people's keys say where they came from.
- **Message list layouts**: Comfortable, Compact (one line per message), With preview (the first lines of each message, from the account's text index) and Table (columns you can sort, resize, reorder and choose with a right-click on the headings).
- **Reading pane below the list, or off** (the message opens over the list; Back or Esc returns).
- **Group by date**: headings for Today, Yesterday, Earlier this week, Last week and each month.
- **Show in list**: sender pictures, labels, attachment icon, size and account, per layout.
- **View menu** above the list with all of these, and a Message list card under Settings > Appearance and keyboard.
- **Not verified** next to the sender of new mail whose sender your mail server could not confirm (SPF, DKIM and DMARC in its Authentication-Results).
- **A message's right-click menu** starts with a row of icons for Reply, Reply all, Forward, Archive, Delete, Read or unread and Star, followed by Snooze, Move to, Labels, Report spam, a submenu named after the sender (Find their messages, VIPs, Make a filter), Mute, Reply to list, Forward as attachment, Copy to and, on sent mail, Remind me if no reply. The row of icons and the submenus work with the arrow keys.
- **Make a filter from this message…** (right-click menu, the message's ... menu and the command palette): tick the sender, your address it came to, the mailing list or the subject, and continue in the filter editor with the rule filled in.
- **More filter conditions**: To or Cc, any other header by its name, the message text (where the mail server's filters can read it), size under as well as over (in MB or KB), "matches" with `*` and `?`, and "is present".
- **Choose which new mail notifies in Nextcloud** (Settings > Notifications and privacy): all new mail, only mail from VIPs, or none for each account, and which folders notify (the Inbox, a folder a filter files into, a folder shared with you). With the split inbox on, only Important mail in the Inbox notifies; mail from VIPs always does.
- **Quiet hours**: no new-mail notifications on the evenings and whole days you choose, in your time zone. VIPs can still get through.
- **Smart folders** in the sidebar, across all accounts: **Starred**, **Unread** and **VIPs**, with the account and folder on each row. Starred and Unread can be hidden under Settings > Reading.
- **VIPs**: **Add to VIPs** on a message's sender or in its right-click menu, or by address under Settings > Notifications and privacy. Their mail gets a VIP tag and a folder of its own.
- **Mute conversation** (`m`, in the ... and right-click menus and on selected messages): the conversation is marked read and archived, and new replies to it skip the Inbox. A crossed-out bell marks it in the list.
- **Remind me if no reply** on a sent message or from the composer (the bell next to Send): if nobody replies in time, the message comes back to the top of the Inbox, unread. **Waiting for reply** in the sidebar lists the reminders.
- **Split inbox** (off by default, Settings > Reading): the Inbox gets tabs for **Important**, **Newsletters**, **Notifications** and the **Screener**, with counts; `[` and `]` switch tabs. Newsletter rows offer a one-click **Unsubscribe**.
- **The Screener** holds mail from people writing to you for the first time until you decide: **Yes** lets them into Important, **Newsletter** sends their mail to that tab, and **No** sends it to Junk, now and from now on (by a filter on your mail server where it can be changed). Every decision can be undone, and Settings > Reading lists them.
- Filters can test that an address field **is the address** exactly (Sieve's address test), as the Screener's own rules do.

### Changed
- The All / Unread / Starred / Attachments buttons above the list are now a **Filter** menu, highlighted while it filters.
- The List density setting became the list layouts: Compact density is the Comfortable layout without sender pictures, as before.

### Fixed
- A quoted or forwarded message that carried a signature mark of its own could have its block taken for your signature when the sender changed.

## [0.12.0] - 2026-12-11

### Removed
- **Everything that existed only for a desktop app.** NCMail is a Nextcloud webmail component again: the Calendar and
  Contacts views and their routes, the desktop bridge (menu-bar feed, window title bar, native window looks, Talk app
  choice, the Nextcloud address setting), the desktop token (`NCMAIL_DESKTOP_TOKEN`) and its routes, queued changes while
  the mail server is unreachable (`NCMAIL_OFFLINE_CHANGES`), offline copies of message bodies (`NCMAIL_OFFLINE_DAYS`) and
  certificates from the computer's own store (`NCMAIL_TRUSTED_CERTS`). The data only these used is dropped on upgrade.
- **The macOS, KDE and GNOME themes.** Anyone using one gets Automatic.

## [0.11.4] - 2026-12-09

### Fixed
- **File > New Message (Cmd+N / Ctrl+N) in a desktop app opens the composer.** The page ignored the desktop app's request
  for an empty new message, so only a `mailto:` link with an address opened one.
- **Calendar changes made offline are sent once the server can be reached again**, without opening Calendar. The
  background round that sends them failed in Postgres ("could not identify an equality operator for type json") and
  never sent anything.

## [0.11.3] - 2026-12-08

### Added
- **A desktop app can show mail and meetings in its menu bar (tray).** The page tells it each account's Inbox unread
  count and the timed events from now to the end of tomorrow (where they are, and whether they have a Talk, Teams or
  Meet link), kept current even when Calendar was never opened. Picking something there opens the event in Calendar,
  joins its meeting, opens that account's Inbox, starts a new message or a new event. Browsers and Nextcloud's page
  are unchanged.

## [0.11.1] - 2026-12-08

### Changed
- **In a desktop app on a Mac, the header is the window's title bar in every theme**, not only in the macOS one: the
  window buttons sit at its start, followed by the app's icon and name, and the header moves the window. A desktop app
  can give its own name and icon for it, and gets an empty place in the header (before Keyboard shortcuts) for a
  control of its own. Browsers, Linux and Windows are unchanged.

## [0.11.0] - 2026-12-08

### Added
- **Compose in a window of its own.** "Open in a new window" in the composer's header saves the draft and goes on
  with it in a separate window (a pop-up in a browser). Sending, scheduling, discarding and closing work as before;
  "Sending…" with Undo shows in the main window, and Undo opens the message there again. Closing the window keeps
  what was written as a draft. Not offered inside Nextcloud's page or on narrow screens.

### Changed
- **The composer, the event and contact editors and the attachment viewer are windows you can move and resize.**
  Drag the header to move one and an edge or the corner grip to resize it. Each kind opens where you left it, and it
  stays inside the app when the app's window gets smaller. The composer no longer covers the app: it opens at the
  bottom right, and the rest of Mail stays usable while you write. The editors and the viewer keep a light backdrop.
  On narrow screens they stay full-screen sheets.

### Fixed
- **Mark all as read** failed in a folder with more than 20,000 messages ("Too many messages at once (limit 20000)"),
  even when only a few hundred were unread. It now changes only the unread ones, and marking messages read or unread,
  starring and labelling have no limit at all. Moving, copying or deleting more than 20,000 messages at once still
  is not possible, and now says so in plain words.

## [0.10.2] - 2026-12-08

### Added
- **Teams and Google Meet meetings in Calendar** look and work like Talk meetings: the event shows a camera, its
  right-click menu and its panel have **Join meeting** (it opens the link in the browser, which hands it to the Teams app
  when that is installed), and the panel shows where the link goes, the Teams meeting ID and passcode with copy buttons,
  and the first dial-in number. The invitation's standard text is left out of the notes, so only the organizer's own text
  shows; text in a layout NCMail does not know is left as it is. Only the services' own links count (https on
  teams.microsoft.com, teams.live.com and meet.google.com). A Talk meeting comes first when an event has both. Mail's
  invitation banner has **Join meeting** for them too.

## [0.10.1] - 2026-12-08

### Changed
- **New groups are group cards** in an address book you can write to, saved on the server at once (an empty one too), and
  they can hold anyone in that server's address books, read-only ones included (such as Nextcloud's "Accounts" book of
  everyone on the server). **Add to group** and **New group…** now also work on read-only contacts. The dialog says where
  the group is kept. Nextcloud's own Contacts app in the browser does not show these groups; Apple's Contacts does, with
  the members that are in the same address book. Groups kept on each member's card (CATEGORIES) work as before.
- A group card that names someone who is not found says how many.
- Contacts search ignores accents ("emile" finds Émile), and the search box filters a team's members too.

### Fixed
- A new group disappeared when the Contacts view was reloaded before anyone was added to it.
- After a search, the contacts list sometimes kept rows that no longer matched, or showed a contact twice, when names
  started with letters that sort together (such as E and É).

## [0.10.0] - 2026-12-08

### Added
- **Contact groups in Contacts** (desktop app). Nextcloud Contacts' groups are listed under their address book with how many are in each; a group narrows the list, and search works inside it. A contact shows its groups, and the editor adds and removes them, suggesting the existing names. **Add to group** in a contact's right-click menu, and **New group…**, **Rename group…** and **Delete group…**, change each member's card on the server. Renaming and deleting show their progress, say which cards could not be changed, and can be undone. Deleting a group never deletes its contacts. **Write to group** writes to everyone in it (their preferred address), and the composer says how many have no address. Typing a group's name in a recipient field offers the whole group.
- Groups made in Apple's Contacts on a Mac, iPhone or iPad are listed as groups, not as contacts, and their members can be changed there too. New groups are made the way Nextcloud Contacts makes them.
- Your Nextcloud **Teams** are listed with their members, with **Write to team**, when that Nextcloud has Teams.

## [0.9.3] - 2026-12-07

### Changed
- **Contacts in the macOS theme** looks like Mail there: Mac font sizes, rounded rows with a solid accent-coloured selection, hairline dividers, a quiet "Choose a contact" hint, a Mac-style contact card, and smaller address book checkboxes that line up with "All contacts". In the desktop app's native Mac window the contact list and card are solid, with only the sidebar translucent.

### Fixed
- Contacts in a narrow window: with no contact chosen, the list has the whole height instead of sharing it with "Choose a contact".

### Security
- Updated minimatch to 11.0.10 (used by the web build's file server) for a low-severity cache issue in its shared matcher.

## [0.9.2] - 2026-12-07

### Added
- **Search in Calendar**: "Search events" in the header finds events on screen by title, place or notes. Esc clears it.
- Events with a Talk meeting show a small camera, and events you answered "Maybe" to have a dashed outline.
- **Dates and times** setting under Settings › Appearance and keyboard: as your browser shows them, a 24-hour clock with the day first, or a 12-hour clock with the month first.
- Leaving Settings, or going to another settings page, with unsaved changes asks whether to discard them first.
- The theme picker works with the arrow keys, and the Automatic, macOS, KDE and GNOME tiles show both their light and their dark look.

### Changed
- The header names the view you are in (Mail, Calendar or Contacts), and every view has its search and Refresh in the same place in the header.
- A Talk meeting shows as a card in the event's Location, with Copy link and Remove meeting. Who can join, the password and the lobby are plain fields, and the password row has Copy, New password and Remove buttons.
- The meeting's link and password are no longer shown in Notes. They are still added to the event and the invitation when you save, and older events are read as before.
- Removing a meeting and deleting an event ask the same question: keep the Talk conversation or delete it. Cancel does nothing.
- The event panel has a Talk meeting section with Join meeting, the password, the lobby time and who can join. People are counted as shown, and you show as "You".
- Contacts: "Write to <name>", "Edit" and "Delete…" use the same words in the menu and on the card. "New contact" stays visible (disabled) when no address book can be written to.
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
- Settings save the same way everywhere: forms with several fields (filters, invitations, account and servers, sender addresses and signatures) keep your changes in a bar with Discard and Save; a single switch, list or colour saves at once with a short "Saved".
- Removing or switching off something in Settings (labels, saved searches, sender addresses, keys, filters, invitations, the text index, an account) always asks first, and the buttons that ask end in "…".
- Errors in Settings show in the card they belong to; successes as a short message.
- More consistent settings pages: one heading style, hints below their fields, "(optional)" after optional fields, "User name" everywhere, the same order of security choices, and the same add buttons and fold-outs.
- **Readable text on the accent colour in every theme**: primary buttons, switches and badges in Dark, Indigo, Onyx and KDE use dark text on their light accent; with the desktop app's system accent, macOS, KDE and GNOME pick white or dark text from how light the accent is.
- KDE draws the main button (New message, Send, Join meeting) filled with the accent, like the other themes, and Send's arrow matches it.
- Menus and right-click menus follow the macOS and KDE looks; the entry under the pointer and the one reached with the arrow keys look the same.
- The keyboard focus is a solid ring, and field edges and switches that are off stand out more.
- A question that deletes or removes something has a red button and starts on Cancel.
- Success messages at the bottom of the window have their own colour; messages stay while the pointer or the focus is on them, and longer when they offer Undo.
- Keyboard help lists the message actions in the order of the toolbar.

### Fixed
- Week and day views open with the 07:00 label fully visible, and event times are never cut off.
- Event times are easier to read on dark themes.
- Closing the event or contact editor with the close button no longer saves it, and removing a row in the contact editor no longer submits the form.
- The contact editor asks before throwing away changes when you press Esc or click outside it.
- Deleting a saved search could not be undone and failed silently; it now says so, with Undo.
- A message that could not be sent offered "Dismiss" next to the toast's own Dismiss, but deleted the message: it is now "Discard…" and asks first.
- The composer's trash button deleted a saved draft without asking.
- Pressing `c` without a mail account opened an empty composer.
- Label chips in a light colour had unreadable white text.
- Failing to mark or star a message now says why.
- The password of a calendar server was shown in clear text while you typed a new one.
- Some failures in Settings (removing a key, stopping invitations, switching off filters) went unnoticed.
- Error messages at the bottom of the window were hard to read in dark themes, and screen readers now announce them at once.
- Coloured status labels (Valid, Connected, Needs reconnecting) were too faint in some themes.
- In Automatic, dropdown lists and date pickers stayed light when the system was dark.
- Menus opened from a button can be used with the arrow keys, Home and End, and submenus of right-click menus from the keyboard; entries that are on or off say so to screen readers.
- Questions are announced with their title and text, and a password asked for in a question is hidden.
- The button to remove a saved search can be seen when it has the keyboard focus.

## [0.9.1] - 2026-12-07

### Added
- **Talk meeting options:** choose who can join a new meeting (anyone with the link, guests too, or only the people added
  in Talk), ask for a password (a generated one you can copy, put in the event's notes if you want), and keep everyone
  but moderators in the lobby until the meeting starts. Passwords are required where your Nextcloud forces them.
- **Your own Talk meetings follow the event:** the editor shows and changes who can join, the password and the lobby of a
  meeting you moderate; renaming the event renames the conversation, and moving it moves when the lobby opens. A meeting
  someone else runs shows "Managed in Talk" with a link to it.
- Removing a meeting from an event, or deleting the event, asks whether to delete the Talk conversation too (when you may).
- The event panel shows the meeting's password from the notes, with a copy button, and when guests wait in the lobby.

### Changed
- "Add Talk meeting" makes the conversation when you save the event, not when you click it: Cancel, or an event that
  cannot be saved, leaves nothing behind in Talk.
- Talk's own message is shown when it refuses something (a password its policy does not accept, say), not "Nextcloud
  answered 400".

## [0.9.0] - 2026-12-07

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

## [0.8.5] - 2026-12-05

### Changed
- **Simpler account setup:** adding an account asks only for the address, password and your name; the servers are looked
  up and tested for you, and "Set up servers manually" opens only when needed.
- **Compose toolbar** uses icons for lists, quotes, links, images and clearing formatting, and the send bar keeps Send
  and "Send later" together with icon buttons for attachments, files from Nextcloud, security and discard.
- **Settings** show a save bar with Reset only when there are unsaved changes, and the theme picker is grouped into
  Basic, Match your desktop and Colour.
- Message rows keep the sender picture while selecting, with a larger checkbox on top of it.
- Empty lists and loading in settings, calendars and contacts show a clear message instead of bare text; New event and
  New contact are hidden until a calendar or address book is connected.
- **On phones:** a button to write a new message, a one-row reader toolbar with the rest under More, and no shadow
  along the left edge.
- Updated dependencies: @fastify/static 11 (files whose name starts with a dot are never served from the web build),
  @fastify/compress, Tiptap (the editor packages together), Vite, Vitest and the React types.

### Fixed
- The IMAP security choice was cut off in the server settings.

## [0.8.4] - 2026-12-05

### Changed
- **Messages follow the theme.** A message is shown in the theme's colours instead of always on white. In a dark theme the colours a message sets itself are turned around (light grounds go dark, dark text goes light, each keeping its hue; pictures and strong colours stay as they are). **Show original** shows a message as written, on a white sheet; a message with text over a picture is shown that way by itself.
- **Settings follow the theme**: the settings menu takes the theme's sidebar (Denim's and Sapphire's blue, the macOS, KDE and GNOME sidebars and their selection), on/off settings are switches in the theme's accent colour, and dropdowns draw their own arrow.
- **Clearer settings menu**: section headings stand out with an icon and a line between sections, their pages sit under them on a guide line, an account shows its initial, and each page names its section above its title.

## [0.8.3] - 2026-12-05

### Fixed
- Large address books, such as Nextcloud's "Accounts" book with a photo for each user, could not be read: the server took longer to build the whole book than the 20-second limit, and the error said "The connection closed". Cards are now listed first and fetched a batch at a time, and later only the new or changed ones are fetched. A request that runs out of time now says so.
- One address book that cannot be read no longer stops the others: its last copy is kept, and Settings shows the error next to it.
- Switching an address book on or off, or pressing Refresh, while contacts were being copied waited for that copy, which still used the old choice of books. A new copy now follows it.
- Settings counted every contact but said "with an address"; it now says "contacts".

## [0.8.2] - 2026-12-05

### Fixed
- In the desktop app, the Mail, Calendar and Contacts switch overlapped the sidebar's edge in the macOS and GNOME themes. It now starts over the content in every theme, and in narrow windows (where the sidebar slides in) the macOS and GNOME headers no longer keep a sidebar-coloured part.

## [0.8.1] - 2026-12-05

### Changed
- **Calendar and Contacts are views of the desktop app only.** In a browser and inside Nextcloud, NCMail shows mail without the Mail, Calendar and Contacts switch; calendars and address books are still used for invitations and address suggestions, and Nextcloud's own Calendar and Contacts show them. For a calendar kept in Nextcloud, an invitation's "Open calendar" opens Nextcloud's Calendar.

## [0.8.0] - 2026-12-04

### Added
- **Contacts.** A Contacts view next to Mail and Calendar shows the people in your address books (Nextcloud's, or any
  CardDAV server's connected under Calendars and contacts): search, a contact's addresses, phone numbers, postal
  addresses, websites, birthday and notes, and Write email. Add, change and delete contacts; the change is made on the
  server, keeps what this view does not show (photos, custom fields, labels), and never overwrites a change made
  meanwhile in another app. Read-only address books can only be read.
- **Certificates from the computer's own store.** A desktop app can hand the service the certificates the computer keeps
  (`NCMAIL_TRUSTED_CERTS`, a PEM file read again when it changes): a message signed with one of them is trusted for the
  addresses the certificate names.
- A desktop app's menu can open Settings and switch between Mail, Calendar and Contacts.

## [0.7.0] - 2026-12-04

### Added
- **Move recipients between To, Cc and Bcc** by dragging an address to another field (Cc and Bcc show up while you
  drag), or from the address's menu (right-click, or the menu key or Shift+F10) with "Move to Cc" and the like.
- **Answer invitations from the message.** The invitation box offers Going, Maybe and Not going next to Add to
  calendar: answering adds the event to your calendar if needed and sets your answer there, so the organizer gets your
  reply as when you answer in the calendar. The box shows your answer and lets you change it.

### Changed
- **Settings are regrouped** into Preferences (Reading, Writing, Notifications and privacy, Appearance and keyboard),
  Connections (Nextcloud, Calendars and contacts) and Accounts. An account has six pages instead of eight: Account and
  servers are one page, Security is called Encryption, and the invitation calendar of every account is chosen in one
  place, under Calendars and contacts > Invitations. The Nextcloud page shows what the connection is used for, and the
  desktop app's Talk setting is there too.
- **Your Nextcloud calendars and address books are connected by themselves** when Nextcloud is, also for users who
  connected Nextcloud before. Disconnecting Nextcloud removes them too.
- **Recipient suggestions come only from the address books switched on** under Calendars and contacts. Before, all
  Nextcloud address books were also read a second way, so switching one off did not take its people out of the
  suggestions. "Refresh contacts" on the Nextcloud page is gone (Refresh under Calendars and contacts does it).
- **Invitations with no calendar chosen go to your own default calendar** (in Nextcloud, Personal), never to a
  calendar someone shared with you, even when its name sorts first.

### Fixed
- Calendars and contacts of the configured Nextcloud work when it is on a private address and private addresses are
  blocked (the default when users sign in with Nextcloud). `NEXTCLOUD_URL` itself is always allowed.
- Your email address in Nextcloud counts as yours in invitations, so your answer shows also when the invitation was
  sent to that address rather than to one of your mail accounts.
- An app password revoked in Nextcloud is noticed: Settings > Nextcloud says so and offers Reconnect, and inside
  Nextcloud a new one is made by itself.
- Changing a signature in the editor and saving it, without clicking **Fill from rich signature**, kept the old
  plain-text signature, so the plain-text part of every email still carried the old one. The plain-text signature now
  follows the rich one when it was only a copy of it and you did not change it yourself.
- **Mail that arrived while a folder was syncing could be skipped.** When new messages came in during a sync, the sync
  could record them as already fetched, so they did not show up until the folder was synced again from scratch. A sync
  now records only as far as it actually looked.
- Answering an invitation from the message, and reading your answer back, also recognises your email address in
  Nextcloud, not only your mail accounts' sender addresses.

## [0.6.3] - 2026-12-04

### Changed
- **Invitations go into a calendar without setting one up per account.** When no calendar is chosen for a mail account
  (Settings > (account) > Calendar), its invitations go to your first calendar that can be written to, as tentative
  entries with your answer left open. "Stop adding invitations" switches that off for the account.
- **Invitations are found in every folder** of the account except Sent, Drafts, Junk and Trash, not only in the inbox,
  so one that a server-side filter files elsewhere is added too.
- **Invitations that could not be added are tried again.** When the calendar or the mail server cannot be reached as an
  invitation arrives, it is tried again after a minute, then less often (at most hourly), for about half a day.

### Added
- **More kinds of invitations**: vCalendar 1.0 (.vcs files and text/x-vcalendar, from older Outlook, Lotus Notes and
  phones; their repeat rules and time zone offsets are converted) and meeting requests and cancellations in Outlook's
  winmail.dat (TNEF), with their repeat pattern and removed occurrences. Also .ical files and the less common
  spellings of the calendar types. They show in the message like any invitation, with Add to calendar.

### Fixed
- Stopping invitations for a mail account (`DELETE /api/accounts/:id/calendar`) now checks that the account is yours.

## [0.6.2] - 2026-12-03

### Added
- **Calendar.** A Mail / Calendar switch in the header opens your calendars by day, week, month or as an agenda, with a
  small month and the list of calendars (each can be shown or hidden, in its own colour) in the sidebar. Create, change
  and delete events, also repeating ones (every day, week, month or year), for one occurrence or the whole series; time
  zones and repeat rules written by other apps are kept (changing the title of a series leaves its times alone; moving
  it keeps its time zone). Events are read from and written to the calendar server, so they stay in step with every
  other calendar app. Rules that repeat every second or minute are shown as their first occurrence only.
- **Calendars & contacts** in Settings connects calendar and contacts servers: your Nextcloud (through the existing
  Nextcloud connection, no password) or any CalDAV / CardDAV server (Fastmail, iCloud, mailbox.org, Posteo, Radicale,
  Baïkal and others), found from its address. Each calendar and address book can be switched on or off; contacts from
  the address books are suggested when you write. Passwords are stored encrypted. Read-only calendars (shared ones,
  birthdays) are shown but not offered for new events.
- **Invitations use the same calendars.** Under Settings > (mail account) > Calendar you pick one of the calendars
  connected under Calendars & contacts for that account's invitations, instead of entering a Nextcloud address and
  password there. **Show in calendar** on an invitation opens the calendar at its day, and **Going / Maybe / Not going**
  in the event answers it: servers that handle invitations (Nextcloud, Fastmail, iCloud) send the reply to the
  organizer, and the invitation mail is marked as read (archived when you decline). A calendar set up the old way keeps
  working until another one is chosen.
- **Calendars work offline.** They are kept as a local copy (encrypted, like cached mail) that is brought up to date in
  the background, downloading only what changed; the calendar is drawn from it, so it opens instantly and keeps
  everything when the calendar server cannot be reached, with a note saying since when. While the mail server cannot be
  reached the list says so, with the time of the last sync, instead of "syncing…". `NCMAIL_OFFLINE_DAYS` keeps the
  last days of mail in every folder (Trash and Junk aside) readable without a connection.
- **Changes made offline are kept** (`NCMAIL_OFFLINE_CHANGES=1`). When the mail server cannot be reached (or does not
  answer within 8 seconds), reading, starring, labels, moving, archiving, deleting and spam are made at once and queued,
  and made on the server, in order, as soon as it can be reached again (before the next sync, so a sync never puts the
  old state back). The list shows "offline · 3 waiting". Calendar changes made offline are kept the same way and sent
  onto the version they were made on: when the event was changed elsewhere meanwhile, that version is kept and the app
  says so.
- **Nextcloud Talk meetings and chats.** An event or invitation with a Talk meeting link has **Join meeting**, a Talk
  link in a mail opens the same way, and **Share to Talk** offers **Open chat** at the shared message. Only links into
  your own Nextcloud count as Talk; a /call/ link anywhere else is shown as the plain address it is.
- **Themes** under Settings > General > Appearance: Light and Dark (without following the system); Denim, Sapphire,
  Quartz, Indigo and Onyx, which also colour the folder sidebar and the header and match the themes
  of Hubbub, the desktop client for Nextcloud Talk; and macOS, KDE (Breeze) and GNOME (Adwaita), which make the app
  look native on those systems and follow their light or dark mode. **Automatic**, the default, is unchanged. The
  choice is kept in the browser and applies before the first paint.
- **Desktop mode** for apps that run NCMail on one person's computer: a single-user service that answers only requests carrying the
  token it was started with (`NCMAIL_DESKTOP_TOKEN`), with a Nextcloud address set in the app, new-mail notifications
  and the unread count for the dock, and hooks for opening Talk links and following the system's accent colour. The
  service refuses to start with the token and `NCMAIL_AUTH=nextcloud` together.

### Fixed
- **Shared folders no longer crash the mail server's session over and over.** A mail server's IMAP process could crash
  when asked for your rights in some shared folders (Dovecot 2.3: "Module context acl_storage_module missing"). NCMail
  asked on every folder-list sync, and reconnected at once, so the crash repeated all day. Now a folder whose connection
  dropped twice in a day while the server was asked about it is not asked again for a week (it is then read-only,
  unless its rights were known), and folders that will not open are not asked at all. When the server keeps closing
  new connections, the background sync and the push connection wait before they connect again: 10 seconds, then twice
  as long each time, at most 10 minutes (what you do yourself still connects at once). `NCMAIL_NO_ACL` turns the rights and sharing commands off altogether.
- **NCMail names itself to the mail server** (IMAP ID: "NCMail" and its version), so server logs show which program
  connects, not the IMAP library it is built on.
- Conversations showed unsent drafts of your replies (with Edit draft) among the messages, and counted them. Drafts are
  now left out of conversations, as Trash and Junk are, except when you look at the Drafts folder itself.
- On a mail server that does not report a saved message's UID, and does not find it by its Message-ID either, every
  autosave of a draft added another copy, and sending did not remove them. The service now finds the saved draft in
  its copy of the Drafts folder, so each save replaces the last one and sending removes it.

## [0.6.1] - 2026-12-03

### Fixed
- A folder you had opened inside a collapsed branch (a shared mailbox, say) kept that branch open: collapsing it did
  nothing. The branches above a folder now open once when you open it, and after that close when you collapse them.
- Someone else's mailbox that the server lists twice, once under a name whose INBOX cannot be opened, showed up twice
  under Shared with you. A shared folder that cannot be opened is now left out (while it holds no mirrored mail), even
  when the server still answers with its message count, and comes back as soon as it opens. Shared folders never opened
  yet are tried once a day, so a broken one is noticed without anyone having to open it first.

## [0.6.0] - 2026-12-02

### Added
- **Delete conversation** at the top of an open conversation moves all of its messages to Trash (your replies in Sent
  too), with Undo. Opened from Trash, it deletes the conversation's messages there forever, after asking.

### Fixed
- Turning the message text index off while it was still indexing could leave part of the index behind: the batch that
  was running kept writing after the index was deleted. Nothing is written once it is off.
- Mail inside Nextcloud could stay on its loading screen and then say the session had ended: since 0.5.0 the frame can
  be ready before Nextcloud's page listens for it, and its first request for a sign-in token was lost. It now asks again
  every second until Nextcloud answers.
- The cap on IMAP connections per mail login (0.5.0) could still be passed under load: a request that had waited 10
  seconds opened one more connection anyway, so slow work (adding calendar invitations, for example) could push an
  account past the mail server's limit. Requests now wait for a connection to come free, and after a minute report that
  the mail server is busy instead. Only work that asks for a second connection while it holds one may go past the cap.
- A push (IDLE) connection that signed in but then failed (opening the inbox, say) was left open, and each retry added
  another one. It is now closed before the next try.

## [0.5.0] - 2026-12-01

### Fixed
- The service no longer opens more IMAP connections at once for one mail login than the server allows (Dovecot: 10,
  Gmail: 15). Under load, syncs, previews and calendar checks could overlap and have their logins refused, which failed
  whatever asked for them. Pooled connections are now capped per login (`NCMAIL_IMAP_MAX_CONNECTIONS`, default 6);
  past the cap a request waits for a connection to come free.

### Changed
- Closing the composer (Esc, the X or a click outside) no longer saves the draft silently: it asks whether to save it,
  discard it or keep writing. A message you did not change closes without asking. Discarding a draft you reopened puts
  it back as it was last saved.

### Added
- A **Save draft** button in the composer saves the message now and keeps it open.

### Performance
- Nextcloud's global search, and the `to:` and `cc:` search operators, narrow the candidates through the search index
  instead of reading every message (about 0.5 s down to a few ms at 70,000 messages; results are unchanged).
- The Unread and Starred filters have their own indexes, and the conversation view with a filter no longer reads every
  folder's messages (up to a few seconds on a cold cache, now milliseconds).
- Message lists and search results read only the columns they show.
- A folder sync runs fewer counting queries and recounts unread mail only when something changed; a folder-list sync
  writes all folders in one statement and leaves unchanged ones untouched.
- One-off data migrations (old cached bodies, contact suggestions, the search index for old mail) run once per database
  instead of at every start, recorded in a new `data_migrations` table.
- The body index progress shown in search is cached for 30 seconds instead of counting every message on each search.
- The request connection pool size can be set with `NCMAIL_DB_POOL` (default 20, up from the driver's 10).
- Downloading or saving an attachment fetches only that attachment's MIME part from the mail server instead of the
  whole message (up to 100 MB) and parsing it. Signed or encrypted mail, parts of attached messages, and any part that
  does not come back as described still go through the full parse.
- Opening a large message (over 2 MB) that is not cached yet fetches only its text and inline pictures; the other
  attachments are listed from the server's message structure, with their size estimated, and downloaded when asked for.
- The sanitised HTML of a message is kept, sealed, in the body cache, so opening it again skips the sanitiser (about
  8 ms per 130 KB of HTML). A sanitiser change bumps its version and older copies are made again on the next open.
- Search answers from the mail already loaded at once instead of waiting up to 10 seconds for the mail server to search
  older mail. That search now runs in the background ("Looking for older mail on the server…"), and the results grow
  when it is done. Only each account's newest search is sent to the server: one replaced while you type is dropped
  or stopped, so typing no longer queues searches that hold up everyone else's. The same search within a minute does
  not ask the server again. Server text search ("Search message text") still waits for it, as before.
- Typing in the search box no longer redraws the folder list and the message list on every key; the folder tree and
  message list redraw only when what they show changes.
- A new search cancels the one still running, and the previous results stay on screen (dimmed, "Searching…") until
  the new ones arrive, instead of blanking the list.
- Scrolling the message list redraws only the rows that come into view, not the whole list, the toolbar and the open
  message, and no longer draws synchronously inside each scroll event.
- The background refresh (every 30 seconds and on every change event) keeps the list as it is when nothing changed,
  and redraws only the rows that did.
- Typing in the composer no longer reconfigures the editor and copies the whole message into the composer on every
  key; the text is read when it is needed (autosave, send, close).
- Dates in the list and folder lists for "Move to" are formatted and sorted with formatters made once, instead of new
  ones for every row and comparison.
- Messages without links skip the phishing-link check, which parsed the whole body.
- Syncs tell open browsers only when something changed (new or removed mail, flags, counts, folders, a sync error that
  went away). Before, every background cycle, push and folder open made every open tab reload the folder list and the
  message list. The server writes each event only to its owner's open streams.
- Opening a folder no longer syncs it when it was synced in the last 20 seconds (`NCMAIL_FOLDER_FRESH_SECONDS`), or
  when it is an inbox the push (IDLE) connection keeps up to date. Refresh and Try again still always sync.
- New mail pushed by the server is synced on the push connection itself, which is signed in already, instead of on a
  pooled connection that has usually closed by then and has to connect and sign in again. A sync that reopens a folder
  leaves it with UNSELECT where the server has it (and reopens it read-only where it does not), never CLOSE, which also
  removed messages marked deleted by another connection that was about to move or delete them itself.
- The message list polls only while live updates are down, and not at all while the tab is hidden (it reloads once
  when the tab is shown again). A burst of change events reloads the open list once, and the list no longer reloads
  the folder list itself when the same event already does.
- Opening an unread message updates the folder's unread count at once instead of reloading the folder list (and, in
  conversation view, the whole list); the server's change event confirms it.
- j / k and the arrow keys load the next and previous messages in the background, as hovering does.
- Opening a folder reads one more page ahead once the browser is idle, instead of 300 rows at once while the first
  message opens. Pages loaded further down are kept for the session, so going back to a folder does not load them again.
- At startup the Nextcloud connection is asked once instead of twice, labels and saved searches load together, and
  whether a sender is in your contacts is asked once per address instead of on every message you open.
- The app no longer waits for the theme before drawing: it renders at once and the Nextcloud theme applies when it
  arrives (on repeat visits it is attached from the browser cache straight away, as before).
- Signing in through Nextcloud takes fewer round trips one after another: the Nextcloud page asks for the sign-in token
  while the frame is still loading, and the app asks who is signed in before React starts. While Nextcloud vouches for
  the user, an outline of the app (header, folders, list placeholders) shows instead of an empty page.
- When Nextcloud vouches for a different user than the one the browser's old session belonged to, the requests the app
  started early with the old session, and everything already kept in memory, are discarded, not only the copy stored
  in the browser, so the previous user's account list or messages can never show.
- The composer and the rich-text editor (about 430 KB) load when you are about to write (pointing at or focusing
  New message, Reply or Forward, or pressing c, r, a, f or l), and Settings when you point at it, instead of for every
  visit a few seconds after start.
- Settings no longer bundles the validation library (zod) for the provider presets: 156 KB down to 70 KB.
- React and the list virtualiser are in their own `vendor` chunk, which stays cached across releases; rarely used
  dialogs (message source, attachment preview, pick a time, Nextcloud file picker, create a task/event, share a folder,
  keyboard shortcuts, scheduled messages) load the first time they open. The main chunk is 131 KB instead of 408 KB.
- The build writes brotli and gzip copies of the assets, and the server sends those as they are instead of compressing
  each asset again on every request.
- Hovering a folder prefetches its list in your chosen order and conversation setting, and the list primed at start
  uses them too, so neither is wasted when you sort by something other than date.

## [0.4.0] - 2026-11-30

### Security
- Disabling a user in Nextcloud now ends their Mail session at once, as signing out does.
- A Mail session ended by sign-out or removal can no longer be accepted for a few more seconds by a request that was
  already checking it.
- A server an administrator listed is trusted on a private network only as the kind of server it was listed as: its
  SMTP port no longer passes as an IMAP or Sieve server.
- Drafts are cleaned like received mail when they are reopened (the Drafts folder can hold mail from anywhere).
- Recipient suggestions come only from your own folders, not from folders others share with you, so a sender does not
  stay suggested after a share ends. Only your own folders can act as Inbox, Sent, Trash and so on; the database now
  enforces this too.
- Sign-in tokens must have exactly three parts. Pooled mail connections are keyed with a full-length keyed hash of the
  password instead of a short plain hash, and the internal request check compares in constant time.
- The Nextcloud app archive of each release carries build provenance, and the App Store workflow uploads only an
  archive the release workflow built from that tag.
- The docs warn about exposing the service's port with `NCMAIL_TRUST_PROXY` set, and the metrics port.

## [0.3.0] - 2026-11-30

### Security
- Smaller hardening: downloaded attachments and uploads are always sent as plain bytes (`application/octet-stream`)
  instead of the type the sender chose, and file names outside ASCII now download with their exact name (RFC 5987)
  instead of failing. Links in mail without an explicit `http`, `https`, `mailto` or `tel` scheme (relative or
  protocol-relative ones that could point into the app) are dropped and only their text kept. The signature preview
  has its own content policy. The internal search limit can no longer be zero or negative, and the deploy compose
  file pins its Postgres image by digest.
- Filter (ManageSieve) servers can no longer hang or crash the service. A reply with a negative or malformed literal length
  made the parser loop forever, and an endless reply was buffered without limit and parsed in quadratic time, blocking
  every user. Literal lengths are now parsed strictly, a reply may hold at most 2 MB, it is parsed in linear time, and it
  must arrive within 60 seconds.
- One account's mail server can no longer stall background work shared by everyone. Snoozed messages are woken oldest
  first with at most 100 per account per pass; an account whose snoozes cannot be woken (wrong password, server down,
  Snoozed folder deleted) is tried again 10 minutes later instead of blocking the queue; and each account's waking has a
  60-second limit. A big import holds a shared import slot for at most 10 minutes (`NCMAIL_HEAVY_DEADLINE_MS`); what it
  imported stays and the next sync continues from there.
- Answers from mail and calendar servers the user chooses are read only up to a size, so one huge answer cannot exhaust
  the service's memory: a message at most `NCMAIL_MAX_MESSAGE_MB` (100 MB), a calendar list 2 MB and one calendar event
  4 MB. The search index and the inbox preview fetch at most what they need, whatever size the server reports.
- Stored passwords stay with the server they were entered for. Leaving a password blank keeps the saved one only when
  the server (and login) are unchanged: for the calendar link, the account settings and their connection test, and the
  filter (Sieve) server. The mail password is offered only to the mail server or the filter server an administrator
  listed for it. Linking a calendar through the Nextcloud connection no longer copies the Nextcloud app password; it is
  looked up when needed and only ever sent to Nextcloud. After a calendar is relinked, invitations recorded in the old
  calendar are no longer checked with the new credentials.
- Calendar updates and cancellations are applied automatically only when the receiving server confirmed the organizer's
  address (DMARC, or an aligned DKIM or SPF pass). Before, a forged From line was enough to move or cancel an accepted
  meeting in someone's calendar. An invitation that mixes different events is no longer imported.
- New `NCMAIL_AUTHSERV_ID`: the authserv-id of your receiving mail server. When set, only its own Authentication-Results
  header is believed, so a header planted by the sender cannot pass as the server's verdict.
- Removing a user in Nextcloud now also refuses sign-in tokens issued before the removal (before, one held back could open
  a new 15-minute session), and work already under way for that user no longer recreates their accounts or contacts
  afterwards. A new user who is later given the same id starts empty, as before.
- Inside Nextcloud, Mail now always uses the user Nextcloud vouches for: a session cookie left by an earlier user in the
  same browser is replaced before anything is shown, and the page starts over if the Nextcloud user changes. Over HTTPS
  the session cookie is named `__Host-ncmail_session` (everyone signs in again once, automatically).
- Release pipeline: the Nextcloud app is signed in an image pinned by digest (`scripts/sign/Dockerfile`, kept current by
  Dependabot) with no network, and only in the job a maintainer approved; the signing secrets are documented as
  `release` environment secrets.
- Each recipient must be exactly one email address. A crafted entry such as `x <evil@example.com> <friend@example.org>`
  used to show as `friend@example.org` in the composer but went to `evil@example.com`; the composer now marks it invalid
  and the server refuses it. Reopened drafts quote display names.
- Signed mail is checked against the sender the reader shows. A From line with a second address hidden in a comment, or a
  header written `From :`, could make a signature by someone else show as valid. A signature from a certificate meant
  for something other than email (a website's, say) or made with SHA-1 is no longer shown as valid, and certificate
  addresses are read from the certificate's structure instead of its printed name.
- Shared folders: a folder someone else shares that the server now lists only as a parent (not openable) no longer shows
  its earlier mirrored mail, a failed rights check keeps the last known rights, and conversations, conversation counts
  and bulk actions leave out mail of shared folders you can no longer read.
- Other sites can no longer probe a signed-in user's mailbox: the API refuses reads that another site (or another app on
  the same domain) makes with the user's cookie, its answers are marked same-origin only, the Nextcloud Mail page cuts off
  windows that opened it, and a link from another site can no longer open a given message.

## [0.2.0] - 2026-11-29

### Security
- Mail content NCMail keeps is stored encrypted: cached message bodies and messages waiting to be sent (undo send, send
  later) in the database, and attachments waiting to be sent on disk. Bodies cached by earlier versions are removed when
  the service starts and fetched again when opened. See [docs/encryption.md](docs/encryption.md).
- The database keeps only a hash of each sign-in session id. Sessions from before the update end, and Nextcloud signs
  you in again on the next page load.
- The body search index no longer keeps a readable excerpt of each message (nothing showed it).
- Encryption in transit: the service can answer HTTPS itself (`NCMAIL_TLS_CERT`, `NCMAIL_TLS_KEY`), sends
  `Strict-Transport-Security` over HTTPS, uses TLS 1.2 or newer for every connection, and checks the database
  connection: it warns when a database on another machine is reached without TLS, and `NCMAIL_REQUIRE_TLS=1` refuses
  to start then.
- Secrets in memory: `SECRET_KEY` can be read from a file (`SECRET_KEY_FILE`, for Docker secrets), and is read once and
  removed from the environment at start. Logs redact passwords, keys, tokens, cookies and message sources. The image
  runs Node with OpenSSL's secure heap, and the compose file turns core dumps off.

### Fixed
- A folder whose sync lost its connection counts as syncing until the quick retry has run. Before, refreshing (or
  coming back to the tab) in that moment could show the folder as up to date without the mail that had just arrived.

## [0.1.1] - 2026-11-29

### Fixed
- A folder is synced by one sync at a time. When new mail arrived while you refreshed, the account's sync and the
  folder's sync could run side by side and miss a message, or not group a reply with its original, until the next sync.
- Renaming a folder says what happened to the filters that file into it: updated, still being updated when the filter
  server is slow, or not updated (check them in the settings). Before, a slow or briefly unavailable filter server made
  the rename say nothing, and a failure left filters pointing at the old name without a word. A failed attempt is now
  tried once more.
- Leaving the tab alone for a while no longer greets you with "Sync error: Connection not available". A connection to
  the mail server that was dropped meanwhile (by the server, a firewall, or the computer sleeping) is tried again a little
  later before it counts as an error. Coming back to the tab, or getting the network back, reopens live updates and
  checks the account and the open folder again quietly. Only a problem that is still there afterwards is shown: as a
  warning with **Try again**, not as a red error.

## [0.1.0] - 2026-11-28

The first release: a webmail client for IMAP and SMTP that runs as an app inside Nextcloud. It has two parts, a mail
service (container image `ghcr.io/martindahlswe/ncmail`, amd64 and arm64) and a Nextcloud app (`ncmail-0.1.0.tar.gz`
into `custom_apps/`). The app supports Nextcloud 33, 34 and 35. See [docs/deployment.md](docs/deployment.md).

### Reading and organizing mail
- IMAP and SMTP with any server. Headers are mirrored into PostgreSQL, so lists, paging, search and counts stay fast in
  big mailboxes, with live updates through IMAP IDLE and polling. The first sync fetches the last 24 months by default;
  older mail is found by search and loaded on demand.
- Several accounts, an **All inboxes** view, and conversations grouped by reply headers. Mail without reply headers is
  grouped by subject only when it clearly belongs together (a reply or forward, at most 60 days apart, someone in
  common, not a generic subject).
- Selection like a desktop client (click, Ctrl/⌘-click, Shift-click, Shift+arrows, select all), bulk actions, drag and
  drop to folders, and right-click menus on messages, folders, senders, attachments and recipients. Message actions use
  one order and the same names everywhere, and questions are asked in Mail's own dialogs.
- Create, rename, move and delete folders and subfolders on the mail server. Renaming keeps the mail and updates filters
  that file into the folder; deleting moves it into Trash, with Undo. Special folders cannot be renamed or deleted.
- Labels (IMAP keywords), saved searches, snooze, filters and out-of-office as a Sieve script (ManageSieve).
- Shared and public folders as the mail server offers them (IMAP namespaces and ACLs, for example Dovecot or Cyrus).
  Mail offers only what the server allows, and you can share your own folders as read-only or read and change. A
  shared folder the server lists but will not open is left out until it opens.
- Unsubscribe from mailing lists: one click where the list supports it (RFC 8058) and a matching DKIM signature passed,
  otherwise a mail to the list's address or its own page. Not offered in Junk.
- Reply to list (`l`), forward as attachment (.eml), view source, print, download .eml, and previews of images, PDFs,
  text, audio and video attachments.
- Read receipts: when a message asks for one, Mail offers to send it and remembers the answer (`$MDNSent`). Never sent
  without asking.

### Writing
- A rich-text composer with drafts saved as you type, attachments with progress, templates, undo send and send later
  (scheduled mail waits on the server).
- Several sender addresses per account, each with its own name, signature and optional Reply-To. Replies and forwards
  start from the address the message reached, also for Bcc and forwarded mail.
- Pictures in the text and in signatures, sent as inline parts and scaled down when large. HTML signatures pasted as
  source or copied from a web page are kept as they are, with a preview, and sent unchanged.
- A reminder when the text mentions an attachment and nothing is attached, and an option to ask for a read receipt.

### Search
- Operators `from:`, `to:`, `cc:`, `subject:`, `has:attachment`, `is:`, `label:`, `before:`, `after:` and `in:`, with
  `-` to negate. Search covers synced mail and older mail still on the server, and an optional full-text index of
  message bodies.

### Security and privacy
- Remote images are blocked until you load them. Images can always be shown from a sender or a domain, but only when
  the receiving server confirmed the From domain, and never in Junk.
- Phishing cues: SPF, DKIM and DMARC verdicts, look-alike domains, display-name tricks and deceptive links.
- OpenPGP and S/MIME signing, encryption, verification and decryption, with private keys stored encrypted. Encrypted mail
  with Bcc is sent as separate copies, and drafts of encrypted messages are stored encrypted to your own key.
- Message HTML is sanitized and shown in a sandboxed frame. Security headers and a content security policy on every
  response, and changes from other sites are refused.
- An outbound address policy (no private networks by default, `NCMAIL_PRIVATE_HOSTS`), an option to require TLS
  (`NCMAIL_REQUIRE_TLS`), versioned encryption keys with `rotate-key`, and limits that protect other users (accounts,
  live connections, uploads, attachments, queued mail, search terms, database time per request).
- The service refuses to start without sign-in on an address other machines can reach. See
  [docs/security-review.md](docs/security-review.md).

### Nextcloud integration
- Mail in the Nextcloud menu, inside Nextcloud's header, with Nextcloud's theme (branding, colours, light and dark).
- Sign-in through Nextcloud: the app signs a short-lived, single-use token (Ed25519) and the service holds only the
  public key. Sessions are short and end when the user signs out of Nextcloud or is removed. Server-to-server calls are
  signed together with the host they are meant for.
- Recipient suggestions from Contacts, attaching files from Files and saving attachments to Files, made through an app
  password that Nextcloud creates for Mail and that is revoked on disconnect.
- New mail in Nextcloud's notifications, the unread count on the menu entry, mail in Nextcloud's search, "Send by mail"
  in Files, "Write an email" in the contacts menu, and links that open a message or a new draft.
- Create a task, Create an event and Share to Talk from a message, each offered only when Nextcloud has the app.
- Calendar invitations are added to a Nextcloud calendar as tentative entries, and your answer there is carried back to
  the message. Updates and cancellations are applied automatically only from the event's organizer.
- When Nextcloud deletes a user, Mail deletes everything it kept for that user.

### Administration and operations
- Mail servers for everyone are set up on Nextcloud's **Administration settings > Mail** page: a domain lookup
  (autoconfig, DNS SRV, Thunderbird's list of providers), connection checks every 6 hours, a preview of what people
  see, and an option to limit people to the listed servers. `NCMAIL_MAIL_CONFIG` also works.
- People adding their own account get their servers looked up from their address when the administrator allows it.
- The admin page shows the versions of the app and the service and says which one to update when they do not match. It
  also warns when a second instance uses the same database; one instance per database is the supported setup.
- Metrics in Prometheus' format on a port of their own (`NCMAIL_METRICS_PORT`, off by default).
- Errors from the mail server are reported in plain words. `deploy/docker-compose.yml` runs a fixed version
  (`NCMAIL_VERSION`).

### Performance and accessibility
- Built for big mailboxes: sender and subject searches in a 500,000-message mailbox use the search index and answer
  well under 300 ms. Big imports take fair turns between users. See [docs/scaling.md](docs/scaling.md).
- Accessibility to WCAG 2.2 AA: focus handling in dialogs, a **Skip to messages** link, keyboard shortcuts, and
  contrast checks. Automated (axe-core) and keyboard-only checks run on every change. See
  [docs/accessibility.md](docs/accessibility.md).

### Notes
- Notifications for new mail appear within a minute when Nextcloud's background jobs run by cron; with AJAX background
  jobs only while someone has Nextcloud open.
- Shared folders follow the mail server's own permissions, which servers cache briefly, so a change can take a few
  minutes to show.

[Unreleased]: https://github.com/martindahlswe/ncmail/compare/v0.14.1...HEAD
[0.14.1]: https://github.com/martindahlswe/ncmail/compare/v0.14.0...v0.14.1
[0.14.0]: https://github.com/martindahlswe/ncmail/compare/v0.13.1...v0.14.0
[0.13.1]: https://github.com/martindahlswe/ncmail/compare/v0.13.0...v0.13.1
[0.13.0]: https://github.com/martindahlswe/ncmail/compare/v0.12.0...v0.13.0
[0.12.0]: https://github.com/martindahlswe/ncmail/compare/v0.11.4...v0.12.0
[0.11.4]: https://github.com/martindahlswe/ncmail/compare/v0.11.3...v0.11.4
[0.11.3]: https://github.com/martindahlswe/ncmail/compare/v0.11.1...v0.11.3
[0.11.1]: https://github.com/martindahlswe/ncmail/compare/v0.11.0...v0.11.1
[0.11.0]: https://github.com/martindahlswe/ncmail/compare/v0.10.2...v0.11.0
[0.10.2]: https://github.com/martindahlswe/ncmail/compare/v0.10.1...v0.10.2
[0.10.1]: https://github.com/martindahlswe/ncmail/compare/v0.10.0...v0.10.1
[0.10.0]: https://github.com/martindahlswe/ncmail/compare/v0.9.3...v0.10.0
[0.9.3]: https://github.com/martindahlswe/ncmail/compare/v0.9.2...v0.9.3
[0.9.2]: https://github.com/martindahlswe/ncmail/compare/v0.9.1...v0.9.2
[0.9.1]: https://github.com/martindahlswe/ncmail/compare/v0.9.0...v0.9.1
[0.9.0]: https://github.com/martindahlswe/ncmail/compare/v0.8.5...v0.9.0
[0.8.5]: https://github.com/martindahlswe/ncmail/compare/v0.8.4...v0.8.5
[0.8.4]: https://github.com/martindahlswe/ncmail/compare/v0.8.3...v0.8.4
[0.8.3]: https://github.com/martindahlswe/ncmail/compare/v0.8.2...v0.8.3
[0.8.2]: https://github.com/martindahlswe/ncmail/compare/v0.8.1...v0.8.2
[0.8.1]: https://github.com/martindahlswe/ncmail/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/martindahlswe/ncmail/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/martindahlswe/ncmail/compare/v0.6.3...v0.7.0
[0.6.3]: https://github.com/martindahlswe/ncmail/compare/v0.6.2...v0.6.3
[0.6.2]: https://github.com/martindahlswe/ncmail/compare/v0.6.1...v0.6.2
[0.6.1]: https://github.com/martindahlswe/ncmail/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/martindahlswe/ncmail/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/martindahlswe/ncmail/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/martindahlswe/ncmail/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/martindahlswe/ncmail/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/martindahlswe/ncmail/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/martindahlswe/ncmail/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/martindahlswe/ncmail/releases/tag/v0.1.0
