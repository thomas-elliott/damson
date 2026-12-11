import type { Meta, StoryObj } from "@storybook/react";
import { expect, fn, userEvent, within } from "storybook/test";

import { CreatePackDialog } from "./CreatePackDialog";

const meta = {
  title: "App/CreatePackDialog",
  component: CreatePackDialog,
  args: {
    fileCount: 48,
    totalBytes: 213 * 1024 ** 2,
    archiveCount: 1,
    folderName: "Forest materials",
    tagPaths: ["environment/forest", "textures/wood"],
    onCancel: fn(),
    onSeparate: fn(),
    onUpload: fn(),
  },
} satisfies Meta<typeof CreatePackDialog>;
export default meta;
type Story = StoryObj<typeof meta>;

export const MixedDrop: Story = {
  play: async ({ canvasElement, args }) => {
    const dialog = await within(canvasElement.ownerDocument.body).findByRole("dialog", {
      name: "Create custom pack",
    });
    const canvas = within(dialog);
    await expect(canvas.getByRole("textbox", { name: "Pack name" })).toHaveValue(
      "Forest materials",
    );
    await userEvent.type(canvas.getByLabelText("Tags (optional)"), "textures/wood");
    await userEvent.click(canvas.getByRole("button", { name: "Add tag" }));
    await expect(canvas.getByRole("button", { name: "Remove tag textures/wood" })).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "Upload pack" }));
    await expect(args.onUpload).toHaveBeenCalledWith("Forest materials", ["textures/wood"]);
  },
};

export const ConflictingPath: Story = {
  args: { error: "File path already exists: Forest/Textures/albedo.png" },
};
