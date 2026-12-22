import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AddAssetButton } from "./AddByLocationDialog";
import { DropZone } from "./DropZone";

const startUpload = vi.fn();
const notify = vi.fn();

vi.mock("@/components/notifications/NotificationProvider", () => ({
  useNotifications: () => ({ startUpload, notify }),
}));

vi.mock("@/hooks/useDataQueries", () => ({
  useTags: () => ({ data: [] }),
  useStoreLookupBatch: () => undefined,
}));

function folderDrop() {
  let finish!: (names: string[]) => void;
  let fail!: () => void;
  const directory = {
    isDirectory: true,
    isFile: false,
    name: "Sounds",
    fullPath: "/Sounds",
    createReader: () => {
      let read = false;
      return {
        readEntries: (resolve: (entries: unknown[]) => void, reject: (error: Error) => void) => {
          if (read) return resolve([]);
          read = true;
          fail = () => reject(new Error("unreadable"));
          finish = (names) =>
            resolve(
              names.map((name) => ({
                isDirectory: false,
                isFile: true,
                name,
                fullPath: `/Sounds/${name}`,
                file: (done: (file: File) => void) => done(new File(["a"], name)),
              })),
            );
        },
      };
    },
  };
  return {
    dataTransfer: {
      types: ["Files"],
      files: [],
      items: [{ kind: "file", webkitGetAsEntry: () => directory, getAsFile: () => null }],
    },
    finish: (names: string[]) => act(async () => finish(names)),
    fail: () => act(async () => fail()),
  };
}

function renderLibrary() {
  render(
    <DropZone>
      <p>Library content</p>
      <AddAssetButton onOpenAsset={vi.fn()} />
    </DropZone>,
  );
}

async function openUploadPanel() {
  await userEvent.click(screen.getByRole("button", { name: "Add" }));
  return screen.getByRole("region", { name: "Upload files" });
}

describe("dropping a folder", () => {
  beforeEach(() => {
    startUpload.mockClear();
    notify.mockClear();
  });

  it("acknowledges a drop on the Add dialog until the pack dialog replaces it", async () => {
    renderLibrary();
    const folder = folderDrop();
    fireEvent.drop(await openUploadPanel(), folder);

    expect(screen.getByRole("status")).toHaveTextContent("Reading files…");
    expect(screen.getByText("Drag and drop files here")).not.toBeVisible();

    await folder.finish(["one.wav", "two.wav"]);
    expect(await screen.findByRole("dialog", { name: "Create custom pack" })).toBeVisible();
    expect(screen.queryByText("Reading files…")).not.toBeInTheDocument();
  });

  it("acknowledges a drop on the library page", async () => {
    renderLibrary();
    const folder = folderDrop();
    fireEvent.drop(screen.getByText("Library content"), folder);

    expect(screen.getByRole("status")).toHaveTextContent("Reading files…");

    await folder.finish(["one.wav", "two.wav"]);
    expect(await screen.findByRole("dialog", { name: "Create custom pack" })).toBeVisible();
  });

  it("drops the files when the Add dialog is closed while they are read", async () => {
    renderLibrary();
    const folder = folderDrop();
    fireEvent.drop(await openUploadPanel(), folder);
    await userEvent.keyboard("{Escape}");

    await folder.finish(["one.zip"]);
    await folder.finish([]);
    expect(startUpload).not.toHaveBeenCalled();
  });

  it("says so in the Add dialog when the folder can't be read", async () => {
    renderLibrary();
    const folder = folderDrop();
    fireEvent.drop(await openUploadPanel(), folder);
    await folder.fail();

    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't read those files");
    expect(screen.getByText("Drag and drop files here")).toBeVisible();
  });

  it("replaces the resting hint while files are dragged over", async () => {
    renderLibrary();
    fireEvent.dragEnter(await openUploadPanel(), folderDrop());

    expect(await screen.findByText("Drop files to import")).toBeInTheDocument();
    expect(screen.getByText("Drag and drop files here")).not.toBeVisible();
  });
});
