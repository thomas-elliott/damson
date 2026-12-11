import type { Meta, StoryObj } from "@storybook/react";
import { fn } from "storybook/test";

import { buildFileTree, flattenFiles } from "@/design-system";

import { PackEditList } from "./PackEditList";

const meta = {
  title: "App/PackEditList",
  component: PackEditList,
  args: {
    folders: [],
    files: flattenFiles(
      buildFileTree([
        { id: 1, relative_path: "Oak/albedo.png", size_bytes: 4000 },
        { id: 2, relative_path: "Oak/normal.png", size_bytes: 5000 },
        { id: -1, relative_path: "Oak/roughness.png", size_bytes: 6000 },
      ]),
    ),
    selected: new Set(["Oak/albedo.png"]),
    removals: new Set([2]),
    disabled: false,
    onOpenFolder: fn(),
    onSelect: fn(),
    onUndo: fn(),
    onDiscard: fn(),
  },
} satisfies Meta<typeof PackEditList>;
export default meta;
type Story = StoryObj<typeof meta>;

export const PendingChanges: Story = {};
