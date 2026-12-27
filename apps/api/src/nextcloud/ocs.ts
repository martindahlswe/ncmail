import { z } from "zod";
import { davFetch, httpError, type NcLink } from "./link.ts";

/** Nextcloud's OCS API as the connected user: the `data` of the answer, or an error with Nextcloud's own words. */
export async function ocs(l: NcLink, method: string, path: string, body?: unknown, timeoutMs?: number) {
  const r = await davFetch(l, `${l.baseUrl.replace(/\/$/, "")}${path}${path.includes("?") ? "&" : "?"}format=json`, {
    method, headers: { "OCS-APIRequest": "true", accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}), timeoutMs,
  });
  const j: any = await r.json().catch(() => null);
  if (!r.ok) {
    // Talk says what was wrong in data.message (a password its policy refuses, say): pass that on, and a refusal stays a refusal
    const said = typeof j?.ocs?.data?.message === "string" && j.ocs.data.message ? j.ocs.data.message : j?.ocs?.meta?.message;
    throw httpError([400, 403, 404].includes(r.status) ? r.status : 502, said || `Nextcloud answered ${r.status}`);
  }
  return j?.ocs?.data;
}

export const TALK = "/ocs/v2.php/apps/spreed/api/v4";
export const roomToken = z.string().regex(/^[a-z0-9]{4,64}$/i);
