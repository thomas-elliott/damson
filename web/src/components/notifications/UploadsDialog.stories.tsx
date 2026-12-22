import { useEffect, useState } from "react";
import type { Meta, StoryObj } from "@storybook/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { expect, within } from "storybook/test";

import { holdXhrUploads } from "@/components/_storyStubs";

import { NotificationProvider, useNotifications } from "./NotificationProvider";
import { UploadsDialog } from "./UploadsDialog";

const NAMES = [
  "Brick_Albedo.png",
  "Castle.unitypackage",
  "Fantasy Sounds Bundle - Complete Remastered Collection for Unity and Unreal.zip",
  "Footsteps.wav",
];

function StartUploads() {
  const { startUpload } = useNotifications();
  useEffect(() => {
    startUpload(NAMES.map((name) => new File([new Uint8Array(2048)], name)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return null;
}

/** Opens by itself when an upload starts. The provider renders it; uploads are held in flight. */
const meta: Meta<typeof UploadsDialog> = {
  title: "App/UploadsDialog",
  component: UploadsDialog,
  parameters: { layout: "fullscreen" },
  beforeEach: () => holdXhrUploads(),
  render: function Render() {
    const [client] = useState(() => new QueryClient());
    return (
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <NotificationProvider>
            <div className="h-[640px] w-full bg-background" />
            <StartUploads />
          </NotificationProvider>
        </MemoryRouter>
      </QueryClientProvider>
    );
  },
};
export default meta;

/** Three run at once and the rest queue. */
export const InProgress: StoryObj<typeof UploadsDialog> = {
  play: async ({ canvasElement }) => {
    const dialog = within(
      await within(canvasElement.ownerDocument.body).findByRole("dialog", { name: "Uploads" }),
    );
    await expect(dialog.getByText("Footsteps.wav")).toBeVisible();
    await expect(dialog.getByText(/^Queued/)).toBeVisible();
  },
};
