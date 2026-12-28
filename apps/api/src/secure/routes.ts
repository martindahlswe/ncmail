import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { pool } from "../db.ts";
import { parsePgp } from "./pgp.ts";
import { parseSmime } from "./smime.ts";
import { deleteKey, encryptionKey, listKeys, markRevoked, ownEncryptionKey, saveKey, signingKey } from "./store.ts";
import { addrOf, mailOnly, usable, type ParsedKey, type Protocol } from "./types.ts";
import {
  accountAddresses, createKey, encryptionSettings, findKeys, hasOwnPgpKey, keyBackup, looking, pgpReach, publishKey, publishStatus, setEncryptionSettings,
} from "./encryption.ts";

const settingsBody = z.object({ lookUpKeys: z.boolean(), keepAutocryptKeys: z.boolean(), sendAutocrypt: z.boolean(), autoEncrypt: z.boolean() }).partial().strict();

const importBody = z.object({
  files: z.array(z.object({ name: z.string(), contentBase64: z.string() })).min(1).max(50),
  password: z.string().optional(),
});

/** OpenPGP packets start with a byte whose top bit is set; DER (certificates, PKCS#7/12) starts with 0x30. */
function looksPgp(name: string, data: Buffer): boolean {
  const head = data.subarray(0, 4096).toString("latin1");
  if (/-----BEGIN PGP /.test(head)) return true;
  if (/-----BEGIN /.test(head)) return false;
  return data.length > 0 && data[0] !== 0x30 && (data[0]! & 0x80) !== 0;
}

export async function secureRoutes(app: FastifyInstance) {
  // ---- import: any number of files; PGP and S/MIME are told apart by content, not by file name ----
  app.post<{ Params: { id: string } }>("/api/accounts/:id/keys/import", { bodyLimit: 30 * 1024 * 1024 }, async (req) => {
    const b = importBody.parse(req.body);
    const accountId = req.params.id;
    const { rows: ids } = await pool.query("select email from identities where account_id = $1", [accountId]);
    const mine = new Set<string>(ids.map((r) => r.email.toLowerCase()));

    const files = b.files.map((f) => ({ name: f.name, data: Buffer.from(f.contentBase64, "base64") }));
    const parsed: ParsedKey[] = [], errors: string[] = [];
    let needsPassword = false;
    for (const f of files.filter((f) => looksPgp(f.name, f.data))) {
      const r = await parsePgp(f.data, b.password);
      parsed.push(...r.keys); errors.push(...r.errors.map((e) => `${f.name}: ${e}`)); needsPassword ||= !!r.needsPassword;
      for (const k of r.revoked ?? []) if (await markRevoked(accountId, k)) errors.push(`Your copy of the key for ${k.emails.join(", ") || k.name || k.fingerprint} is now marked as revoked and will not be used.`);
    }
    const smimeFiles = files.filter((f) => !looksPgp(f.name, f.data));
    if (smimeFiles.length) {
      const r = parseSmime(smimeFiles, b.password);
      parsed.push(...r.keys); errors.push(...r.errors); needsPassword ||= !!r.needsPassword;
    }

    const imported: any[] = [];
    for (const k of parsed) {
      // Your own key must belong to one of this account's sender addresses; keys for other people are always fine.
      if (k.hasPrivate && !k.emails.some((e) => mine.has(e))) {
        errors.push(`The ${k.kind === "pgp" ? "key" : "certificate"} for ${k.emails.join(", ") || k.name} has a private key, but none of this account's sender addresses (${[...mine].join(", ")}) match. Add that address under Sender addresses first, or import only its public part as a contact.`);
        continue;
      }
      const r = await saveKey(accountId, k);
      if (r.revoked) { errors.push(`The key for ${k.emails.join(", ") || k.name} was revoked by its owner, so this older copy was not imported.`); continue; }
      imported.push({ id: r.id, kind: k.kind, name: k.name, emails: k.emails, fingerprint: k.fingerprint, hasPrivate: k.hasPrivate, created: r.created });
    }
    return { imported, errors, needsPassword };
  });

  // ---- list: your keys grouped under the sender address they are for, and other people's keys ----
  app.get<{ Params: { id: string } }>("/api/accounts/:id/keys", async (req) => {
    const { rows: ids } = await pool.query("select id, name, email from identities where account_id = $1 order by is_default desc, email", [req.params.id]);
    const keys = await listKeys(req.params.id);
    const view = (k: (typeof keys)[number]) => {
      const now = new Date();
      return {
        id: k.id, kind: k.kind, hasPrivate: k.hasPrivate, name: k.name, emails: k.emails, fingerprint: k.fingerprint,
        notBefore: k.notBefore, notAfter: k.notAfter, canSign: k.canSign, canEncrypt: k.canEncrypt,
        status: k.revoked ? "revoked" : !usable(k, now) ? (k.notAfter && k.notAfter < now ? "expired" : "not-yet-valid") : "valid",
        info: k.info, origin: k.origin ?? null, unverified: k.emails.length > 0 && k.emails.every((e) => mailOnly(k, e)), hasBackup: k.hasBackup,
      };
    };
    const own = keys.filter((k) => k.hasPrivate);
    const emails = new Set(ids.map((i) => i.email.toLowerCase()));
    return {
      identities: ids.map((i) => ({ identityId: i.id, name: i.name, email: i.email, keys: own.filter((k) => k.emails.includes(i.email.toLowerCase())).map(view) })),
      contacts: keys.filter((k) => !k.hasPrivate).map(view),
      hidden: own.filter((k) => !k.emails.some((e) => emails.has(e))).length, // keys whose address is no longer one of yours
    };
  });

  app.delete<{ Params: { id: string } }>("/api/keys/:id", async (req, reply) => {
    await deleteKey(req.params.id, req.owner);
    reply.code(204);
  });

  // ---- what can this message use? Asked while composing. ----
  // Each recipient: whether they have a key of each kind, and for OpenPGP where it came from (an unverified one, from their
  // mail, is never suggested). With "look up keys" on, recipients without a good key are looked up at their provider in the
  // background: `looking` says to ask again in a moment.
  app.get<{ Params: { id: string }; Querystring: { identityId?: string; to?: string } }>("/api/accounts/:id/security", async (req) => {
    const { rows } = await pool.query("select email from identities where account_id = $1 and ($2::uuid is null or id = $2) order by is_default desc limit 1", [req.params.id, req.query.identityId ?? null]);
    const from = (rows[0]?.email ?? "").toLowerCase();
    const protos: Protocol[] = ["pgp", "smime"];
    const sign: Record<string, boolean> = {};
    const drafts: Record<string, boolean> = {}; // whether drafts can be kept encrypted to your own key
    for (const p of protos) { sign[p] = !!(await signingKey(req.owner, from, p)); drafts[p] = !!(await ownEncryptionKey(req.owner, from, p)); }
    const recipients = [...new Set((req.query.to ?? "").split(",").map(addrOf).filter((a) => a.includes("@")))].slice(0, 200);
    await findKeys(req.params.id, req.owner, recipients);
    const rcpt = [];
    for (const r of recipients) {
      const reach = await pgpReach(req.owner, r);
      rcpt.push({ email: r, ...reach, smime: !!(await encryptionKey(req.owner, r, "smime")), looking: !reach.pgp || reach.pgpUnverified ? looking(r) : false });
    }
    const settings = await encryptionSettings(req.params.id);
    return { from, sign, drafts, recipients: rcpt, autoEncrypt: settings.autoEncrypt, looking: rcpt.some((r) => r.looking) };
  });

  // ---- encryption made easy: the account's choices, a key with one button, and publishing it at your provider ----
  app.get<{ Params: { id: string } }>("/api/accounts/:id/encryption", async (req) => ({
    settings: await encryptionSettings(req.params.id), hasPgpKey: await hasOwnPgpKey(req.params.id), addresses: (await accountAddresses(req.params.id)).emails,
  }));
  app.patch<{ Params: { id: string } }>("/api/accounts/:id/encryption", async (req) => {
    await setEncryptionSettings(req.params.id, settingsBody.parse(req.body ?? {}));
    return { settings: await encryptionSettings(req.params.id), hasPgpKey: await hasOwnPgpKey(req.params.id), addresses: (await accountAddresses(req.params.id)).emails };
  });
  app.post<{ Params: { id: string } }>("/api/accounts/:id/keys/create", async (req) => {
    const b = z.object({ passphrase: z.string().max(1024) }).parse(req.body);
    return createKey(req.params.id, b.passphrase);
  });
  app.get<{ Params: { id: string } }>("/api/keys/:id/backup", async (req, reply) => {
    const b = await keyBackup(req.params.id);
    reply.header("content-type", "application/pgp-keys");
    reply.header("content-disposition", `attachment; filename="${b.filename.replace(/"/g, "")}"; filename*=UTF-8''${encodeURIComponent(b.filename)}`);
    reply.header("cache-control", "no-store");
    return b.data;
  });
  app.get<{ Params: { id: string } }>("/api/accounts/:id/encryption/publish", async (req) => ({ addresses: await publishStatus(req.params.id, req.owner) }));
  app.post<{ Params: { id: string } }>("/api/accounts/:id/encryption/publish", async (req) => {
    const b = z.object({ email: z.string().max(320) }).parse(req.body);
    return { ok: true, ...(await publishKey(req.params.id, req.owner, b.email)) };
  });
}
