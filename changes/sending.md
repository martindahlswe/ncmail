### Added
- **Outbox**: messages that could not be sent are tried again by themselves for a day when the mail server can't be reached or asks to wait (after 1, 2, 5, 10 and 30 minutes, then every half hour). **Outbox** in the sidebar lists what was not sent, what is not sent yet and what is scheduled, with Try again, Send now, Cancel and Discard….
- **Save sent copies in**: each sender address can keep its sent mail in a folder of its own, such as a shared mailbox's Sent. If that folder can't take the copy, it goes to your own Sent and Mail says so.
- When you can read a shared mailbox, Settings > Sender addresses offers once to send from its address too. Replies to mail in a shared mailbox start from the address that keeps its sent mail there.
- Recipients without a key have an open lock in the composer, once encryption is in use.

### Changed
- When the mail server refuses one of the addresses, the message is sent to no one, and Mail names the address and the server's reason. Before, the others got it and nothing said that one did not.
- Errors when sending say in plain words what happened, and whether the message went to no one, to some, or maybe. If the connection breaks while the server is taking a message, Mail does not try again by itself, so nothing is sent twice.
- A message that could not be sent from the composer is saved in Drafts at once.
- A complete address typed in To, Cc or Bcc is added as typed with Enter or Tab. A suggestion is taken only when you choose it.
- Tooltips in the composer show the shortcuts of your platform.
- Long pasted texts go in without spell checking, so the composer stays quick.

### Fixed
- A message the server had taken was reported as failed when its copy could not be saved in Sent, or when the account has no Sent folder. It now counts as sent, Mail says why there is no copy, and the draft stays as one.
- Messages sent later are dated when they go, not when they were written.
- Recipients whose name repeats their address or has a comma (`"Doe, Jane"`), as in drafts started in Outlook, can be sent to.
- Sending tries the mail server's other addresses when the first one can't be reached.
- Long file names keep their extension, attached messages have the line ends mail needs, long conversations no longer make a References header that grows without end, and attachments with an invalid type are sent as plain files.
- Unsubscribing by mail uses the subject the mailing list asks for.
