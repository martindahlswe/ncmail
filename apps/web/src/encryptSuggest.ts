/** Whether a message could be encrypted to everyone it goes to (the composer's hint and the recipient chips' locks). Pure, tested in apps/api/test/unit.test.ts. */
export type Protocol = "pgp" | "smime";

/** One recipient as the composer's security check sees them. */
export interface RecipientCaps {
  email: string; pgp: boolean; smime: boolean;
  /** where their OpenPGP key came from: "wkd" (their provider's key directory), "autocrypt" (their mail), "created", else imported */
  pgpFrom?: string | null;
  /** their only OpenPGP key came with their mail: nobody vouches for it */
  pgpUnverified?: boolean;
  /** ...and their recent mail came without it */
  pgpStale?: boolean;
  /** their provider is being asked for a key right now */
  looking?: boolean;
}

/** What the composer's security check says about this message (GET /accounts/:id/security). */
export interface Caps {
  from: string; sign: Record<Protocol, boolean>; drafts?: Record<Protocol, boolean>;
  recipients: RecipientCaps[];
  /** the account switches encryption on by itself when everyone can get it */
  autoEncrypt?: boolean;
  /** a recipient's provider is being asked for a key: ask again in a moment */
  looking?: boolean;
}

/** A key good enough to suggest encrypting: any S/MIME certificate, or an OpenPGP key that did not only come with their mail. */
const vouched = (r: RecipientCaps, p: Protocol) => (p === "pgp" ? r.pgp && !r.pgpUnverified : r.smime);

/**
 * The kind of encryption everyone you write to can get, and you can use (you have a key of that kind yourself), or null.
 * The one already chosen in the composer comes first, then PGP. An unverified key (it came with their mail) is never a
 * reason to suggest it, though you can still encrypt to it by hand.
 */
export function encryptSuggestion(caps: Caps | null, preferred: Protocol = "pgp"): Protocol | null {
  if (!caps || caps.recipients.length === 0) return null;
  const order: Protocol[] = preferred === "smime" ? ["smime", "pgp"] : ["pgp", "smime"];
  return order.find((p) => caps.sign[p] && caps.recipients.every((r) => vouched(r, p))) ?? null;
}

/**
 * Whether "Encrypt automatically" switches encryption on now: the account wants it, everyone can get it, the message is not
 * encrypted yet, and it was not switched on by itself before (switching it off again sticks for that message).
 */
export const autoEncryptNow = (caps: Caps | null, encrypting: boolean, alreadyDone: boolean, preferred: Protocol = "pgp"): Protocol | null =>
  caps?.autoEncrypt && !encrypting && !alreadyDone ? encryptSuggestion(caps, preferred) : null;

/** Whether you could encrypt to this recipient: they have a key of a kind you have a key of too. */
export const canEncryptTo = (caps: Caps | null, address: string) => {
  const r = caps?.recipients.find((x) => x.email.toLowerCase() === address.toLowerCase());
  return !!r && (["pgp", "smime"] as const).some((p) => caps!.sign[p] && r[p]);
};

export type Lock = "verified" | "unverified" | "none" | "looking";

/** The lock on a recipient's chip. An S/MIME certificate counts as verified (a certificate authority vouches for it). */
export function lockOf(r: Pick<RecipientCaps, "pgp" | "smime" | "pgpUnverified" | "looking">): Lock {
  if (r.smime || (r.pgp && !r.pgpUnverified)) return "verified";
  if (r.pgp) return "unverified";
  return r.looking ? "looking" : "none";
}

/** A recipient's keys that you can use: a key only counts when you have one of that kind yourself (to sign and to keep a readable copy). */
export const usableKeys = (caps: Caps, r: RecipientCaps): RecipientCaps => ({ ...r, pgp: r.pgp && caps.sign.pgp, smime: r.smime && caps.sign.smime });

/**
 * The lock a recipient's chip carries, or null for none: an open lock (no key) only once encryption is in play, which is when
 * you have a key yourself or switched encryption on. Someone whose key is of a kind you have none of gets no lock.
 */
export function chipLock(caps: Caps, r: RecipientCaps, encrypting: boolean): Lock | null {
  const lock = lockOf(usableKeys(caps, r));
  if (lock !== "none") return lock;
  return (encrypting || caps.sign.pgp || caps.sign.smime) && !r.pgp && !r.smime ? "none" : null;
}

/** The chip's words: why the lock looks as it does. */
export function lockText(r: RecipientCaps): string {
  const a = r.email;
  switch (lockOf(r)) {
    case "verified": return r.pgp && !r.smime && r.pgpFrom === "wkd" ? `${a} can get encrypted mail (key found at their mail provider)` : `${a} can get encrypted mail`;
    case "unverified": return `Unverified key for ${a}: it came with their mail, so encrypting isn't suggested. You can still encrypt by hand.${r.pgpStale ? " Their recent mail came without their key, so it may be out of date." : ""}`;
    case "looking": return `Looking for a key for ${a}…`;
    default: return `No key for ${a}: they can't get encrypted mail yet`;
  }
}

/** The recipients whose only OpenPGP key is unverified (for the note while encrypting with OpenPGP). */
export const unverifiedOf = (recipients: RecipientCaps[]) => recipients.filter((r) => r.pgp && r.pgpUnverified).map((r) => r.email);
