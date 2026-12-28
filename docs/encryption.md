# Encryption

What NCMail encrypts, with what, and what it leaves to the system it runs on.

## Stored data

| Data | Where | How |
| --- | --- | --- |
| Mail, Sieve, calendar and Nextcloud passwords, OpenPGP and S/MIME private keys, and the passphrase-locked backup of a key made in NCMail | PostgreSQL | AES-256-GCM with `SECRET_KEY` (`v1:` values) |
| Cached message bodies (the newest inbox mail and messages you opened) | PostgreSQL `message_bodies.sealed` | AES-256-GCM with a key derived from `SECRET_KEY` for bodies, bound to the message |
| Messages waiting to be sent (undo send, send later, failed sends) | PostgreSQL `outbox.raw`, `outbox.copies` | AES-256-GCM with a key derived from `SECRET_KEY` for queued mail, bound to the account |
| Copies of calendars and address books | PostgreSQL `dav_objects.sealed`, `dav_contacts.sealed` | AES-256-GCM with a key derived from `SECRET_KEY`. For searching and recipient suggestions, a contact's name, organisation, email addresses and phone numbers are also kept unencrypted in `dav_contacts` |
| Attachments uploaded for a message not sent yet | Files in `NCMAIL_UPLOAD_DIR` | AES-256-GCM with a random key per file, kept only in the service's memory: after a restart the files cannot be read and are removed |
| Sign-in sessions | PostgreSQL `sessions` | Only a SHA-256 hash of each session id is stored |
| The Nextcloud app's signing key | Nextcloud's app config | Stored as a sensitive value, which Nextcloud encrypts |

Keys for bodies and queued mail are derived from `SECRET_KEY` with HKDF-SHA-256, one per purpose. Each value is bound to
the row it belongs to (as authenticated data), so a value copied into another message or account cannot be read. A
cached body that cannot be read is dropped and fetched again from the mail server. Decrypted OpenPGP and S/MIME content
is never stored, except for a subject from inside an encrypted message (below).

**Stays readable in PostgreSQL**, because listing, sorting and searching need it: message headers (sender, recipients,
subject, date, flags), the search text built from them, the optional body search index (`message_text.tsv`, a list of
the words in each message), recipient suggestions, label names and the subject and recipients of queued mail. When a
message hides its subject inside the encryption, that subject is stored for the message list once you open the message;
it is not added to the search text. Put the
database on an encrypted volume (LUKS, an encrypted cloud disk) and keep backups encrypted.

**Changing the key:** see [deployment.md](deployment.md#rotating-the-secret-key). `rotate-key` re-encrypts stored
secrets and queued mail, and empties the body cache, which fills again as mail is opened.

## In transit

| Connection | Encryption |
| --- | --- |
| Browser to NCMail | HTTPS at the reverse proxy in front of the service. Over HTTPS the service sends `Strict-Transport-Security` (one year), and sets its cookie `Secure`. |
| Reverse proxy or Nextcloud to NCMail | Plain HTTP on the same machine. When it crosses a network, set `NCMAIL_TLS_CERT` and `NCMAIL_TLS_KEY` so the service answers HTTPS itself, and use `https://` for the app's service address in Nextcloud. Signed requests from Nextcloud are also signed over their content. |
| NCMail to IMAP, SMTP and ManageSieve | SSL/TLS, or STARTTLS that must succeed (no fallback to plain text). `NCMAIL_REQUIRE_TLS=1` refuses servers set to *None*. Certificates are always verified. |
| NCMail to Nextcloud and CalDAV | HTTPS with verified certificates; `NCMAIL_REQUIRE_TLS=1` refuses `http://` addresses. |
| NCMail to mail providers' key directories (WKD) | HTTPS only, with verified certificates, through the same private-network checks as mail servers. Only when "Look up keys at mail providers" is on, or when you publish your key. |
| NCMail to PostgreSQL | TLS when `DATABASE_URL` asks for it: `?sslmode=verify-full&sslrootcert=/path/to/ca.pem`. The service logs at start whether the connection is encrypted, warns when a database on another machine is reached without TLS, and with `NCMAIL_REQUIRE_TLS=1` refuses to start. |
| Metrics (`NCMAIL_METRICS_PORT`) | Plain HTTP, meant for the same machine; keep the port off the network. |

Every TLS connection the service makes or accepts uses TLS 1.2 or newer, whatever Node's own default was set to.

## In memory

A running service has to hold some things decrypted while it uses them: the mail it is showing or sending, and the
passwords of the IMAP connections it keeps open. NCMail keeps that short and contained:

- `SECRET_KEY` is read once at start (from the environment or `SECRET_KEY_FILE`) and removed from the environment, so
  it is not passed on to anything the service starts.
- Stored passwords and private keys are decrypted when a connection or a signature needs them, not kept in a cache.
  Decrypted OpenPGP and S/MIME mail is never cached.
- Attachment keys live only in memory, so staged files cannot be read once the service stops.
- Logs never carry passwords, keys, tokens, cookies or message sources, even inside an object logged by mistake.
- The container image runs Node with OpenSSL's secure heap (`--secure-heap`): private key material OpenSSL handles is
  kept in locked memory that is not swapped out and is wiped when freed.
- The compose file turns core dumps off (`ulimits: core: 0`), so a crash does not write memory to disk.

What a JavaScript service cannot do is keep everything it handles encrypted while it works on it, or wipe every copy
of a string from memory. Against someone who controls the host (reads its memory or swap), the protection is the host:
no swap or encrypted swap, no core dumps, and, for full encryption in use, a confidential VM (AMD SEV-SNP or Intel TDX)
that keeps the service's memory encrypted from the hypervisor.
