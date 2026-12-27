### Added
- **Revoked OpenPGP keys** are marked as revoked when the revocation is imported, found at the owner's mail provider or
  comes with their mail. They are no longer used to encrypt or sign, and an older copy does not undo it. Your own revoked
  key still opens old mail.
- **The real subject of mail that hides it**: the subject, recipients and date from inside an encrypted or validly signed
  message are shown, also in the message list once it was opened. Encrypted replies, forwards and drafts keep a hidden
  subject hidden.

### Changed
- Forwarding an encrypted message, also as an attachment, starts with encryption on, as replying already did.
- A key that only came with someone's mail no longer makes their signatures count as confirmed. Import the key, or look it
  up at their mail provider, to confirm it.
- A key that came with mail and is later found at the owner's mail provider counts as found there.
- A valid S/MIME signature says that whether the certificate was revoked since was not checked.

### Security
- Stricter checks of signed and encrypted mail.
