import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IMAP_HOST, IMAP_PORT, SMTP_PORT, TEST_PASSWORD, user } from "./env.ts";
import { startApi } from "./server.ts";
import { addAccount, api, apiRaw, createMailbox, deliver, imap, messages, resetMailbox, sleep, syncFolder, waitFor, type Acct } from "./helpers.ts";
import { setAcl } from "../src/acl.ts";

/** Folders shared between users of the same mail server (IMAP namespaces and ACLs, RFC 2342 / RFC 4314). */
const OWNER = user(3), OTHER = user(4), CURATOR = user(9), READER = user(10);
let anna: Acct, ben: Acct, curator: Acct, reader: Acct;
let team: any;

/** Sync the account until its folder list shows what we expect (a sync runs in the background). */
const until = <T>(a: Acct, check: (folders: any[]) => T | false | undefined | null, what: string) =>
  // generous: under the full parallel suite the (emulated) test Dovecot can be slow to list shared folders
  waitFor(async () => { await api(`/accounts/${a.id}/sync`, { method: "POST" }); return check(await a.folders()); }, { what, timeout: 60_000, interval: 300 });
const sharedTeam = async () => (await ben.folders()).find((f: any) => f.path === "Shared/u03/Team");

beforeAll(async () => {
  await resetMailbox(OWNER); await resetMailbox(OTHER);
  await createMailbox(OWNER, "Team");
  await deliver(OWNER, "Team", { subject: "Team plans", text: "for everyone", from: "Tess Teamlead <tess.teamlead@example.org>" });
  anna = await addAccount(OWNER);
  ben = await addAccount(OTHER);
  team = await anna.folder("Team");
  // a public folder (the test server's "Public/" namespace): everyone may read it, the curator may manage it
  await resetMailbox(CURATOR); await resetMailbox(READER);
  await imap(CURATOR, async (c) => {
    await c.mailboxCreate("Public/News").catch(() => {});
    const lock = await c.getMailboxLock("Public/News");
    try { if ((c.mailbox as any).exists > 0) await c.messageDelete("1:*"); } finally { lock.release(); }
  });
  await deliver(CURATOR, "Public/News", { subject: "Company news", text: "for all" });
  curator = await addAccount(CURATOR);
  reader = await addAccount(READER);
}, 90_000);
afterAll(async () => {
  for (const a of [anna, ben, curator, reader]) if (a) await api(`/accounts/${a.id}`, { method: "DELETE" });
  await resetMailbox(OWNER);
});

describe("shared folders", { timeout: 150_000 }, () => {
  it("knows the server can share, and that your own folders are yours", async () => {
    expect((await api<any[]>("/accounts")).find((a) => a.id === anna.id).supportsAcl).toBe(true);
    expect(team).toMatchObject({ namespace: "personal", sharedOwner: null, rights: null });
  });

  it("shares a folder read-only; it appears for the other user under Shared, owned by the first", async () => {
    await api(`/folders/${team.id}/acl`, { method: "PUT", body: { user: OTHER, access: "read" } });
    expect(await api(`/folders/${team.id}/acl`)).toEqual([{ user: OTHER, access: "read", rights: "lrs" }]);
    const f = await until(ben, (l) => l.find((x) => x.path === "Shared/u03/Team"), "the shared folder");
    expect(f).toMatchObject({ namespace: "other", sharedOwner: "u03", rights: "lrs", specialUse: null, selectable: true });
    const roots = (await ben.folders()).filter((x: any) => x.path === "Shared" || x.path === "Shared/u03");
    expect(roots.map((x: any) => [x.path, x.namespace, x.selectable])).toEqual(expect.arrayContaining([["Shared", "other", false], ["Shared/u03", "other", false]]));
    await syncFolder(f.id);
    expect(await waitFor(async () => { const l = (await messages(f.id)).map((m) => m.subject); return l.length ? l : false; }, { what: "the shared folder's messages" })).toEqual(["Team plans"]);
    // its senders do not become your recipient suggestions: they would stay behind after the share ends
    expect(await api<any[]>(`/contacts?q=teamlead&accountId=${ben.id}`)).toEqual([]);
  });

  it("someone else's folders never act as your Sent or Trash", async () => {
    const sent = await anna.folder("Sent");
    await api(`/folders/${sent.id}/acl`, { method: "PUT", body: { user: OTHER, access: "read" } });
    const theirs = await until(ben, (l) => l.find((x) => x.path === "Shared/u03/Sent"), "the shared Sent folder");
    expect(theirs.specialUse).toBeNull();
    expect((await ben.folders()).filter((x: any) => x.specialUse === "\\Sent").map((x: any) => x.path)).toEqual(["Sent"]);
    await api(`/folders/${sent.id}/acl/${encodeURIComponent(OTHER)}`, { method: "DELETE" });
  });

  it("lets the owner allow changes, and shows it in the other user's rights", async () => {
    await api(`/folders/${team.id}/acl`, { method: "PUT", body: { user: OTHER, access: "write" } });
    expect((await api<any[]>(`/folders/${team.id}/acl`))[0]).toMatchObject({ user: OTHER, access: "write" });
    await until(ben, (l) => l.find((x) => x.path === "Shared/u03/Team" && x.rights?.includes("t")), "write rights");
    expect((await sharedTeam()).rights).toEqual(expect.stringMatching(/^(?=.*t)(?=.*e)(?=.*i)(?=.*w)/));
  });

  it("refuses sharing with everyone, with yourself, or someone else's folder", async () => {
    expect((await apiRaw(`/folders/${team.id}/acl`, { method: "PUT", body: { user: "anyone", access: "read" } })).status).toBe(400);
    expect((await apiRaw(`/folders/${team.id}/acl`, { method: "PUT", body: { user: OWNER, access: "read" } })).status).toBe(400);
    const theirs = await sharedTeam();
    expect((await apiRaw(`/folders/${theirs.id}/acl`)).status).toBe(400);
    expect((await apiRaw(`/folders/${theirs.id}/acl`, { method: "PUT", body: { user: OWNER, access: "write" } })).status).toBe(400);
  });

  it("forgets the mirrored mail when the owner leaves only the right to see the folder", async () => {
    const f = await sharedTeam();
    await syncFolder(f.id);
    const [m] = await waitFor(async () => { const l = await messages(f.id); return l.length ? l : false; }, { what: "the shared folder's messages" });
    expect((await apiRaw(`/messages/${m.id}`)).status).toBe(200); // the body is cached now
    await imap(OWNER, (c) => setAcl(c, "Team", OTHER, "l")); // done from another mail client: lookup only
    await until(ben, (l) => l.find((x) => x.path === "Shared/u03/Team" && x.rights === "l"), "lookup-only rights");
    expect(await messages(f.id)).toEqual([]);
    expect((await apiRaw(`/messages/${m.id}`)).status).toBe(404);
    expect((await api(`/accounts/${ben.id}/search?q=${encodeURIComponent("Team plans")}`)).items).toEqual([]);
    await api(`/folders/${team.id}/acl`, { method: "PUT", body: { user: OTHER, access: "read" } });
  });

  it("stops sharing: the folder disappears for the other user", async () => {
    await api(`/folders/${team.id}/acl/${encodeURIComponent(OTHER)}`, { method: "DELETE" });
    expect(await api(`/folders/${team.id}/acl`)).toEqual([]);
    await until(ben, (l) => !l.some((x) => x.path === "Shared/u03/Team"), "the folder to go away");
    expect(await sharedTeam()).toBeUndefined();
  });
});

describe("public folders", { timeout: 150_000 }, () => {
  let forCurator: any;

  it("are managed by whoever the server allows: the curator shares one, and it appears as public with those rights", async () => {
    forCurator = await until(curator, (l) => l.find((x) => x.path === "Public/News" && x.rights?.includes("a")), "the curator's rights");
    expect(forCurator).toMatchObject({ namespace: "shared", sharedOwner: null, specialUse: null });
    await api(`/folders/${forCurator.id}/acl`, { method: "PUT", body: { user: READER, access: "read" } });
    const news = await until(reader, (l) => l.find((x) => x.path === "Public/News"), "the public folder");
    expect(news).toMatchObject({ namespace: "shared", sharedOwner: null, rights: "lrs", specialUse: null, selectable: true });
    expect((await reader.folders()).find((x: any) => x.path === "Public")).toMatchObject({ namespace: "shared", selectable: false });
    await syncFolder(news.id);
    expect(await waitFor(async () => { const l = (await messages(news.id)).map((m) => m.subject); return l.length ? l : false; }, { what: "the public folder's messages" })).toEqual(["Company news"]);
  });

  it("cannot be managed by a reader", async () => {
    const news = (await reader.folders()).find((x: any) => x.path === "Public/News");
    expect((await apiRaw(`/folders/${news.id}/acl`)).status).toBe(400);
    expect((await apiRaw(`/folders/${news.id}/acl`, { method: "PUT", body: { user: CURATOR, access: "read" } })).status).toBe(400);
  });

  it("follow the curator's changes: write access, then none", async () => {
    await api(`/folders/${forCurator.id}/acl`, { method: "PUT", body: { user: READER, access: "write" } });
    await until(reader, (l) => l.find((x) => x.path === "Public/News" && x.rights?.includes("t")), "write rights on the public folder");
    await api(`/folders/${forCurator.id}/acl/${encodeURIComponent(READER)}`, { method: "DELETE" });
    await until(reader, (l) => !l.some((x) => x.path === "Public/News"), "the public folder to go away");
  });
});

/**
 * A folder someone shared that the server keeps listing but will not open (seen on a real server after a shared mailbox was
 * renamed: other mail apps hide it). Here the owner's folder is broken on disk, so the test Dovecot lists it and refuses
 * every SELECT and STATUS with [SERVERBUG].
 */
describe("a shared folder the server lists but will not open", { timeout: 150_000 }, () => {
  const OWNER2 = user(41), VIEWER = user(42), O2 = OWNER2.split("@")[0]; // users of their own: test files run in parallel (39 and 40 belong to other files)
  let viewer: Acct;
  const onDisk = (cmd: string) => execFileSync("docker", ["exec", "ncmail-test-dovecot-1", "sh", "-c", cmd]);
  const brokenCur = (box: string) => `/srv/vmail/${O2}/Maildir/.${box}/cur`;
  /** Unreadable messages and no index to answer from: Dovecot still lists the folder but refuses SELECT and STATUS. */
  // (a folder never opened may not have its cur directory yet: it is made, as Dovecot would, before being locked)
  // the messages are made unreadable first and the index removed after: in the other order a background sync in between
  // could let Dovecot rebuild the index from the still-readable messages, and the folder would look healthy for good
  const breakBox = (...boxes: string[]) => onDisk(boxes.map((b) => `mkdir -p ${brokenCur(b)} && chown vmail:vmail ${brokenCur(b)} && chmod 000 ${brokenCur(b)} && rm -f /srv/vmail/${O2}/Maildir/.${b}/dovecot.index*`).join(" && "));

  beforeAll(async () => {
    await resetMailbox(OWNER2); await resetMailbox(VIEWER);
    for (const box of ["Empty", "Kept", "Unopenable"]) await createMailbox(OWNER2, box);
    await deliver(OWNER2, "Kept", { subject: "Already mirrored", text: "stays" });
    await deliver(OWNER2, "Unopenable", { subject: "Never opened here", text: "x" });
    await imap(OWNER2, async (c) => { for (const box of ["Empty", "Kept", "Unopenable"]) await setAcl(c, box, VIEWER, "lrs"); });
    viewer = await addAccount(VIEWER);
    await until(viewer, (fs) => fs.some((f) => f.path === `Shared/${O2}/Empty`) && fs.find((f) => f.path === `Shared/${O2}/Kept`), "both shared folders listed");
    const kept = (await viewer.folders()).find((f: any) => f.path === `Shared/${O2}/Kept`);
    await syncFolder(kept.id);
    await waitFor(async () => (await messages(kept.id)).length === 1 || undefined, { what: "Kept mirrored" });
  }, 90_000);
  afterAll(async () => {
    onDisk(`chmod 700 ${brokenCur("Empty")} ${brokenCur("Kept")} ${brokenCur("Unopenable")} /srv/vmail/${O2}/Maildir/.Unopenable/new 2>/dev/null || true`);
    if (viewer) await api(`/accounts/${viewer.id}`, { method: "DELETE" });
    await resetMailbox(OWNER2); await resetMailbox(VIEWER);
  });

  it("leaves it out of the folder list while it holds no mail, and brings it back once it opens", async () => {
    breakBox("Empty");
    await until(viewer, (fs) => !fs.some((f) => f.path === `Shared/${O2}/Empty`) || undefined, "the broken empty folder hidden");
    onDisk(`chmod 700 ${brokenCur("Empty")}`);
    await until(viewer, (fs) => fs.some((f) => f.path === `Shared/${O2}/Empty`) || undefined, "the folder back once it opens");
  });

  it("leaves out one that answers STATUS but cannot be opened, and brings it back once it opens", async () => {
    // some servers list a share twice, once under a name whose mailbox is broken, and still answer STATUS (and LIST-STATUS)
    // for it from its index: only opening it fails. Its messages are made unreadable while the index stays.
    const box = `Shared/${O2}/Unopenable`;
    await until(viewer, (fs) => fs.find((f) => f.path === box && f.total === 1), "the folder listed with its count");
    onDisk(`chmod 000 ${brokenCur("Unopenable")} /srv/vmail/${O2}/Maildir/.Unopenable/new`);
    await until(viewer, (fs) => !fs.some((f) => f.path === box) || undefined, "the folder that will not open hidden");
    // and it stays hidden through the next folder-list syncs, which still get a count for it (that used to bring it back)
    for (let i = 0; i < 8; i++) {
      await sleep(3000);
      expect((await viewer.folders()).some((f: any) => f.path === box)).toBe(false);
    }
    onDisk(`chmod 700 ${brokenCur("Unopenable")} /srv/vmail/${O2}/Maildir/.Unopenable/new`);
    await until(viewer, (fs) => fs.some((f) => f.path === box) || undefined, "the folder back once it opens");
  });

  it("keeps showing one whose mail is already mirrored", async () => {
    breakBox("Kept", "Empty");
    // once the empty one is hidden, the same checks have run on Kept
    await until(viewer, (fs) => !fs.some((f) => f.path === `Shared/${O2}/Empty`) || undefined, "the broken empty folder hidden");
    const kept = (await viewer.folders()).find((f: any) => f.path === `Shared/${O2}/Kept`);
    expect(kept).toBeTruthy();
    expect((await messages(kept.id)).map((m: any) => m.subject)).toEqual(["Already mirrored"]);
    // opening it shows why, in words (not imapflow's "Command failed")
    await syncFolder(kept.id).catch(() => {});
    // under load the sync may still be running when the helper returns: wait for its error to be recorded
    const err = await waitFor(async () => (await viewer.folders()).find((f: any) => f.path === `Shared/${O2}/Kept`)?.syncError, { what: "the folder's error", timeout: 30_000 });
    expect(err).toMatch(/internal error with this folder/);
    expect(err).not.toMatch(/Command failed/);
    onDisk(`chmod 700 ${brokenCur("Kept")} ${brokenCur("Empty")}`);
  });
});

describe("a shared folder that answers STATUS but will not open, on a server without LIST-STATUS", { timeout: 150_000 }, () => {
  // Without LIST-STATUS the counts come from one STATUS per folder, and a STATUS answer used to mark such a folder as
  // fine again after a sync could not open it, so it kept coming back (a share the server lists twice, once broken).
  const OWNER2 = user(41), VIEWER = user(42), O2 = OWNER2.split("@")[0];
  const box = `Shared/${O2}/Unopenable2`, dir = `/srv/vmail/${O2}/Maildir/.Unopenable2`;
  const onDisk = (cmd: string) => execFileSync("docker", ["exec", "ncmail-test-dovecot-1", "sh", "-c", cmd]);
  let server: Awaited<ReturnType<typeof startApi>>;
  let id = "";
  const call = async (path: string, body?: unknown) => {
    const r = await fetch(`${server.url}/api${path}`, body !== undefined ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : undefined);
    return r.json();
  };
  const paths = async () => { await call(`/accounts/${id}/sync`, {}); return ((await call(`/accounts/${id}/folders`)) as any[]).map((f) => f.path); };

  beforeAll(async () => {
    await resetMailbox(OWNER2); await resetMailbox(VIEWER);
    await createMailbox(OWNER2, "Unopenable2");
    await deliver(OWNER2, "Unopenable2", { subject: "Never opened here", text: "x" });
    await imap(OWNER2, (c) => setAcl(c, "Unopenable2", VIEWER, "lrs"));
    // broken before the account is added, as on the server where this was seen: the viewer's STATUS still answers from the
    // index (asked once first, so there is one), but opening the folder fails
    await imap(VIEWER, async (c) => { await c.status(box, { messages: true }); });
    onDisk(`chmod 000 ${dir}/cur ${dir}/new`);
    server = await startApi(4161, { NCMAIL_NO_LIST_STATUS: "1", NCMAIL_BG_TICK_MS: "1000", NCMAIL_BG_HEALTHY_MS: "2000", NCMAIL_INITIAL_SYNC_MONTHS: "0" }, "ncmail_shared_nols");
    const srv = (port: number) => ({ host: IMAP_HOST, port, security: "none", username: VIEWER, password: TEST_PASSWORD });
    id = (await call("/accounts", { name: "Viewer", email: VIEWER, imap: srv(IMAP_PORT), smtp: srv(SMTP_PORT) })).id;
    await waitFor(async () => (await paths()).includes("INBOX"), { what: "the folder list", timeout: 60_000, interval: 500 });
  });
  afterAll(async () => {
    onDisk(`chmod 700 ${dir}/cur ${dir}/new 2>/dev/null || true`);
    if (id) await fetch(`${server.url}/api/accounts/${id}`, { method: "DELETE" });
    await server?.stop();
    await resetMailbox(OWNER2); await resetMailbox(VIEWER);
  });

  it("stays hidden while it cannot be opened, though STATUS still answers, and comes back once it opens", async () => {
    // the first folder-list syncs try to open it: from then on it stays out of the list, through every STATUS answer
    await waitFor(async () => !(await paths()).includes(box), { what: "the folder that will not open hidden", timeout: 60_000, interval: 500 });
    for (let i = 0; i < 6; i++) { await sleep(2000); expect(await paths()).not.toContain(box); }
    onDisk(`chmod 700 ${dir}/cur ${dir}/new`);
    await waitFor(async () => (await paths()).includes(box), { what: "the folder back once it opens", timeout: 60_000, interval: 500 });
  });
});

describe("a shared folder taken back while a subfolder stays shared", { timeout: 150_000 }, () => {
  it("stops serving the parent's mirrored mail, even though the server still lists it as a parent", async () => {
    await createMailbox(OWNER, "Proj");
    await createMailbox(OWNER, "Proj/Sub");
    await deliver(OWNER, "Proj", { subject: "Project secrets", text: "only while shared" });
    const proj = await until(anna, (fs) => fs.find((f) => f.path === "Proj"), "Proj for the owner");
    const sub = await until(anna, (fs) => fs.find((f) => f.path === "Proj/Sub"), "Proj/Sub for the owner");
    for (const f of [proj, sub]) await api(`/folders/${f.id}/acl`, { method: "PUT", body: { user: OTHER, access: "read" } });

    // the other user mirrors the parent's mail and opens the message (its body is cached)
    const shared = await until(ben, (fs) => fs.find((f) => f.path === "Shared/u03/Proj" && f.selectable), "Shared/u03/Proj for the other user");
    await syncFolder(shared.id);
    const msg = await waitFor(async () => (await messages(shared.id)).find((m: any) => m.subject === "Project secrets"), { what: "the shared message" });
    expect((await api<any>(`/messages/${msg.id}`)).text).toContain("only while shared");

    // the owner takes the parent back but keeps sharing the subfolder
    await api(`/folders/${proj.id}/acl/${encodeURIComponent(OTHER)}`, { method: "DELETE" });
    const after = await until(ben, (fs) => {
      const f = fs.find((x) => x.path === "Shared/u03/Proj");
      return !f || !f.selectable ? (f ?? "gone") : undefined;
    }, "the parent to be shown as not openable (or gone)");
    if (after !== "gone") expect((await apiRaw(`/folders/${after.id}/messages`)).data?.items ?? []).toEqual([]);
    expect((await apiRaw(`/messages/${msg.id}`)).status).toBe(404);
    const found = await api<any>(`/accounts/${ben.id}/search?q=${encodeURIComponent("Project secrets")}`).catch(() => ({ items: [] }));
    expect((found.items ?? []).some((m: any) => m.subject === "Project secrets")).toBe(false);
  });
});
