import { expect, test } from "@playwright/test";
import { E2E_PORT } from "../fixtures.ts";

/** The folder tree: opening and closing branches. Each test leaves the mailbox as it found it. */

const API = `http://127.0.0.1:${E2E_PORT}/api`;
const api = async <T = any>(path: string, init?: RequestInit): Promise<T> => (await fetch(`${API}${path}`, init)).json() as Promise<T>;
const json = (method: string, body: unknown): RequestInit => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("a branch holding the open folder can still be collapsed, and stays collapsed", async ({ page }) => {
  const [acct] = await api<{ id: string }[]>("/accounts");
  const parent = await api<{ id: string }>(`/accounts/${acct!.id}/folders`, json("POST", { name: "Projects" }));
  await api(`/accounts/${acct!.id}/folders`, json("POST", { name: "Alpha", parentId: parent.id }));
  try {
    await page.goto("/");
    const tree = page.getByRole("navigation", { name: "Folders" });
    await page.getByRole("button", { name: "Expand Projects" }).click();
    await tree.getByText("Alpha", { exact: true }).click();
    // collapse the branch that holds the open folder: it closes (it used to spring open again at once)
    await page.getByRole("button", { name: "Collapse Projects" }).click();
    await expect(tree.getByText("Alpha", { exact: true })).toHaveCount(0);
    await page.waitForTimeout(1500);
    await expect(page.getByRole("button", { name: "Expand Projects" })).toBeVisible();
    await expect(tree.getByText("Alpha", { exact: true })).toHaveCount(0);
  } finally {
    await api(`/folders/${parent.id}?permanent=1`, { method: "DELETE" });
  }
});
