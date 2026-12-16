import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { pool } from "./db.ts";
import { VIP_FOLDERS, fromVip } from "./unified.ts";
import { forgiveKnown } from "./screener.ts";

/**
 * VIPs: the people whose mail matters most. Kept per person, by address, the same for every account. Their mail has a
 * smart folder of its own (unified.ts: /api/vips/messages) and a VIP tag in the message list.
 */

const MAX = 500;
const ADDRESS = /^[^\s@<>()",;:\\]+@[^\s@<>()",;:\\]+\.[^\s@<>()",;:\\]+$/;
const httpError = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });

/** An address as the list keeps it: trimmed and lower case, or null when it is not one. */
export function vipAddress(s: string): string | null {
  const a = s.trim().toLowerCase();
  return a.length <= 320 && ADDRESS.test(a) ? a : null;
}

/** The VIPs (by name, then address) and their mail's counts, as the sidebar and Settings show them. */
async function view(owner: string) {
  const { rows: vips } = await pool.query(
    "select address, name from vips where owner = $1 order by lower(coalesce(nullif(name, ''), address)), address", [owner]);
  if (!vips.length) return { vips: [], total: 0, unseen: 0 };
  const { rows: [c] } = await pool.query(
    `select count(*)::int as total, count(*) filter (where not ('\\Seen' = any(m.flags)))::int as unseen
     from messages m join folders f on f.id = m.folder_id join accounts a on a.id = f.account_id
     where a.owner = $1 and ${fromVip(1)} and ${VIP_FOLDERS}`, [owner]);
  return { vips: vips.map((v) => ({ address: v.address as string, name: v.name as string })), total: c.total as number, unseen: c.unseen as number };
}

const addSchema = z.object({ addresses: z.array(z.string().max(320)).min(1).max(50), name: z.string().max(200).default("") });

export async function vipRoutes(app: FastifyInstance) {
  app.get("/api/vips", async (req) => view(req.owner));

  /** Makes the addresses VIPs (`name`: as the list shows them). */
  app.post("/api/vips", async (req) => {
    const b = addSchema.parse(req.body);
    const addresses = b.addresses.map(vipAddress);
    if (addresses.some((a) => !a)) throw httpError(400, "That is not an email address");
    const { rows: [n] } = await pool.query("select count(*)::int as n from vips where owner = $1 and not (address = any($2::text[]))", [req.owner, addresses]);
    if (n.n + new Set(addresses).size > MAX) throw httpError(400, `You can have at most ${MAX} VIPs. Remove some first.`);
    await pool.query(
      `insert into vips (owner, address, name) select $1, a, $3 from unnest($2::text[]) as a
       on conflict (owner, address) do update set name = case when excluded.name <> '' then excluded.name else vips.name end`,
      [req.owner, [...new Set(addresses)], b.name.trim()]);
    // a VIP you once said No to in the Screener: that No goes
    forgiveKnown(req.owner).catch(() => {});
    return view(req.owner);
  });

  app.delete<{ Params: { address: string } }>("/api/vips/:address", async (req) => {
    await pool.query("delete from vips where owner = $1 and address = $2", [req.owner, req.params.address.trim().toLowerCase()]);
    return view(req.owner);
  });
}
