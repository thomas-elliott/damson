import type { Meta, StoryObj } from "@storybook/react";
import { expect, within } from "storybook/test";

import { NoStoredFiles } from "./NoStoredFiles";

const meta = {
  title: "App/NoStoredFiles",
  component: NoStoredFiles,
  decorators: [
    (Story) => (
      <div className="h-[400px] w-[360px] bg-background">
        <Story />
      </div>
    ),
  ],
} satisfies Meta<typeof NoStoredFiles>;
export default meta;
type Story = StoryObj<typeof meta>;

/** A long path wraps inside a phone's width. */
export const PathAndStoreLink: Story = {
  args: {
    asset: {
      location_path:
        "/mnt/assets/Synty Studios/POLYGON_Fantasy_Village_URP_Remastered_Collection_v1.24.unitypackage",
      source_url: "https://assetstore.unity.com/packages/3d/polygon-fantasy-village",
    },
  },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(canvas.getByText(/POLYGON_Fantasy_Village/)).toBeVisible();
    await expect(
      canvas.getByRole("link", { name: "View on assetstore.unity.com" }),
    ).toHaveAttribute("href", "https://assetstore.unity.com/packages/3d/polygon-fantasy-village");
  },
};

export const StoreLinkOnly: Story = {
  args: { asset: { source_url: "https://www.fab.com/listings/example" } },
};
