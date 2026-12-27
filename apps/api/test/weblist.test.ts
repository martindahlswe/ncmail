import { describe, expect, it } from "vitest";
import { nextAfter } from "../../web/src/nextAfter.ts";
import { BULK, MESSAGE, droppedMail, endMailDrag, mailDropAllowedIn, startMailDrag } from "../../web/src/mailDrag.ts";
import { moveTargets, ownPath, parentPath, whyNotMoveTo, whyNotMovable, type MovableFolder } from "../../web/src/folderDrag.ts";
import { buildTree } from "../../web/src/folderNodes.ts";
import { inThreadOrder, peopleInWords, threadPeople, threadTitle } from "../../web/src/threadHeader.ts";
import { recipientsText, showsRecipients } from "../../web/src/listColumns.ts";
import { folderName, folderPath, sortFolders, type Folder } from "../../web/src/api.ts";

/** The message list's, the folder tree's and the conversation header's own rules (no server needed). */

describe("which message opens next", () => {
  const rows = ["a", "b", "c", "d"], key = (r: string) => r;
  it("is the row below, past others that went too, else the one above", () => {
    expect(nextAfter(rows, key, "b", new Set(["b"]))).toBe("c");
    expect(nextAfter(rows, key, "b", new Set(["b", "c"]))).toBe("d");
    expect(nextAfter(rows, key, "d", new Set(["d"]))).toBe("c");
    expect(nextAfter(rows, key, "c", new Set(["c", "d", "b"]))).toBe("a");
  });
  it("is none when the open one stays, nothing is open or nothing is left", () => {
    expect(nextAfter(rows, key, "a", new Set(["b"]))).toBeNull();
    expect(nextAfter(rows, key, null, new Set(["b"]))).toBeNull();
    expect(nextAfter(rows, key, "a", new Set(rows))).toBeNull();
  });
});

describe("dragging mail onto a folder", () => {
  it("takes only this window's own drag, and only its messages", () => {
    const data = JSON.stringify({ messageIds: ["1", 2], threadIds: ["t"], folderId: "f", action: "delete" });
    expect(droppedMail(() => data)).toBeNull(); // nothing was dragged here
    startMailDrag(BULK, data, "A");
    expect(droppedMail((t) => (t === BULK ? data : ""))).toEqual({ messageIds: ["1"], threadIds: ["t"], folderId: "f" });
    expect(droppedMail(() => data.replace("t", "x"))).toBeNull();
    startMailDrag(MESSAGE, "m1", "A");
    expect(droppedMail((t) => (t === MESSAGE ? "m1" : ""))).toEqual({ messageIds: ["m1"], threadIds: [] });
    endMailDrag();
    expect(droppedMail(() => "m1")).toBeNull();
  });
  it("stays within the account the mail is in", () => {
    startMailDrag(MESSAGE, "m1", "A");
    expect(mailDropAllowedIn("A")).toBe(true);
    expect(mailDropAllowedIn("B")).toBe(false);
    startMailDrag(MESSAGE, "m1", null); // from several accounts
    expect(mailDropAllowedIn("A")).toBe(false);
    endMailDrag();
  });
});

const folder = (path: string, more: Partial<Folder> = {}): Folder => ({
  id: path, accountId: "A", path, name: path.split(more.delimiter ?? "/").pop()!, delimiter: "/", specialUse: null, selectable: true,
  namespace: "personal", rights: null, prefix: "", total: 0, unseen: 0, ...more,
} as Folder);

describe("moving folders", () => {
  const inbox = folder("INBOX", { specialUse: "\\Inbox" }), archive = folder("Archive", { specialUse: "\\Archive" }), trash = folder("Trash", { specialUse: "\\Trash" });
  const a = folder("Clients"), b = folder("Clients/Acme"), c = folder("Projects"), taken = folder("Projects/Acme");
  const all: MovableFolder[] = [inbox, archive, trash, a, b, c];
  it("keeps the special folders in place, and folders holding one", () => {
    expect(whyNotMovable(inbox, all)).toBe("special");
    expect(whyNotMovable(trash, all)).toBe("special");
    expect(whyNotMovable(a, [...all, folder("Clients/Sent", { specialUse: "\\Sent" })])).toBe("special-inside");
    expect(whyNotMovable(a, all)).toBeNull();
  });
  it("offers only places a folder can go", () => {
    expect(moveTargets(b, all).map((f) => f.path)).toEqual(["INBOX", "Archive", "Projects"]);
    expect(whyNotMoveTo(a, b as MovableFolder, all)).toBe("itself");
    expect(whyNotMoveTo(b, a, all)).toBe("same");
    expect(whyNotMoveTo(b, null, all)).toBeNull();
    expect(whyNotMoveTo(a, null, all)).toBe("same");
    expect(whyNotMoveTo(b, trash, all)).toBe("special-target");
    expect(whyNotMoveTo(b, c, [...all, taken])).toBe("taken");
    expect(whyNotMoveTo(b, folder("Other", { accountId: "B" }), all)).toBe("account");
  });
  it("treats the server's own prefix as the top level", () => {
    const p = (path: string, more: Partial<Folder> = {}) => folder(path, { delimiter: ".", prefix: path === "INBOX" ? "" : "INBOX.", ...more });
    const top = p("INBOX", { specialUse: "\\Inbox" }), x = p("INBOX.Projects"), y = p("INBOX.Projects.Alpha");
    expect(ownPath(y)).toBe("Projects.Alpha");
    expect(parentPath(x)).toBeNull();
    expect(parentPath(y)).toBe("INBOX.Projects");
    expect(moveTargets(y, [top, x, y])).toEqual([]); // not into Inbox: that is the top
    expect(whyNotMoveTo(y, null, [top, x, y])).toBeNull();
  });
});

describe("folder names and the tree", () => {
  it("says Inbox, and leaves the prefix out", () => {
    const inbox = folder("INBOX", { specialUse: "\\Inbox", delimiter: "." });
    const deep = folder("INBOX.Clients.Acme", { delimiter: ".", prefix: "INBOX." });
    expect(folderName(inbox)).toBe("Inbox");
    expect(folderPath(inbox)).toBe("Inbox");
    expect(folderPath(deep)).toBe("Clients/Acme");
    expect(folderPath(folder("INBOX.Clients", { delimiter: "." }))).toBe("INBOX/Clients"); // no prefix: really inside Inbox
    const tree = buildTree([deep, inbox, folder("INBOX.Sent", { delimiter: ".", prefix: "INBOX.", specialUse: "\\Sent" })]);
    expect(tree.map((n) => n.name)).toEqual(["INBOX", "Sent", "Clients"]);
    expect(tree[2]!.children.map((n) => [n.name, n.key])).toEqual([["Acme", "INBOX.Clients.Acme"]]);
    expect(sortFolders([deep, inbox]).map(folderPath)).toEqual(["Inbox", "Clients/Acme"]);
  });
});

describe("the conversation header", () => {
  it("cleans the subject and tells the External mark apart", () => {
    expect(threadTitle("Re: [External] Fwd: Offer")).toEqual({ title: "Offer", external: true });
    expect(threadTitle("[EXT] SV: Offer")).toEqual({ title: "Offer", external: true });
    expect(threadTitle("[Extra] Offer")).toEqual({ title: "[Extra] Offer", external: false });
    expect(threadTitle("Re:")).toEqual({ title: "Re:", external: false });
  });
  it("names the people, you last", () => {
    const from = (fromName: string, fromAddr: string) => ({ fromName, fromAddr });
    const two = threadPeople([from("Me", "me@x.test"), from("", "anna@x.test"), from("Anna Lind", "Anna@x.test")], ["ME@x.test"]);
    expect(two.map((p) => p.name)).toEqual(["Anna Lind", "Me"]);
    expect(peopleInWords(two)).toBe("Anna Lind and you");
    expect(peopleInWords(threadPeople([from("Me", "me@x.test")], ["me@x.test"]))).toBe("Only you");
    const many = ["Anna Lind", "Berg, Jonas", "Maria Ek", "Kim Ro", "Li Wu"].map((n, i) => from(n, `p${i}@x.test`));
    expect(peopleInWords(threadPeople(many, []))).toBe("Anna, Jonas, Maria, and 2 others");
  });
  it("orders the messages as chosen, without touching the list", () => {
    const list = [1, 2, 3];
    expect(inThreadOrder(list, "newest")).toEqual([3, 2, 1]);
    expect(inThreadOrder(list, "oldest")).toEqual([1, 2, 3]);
    expect(list).toEqual([1, 2, 3]);
  });
});

describe("who a sent message went to", () => {
  it("shows names, else addresses, and how many more", () => {
    const r = (name: string, address: string) => ({ name, address });
    expect(recipientsText({ toList: [r("Ada", "ada@x.test"), r("", "b@x.test")] })).toBe("Ada, b@x.test");
    expect(recipientsText({ toList: [r("A", "a"), r("B", "b"), r("C", "c"), r("D", "d")], toMore: 2 })).toBe("A, B, C +3");
    expect(recipientsText({})).toBe("");
    expect(showsRecipients("\\Sent") && showsRecipients("\\Drafts")).toBe(true);
    expect(showsRecipients("\\Inbox") || showsRecipients(null)).toBe(false);
  });
});
