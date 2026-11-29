# Encryption

What NCMail encrypts, with what, and what it leaves to the system it runs on.

## Stored data

| Data | Where | How |
| --- | --- | --- |
| Mail, Sieve, calendar and Nextcloud passwords, OpenPGP and S/MIME private keys | PostgreSQL | AES-256-GCM with `SECRET_KEY` (`v1:` values) |
| Cached message bodies (the newest inbox mail and messages you opened) | PostgreSQL `message_bodies.sealed` | AES-256-GCM with a key derived from `SECRET_KEY` for bodies, bound to the message |
| Messages waiting to be sent (undo send, send later, failed sends) | PostgreSQL `outbox.raw`, `outbox.copies` | AES-256-GCM with a key derived from `SECRET_KEY` for queued mail, bound to the account |
| Attachments uploaded for a message not sent yet | Files in `NCMAIL_UPLOAD_DIR` | AES-256-GCM with a random key per file, kept only in the service's memory: after a restart the files cannot be read and are removed |
| Sign-in sessions | PostgreSQL `sessions` | Only a SHA-256 hash of each session id is stored |
| The Nextcloud app's signing key | Nextcloud's app config | Stored as a sensitive value, which Nextcloud encrypts |

Keys for bodies and queued mail are derived from `SECRET_KEY` with HKDF-SHA-256, one per purpose. Each value is bound to
the row it belongs to (as authenticated data), so a value copied into another message or account cannot be read. A
cached body that cannot be read is dropped and fetched again from the mail server. Decrypted OpenPGP and S/MIME content
is never stored.

**Stays readable in PostgreSQL**, because listing, sorting and searching need it: message headers (sender, recipients,
subject, date, flags), the search text built from them, the optional body search index (`message_text.tsv`, a list of
the words in each message), recipient suggestions, label names and the subject and recipients of queued mail. Put the
database on an encrypted volume (LUKS, an encrypted cloud disk) and keep backups encrypted.

**Changing the key:** see [deployment.md](deployment.md#rotating-the-secret-key). `rotate-key` re-encrypts stored
secrets and queued mail, and empties the body cache, which fills again as mail is opened.
