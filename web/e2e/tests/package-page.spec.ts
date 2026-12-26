import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";

import {
  test,
  expect,
  bootstrapAdmin,
  createReferenceAsset,
  installSession,
  uploadImport,
} from "../fixtures";

const dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = path.resolve(dirname, "../fixtures/tiny.unitypackage");

// J3, look at an asset and get to it: the quick look leads to the package
// page, whose files open past the pack's lone root folder, and whose next and
// previous walk the library results it was opened from.
test.describe("Package page", () => {
  test("opens from the quick look onto the pack's files and goes back", async ({
    page,
    request,
    noConsoleErrors,
  }) => {
    void noConsoleErrors;
    const session = await bootstrapAdmin(request);
    // tiny.unitypackage holds one file, Assets/E2EFixture.txt.
    const { asset_id } = await uploadImport(
      request,
      session,
      "tiny.unitypackage",
      await readFile(FIXTURE_PATH),
    );

    await installSession(page, session);
    await page.goto("/library?q=tiny");
    await page.getByRole("button", { name: /\btiny\b/i }).click();

    const panel = page.getByRole("complementary", { name: "tiny" });
    await expect(panel.getByRole("button", { name: "Download original" })).toBeVisible();
    await panel.getByRole("button", { name: "Open package page" }).click();

    await expect(page).toHaveURL(new RegExp(`/library/${asset_id}/package\\?q=tiny$`));
    await expect(page.getByRole("heading", { level: 1, name: "tiny" })).toBeVisible();
    // The pack wraps everything in Assets/, so the files open inside it.
    const files = page.getByRole("region", { name: "Files" });
    await expect(
      files.getByRole("toolbar").getByRole("button", { name: "Assets" }),
    ).toHaveAttribute("aria-current", "page");
    await expect(files.getByText("E2EFixture.txt")).toBeVisible();
    const details = page.getByRole("region", { name: "Details", exact: true });
    const preview = page.getByRole("complementary", { name: "File details" });
    const file = files.getByText("E2EFixture.txt").first();
    // Either side of the width where the folder tree gets a column of its own.
    for (const width of [1280, 1100]) {
      await page.setViewportSize({ width, height: 720 });
      const detailsBox = await details.boundingBox();
      const fileBox = await file.boundingBox();
      await file.click();
      await expect(preview).toBeVisible();
      await expect(details).toBeHidden();
      expect(await preview.boundingBox()).toEqual(detailsBox);
      expect(await file.boundingBox()).toEqual(fileBox);
      await page.keyboard.press("Escape");
      await expect(preview).toBeHidden();
      await expect(details).toBeVisible();
    }
    // The only asset in the results has nowhere to step to.
    await expect(page.getByText("1 of 1")).toBeVisible();
    await expect(page.getByRole("button", { name: "Next package" })).toBeDisabled();

    // Back returns to the results with the quick look still open.
    await page.getByRole("button", { name: "Back to library" }).click();
    await expect(page).toHaveURL(new RegExp(`/library/${asset_id}\\?q=tiny$`));
    await expect(panel).toBeVisible();
  });

  test("edits the current version from its own row", async ({ page, request, noConsoleErrors }) => {
    void noConsoleErrors;
    const session = await bootstrapAdmin(request);
    const { asset_id } = await uploadImport(
      request,
      session,
      "tiny.unitypackage",
      await readFile(FIXTURE_PATH),
    );

    await installSession(page, session);
    await page.goto(`/library/${asset_id}/package`);
    const details = page.getByRole("region", { name: "Details", exact: true });
    await details.getByRole("button", { name: "Edit version" }).click();
    await details.getByRole("textbox", { name: "Store version" }).fill("5.11.1");
    await details.getByRole("button", { name: "Save version" }).click();
    await expect(details.getByRole("textbox", { name: "Store version" })).toBeHidden();
    await page.reload();
    await expect(details.getByText("5.11.1", { exact: true })).toBeVisible();

    await details.getByRole("button", { name: "Delete version" }).click();
    await expect(page.getByRole("dialog", { name: "Delete this version?" })).toBeVisible();
  });

  test("steps through the library results across a page boundary", async ({
    page,
    request,
    noConsoleErrors,
  }) => {
    void noConsoleErrors;
    test.setTimeout(60_000);

    // One more than the smallest page size, so `ref 26` is alone on page 2.
    const session = await bootstrapAdmin(request);
    const ids: number[] = [];
    for (let i = 1; i <= 26; i++) {
      const { asset_id } = await createReferenceAsset(
        request,
        session,
        `ref ${String(i).padStart(2, "0")}`,
      );
      ids.push(asset_id);
    }

    await installSession(page, session);
    await page.goto(`/library/${ids[24]}/package?sort=name_asc&page_size=25`);
    const heading = page.getByRole("heading", { level: 1 });
    await expect(heading).toHaveText("ref 25");
    await expect(page.getByText("25 of 26")).toBeVisible();
    // A reference asset's page leads with where it is.
    await expect(page.getByRole("button", { name: "Copy path" })).toBeVisible();
    const files = page.getByRole("region", { name: "Files" });
    await expect(files.getByText("No files stored in Damson")).toBeVisible();
    await expect(files.getByText("/library/ref-25")).toBeVisible();

    await page.getByRole("button", { name: "Next package" }).click();
    await expect(heading).toHaveText("ref 26");
    await expect(page).toHaveURL(
      new RegExp(`/library/${ids[25]}/package\\?sort=name_asc&page_size=25&page=2$`),
    );
    await expect(page.getByText("26 of 26")).toBeVisible();
    await expect(page.getByRole("button", { name: "Next package" })).toBeDisabled();

    // The arrow keys step too, back across the boundary.
    await page.keyboard.press("ArrowLeft");
    await expect(heading).toHaveText("ref 25");
    await expect(page).toHaveURL(
      new RegExp(`/library/${ids[24]}/package\\?sort=name_asc&page_size=25$`),
    );
    await expect(page.getByText("25 of 26")).toBeVisible();
  });

  test("fits a 400px screen", async ({ page, request, noConsoleErrors }) => {
    void noConsoleErrors;
    const session = await bootstrapAdmin(request);
    const { asset_id } = await uploadImport(
      request,
      session,
      "tiny.unitypackage",
      await readFile(FIXTURE_PATH),
    );

    await page.setViewportSize({ width: 400, height: 800 });
    await installSession(page, session);
    await page.goto(`/library/${asset_id}/package`);

    const files = page.getByRole("region", { name: "Files" });
    const details = page.getByRole("region", { name: "Details" });
    await expect(files.getByText("E2EFixture.txt")).toBeInViewport();
    await expect(details).toBeHidden();
    await page.getByRole("radio", { name: "Details" }).click();
    await expect(details.getByRole("button", { name: "Download original" })).toBeInViewport();
    await expect(files).toBeHidden();
    await page.getByRole("radio", { name: "Files" }).click();
    const box = await files.boundingBox();
    expect(box && box.x + box.width).toBeLessThanOrEqual(400);

    await files.getByText("E2EFixture.txt").click();
    const preview = page.getByRole("complementary", { name: "File details" });
    expect((await preview.boundingBox())?.width).toBe(box?.width);
    await page.keyboard.press("Escape");
    await expect(preview).toBeHidden();

    // The folder tree is a drawer behind a toggle.
    const search = page.getByPlaceholder("Search files in this pack…");
    await expect(search).toBeHidden();
    await files.getByRole("button", { name: "Folders and search" }).click();
    await expect(search).toBeVisible();
    // It covers its own toggle, so Escape closes it.
    await page.keyboard.press("Escape");
    await expect(search).toBeHidden();

    const reference = await createReferenceAsset(request, session, "elsewhere");
    await page.goto(`/library/${reference.asset_id}/package`);
    await expect(details.getByRole("button", { name: "Copy path" })).toBeInViewport();
    await page.getByRole("radio", { name: "Files" }).click();
    await expect(files.getByText("No files stored in Damson")).toBeInViewport();
  });
});
