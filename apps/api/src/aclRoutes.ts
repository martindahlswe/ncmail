import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { pool } from "./db.ts";
import { loadAccount } from "./accounts.ts";
import { withImap } from "./mail.ts";
import type { ImapFlow } from "imapflow";
import { ACCESS, accessOf, deleteAcl, droppedOn, getAcl, isQuarantined, noteDrop, setAcl } from "./acl.ts";

const httpError = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
// a user name on the mail server; never the special identifiers ("anyone", "authenticated", "owner", groups, negative rights)
const userId = z.string().trim().min(1).max(256)
  .refine((s) => !/[\s"\\]/.test(s) && !/^[-$]/.test(s) && !["anyone", "authenticated", "owner", "administrators"].includes(s.toLowerCase()),
    "Enter the other person's user name on the mail server");

async function ownFolder(id: string, owner: string) {
  const { rows: [f] } = await pool.query(
    "select f.id, f.path, f.account_id, f.namespace, f.selectable, f.rights, f.drops, f.dropped_at, a.supports_acl, a.imap_username from folders f join accounts a on a.id = f.account_id where f.id = $1 and a.owner = $2", [id, owner]);
  if (!f) throw httpError(404, "Folder not found");
  // your own folders, or any folder where the server gives you the right to manage access ("a"), such as a public folder you look after
  const mayAdminister = f.namespace === "personal" || String(f.rights ?? "").includes("a");
  if (!f.selectable || !mayAdminister) throw httpError(400, "You cannot change who can use this folder.");
  if (!f.supports_acl) throw httpError(400, "Your mail server does not support sharing folders.");
  if (isQuarantined(f)) throw httpError(409, "The mail server closed the connection when asked about this folder, so NCMail does not ask it again for now.");
  return f;
}

/** An ACL command on this folder; when the connection goes away during it, that is recorded (see noteDrop). */
async function onFolder<T>(f: { account_id: string; path: string }, fn: (c: ImapFlow) => Promise<T>): Promise<T> {
  const cfg = await loadAccount(f.account_id);
  return withImap(cfg.imap, async (c) => {
    try { return await fn(c); }
    catch (e) {
      if (!droppedOn(c, e)) throw e;
      await noteDrop(f.account_id, f.path);
      throw httpError(502, "The mail server closed the connection when asked about this folder. Try again later.");
    }
  });
}

/** Sharing folders with other users of the same mail server (RFC 4314): your own, or ones the server lets you administer. */
export async function aclRoutes(app: FastifyInstance) {
  app.get<{ Params: { id: string } }>("/api/folders/:id/acl", async (req) => {
    const f = await ownFolder(req.params.id, req.owner);
    const entries = await onFolder(f, (c) => getAcl(c, f.path));
    return entries
      .filter((e) => e.identifier.toLowerCase() !== String(f.imap_username).toLowerCase() && !/^(owner|anyone|authenticated)$/i.test(e.identifier))
      .map((e) => ({ user: e.identifier, access: accessOf(e.rights), rights: e.rights }));
  });

  app.put<{ Params: { id: string } }>("/api/folders/:id/acl", async (req) => {
    const { user, access } = z.object({ user: userId, access: z.enum(["read", "write"]) }).parse(req.body);
    const f = await ownFolder(req.params.id, req.owner);
    if (user.toLowerCase() === String(f.imap_username).toLowerCase()) throw httpError(400, "That is you.");
    await onFolder(f, (c) => setAcl(c, f.path, user, ACCESS[access]));
    return { user, access };
  });

  app.delete<{ Params: { id: string; user: string } }>("/api/folders/:id/acl/:user", async (req, reply) => {
    const user = userId.parse(req.params.user);
    const f = await ownFolder(req.params.id, req.owner);
    await onFolder(f, (c) => deleteAcl(c, f.path, user));
    reply.code(204);
  });
}
