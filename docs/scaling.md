# Big mailboxes and many users

- The first sync of a folder brings in the last 24 months (Settings > account > Sync and search, or `NCMAIL_INITIAL_SYNC_MONTHS`; 0 = everything). Older mail stays on the server: **search still finds it** (it searches the server and adds the newest matches), the list ends with "Load 5,000 more", and "Load them all now" is in the settings.
- Big imports run `NCMAIL_MAX_HEAVY_SYNCS` at a time (default 2); the rest wait and the folder says so. Turns are fair between users: while someone else waits, one user holds at most one slot. Older-mail searches run `NCMAIL_MAX_OLDER_SEARCHES` at a time (default 4), in the background of the search that asked; an account runs one at a time, and only for its newest search (one replaced while typing is dropped or stopped).
- One service instance per database is the supported setup: it serves many users, and two instances on one database can work against each other (see [deployment.md](deployment.md#run-the-service)). Give that one instance more CPU and memory, and keep PostgreSQL on fast storage, rather than adding instances.

## Measured

All on one laptop (Apple silicon), with the mail server and PostgreSQL in Docker on the same machine, so the mail server
competed with the service for the same CPU.

**A 110,000-message mailbox** (66,300 in the inbox): list pages take 2 to 3 ms, also 50,000 rows deep, and the first list
paints in 45 ms. More in [design.md](design.md#6-performance).

**A 500,000-message mailbox** (331,500 in the inbox), mirrored whole:

| | Direct | Through a 100 ms round trip |
| --- | --- | --- |
| First inbox page after adding the account | 1.1 s | 2.9 s |
| Whole inbox mirrored | about 3 minutes | about 5 minutes |
| List pages, also 200,000 rows deep | 4-8 ms | 4-22 ms |
| Searches (typical) | 10-260 ms | 15-300 ms |
| Opening a message that is not cached yet | 0.9 s | 1.3 s |
| Service memory / database | under 100 MB / about 600 MB | under 100 MB / about 550 MB |

**Fifty users connecting at the same moment**, each with a 5,444-message mailbox (272,200 messages in all, over six years),
then browsing, opening, searching and marking mail for 90 seconds:

- With the default 24-month window, every inbox was ready after 49 s (half of them within 21 s). Opening a message took
  26 ms (p50) and 232 ms (p95), listing the inbox 14 ms and 308 ms, searching 298 ms and 5.7 s (searches that also asked the
  mail server for older mail). No errors.
- At the peak the service used about 250 MB of memory and one CPU core at about 80%, with 12 database connections and 150
  IMAP connections open. The database was 282 MB.
- Mirroring everything instead (`NCMAIL_INITIAL_SYNC_MONTHS=0`) took 145 s until every inbox was ready, with a database of
  480 MB and slower worst cases while the imports ran. The 24-month default is why the first sync stays short.

## Running more than one instance (design, not built yet)

Today the service is built for one instance per database: the fifty-user test above ran on one instance at about 80% of
one core. This section is the plan for when that is not enough. Nothing here is implemented; single-instance installs
must keep working unchanged (the role defaults to doing everything, as now).

The approach needs no new infrastructure: separate the work that must happen exactly once from the work any replica can
do, and move the state that lives in one process's memory into PostgreSQL, which every replica already shares.

### Already safe with several replicas

- Sessions are stored in PostgreSQL; the in-process copy is only a 15-second cache.
- Hand-off tokens are marked used in PostgreSQL (`handoff_used`), so a token can't be replayed against another replica.
- The outbox claims messages with `for update skip locked`, so a scheduled message is sent once.
- Cached bodies, the message mirror and the one-off data migrations (`data_migrations`) are in PostgreSQL.
- `SECRET_KEY` comes from the environment, so every replica can read what another sealed.

### What breaks with several replicas, and the fix

| In one process's memory today | With several replicas | Plan |
| --- | --- | --- |
| Live updates (`events.ts` publishes to the open streams of this process) | An event on one replica never reaches a browser connected to another | PostgreSQL `LISTEN/NOTIFY` as the event bus: every replica listens and passes events to its own streams. The payloads are small (account and folder ids). |
| IDLE connections, background sync, snooze, calendar answers, the body indexer, cleanup timers | Every replica runs all of them: duplicate IDLE connections, double syncs, more load on the mail servers | A role for the same image: `NCMAIL_ROLE=all` (default, as today), `api` (HTTP only) or `worker` (the background work). Run one worker and as many API replicas as needed. |
| Sync locks (`once`, `oneSyncPerFolder`, the account lock) | Two replicas can sync the same folder at the same time | PostgreSQL advisory locks per folder and account, or API replicas ask the worker to sync (over the bus) and wait for its event. |
| Session revocation (the `endedAt` map and the 15-second cache) | Signing out, or a user disabled in Nextcloud, still works on other replicas for up to 15 seconds | Send revocations over the bus, or record when a session ended in the sessions table and check it. This one matters for security. |
| Sign-in throttling (the `failures` map) | Each replica counts on its own, so the real limit is the setting times the replicas | Count failures in a small table. |
| Undo for moves (`undo.ts`, five minutes) | Undo fails when the request reaches another replica | Keep undo entries in a table, with their expiry. |
| Attachments being written (encrypted files in the container's temporary folder, and an in-memory index) | Uploaded to one replica, sent from another: the file is not there | Keep staged uploads, still encrypted, in PostgreSQL (they are short-lived and capped) or in S3-compatible storage. |
| The IMAP connection cap (6 per login, per process) | Each replica opens its own 6, so several replicas pass the mail server's per-user limit again | Sticky sessions at the ingress (a cookie), so one user's requests and warm connections stay on one replica, and a lower cap per replica when there are many. In the worker each account's connections live in one place. |
| Schema migrations at start | Several replicas migrate at once | Hold a PostgreSQL advisory lock while migrating. |
| The single-instance warning (`service_instances`) | Warns on every replica | Turn it into a registry that knows each instance's role, and warn only when two run the worker role. |
| Caches (older-mail search results, body index counts, presets, theme, known contacts) | Each replica has its own | Fine as they are; the "older mail found" search event goes over the bus. |
| Metrics | Per replica | Fine: scrape every replica. |

### Phases

1. **Several API replicas, one worker.** The role setting, the event bus, revocations over the bus, undo, throttling
   and staged uploads in PostgreSQL, the migration lock, and sticky sessions in the ingress. In Kubernetes: an
   `ncmail-api` Deployment that scales on CPU, and an `ncmail-worker` Deployment with one replica (Recreate). This
   scales HTTP, reading, search and sending; IMAP sync stays on the one worker, which handles many accounts already.
2. **Workers shared out by account**, only if one worker is the bottleneck: workers claim accounts with a lease
   (a table with a heartbeat, or an advisory lock per account), and an account moves when its worker goes away, so IDLE
   and sync for an account always run in exactly one place.
3. **The database.** Replicas times `NCMAIL_DB_POOL` (default 20) connections use up PostgreSQL's `max_connections`
   quickly: put PgBouncer in front (transaction mode), with the event bus's `LISTEN` on its own direct connection,
   which PgBouncer in transaction mode does not support. Read replicas for lists and search only if ever needed.

### Before starting

- Measure first how many users and accounts one instance handles with the load test, to know whether phase 2 is ever
  needed.
- This replaces the one-instance rule in [deployment.md](deployment.md#run-the-service); that page, the multi-instance
  warning and the upgrade test change with it.
