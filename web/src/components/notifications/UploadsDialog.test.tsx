import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError, AuthRedirectError, UploadAbortedError, type UploadResponse } from "@/api";
import { TooltipProvider } from "@/design-system/primitives/Tooltip";
import { Shell } from "@/components/Shell";

import { NotificationProvider, useNotifications } from "./NotificationProvider";

const api = vi.hoisted(() => ({
  uploadFile: vi.fn(),
  fetchJson: vi.fn(),
  uploadPackFile: vi.fn(),
}));
vi.mock("@/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/api")>()),
  ...api,
}));
const chunked = vi.hoisted(() => ({
  uploadFileChunked: vi.fn(),
  cancelChunkedUpload: vi.fn(),
}));
vi.mock("@/lib/chunkedUpload", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/chunkedUpload")>()),
  ...chunked,
}));
vi.mock("@/hooks/useDataQueries", () => ({
  useMe: () => ({ data: { id: 1, email: "a@b.c", display_name: "Ada B" }, loading: false }),
  useTriage: () => ({ total: 0 }),
}));

let transfers: { resolve: (r: UploadResponse) => void; reject: (e: Error) => void }[];

function Page() {
  const { startUpload, startPackUpload } = useNotifications();
  const file = (name: string) => new File(["x"], name);
  return (
    <>
      <button onClick={() => startUpload(["a", "b", "c", "d"].map((n) => file(`${n}.zip`)))}>
        upload four
      </button>
      <button onClick={() => startUpload([file("solo.zip")])}>upload one</button>
      <button
        onClick={() => {
          const huge = file("huge.zip");
          Object.defineProperty(huge, "size", { value: 5 * 1024 ** 3 });
          startUpload([huge]);
        }}
      >
        upload huge
      </button>
      <button
        onClick={() =>
          startPackUpload({
            name: "Props",
            files: [{ file: file("a.txt"), relativePath: "a.txt" }],
          })
        }
      >
        upload pack
      </button>
    </>
  );
}

function mount() {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <TooltipProvider>
          <NotificationProvider>
            <Shell main={<Page />} />
          </NotificationProvider>
        </TooltipProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const start = (name: string) => userEvent.click(screen.getByRole("button", { name }));
const dialog = () => screen.findByRole("dialog", { name: "Uploads" });
const railItem = () => screen.queryByRole("button", { name: "Uploads" });
const toBackground = async () =>
  userEvent.click(within(await dialog()).getByRole("button", { name: "Continue in background" }));

describe("uploads", () => {
  beforeEach(() => {
    localStorage.clear();
    transfers = [];
    api.fetchJson.mockReset();
    api.uploadPackFile.mockReset();
    chunked.uploadFileChunked.mockReset();
    chunked.cancelChunkedUpload.mockReset();
    api.uploadFile.mockReset();
    api.uploadFile.mockImplementation(
      (_url: string, _file: File, _progress: unknown, signal: AbortSignal) =>
        new Promise((resolve, reject) => {
          transfers.push({ resolve, reject });
          signal.addEventListener("abort", () => reject(new UploadAbortedError()));
        }),
    );
  });

  it("stays on screen from the start of an upload until it is closed", async () => {
    mount();
    await start("upload one");
    expect(within(await dialog()).getByText("solo.zip")).toBeInTheDocument();

    await act(async () => transfers[0].resolve({ asset_id: 7 }));

    const open = within(await dialog());
    expect(open.getByRole("status")).toHaveTextContent("Everything has uploaded.");
    expect(open.getByRole("link", { name: "Open pack" })).toHaveAttribute(
      "href",
      "/library/7/package",
    );
  });

  it("counts active uploads on their own rail item, apart from notifications", async () => {
    mount();
    expect(railItem()).toBeNull();
    await start("upload four");
    await toBackground();

    expect(railItem()).toHaveTextContent("4");
    expect(screen.getByRole("button", { name: "Notifications" })).toHaveTextContent("");

    await act(async () => transfers[0].resolve({}));
    expect(railItem()).toHaveTextContent("3");
    expect(screen.getByRole("button", { name: "Notifications" })).toHaveTextContent("1");

    await userEvent.click(railItem()!);
    expect(within(await dialog()).getAllByRole("progressbar")).toHaveLength(3);
    await userEvent.click(within(await dialog()).getByRole("button", { name: "Cancel all" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(railItem()).toBeNull();
  });

  it("keeps a failure on screen as well as notifying", async () => {
    mount();
    await start("upload one");
    await act(async () => transfers[0].reject(new Error("storage unavailable")));

    const open = within(await dialog());
    expect(open.getByText("storage unavailable")).toBeInTheDocument();
    expect(open.getByRole("status")).toHaveTextContent("1 of 1 failed.");
  });

  it("keeps a large upload that stopped, and finishes it on Retry", async () => {
    chunked.uploadFileChunked
      .mockRejectedValueOnce(new Error("connection lost"))
      .mockResolvedValue({ asset_id: 7 });
    mount();
    await start("upload huge");

    const open = within(await dialog());
    expect(await open.findByRole("alert")).toHaveTextContent("connection lost");
    await userEvent.click(open.getByRole("button", { name: "Retry" }));

    expect(await open.findByRole("link", { name: "Open pack" })).toBeInTheDocument();
    expect(open.queryByText("connection lost")).toBeNull();
  });

  it("releases a stopped large upload when it is cancelled", async () => {
    chunked.uploadFileChunked.mockRejectedValue(new Error("connection lost"));
    mount();
    await start("upload huge");

    const open = within(await dialog());
    await open.findByRole("alert");
    await userEvent.click(open.getByRole("button", { name: "Cancel huge.zip" }));

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(chunked.cancelChunkedUpload).toHaveBeenCalledTimes(1);
  });

  it.each([
    [false, /Sign in from another tab, then retry/],
    [true, /Couldn't reach your sign-in provider/],
  ])("says how to carry on when the sign-in is lost (transient: %s)", async (transient, text) => {
    chunked.uploadFileChunked.mockRejectedValue(new AuthRedirectError(transient));
    mount();
    await start("upload huge");

    const open = within(await dialog());
    expect(await open.findByRole("alert")).toHaveTextContent(text);
    expect(open.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("does not offer Retry for a large upload the server refused", async () => {
    chunked.uploadFileChunked.mockRejectedValue(new ApiError(413, null, "too large"));
    mount();
    await start("upload huge");

    const open = within(await dialog());
    expect(await open.findByText("too large")).toBeInTheDocument();
    expect(open.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("comes back when a pack stops in the background, and retries it", async () => {
    api.fetchJson.mockImplementation(async (url: string) =>
      url === "/api/pack-sessions"
        ? { id: 1, file_ids: [11] }
        : { asset_id: 9, asset_version_id: 4 },
    );
    let failTransfer!: () => void;
    api.uploadPackFile
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => (failTransfer = () => reject(new Error("connection lost")))),
      )
      .mockResolvedValue(undefined);
    mount();
    await start("upload pack");
    await toBackground();
    await act(async () => failTransfer());

    const open = within(await dialog());
    expect(open.getByRole("alert")).toHaveTextContent("connection lost");
    await userEvent.click(open.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("link", { name: "Open pack" })).toHaveAttribute(
      "href",
      "/library/9/package",
    );
  });
});
