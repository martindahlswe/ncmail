### Added
- **Mail server name** under Settings > (account): the name your mail server writes when it checks a sender (SPF, DKIM, DMARC). Only results with that name are believed. Mail suggests the name when most of your recent mail shows it, and uses the incoming mail server's name by itself once recent mail confirms it. `NCMAIL_AUTHSERV_ID` still decides for everybody.
- A note above a message whose sender your mail server could not confirm.
- Links rewritten by Microsoft Defender Safe Links, Proofpoint, Barracuda, Cisco, Trellix and Google are checked by where they really go, which pointing at them shows. Nothing is looked up on the network.

### Changed
- Links that may not go where you expect are numbered and open only from the warning above the message, after a question. A dismissed warning can be shown again.
- After the upgrade, an account whose mail server name is not known yet shows no sender as confirmed: images from trusted senders wait for a click, updates to invitations are not applied by themselves and one-click unsubscribe is not offered, until the name is confirmed by recent mail or set in Settings.
- Mail whose sender was not confirmed joins only the conversation it replies to.
- Mail with extremely nested formatting is shown as plain text.
- Address books that someone shares with you no longer count as people you know in the split inbox.

### Security
- **Stricter sender checks**, and stricter handling of links, names and formatting in mail.
