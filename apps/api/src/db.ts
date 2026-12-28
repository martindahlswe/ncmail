import pg from "pg";

/** A Postgres statement_timeout in milliseconds from the environment (0 turns it off). */
export function timeoutMs(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return value !== undefined && value !== "" && Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

/** A connection pool size from the environment: a whole number from 1 up, anything else is the default. */
export function poolSize(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return value !== undefined && value !== "" && Number.isInteger(n) && n >= 1 ? n : fallback;
}

/** Requests: a runaway query (an expensive search, say) is cancelled instead of holding a connection for minutes. */
export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: poolSize(process.env.NCMAIL_DB_POOL, 20),
  statement_timeout: timeoutMs(process.env.NCMAIL_STATEMENT_TIMEOUT_MS, 30_000),
});

/**
 * Background work that may legitimately run long: big syncs, the body indexer, migrations, index backfills and removing
 * a whole account. Its own small pool with its own (by default no) statement_timeout, so the request limit does not break it.
 */
export const bgPool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: 5,
  statement_timeout: timeoutMs(process.env.NCMAIL_BACKGROUND_STATEMENT_TIMEOUT_MS, 0),
});

/**
 * Run a database operation again if Postgres aborts it as a deadlock victim (40P01) or serialization failure (40001).
 * Needed for operations that touch many rows while sync/indexing writes to the same ones, e.g. deleting an account.
 */
export async function retryOnDeadlock<T>(fn: () => Promise<T>, attempts = 5): Promise<T> {
  for (let i = 1; ; i++) {
    try { return await fn(); }
    catch (e: any) {
      if ((e?.code !== "40P01" && e?.code !== "40001") || i >= attempts) throw e;
      await new Promise((r) => setTimeout(r, 50 * i + Math.random() * 100));
    }
  }
}

/**
 * Run a one-off data change (a backfill for mail stored by an older version) unless it has completed before on this
 * database: otherwise every start reads whole tables again only to find nothing left to do.
 */
export async function runOnce(name: string, fn: () => Promise<void>) {
  if ((await bgPool.query("select 1 from data_migrations where name = $1", [name])).rowCount) return;
  await fn();
  await bgPool.query("insert into data_migrations (name) values ($1) on conflict do nothing", [name]);
}

export async function migrate() {
  // Advisory lock: concurrent starts (e.g. watch-mode restarts) must not run DDL at the same time.
  const client = await bgPool.connect(); // DDL on a big table (a new index) can take longer than the request limit
  try {
    await client.query("select pg_advisory_lock(727001)");
    await client.query(SCHEMA);
  } finally {
    await client.query("select pg_advisory_unlock(727001)").catch(() => {});
    client.release();
  }
}

import { KEYS_SCHEMA } from "./secure/schema.ts";

const SCHEMA = `
    create table if not exists accounts (
      id uuid primary key default gen_random_uuid(),
      name text not null,
      email text not null,
      imap_host text not null, imap_port int not null, imap_security text not null,
      imap_username text not null, imap_password_enc text not null,
      smtp_host text not null, smtp_port int not null, smtp_security text not null,
      smtp_username text not null, smtp_password_enc text not null,
      created_at timestamptz not null default now()
    );

    create table if not exists identities (
      id uuid primary key default gen_random_uuid(),
      account_id uuid not null references accounts(id) on delete cascade,
      name text not null,
      email text not null,
      is_default boolean not null default false,
      created_at timestamptz not null default now()
    );
    create unique index if not exists identities_one_default on identities (account_id) where is_default;
    create unique index if not exists identities_account_email on identities (account_id, lower(email));
    alter table identities add column if not exists signature_html text not null default '';
    alter table identities add column if not exists signature_is_html boolean not null default false;
    alter table identities add column if not exists signature_text text not null default '';
    alter table identities add column if not exists reply_to text not null default '';
    -- every account has at least its login address as an identity
    insert into identities (account_id, name, email, is_default)
      select a.id, a.name, a.email, true from accounts a
      where not exists (select 1 from identities i where i.account_id = a.id);

    create table if not exists folders (
      id bigserial primary key,
      account_id uuid not null references accounts(id) on delete cascade,
      path text not null,
      name text not null,
      delimiter text,
      special_use text,
      selectable boolean not null default true,
      uidvalidity bigint,
      uidnext bigint,
      highestmodseq bigint,
      total int not null default 0,
      unseen int not null default 0,
      last_synced_at timestamptz,
      status_checked_at timestamptz,
      sync_error text,
      unique (account_id, path)
    );

    create table if not exists messages (
      id bigserial primary key,
      folder_id bigint not null references folders(id) on delete cascade,
      uid bigint not null,
      message_id text,
      in_reply_to text,
      refs text[] not null default '{}',
      subject text not null default '',
      from_name text not null default '',
      from_addr text not null default '',
      to_addrs jsonb not null default '[]',
      cc_addrs jsonb not null default '[]',
      date timestamptz not null,
      flags text[] not null default '{}',
      size int not null default 0,
      has_attachments boolean not null default false,
      unique (folder_id, uid)
    );
    -- keyset pagination: folder + newest first
    create index if not exists messages_folder_date on messages (folder_id, date desc, id desc);

    -- conversations: messages sharing a thread_id belong together (account-wide, so Sent replies join Inbox threads)
    create sequence if not exists thread_seq;
    alter table messages add column if not exists thread_id bigint;
    create index if not exists messages_thread on messages (thread_id);
    -- the subject without reply prefixes, kept only for mail without reply headers: conversations by subject (threads.ts)
    alter table messages add column if not exists base_subject text;
    create index if not exists messages_base_subject on messages (base_subject) where base_subject is not null;
    create index if not exists messages_folder_thread on messages (folder_id, thread_id, date desc, id desc);
    -- every Message-ID / In-Reply-To / References value seen, pointing at its thread (lets siblings of a missing parent join)
    create table if not exists thread_keys (
      account_id uuid not null references accounts(id) on delete cascade,
      msgid text not null,
      thread_id bigint not null,
      primary key (account_id, msgid)
    );
    create index if not exists thread_keys_thread on thread_keys (thread_id);

    alter table folders add column if not exists status_checked_at timestamptz;

    -- search: lower-cased subject + sender + recipients, matched by substring via a trigram index
    create extension if not exists pg_trgm;
    alter table messages add column if not exists search_text text;
    create index if not exists messages_search_trgm on messages using gin (search_text gin_trgm_ops);
    -- the few rows whose search_text was cut off (hundreds of recipients): to:/cc: check those on the full lists (search.ts)
    create index if not exists messages_search_long on messages (id) where octet_length(search_text) > 15000;

    -- optional full-text index of message bodies (per account switch: accounts.index_bodies)
    alter table accounts add column if not exists index_bodies boolean not null default false;
    create table if not exists message_text (
      message_id bigint primary key references messages(id) on delete cascade,
      tsv tsvector not null
    );
    create index if not exists message_text_tsv on message_text using gin (tsv);

    -- the Unread and Starred list filters and the unread counts (47 ms at 66k messages without): only those messages, newest first. The
    -- predicates are written exactly as the list filters (routes.ts filterSql) write them, or the planner cannot use them.
    create index if not exists messages_unseen_date on messages (folder_id, date desc, id desc) where not ('\\Seen' = any(flags));
    create index if not exists messages_flagged_date on messages (folder_id, date desc, id desc) where '\\Flagged' = any(flags);
    drop index if exists messages_unseen; -- (folder_id) only; messages_unseen_date answers the counts as well

    -- keep planner statistics fresh on tables that grow in big bursts (a stale plan once cost 100x on the first minute after a big sync)
    alter table messages set (autovacuum_analyze_scale_factor = 0.01, autovacuum_analyze_threshold = 500);
    alter table thread_keys set (autovacuum_analyze_scale_factor = 0.01, autovacuum_analyze_threshold = 500);

    -- recipient suggestions (people who wrote to you, and people you wrote to)
    create table if not exists contacts (
      account_id uuid not null references accounts(id) on delete cascade,
      email text not null,
      name text not null default '',
      from_count int not null default 0,
      to_count int not null default 0,
      last_date timestamptz,
      primary key (account_id, email)
    );
    create index if not exists contacts_search on contacts using gin ((lower(name || ' ' || email)) gin_trgm_ops);

    -- list sorting (keyset pagination needs an index per order)
    create index if not exists messages_sort_from on messages (folder_id, (lower(coalesce(nullif(from_name, ''), from_addr))), id);
    create index if not exists messages_sort_subject on messages (folder_id, (lower(subject)), id);
    create index if not exists messages_sort_size on messages (folder_id, size desc, id desc);

    -- messages waiting to be sent (the "undo send" window), and failed ones
    create table if not exists outbox (
      id bigserial primary key,
      account_id uuid not null references accounts(id) on delete cascade,
      from_addr text not null,
      to_addrs text[] not null,
      subject text not null default '',
      raw bytea,
      send_at timestamptz not null,
      status text not null default 'pending',
      error text,
      draft_uid int,
      created_at timestamptz not null default now()
    );
    create index if not exists outbox_due on outbox (status, send_at);
    -- separately encrypted Bcc copies: [{ to, raw (base64) }]
    alter table outbox add column if not exists copies jsonb;
    alter table outbox add column if not exists claimed_at timestamptz; -- when delivery started (status 'sending')

    create table if not exists message_bodies (
      message_id bigint primary key references messages(id) on delete cascade,
      html text,
      text text,
      attachments jsonb not null default '[]',
      headers jsonb not null default '{}',
      fetched_at timestamptz not null default now()
    );
    -- whose account this is (a Nextcloud user id; '' when the app runs single-user)
    alter table accounts add column if not exists owner text not null default '';
    create index if not exists accounts_owner on accounts (owner);
    -- the user's connection to their Nextcloud (contacts, files); owner is '' when single-user
    create table if not exists nextcloud_links (
      owner text primary key, base_url text not null, username text not null, password_enc text not null,
      created_at timestamptz not null default now()
    );
    create table if not exists nc_contacts (
      owner text not null, href text not null, name text not null default '', emails text[] not null default '{}', org text not null default '',
      primary key (owner, href)
    );
    create index if not exists nc_contacts_search on nc_contacts using gin ((lower(name || ' ' || org)) gin_trgm_ops);
    -- calendar and contacts servers (CalDAV, CardDAV) a user connected, their calendars and address books, and the
    -- contacts copied from those address books for recipient suggestions. Events are not copied: they are read from the server.
    create table if not exists dav_accounts (
      id uuid primary key default gen_random_uuid(),
      owner text not null,
      name text not null,
      base_url text not null,
      username text not null default '',
      password_enc text,
      use_nextcloud boolean not null default false,
      calendar_home text not null default '',
      addressbook_home text not null default '',
      created_at timestamptz not null default now()
    );
    create index if not exists dav_accounts_owner on dav_accounts (owner);
    create table if not exists dav_collections (
      id uuid primary key default gen_random_uuid(),
      dav_account_id uuid not null references dav_accounts(id) on delete cascade,
      kind text not null check (kind in ('calendar', 'addressbook')),
      url text not null,
      name text not null,
      color text not null default '',
      enabled boolean not null default true,
      read_only boolean not null default false,
      synced_at timestamptz,
      unique (dav_account_id, url)
    );
    alter table dav_collections add column if not exists last_error text;
    -- someone else owns it (a book shared with you); null: not asked yet (dav/routes.ts: learnShared)
    alter table dav_collections add column if not exists shared boolean;
    -- left by features since removed: the calendar view's copies, and changes waiting while the server was out of reach
    drop table if exists dav_objects, pending_changes, pending_failures, pending_dav_changes, pending_dav_failures, desktop_settings;
    alter table dav_collections drop column if exists calendar_synced_at;
    create table if not exists dav_contacts (
      collection_id uuid not null references dav_collections(id) on delete cascade,
      href text not null, name text not null default '', emails text[] not null default '{}', org text not null default '',
      primary key (collection_id, href)
    );
    create index if not exists dav_contacts_search on dav_contacts using gin ((lower(name || ' ' || org)) gin_trgm_ops);
    -- the whole card too (encrypted), so its groups can be read again; cards without an email address are kept as well
    -- (suggestions only use the ones with one)
    alter table dav_contacts add column if not exists etag text not null default '';
    alter table dav_contacts add column if not exists sealed bytea;
    alter table dav_contacts add column if not exists phones text[] not null default '{}';
    -- contact groups: the card's UID, its CATEGORIES, and for a group card as Apple makes them, KIND and its members' UIDs
    alter table dav_contacts add column if not exists uid text not null default '';
    alter table dav_contacts add column if not exists categories text[] not null default '{}';
    alter table dav_contacts add column if not exists kind text not null default '';
    alter table dav_contacts add column if not exists members text[] not null default '{}';
    -- a fingerprint of the card's photo ('' without one): the mail list shows senders' photos (dav/addressbook.ts)
    alter table dav_contacts add column if not exists photo text not null default '';
    -- labels (names and colours; the label itself is an IMAP keyword on each message), saved searches, snoozed messages
    create table if not exists labels (
      account_id uuid not null references accounts(id) on delete cascade,
      slug text not null, name text not null, color text not null default '#2563eb',
      primary key (account_id, slug)
    );
    create table if not exists saved_searches (
      id bigserial primary key, account_id uuid not null references accounts(id) on delete cascade,
      name text not null, query text not null, created_at timestamptz not null default now()
    );
    create table if not exists snoozes (
      id bigserial primary key, account_id uuid not null references accounts(id) on delete cascade,
      dest_folder_id bigint not null, dest_path text not null, dest_uid bigint not null, return_path text not null, until timestamptz not null
    );
    create index if not exists snoozes_due on snoozes (until);
    -- where an account's ManageSieve server is, when it is not the IMAP host on the standard port
    create table if not exists sieve_settings (
      account_id uuid primary key references accounts(id) on delete cascade, host text not null default '', port int not null default 4190, security text not null default 'starttls'
    );
    alter table sieve_settings add column if not exists username text not null default '';
    alter table sieve_settings add column if not exists password_enc text;
    -- first sync keeps only recent mail (accounts.sync_months; null = the server default, 0 = everything); the rest can be loaded on demand
    alter table accounts add column if not exists sync_months int;
    alter table folders add column if not exists floor_uid bigint; -- (unused; kept so older databases keep working)
    alter table folders add column if not exists window_start timestamptz; -- mail older than this is not mirrored yet
    alter table folders add column if not exists unsynced_older int not null default 0;
    -- sign-in sessions (the cookie holds a random id; ending a session deletes the row)
    create table if not exists sessions (
      id text primary key, owner text not null, created_at timestamptz not null default now(), expires_at timestamptz not null
    );
    create index if not exists sessions_owner on sessions (owner);
    alter table sessions add column if not exists name text not null default '';
    alter table sessions add column if not exists email text not null default '';
    alter table sessions add column if not exists lang text not null default '';
    -- one-time sign-in tokens and signed requests already seen from Nextcloud
    create table if not exists handoff_used (jti text primary key, exp timestamptz not null);
    -- a user removed from Nextcloud: when it happened. Sign-in tokens minted before it are refused, and work that was
    -- already under way for that user (a request, a contacts sync) does not recreate their data afterwards. A sign-in
    -- with a token minted later (a new user given the same id) clears it.
    create table if not exists deleted_owners (owner text primary key, at timestamptz not null);
    -- data changes that only ever need to run once per database (see runOnce()); a new one gets a new name
    create table if not exists data_migrations (name text primary key, done_at timestamptz not null default now());
    alter table message_bodies add column if not exists sealed bytea;
    -- bodies cached by an older parser are fetched again (v3: protected mail, v4: List-Unsubscribe, v5: DKIM coverage of it,
    -- v6: List-Post and read-receipt requests, v7: the sender checks as the headers say them, and who a rule forwarded it from); bodies are stored encrypted (bodies.ts), so readable copies from before are
    -- dropped too (they are fetched again when opened). Both read the whole table, so only once: storeBody writes neither.
    -- A new parser version (content.ts HEADERS_VERSION) needs a new name here.
    do $$ begin
      if not exists (select 1 from data_migrations where name = 'bodies-v7-sealed') then
        delete from message_bodies where coalesce((headers->>'v')::int, 0) < 7 or sealed is null;
        insert into data_migrations (name) values ('bodies-v7-sealed');
      end if;
    end $$;
    -- the body index kept a readable excerpt of each message that nothing showed
    alter table message_text drop column if exists preview;
    ${KEYS_SCHEMA}

    -- reusable messages ("templates"), per person
    create table if not exists templates (
      id uuid primary key default gen_random_uuid(),
      owner text not null,
      name text not null,
      subject text not null default '',
      html text not null default '',
      created_at timestamptz not null default now()
    );
    create index if not exists templates_owner on templates (owner, lower(name));
    -- shared folders (IMAP namespaces and ACLs): whose folder it is, and what you may do there (null: everything)
    alter table folders add column if not exists namespace text not null default 'personal';
    alter table folders add column if not exists shared_owner text;
    alter table folders add column if not exists rights text;
    -- someone else's folder the server lists but will not open (a leftover share): hidden while it holds no mirrored mail
    alter table folders add column if not exists unavailable_at timestamptz;
    -- someone else's folder that answers STATUS but will not open (SELECT/EXAMINE refused): STATUS answers do not clear it,
    -- only an open that works does; open_checked_at is when opening it was last tried without being asked to
    alter table folders add column if not exists open_refused_at timestamptz;
    alter table folders add column if not exists open_checked_at timestamptz;
    -- the connection dropped while asking the server about someone else's folder (MYRIGHTS, GETACL, STATUS, a test open): after
    -- the second drop within a day those commands are not sent for that folder for a week (servers have crashed on them)
    alter table folders add column if not exists dropped_at timestamptz;
    alter table folders add column if not exists drops int not null default 0;
    alter table accounts add column if not exists supports_acl boolean not null default false;
    -- only your own folders act as Inbox, Sent, Trash...: moves and saves pick their target by special_use
    do $$ begin
      update folders set special_use = null where namespace <> 'personal' and special_use is not null;
      alter table folders add constraint folders_special_use_personal check (special_use is null or namespace = 'personal');
    exception when duplicate_object then null; end $$;
    -- per-user choices that are not tied to one account
    create table if not exists user_prefs (
      owner text primary key,
      notify_new_mail boolean not null default true
    );
    alter table user_prefs add column if not exists read_receipts text not null default 'ask';
    -- senders (an address, or "@domain" for everyone there) whose remote images load without asking, per person
    create table if not exists image_senders (
      owner text not null,
      sender text not null,
      created_at timestamptz not null default now(),
      primary key (owner, sender)
    );
    -- running service instances (a heartbeat each): one instance per database is the supported setup, so a second one is reported
    create table if not exists service_instances (
      id text primary key,
      host text not null default '',
      version text not null default '',
      started_at timestamptz not null default now(),
      seen_at timestamptz not null default now()
    );
    -- mail servers set up by a Nextcloud administrator in Nextcloud's admin settings (one row; NCMAIL_MAIL_CONFIG is merged with it)
    create table if not exists mail_server_config (
      id int primary key default 1 check (id = 1),
      config jsonb not null,
      updated_at timestamptz not null default now(),
      updated_by text not null default ''
    );
    -- the last connection check of each mail server set up for everybody (by its id), for the admin page
    create table if not exists mail_server_status (
      server_id text primary key,
      result jsonb not null,
      checked_at timestamptz not null default now()
    );
    -- new mail Nextcloud has yet to announce (or has announced and may take back once it is read).
    -- No foreign key: a message deleted after it was announced must still be reported, so its notification goes away.
    create table if not exists new_mail (
      message_id bigint primary key,
      owner text not null,
      created_at timestamptz not null default now(),
      delivered_at timestamptz
    );
    create index if not exists new_mail_pending on new_mail (message_id) where delivered_at is null;

    -- Nextcloud calendar to put invitations into, and what has been put there
    create table if not exists calendar_links (
      account_id uuid primary key references accounts(id) on delete cascade,
      base_url text not null, username text not null, password_enc text not null,
      calendar_href text not null, calendar_name text not null default '',
      auto_import boolean not null default true,
      created_at timestamptz not null default now()
    );
    -- "use my Nextcloud connection": the credentials are looked up in nextcloud_links when needed (always for NEXTCLOUD_URL),
    -- not copied here, so the app password can never be sent anywhere else from this table
    alter table calendar_links add column if not exists use_connection boolean not null default false;
    alter table calendar_links alter column password_enc drop not null;
    -- the invitations of a mail account go into one of the calendars connected under Calendars and contacts (its credentials
    -- come from that connection); links made before that keep their own server, user and password until another is chosen
    alter table calendar_links add column if not exists collection_id uuid references dav_collections(id) on delete cascade;
    create table if not exists calendar_imports (
      account_id uuid not null references accounts(id) on delete cascade,
      uid text not null, recurrence_id text not null default '',
      sequence int not null default 0, href text not null, status text not null default '', message_id bigint,
      imported_at timestamptz not null default now(),
      primary key (account_id, uid, recurrence_id)
    );
    alter table calendar_imports add column if not exists answer text not null default '';
    -- new mail that may hold an invitation, until it is added to the calendar (calendar/auto.ts); what could not be added yet
    -- (the calendar or mail server out of reach) waits for next_at
    create table if not exists invite_queue (
      message_id bigint primary key references messages(id) on delete cascade,
      account_id uuid not null references accounts(id) on delete cascade,
      attempts int not null default 0,
      next_at timestamptz not null default now(),
      last_error text not null default '',
      created_at timestamptz not null default now()
    );
    create index if not exists invite_queue_due on invite_queue (next_at);
    -- the message list's "Not verified" tag: the receiving server's Authentication-Results did not confirm the From domain
    -- (phishing.ts: isUnverified), worked out when a message is mirrored. Mail mirrored before this counts as confirmed.
    alter table messages add column if not exists unverified boolean not null default false;
    -- the account's server has confirmed a sender at least once: until then, missing results are no reason to doubt anyone
    alter table accounts add column if not exists senders_checked boolean not null default false;
    -- whose Authentication-Results are believed (authserv.ts): the names set for the account, and which name the newest
    -- Inbox messages had topmost, as [[received (ms), name, sender's domain], ...]; null until that was looked at
    alter table accounts add column if not exists authserv_ids text[] not null default '{}';
    alter table accounts add column if not exists authserv_seen jsonb;
    do $$ begin
      if not exists (select 1 from data_migrations where name = 'senders-checked-by-name') then
        -- it was set by results under any name before; the account's own server sets it again with the next Inbox sync
        update accounts set senders_checked = false where senders_checked;
        insert into data_migrations (name) values ('senders-checked-by-name');
      end if;
    end $$;
    -- the start of a message's text for the list's With preview layout, sealed like cached bodies (crypto.ts, purpose
    -- "preview", bound to the message): written by the body index, or when a message whose text is indexed is opened
    alter table message_text add column if not exists preview_sealed bytea;

    -- VIPs: the people whose mail matters most, per person, by address (lower case) and the same for every account. Their
    -- mail has a smart folder of its own (unified.ts), found through the index of senders below.
    create table if not exists vips (
      owner text not null,
      address text not null,
      name text not null default '',
      created_at timestamptz not null default now(),
      primary key (owner, address)
    );
    create index if not exists messages_from_lower on messages (lower(from_addr));
    -- muted conversations (mute.ts): every thread key (thread_keys.msgid) of the conversation when it was muted, so the mute
    -- holds when conversations merge or are numbered anew; new mail in it dated after muted_at skips the Inbox
    create table if not exists muted_keys (
      account_id uuid not null references accounts(id) on delete cascade,
      msgid text not null,
      muted_at timestamptz not null default now(),
      primary key (account_id, msgid)
    );
    -- "Remind me if no reply" (followups.ts): a message you sent (its Message-ID, as thread keys have it), brought back to
    -- the Inbox at due unless someone answered first
    create table if not exists follow_ups (
      id bigserial primary key,
      account_id uuid not null references accounts(id) on delete cascade,
      msgid text not null,
      subject text not null default '',
      to_addrs jsonb not null default '[]',
      sent_at timestamptz not null,
      due timestamptz not null,
      attempts int not null default 0,
      created_at timestamptz not null default now(),
      unique (account_id, msgid)
    );
    create index if not exists follow_ups_due on follow_ups (due);
    -- a queued message that asked for a reminder: when, its Message-ID and who it went to (To and Cc), for when it has gone
    alter table outbox add column if not exists follow_up_at timestamptz;
    alter table outbox add column if not exists message_id text;
    alter table outbox add column if not exists follow_up_to jsonb;

    -- the split inbox (screener.ts): each message's kind from its headers ('people', 'newsletter', 'notification'; null for
    -- mail mirrored before kinds were kept, which counts as from a person you know), and whether its List-Unsubscribe
    -- offers a way out (the Newsletters tab's Unsubscribe)
    alter table messages add column if not exists category text;
    alter table messages add column if not exists can_unsubscribe boolean not null default false;
    -- whether the split inbox is on (off unless switched on)
    alter table user_prefs add column if not exists split_inbox boolean not null default false;
    -- the Screener's decisions, per person, by address (lower case), the same for every account: yes (a known sender),
    -- newsletter (their mail is a newsletter) or no (their mail goes to Junk). decided_id is the newest message id when it
    -- was decided (mail mirrored after it is new); sieve_accounts the accounts whose filters hold a No's rule
    create table if not exists screener (
      owner text not null,
      address text not null,
      decision text not null check (decision in ('yes', 'no', 'newsletter')),
      decided_at timestamptz not null default now(),
      decided_id bigint not null default 0,
      sieve_accounts jsonb not null default '[]',
      primary key (owner, address)
    );
    -- the senders of starred and answered mail: they are known (screener.ts: knownByYouSql)
    create index if not exists messages_kept_from on messages (lower(from_addr)) where '\\Flagged' = any(flags) or '\\Answered' = any(flags);

    -- the prefix the server keeps the person's own folders under ("INBOX." on Courier, Cyrus and many hosting setups; '' without
    -- one): the top level of the folder list
    alter table accounts add column if not exists folder_prefix text not null default '';

    -- which new mail notifies in Nextcloud (notifyRules.ts): per account all, only from VIPs or none; per folder on or off
    -- where it differs from the default (null: a personal Inbox notifies, other folders do not); quiet hours per person
    alter table accounts add column if not exists notify text not null default 'all';
    alter table folders add column if not exists notify boolean;
    alter table user_prefs add column if not exists quiet_hours jsonb;

    -- encryption made easy (secure/encryption.ts). Where a stored key came from: null (imported), 'created' (made here),
    -- 'wkd' (found in the recipient's mail provider's key directory) or 'autocrypt' (came with their mail; unverified).
    -- peer: Autocrypt's state for a key that came with mail (lastSeen, autocryptTimestamp, preferEncrypt, in ms).
    -- backup_enc: a key made here, locked with the passphrase chosen for it (the backup file), sealed like private keys.
    alter table crypto_keys add column if not exists origin text;
    alter table crypto_keys add column if not exists peer jsonb;
    alter table crypto_keys add column if not exists backup_enc text;
    -- per account: look up recipients' keys at their providers (off unless switched on), keep keys that come with mail,
    -- send your own key with your mail, and switch encryption on by itself when everyone can get it
    create table if not exists encryption_settings (
      account_id uuid primary key references accounts(id) on delete cascade,
      look_up_keys boolean not null default false,
      keep_autocrypt_keys boolean not null default true,
      send_autocrypt boolean not null default true,
      auto_encrypt boolean not null default false,
      updated_at timestamptz not null default now()
    );
    -- keys sent to a provider's Web Key Service for publishing: sent, then confirmed once its check mail is answered
    create table if not exists key_publish (
      account_id uuid not null references accounts(id) on delete cascade,
      email text not null,
      fingerprint text not null,
      submission_address text not null,
      state text not null check (state in ('sent', 'confirmed')),
      updated_at timestamptz not null default now(),
      primary key (account_id, email)
    );

    -- the subject came from inside an encrypted message (outside it said something else, "..." say): answers and forwards
    -- that are encrypted keep it inside too (secure/protect.ts)
    alter table messages add column if not exists subject_inner boolean not null default false;
    create index if not exists messages_subject_inner on messages (folder_id) where subject_inner;

    -- the UIDVALIDITY a kept UID belongs to: it counts for nothing once the folder has another (uids.ts)
    alter table snoozes add column if not exists uidvalidity bigint;
    alter table outbox add column if not exists draft_uidvalidity bigint;
    -- extra connections that watch busy folders for new mail (watched.ts): null = the default, else how many
    alter table accounts add column if not exists watch_extra int;

    -- the outbox tries again by itself (outbox.ts): retry is 'later' or 'offline' while a message that failed waits for its
    -- next try, failing_since when it began failing; main_sent: the message itself went and only Bcc copies are left; claim
    -- tells the delivery that holds a row apart from any other
    alter table outbox add column if not exists retry text;
    alter table outbox add column if not exists attempts int not null default 0;
    alter table outbox add column if not exists failing_since timestamptz;
    alter table outbox add column if not exists main_sent boolean not null default false;
    alter table outbox add column if not exists claim uuid;
    -- the folder a sender address keeps its sent mail in ('': your own Sent), for example a shared mailbox's
    alter table identities add column if not exists sent_folder text not null default '';
    -- shared mailboxes offered as a sender address and answered (added, or no thanks), by their top folder (sharedSenders.ts)
    create table if not exists shared_senders_answered (
      account_id uuid not null references accounts(id) on delete cascade,
      root text not null,
      primary key (account_id, root)
    );
  `;
