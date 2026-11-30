/**
 * A Content-Disposition header for a file name that comes from someone else (an attachment's name, an upload's): an ASCII
 * fallback that cannot break the header (quotes, backslashes, line breaks and non-ASCII replaced) plus the exact name as
 * RFC 5987 filename*. Node refuses header values outside Latin-1, so a raw non-ASCII name used to fail the download.
 */
export function contentDisposition(kind: "inline" | "attachment", filename: string): string {
  const name = (filename || "attachment").replace(/[\r\n]+/g, " ").trim() || "attachment";
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
