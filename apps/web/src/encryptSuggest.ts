/** Whether a message could be encrypted to everyone it goes to (the composer's hint and the recipient chips' locks). */
export type Protocol = "pgp" | "smime";
/** What the composer's security check says about this message (GET /accounts/:id/security). */
export interface Caps {
  from: string; sign: Record<Protocol, boolean>; drafts?: Record<Protocol, boolean>;
  recipients: { email: string; pgp: boolean; smime: boolean }[];
}

/**
 * The kind of encryption everyone you write to can get, and you can use (you have a key of that kind yourself), or null.
 * The one already chosen in the composer comes first, then PGP.
 */
export function encryptSuggestion(caps: Caps | null, preferred: Protocol = "pgp"): Protocol | null {
  if (!caps || caps.recipients.length === 0) return null;
  const order: Protocol[] = preferred === "smime" ? ["smime", "pgp"] : ["pgp", "smime"];
  return order.find((p) => caps.sign[p] && caps.recipients.every((r) => r[p])) ?? null;
}

/** Whether you could encrypt to this recipient: they have a key of a kind you have a key of too. */
export const canEncryptTo = (caps: Caps | null, address: string) => {
  const r = caps?.recipients.find((x) => x.email.toLowerCase() === address.toLowerCase());
  return !!r && (["pgp", "smime"] as const).some((p) => caps!.sign[p] && r[p]);
};
