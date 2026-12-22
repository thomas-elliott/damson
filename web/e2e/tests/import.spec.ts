import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { test, expect, bootstrapAdmin, installSession } from "../fixtures";

const dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = path.resolve(dirname, "../fixtures/tiny.unitypackage");

// Tier-1 flow: end-to-end .unitypackage import via the Library Add dialog. The
// upload goes multipart → storage → DB stub rows → background worker
// (extract + thumbnail). POST /api/imports returns 202 once the stub is
// persisted; the placeholder asset is then visible in the library while
// the worker fills in asset_files and the thumbnail asynchronously.

test.describe("Asset import", () => {
  for (const method of ["browse", "drop"] as const) {
    test(`uploading a .unitypackage from Add via ${method} surfaces it in the library`, async ({
      page,
      request,
      noConsoleErrors,
    }) => {
      void noConsoleErrors;
      const session = await bootstrapAdmin(request);
      await installSession(page, session);

      const settingsResponse = page.waitForResponse(
        (res) =>
          new URL(res.url()).pathname === "/api/settings" && res.request().method() === "GET",
      );
      await page.goto("/library");
      expect((await settingsResponse).ok()).toBe(true);
      await page.getByRole("button", { name: "View", exact: true }).click();
      await page.getByRole("menuitemradio", { name: "Everything", exact: true }).click();

      const importResponse = page.waitForResponse(
        (res) =>
          /\/api\/imports$/.test(new URL(res.url()).pathname) && res.request().method() === "POST",
      );

      await page.getByRole("button", { name: "Add", exact: true }).click();
      const addDialog = page.getByRole("dialog", { name: "Add assets" });
      await expect(addDialog.getByRole("radio", { name: "Upload" })).toBeChecked();
      if (method === "browse") {
        const chooseFile = page.waitForEvent("filechooser");
        await addDialog.getByRole("button", { name: "Browse files" }).click();
        await (await chooseFile).setFiles(FIXTURE_PATH);
      } else {
        const bytes = Array.from(await readFile(FIXTURE_PATH));
        const dataTransfer = await page.evaluateHandle((fileBytes) => {
          const transfer = new DataTransfer();
          transfer.items.add(new File([new Uint8Array(fileBytes)], "tiny.unitypackage"));
          return transfer;
        }, bytes);
        await addDialog.getByRole("region", { name: "Upload files" }).dispatchEvent("drop", {
          dataTransfer,
        });
        await dataTransfer.dispose();
      }
      await expect(addDialog).toBeHidden();

      const response = await importResponse;
      expect(response.status()).toBe(202);
      const uploads = page.getByRole("dialog", { name: "Uploads" });
      await expect(uploads.getByText("Everything has uploaded.")).toBeVisible();
      await uploads.getByRole("button", { name: "Done" }).click();

      // DropZone invalidates the assets query on upload completion. The
      // placeholder asset shows up immediately because the stub row was
      // written in the handler transaction.
      await expect(page.getByRole("button", { name: /\btiny\b/i })).toBeVisible();
    });
  }
});
