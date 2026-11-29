import tls from "node:tls";
import { readFileSync } from "node:fs";
import type { Pool } from "pg";
import type { FastifyBaseLogger } from "fastify";

/**
 * Encryption in transit, for the connections the service itself makes and accepts:
 *   - every outgoing TLS connection (IMAP, SMTP, Sieve, CalDAV, Nextcloud, PostgreSQL) uses TLS 1.2 or newer
 *   - NCMAIL_TLS_CERT / NCMAIL_TLS_KEY (PEM files) make the service answer HTTPS itself, for setups where the hop from the
 *     reverse proxy (or from Nextcloud) to the service crosses a network
 *   - the PostgreSQL connection is checked: unencrypted to another machine is refused with NCMAIL_REQUIRE_TLS=1, and warned about otherwise
 */

/** Never accept TLS 1.0 or 1.1, even if Node was started with an older floor (NODE_OPTIONS=--tls-min-v1.0). */
export function enforceTlsFloor() {
  if (tls.DEFAULT_MIN_VERSION !== "TLSv1.3") tls.DEFAULT_MIN_VERSION = "TLSv1.2";
}

/** HTTPS options for the service's own listener, or undefined to answer plain HTTP (behind a proxy on the same machine). */
export function httpsOptions(env = process.env): { cert: Buffer; key: Buffer; minVersion: "TLSv1.2" } | undefined {
  const certPath = env.NCMAIL_TLS_CERT ?? "", keyPath = env.NCMAIL_TLS_KEY ?? "";
  if (!certPath && !keyPath) return undefined;
  if (!certPath || !keyPath) throw new Error("Set both NCMAIL_TLS_CERT and NCMAIL_TLS_KEY (PEM files) to serve HTTPS, or neither.");
  const read = (p: string, what: string) => {
    try { return readFileSync(p); } catch (e: any) { throw new Error(`Could not read ${what} ${p} (${e?.code ?? e?.message}).`); }
  };
  return { cert: read(certPath, "NCMAIL_TLS_CERT"), key: read(keyPath, "NCMAIL_TLS_KEY"), minVersion: "TLSv1.2" };
}

/** True for a database reached over a Unix socket or the loopback interface, where there is no network to protect. */
export function isLocalDatabase(url = process.env.DATABASE_URL ?? ""): boolean {
  let host = "";
  try { host = new URL(url).hostname; } catch { return true; } // not a URL: libpq-style settings, a socket by default
  const socketHost = new URL(url).searchParams.get("host") ?? "";
  if (!host || host.startsWith("%2F") || socketHost.startsWith("/")) return true;
  return host === "localhost" || host === "[::1]" || host === "::1" || /^127\./.test(host);
}

/** Checks that the database connection is encrypted when it crosses a network. */
export async function checkDatabaseTls(pool: Pool, log: FastifyBaseLogger, env = process.env) {
  const { rows: [r] } = await pool.query("select ssl, version from pg_stat_ssl where pid = pg_backend_pid()");
  if (r?.ssl) { log.info({ tls: r.version }, "database connection is encrypted"); return; }
  if (isLocalDatabase(env.DATABASE_URL)) return;
  const msg = "The database connection is not encrypted. Add sslmode=verify-full (and sslrootcert=<CA file>) to DATABASE_URL (docs/encryption.md).";
  if (env.NCMAIL_REQUIRE_TLS === "1") throw new Error(`${msg} NCMAIL_REQUIRE_TLS=1 refuses to start without it.`);
  log.warn(msg);
}
