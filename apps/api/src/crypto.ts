import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

/**
 * AES-256-GCM for stored secrets (mail passwords, app passwords, private keys).
 * Stored form: "v1:" + base64(iv | tag | ciphertext). Older values have no prefix and are read the same way.
 * To change the key: put the new one in SECRET_KEY and the previous one(s) in SECRET_KEY_OLD (comma separated),
 * restart, run `pnpm rotate-key`, then remove SECRET_KEY_OLD.
 */
const parse = (v: string) => {
  const b = Buffer.from(v.trim(), "base64");
  if (b.length !== 32) throw new Error("SECRET_KEY must be 32 bytes, base64 (openssl rand -base64 32)");
  return b;
};
/** Set by loadKeys() at start; until then (scripts, tests) the keys are read from the environment on each use. */
let loaded: { current: Buffer; old: Buffer[] } | undefined;
const fromEnv = (env: NodeJS.ProcessEnv, name: string) => {
  const file = env[`${name}_FILE`];
  if (file) { try { return readFileSync(file, "utf8").trim(); } catch (e: any) { throw new Error(`Could not read ${name}_FILE ${file} (${e?.code ?? e?.message}).`); } }
  return env[name] ?? "";
};
const splitKeys = (v: string) => v.split(",").map((s) => s.trim()).filter(Boolean).map(parse);
const key = () => loaded?.current ?? parse(fromEnv(process.env, "SECRET_KEY"));
const oldKeys = () => loaded?.old ?? splitKeys(fromEnv(process.env, "SECRET_KEY_OLD"));

/**
 * Read SECRET_KEY and SECRET_KEY_OLD (or SECRET_KEY_FILE / SECRET_KEY_OLD_FILE, for example Docker secrets) once, check
 * them, and remove them from the environment, so they are not passed to anything the service starts or shows the environment to.
 */
export function loadKeys(env: NodeJS.ProcessEnv = process.env) {
  loaded = { current: parse(fromEnv(env, "SECRET_KEY")), old: splitKeys(fromEnv(env, "SECRET_KEY_OLD")) };
  for (const n of ["SECRET_KEY", "SECRET_KEY_OLD"]) delete env[n];
}
/** Forget the loaded keys (tests). */
export function unloadKeys() { loaded = undefined; subkeys.clear(); }

export function encrypt(plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key(), iv);
  const enc = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return "v1:" + Buffer.concat([iv, c.getAuthTag(), enc]).toString("base64");
}

const open = (k: Buffer, raw: Buffer) => {
  // iv (12) + tag (16) at least; a full-length tag is required, so a truncated one cannot be forged more easily
  if (raw.length < 28) throw new Error("too short");
  const d = createDecipheriv("aes-256-gcm", k, raw.subarray(0, 12), { authTagLength: 16 });
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8");
};

/** `current` tells the caller whether the value is already under the current key (for rotation). */
export function decryptWith(blob: string): { plain: string; current: boolean } {
  const raw = Buffer.from(blob.replace(/^v1:/, ""), "base64");
  try { return { plain: open(key(), raw), current: true }; } catch { /* try the previous keys */ }
  for (const k of oldKeys()) { try { return { plain: open(k, raw), current: false }; } catch { /* next */ } }
  // One message for every failure: it does not say why (wrong key, damaged value).
  throw new Error("A stored secret could not be read. Check SECRET_KEY (and SECRET_KEY_OLD after changing it).");
}
export const decrypt = (blob: string) => decryptWith(blob).plain;

/*
 * Sealed data: mail content NCMail keeps for a while (cached bodies, queued outgoing mail, attachments waiting to be sent).
 * Each purpose has its own key, derived from SECRET_KEY with HKDF, and each value is bound to where it belongs (the
 * message or account it is stored with, as authenticated data), so a value copied to another row or column cannot be read.
 * Binary form: 00 6e 63 02 | iv (12) | tag (16) | ciphertext. Text form: "e2:" + base64 of that.
 */
const MAGIC = Buffer.from([0x00, 0x6e, 0x63, 0x02]);
const subkeys = new Map<string, Buffer>();
const subkey = (master: Buffer, purpose: string) => {
  const id = master.toString("base64") + "\0" + purpose;
  let k = subkeys.get(id);
  if (!k) { k = Buffer.from(hkdfSync("sha256", master, "ncmail", `ncmail:${purpose}`, 32)); subkeys.set(id, k); }
  return k;
};
const aad = (purpose: string, context: string) => Buffer.from(`${purpose}\0${context}`, "utf8");

/** Encrypt `plain` for `purpose`, bound to `context` (for example the id of the row it is stored in). */
export function seal(purpose: string, plain: Buffer | string, context = ""): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", subkey(key(), purpose), iv);
  c.setAAD(aad(purpose, context));
  const enc = Buffer.concat([c.update(typeof plain === "string" ? Buffer.from(plain, "utf8") : plain), c.final()]);
  return Buffer.concat([MAGIC, iv, c.getAuthTag(), enc]);
}

export const isSealed = (b: Buffer | null | undefined): b is Buffer => !!b && b.length >= 32 && b.subarray(0, 4).equals(MAGIC);

/** The reverse of seal(), with the current key or a previous one (SECRET_KEY_OLD). Throws if the value was changed or moved. */
export function unsealWith(purpose: string, blob: Buffer, context = ""): { plain: Buffer; current: boolean } {
  if (!isSealed(blob)) throw new Error("not a sealed value");
  const tryKey = (master: Buffer) => {
    const d = createDecipheriv("aes-256-gcm", subkey(master, purpose), blob.subarray(4, 16), { authTagLength: 16 });
    d.setAAD(aad(purpose, context));
    d.setAuthTag(blob.subarray(16, 32));
    return Buffer.concat([d.update(blob.subarray(32)), d.final()]);
  };
  try { return { plain: tryKey(key()), current: true }; } catch { /* try the previous keys */ }
  for (const k of oldKeys()) { try { return { plain: tryKey(k), current: false }; } catch { /* next */ } }
  throw new Error("Stored mail data could not be read. Check SECRET_KEY (and SECRET_KEY_OLD after changing it).");
}
export const unseal = (purpose: string, blob: Buffer, context = "") => unsealWith(purpose, blob, context).plain;

export const sealText = (purpose: string, plain: string, context = "") => "e2:" + seal(purpose, plain, context).toString("base64");
export const isSealedText = (v: unknown): v is string => typeof v === "string" && v.startsWith("e2:");
export const unsealText = (purpose: string, v: string, context = "") => unseal(purpose, Buffer.from(v.slice(3), "base64"), context).toString("utf8");

/** Log fields that may hold secrets, wherever they appear in a logged object (up to three levels deep). */
const SECRET_FIELDS = ["password", "pass", "appPassword", "privateData", "privateKey", "passphrase", "secret", "token", "authorization", "cookie", "raw"];
export const LOG_REDACT = { paths: SECRET_FIELDS.flatMap((f) => [f, `*.${f}`, `*.*.${f}`, `*.*.*.${f}`]), censor: "[redacted]" };
