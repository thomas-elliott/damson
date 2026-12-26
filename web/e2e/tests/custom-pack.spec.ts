import { unzipSync } from "fflate";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { Locator, Page } from "@playwright/test";

import { test, expect, bootstrapAdmin, installSession } from "../fixtures";

const unityFixture = fileURLToPath(new URL("../fixtures/tiny.unitypackage", import.meta.url));

async function dropFiles(page: Page, target: Locator, entries: { path: string; data: number[] }[]) {
  const dataTransfer = await page.evaluateHandle((files) => {
    const transfer = new DataTransfer();
    for (const { path, data } of files) {
      const file = new File([new Uint8Array(data)], path.split("/").at(-1)!);
      Object.defineProperty(file, "webkitRelativePath", { value: path });
      transfer.items.add(file);
    }
    return transfer;
  }, entries);
  await target.dispatchEvent("drop", { dataTransfer });
  await dataTransfer.dispose();
}

async function downloadNames(page: Page, files: Locator): Promise<string[]> {
  const pending = page.waitForEvent("download");
  await files.getByRole("button", { name: "Download pack" }).click();
  const download = await pending;
  expect(download.suggestedFilename()).toBe("Forest materials.zip");
  const zipPath = await download.path();
  expect(zipPath).toBeTruthy();
  return Object.keys(unzipSync(await readFile(zipPath!))).sort();
}

test("creates a named mixed-drop pack, edits it and downloads current and pinned versions", async ({
  page,
  request,
}) => {
  test.setTimeout(60_000);
  const session = await bootstrapAdmin(request);
  const headers = { Authorization: `Bearer ${session.token}` };
  await installSession(page, session);
  await page.goto("/library");
  await page.getByRole("button", { name: "View", exact: true }).click();
  await page.getByRole("menuitemradio", { name: "Everything", exact: true }).click();
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await dropFiles(page, page.getByRole("region", { name: "Upload files" }), [
    { path: "Oak/albedo.txt", data: [1, 2] },
    { path: "Pine/albedo.txt", data: [3, 4] },
    { path: "sample.unitypackage", data: Array.from(await readFile(unityFixture)) },
  ]);
  const dialog = page.getByRole("dialog", { name: "Create custom pack" });
  await expect(dialog.getByText("1 archive will upload separately.")).toBeVisible();
  await expect(dialog.getByRole("textbox", { name: "Pack name" })).toBeFocused();
  await dialog.getByRole("textbox", { name: "Pack name" }).fill("Forest materials");
  await dialog.getByLabel("Tags (optional)").fill("environment/forest");
  await dialog.getByRole("button", { name: "Add tag" }).click();
  await expect(dialog.getByRole("button", { name: "Remove tag environment/forest" })).toBeVisible();
  const finalise = page.waitForResponse((response) =>
    /\/api\/pack-sessions\/\d+\/finalise$/.test(new URL(response.url()).pathname),
  );
  await dialog.getByRole("button", { name: "Upload pack" }).click();
  const created = await finalise;
  expect(created.ok()).toBe(true);
  const pack = (await created.json()) as { asset_id: number; asset_version_id: number };
  const uploads = page.getByRole("dialog", { name: "Uploads" });
  await expect(uploads.getByText("Everything has uploaded.")).toBeVisible();
  await uploads.getByRole("button", { name: "Done" }).click();
  await expect(page.getByRole("button", { name: /Forest materials/i })).toBeVisible();
  await expect(page.getByRole("button", { name: /sample/i })).toBeVisible();

  const projectResp = await request.post("/api/projects", {
    headers,
    data: { name: "Pinned project" },
  });
  expect(projectResp.ok()).toBe(true);
  const { id: projectId } = (await projectResp.json()) as { id: number };
  const pinResp = await request.post(`/api/projects/${projectId}/pins`, {
    headers,
    data: { asset_id: pack.asset_id, version_id: pack.asset_version_id },
  });
  expect(pinResp.ok()).toBe(true);

  await page.goto(`/library/${pack.asset_id}/package`);
  const files = page.getByRole("region", { name: "Files" });
  await expect(page.getByRole("button", { name: "Remove environment/forest" })).toBeVisible();
  await files
    .getByRole("complementary", { name: "Filters" })
    .getByRole("button", { name: /Oak/ })
    .click();
  await files.getByRole("button", { name: "Edit files" }).click();
  const old = files.getByRole("checkbox", { name: "Select Oak/albedo.txt" });
  await old.check();
  await files.getByRole("button", { name: "Remove selected" }).click();
  await files.getByRole("button", { name: "Undo removal of Oak/albedo.txt" }).click();
  await expect(old).toBeVisible();
  await files.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(files.getByText("albedo.txt")).toBeVisible();
  await files.getByRole("button", { name: "Edit files" }).click();
  await old.check();
  await files.getByRole("button", { name: "Remove selected" }).click();
  await expect(files.getByText("Destination Oak")).toBeVisible();
  const chooser = page.waitForEvent("filechooser");
  await files.getByRole("button", { name: "Add files" }).click();
  await (
    await chooser
  ).setFiles({ name: "roughness.txt", mimeType: "text/plain", buffer: Buffer.from("rough") });
  await expect(files.getByText("1 to add · 1 to remove")).toBeVisible();
  await files.getByRole("button", { name: "Save as new version" }).click();
  await expect(files.getByText("roughness.txt", { exact: true })).toBeVisible();
  await expect(files.getByText("albedo.txt", { exact: true })).toBeHidden();
  expect(await downloadNames(page, files)).toEqual(["Oak/roughness.txt", "Pine/albedo.txt"]);

  await files.getByRole("combobox", { name: "Pack version" }).click();
  await page.getByRole("option", { name: "Version 1" }).click();
  await files
    .getByRole("complementary", { name: "Filters" })
    .getByRole("button", { name: /Oak/ })
    .click();
  expect(await downloadNames(page, files)).toEqual(["Oak/albedo.txt", "Pine/albedo.txt"]);
  await expect(files.getByRole("button", { name: "Edit files" })).toBeHidden();

  await page.goto(`/projects/${projectId}`);
  await page.getByRole("link", { name: "Unversioned" }).click();
  await expect(page).toHaveURL(new RegExp(`/package\\?version=${pack.asset_version_id}$`));
  await files
    .getByRole("complementary", { name: "Filters" })
    .getByRole("button", { name: /Oak/ })
    .click();
  await expect(files.getByText("albedo.txt", { exact: true })).toBeVisible();
  expect(await downloadNames(page, files)).toEqual(["Oak/albedo.txt", "Pine/albedo.txt"]);
});

test("the Library picker can cancel or upload loose files separately", async ({
  page,
  request,
}) => {
  const session = await bootstrapAdmin(request);
  await installSession(page, session);
  await page.goto("/library");
  await page.getByRole("button", { name: "View", exact: true }).click();
  await page.getByRole("menuitemradio", { name: "Everything", exact: true }).click();
  let submissions = 0;
  page.on("request", (req) => {
    if (
      req.method() === "POST" &&
      /\/api\/(pack-sessions|imports)$/.test(new URL(req.url()).pathname)
    )
      submissions += 1;
  });

  async function choose() {
    await page.getByRole("button", { name: "Add", exact: true }).click();
    const pending = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "Browse files" }).click();
    await (
      await pending
    ).setFiles([
      { name: "birch.txt", mimeType: "text/plain", buffer: Buffer.from("birch") },
      { name: "hazel.txt", mimeType: "text/plain", buffer: Buffer.from("hazel") },
    ]);
  }
  await choose();
  const dialog = page.getByRole("dialog", { name: "Create custom pack" });
  await expect(dialog.getByRole("button", { name: "Upload pack" })).toBeDisabled();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(submissions).toBe(0);
  await choose();
  await dialog.getByRole("button", { name: "Upload separately" }).click();
  await page.getByRole("dialog", { name: "Uploads" }).getByRole("button", { name: "Done" }).click();
  await expect(page.getByRole("button", { name: /birch/i })).toBeVisible();
  await expect(page.getByRole("button", { name: /hazel/i })).toBeVisible();
  expect(submissions).toBe(2);
});

test("resumes a mixed-size pack from the uploads dialog after navigating away", async ({
  page,
  request,
}, testInfo) => {
  test.setTimeout(150_000);
  const session = await bootstrapAdmin(request);
  await installSession(page, session);
  await page.goto("/library");
  const largePath = testInfo.outputPath("large.bin");
  await mkdir(dirname(largePath), { recursive: true });
  const large = await open(largePath, "w");
  await large.truncate(256 * 1024 * 1024);
  await large.close();

  let allowRemainingChunks = false;
  let failedChunks = 0;
  await page.route(/\/api\/imports\/uploads\/\d+\/chunks\/1$/, async (route) => {
    if (allowRemainingChunks) {
      await route.continue();
    } else {
      failedChunks += 1;
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: '{"error":"connection interrupted"}',
      });
    }
  });

  const active = new Set<string>();
  const transfers = new Map<string, number>();
  let peak = 0;
  const isTransfer = (method: string, pathname: string) =>
    (method === "PUT" && /\/(?:files|chunks)\/\d+$/.test(pathname)) ||
    (method === "POST" && pathname === "/api/imports");
  page.on("request", (req) => {
    const path = new URL(req.url()).pathname;
    if (!isTransfer(req.method(), path)) return;
    active.add(path);
    peak = Math.max(peak, active.size);
    transfers.set(path, (transfers.get(path) ?? 0) + 1);
  });
  page.on("requestfinished", (req) => active.delete(new URL(req.url()).pathname));
  page.on("requestfailed", (req) => active.delete(new URL(req.url()).pathname));

  await page.getByRole("button", { name: "Add", exact: true }).click();
  const choosing = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Browse files" }).click();
  const smallPath = testInfo.outputPath("a.txt");
  const secondSmall = testInfo.outputPath("b.txt");
  await Promise.all([writeFile(smallPath, "a"), writeFile(secondSmall, "b")]);
  await (await choosing).setFiles([smallPath, secondSmall, largePath, unityFixture]);
  const form = page.getByRole("dialog", { name: "Create custom pack" });
  await form.getByRole("textbox", { name: "Pack name" }).fill("Long transfer");
  await form.getByRole("button", { name: "Upload pack" }).click();
  await expect(form).toBeHidden();
  const uploads = page.getByRole("dialog", { name: "Uploads" });
  await uploads.getByRole("button", { name: "Continue in background" }).click();
  await expect(page.getByRole("button", { name: "Uploads" })).toBeVisible();
  await page.getByRole("link", { name: "Projects" }).click();

  await expect(uploads.getByRole("button", { name: "Retry" })).toBeVisible({ timeout: 110_000 });
  await expect(uploads.getByText(/large.bin:.*connection interrupted/)).toBeVisible();
  await expect(uploads.getByText(/2 of 3 files/)).toBeVisible();
  expect(failedChunks).toBeGreaterThan(0);
  allowRemainingChunks = true;
  const saving = page.waitForResponse((res) => res.url().endsWith("/finalise"));
  await uploads.getByRole("button", { name: "Retry" }).click();
  expect((await saving).ok()).toBe(true);
  await expect(uploads.getByRole("link", { name: "Open pack" })).toBeVisible();
  expect(peak).toBeLessThanOrEqual(3);
  const sentOnce = [...transfers].filter(([path]) => /\/files\/\d+$|\/chunks\/0$/.test(path));
  expect(sentOnce.map(([, count]) => count)).toEqual([1, 1, 1]);
});
