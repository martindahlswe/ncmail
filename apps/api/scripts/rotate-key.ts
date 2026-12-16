// Re-encrypts every stored secret and queued message under the current SECRET_KEY, and empties the body cache. Run after moving the old key to SECRET_KEY_OLD:  pnpm rotate-key
// A value that cannot be re-encrypted is reported (table, key) and skipped; the script then exits non-zero.
import pg from "pg";
import { pathToFileURL } from "node:url";
import { decryptWith, encrypt, isSealed, seal, unsealWith } from "../src/crypto.ts";

const targets: [string, string, string][] = [
  ["accounts", "id", "imap_password_enc"], ["accounts", "id", "smtp_password_enc"],
  ["nextcloud_links", "owner", "password_enc"], ["calendar_links", "account_id", "password_enc"],
  ["sieve_settings", "account_id", "password_enc"], ["crypto_keys", "id", "private_enc"], ["dav_accounts", "id", "password_enc"],
];

type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export async function rotateSecrets(db: Db, log: (line: string) => void = console.error) {
  let changed = 0, kept = 0;
  const failed: { table: string; column: string; key: string }[] = [];
  for (const [table, pk, col] of targets) {
    const { rows } = await db.query(`select ${pk}::text as pk, ${col} as v from ${table} where ${col} is not null`);
    for (const r of rows) {
      try {
        const { plain, current } = decryptWith(r.v);
        if (current && r.v.startsWith("v1:")) { kept++; continue; }
        await db.query(`update ${table} set ${col} = $1 where ${pk}::text = $2`, [encrypt(plain), r.pk]);
        changed++;
      } catch (e: any) {
        failed.push({ table, column: col, key: r.pk });
        log(`Could not re-encrypt ${table}.${col} where ${pk} = ${r.pk}: ${e?.message ?? e}`);
      }
    }
  }
  // queued outgoing mail (sealed with a key derived from SECRET_KEY, bound to its account)
  const { rows: queued } = await db.query("select id::text as pk, account_id::text as acc, raw, copies from outbox where raw is not null");
  for (const r of queued) {
    try {
      const reseal = (b: Buffer) => { const { plain, current } = unsealWith("outbox", b, r.acc); return current ? null : seal("outbox", plain, r.acc); };
      const raw = isSealed(r.raw) ? reseal(r.raw) : seal("outbox", r.raw, r.acc);
      let copiesChanged = false;
      const copies = (r.copies ?? []).map((c: { to: string; raw: string }) => {
        const b = Buffer.from(c.raw, "base64");
        const next = isSealed(b) ? reseal(b) : seal("outbox", b, r.acc);
        if (next) copiesChanged = true;
        return next ? { ...c, raw: next.toString("base64") } : c;
      });
      if (!raw && !copiesChanged) { kept++; continue; }
      await db.query("update outbox set raw = coalesce($1, raw), copies = $2 where id = $3",
        [raw, r.copies ? JSON.stringify(copies) : null, r.pk]);
      changed++;
    } catch (e: any) {
      failed.push({ table: "outbox", column: "raw", key: r.pk });
      log(`Could not re-encrypt outbox.raw where id = ${r.pk}: ${e?.message ?? e}`);
    }
  }
  // cached message bodies are only a cache: drop the ones under an old key, they are fetched again when opened
  await db.query("delete from message_bodies");
  // list previews (the body index's, bound to their message): sealed again under the current key; one that cannot be read
  // is dropped (it comes back when the message is opened)
  const { rows: previews } = await db.query("select message_id::text as pk, preview_sealed as v from message_text where preview_sealed is not null");
  for (const r of previews) {
    try {
      const { plain, current } = unsealWith("preview", r.v, r.pk);
      if (!current) await db.query("update message_text set preview_sealed = $1 where message_id = $2", [seal("preview", plain, r.pk), r.pk]);
    } catch { await db.query("update message_text set preview_sealed = null where message_id = $1", [r.pk]); }
  }
  return { changed, kept, failed };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  const { changed, kept, failed } = await rotateSecrets(db).finally(() => db.end());
  console.log(`Re-encrypted ${changed} secret(s); ${kept} were already under the current key.`);
  if (failed.length) {
    console.error(`${failed.length} secret(s) could not be re-encrypted (listed above). Keep SECRET_KEY_OLD until they are fixed or removed.`);
    process.exitCode = 1;
  } else console.log("Everything is under the current key. You can now remove SECRET_KEY_OLD.");
}
