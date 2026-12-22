import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError, UploadAbortedError } from "@/api";
import { NotificationProvider, useNotifications } from "./NotificationProvider";

const uploadFileMock = vi.fn();
const fetchMaybeJsonMock = vi.fn();
const fetchJsonMock = vi.fn();
const uploadPackFileMock = vi.fn();
vi.mock("@/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/api")>();
  return {
    ...actual,
    uploadFile: (...args: unknown[]) => uploadFileMock(...args),
    fetchMaybeJson: (...args: unknown[]) => fetchMaybeJsonMock(...args),
    fetchJson: (...args: unknown[]) => fetchJsonMock(...args),
    uploadPackFile: (...args: unknown[]) => uploadPackFileMock(...args),
  };
});

const STORAGE_KEY = "damson.notifications";

function render() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderHook(() => useNotifications(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <NotificationProvider>{children}</NotificationProvider>
        </MemoryRouter>
      </QueryClientProvider>
    ),
  });
}

const file = () => new File(["x"], "a.zip", { type: "application/zip" });

describe("NotificationProvider", () => {
  beforeEach(() => {
    localStorage.clear();
    uploadFileMock.mockReset();
    fetchMaybeJsonMock.mockReset();
    fetchMaybeJsonMock.mockResolvedValue(null);
  });
  afterEach(() => vi.clearAllMocks());

  it("turns a finished upload into a success notification and clears the upload", async () => {
    uploadFileMock.mockResolvedValue({});
    const { result } = render();

    act(() => result.current.startUpload([file()]));
    await waitFor(() => expect(result.current.notifications).toHaveLength(1));

    expect(result.current.uploads).toHaveLength(0);
    expect(result.current.inFlightCount).toBe(0);
    expect(result.current.notifications[0]).toMatchObject({
      tone: "success",
      source: "upload",
      read: false,
    });
    expect(result.current.unreadCount).toBe(1);
  });

  it("offers to add a matched upload as a version, then consolidates on accept", async () => {
    uploadFileMock
      .mockResolvedValueOnce({
        asset_id: 5,
        suggested_match: { asset_id: 2, name: "Weapon System" },
      })
      .mockResolvedValueOnce({ asset_id: 2 });
    const { result } = render();

    act(() => result.current.startUpload([file()]));
    await waitFor(() => expect(result.current.notifications).toHaveLength(2));

    const prompt = result.current.notifications.find((n) => n.action);
    expect(prompt?.action?.label).toBe("Add as version");

    act(() => result.current.runAction(prompt!.id));
    await waitFor(() => expect(uploadFileMock).toHaveBeenCalledTimes(2));
    // Re-post the same file attached to the matched asset (asset_id is the 5th arg).
    expect(uploadFileMock.mock.calls[1][4]).toBe(2);
    // The standalone asset the first upload created is removed.
    await waitFor(() =>
      expect(fetchMaybeJsonMock).toHaveBeenCalledWith(
        "/api/assets/5",
        expect.objectContaining({ method: "DELETE" }),
      ),
    );
  });

  it("does not offer a version prompt when the upload has no match", async () => {
    uploadFileMock.mockResolvedValue({ asset_id: 5 });
    const { result } = render();

    act(() => result.current.startUpload([file()]));
    await waitFor(() => expect(result.current.notifications).toHaveLength(1));

    expect(result.current.notifications.some((n) => n.action)).toBe(false);
  });

  it("surfaces a duplicate-version 409 on accept and keeps the standalone asset", async () => {
    uploadFileMock
      .mockResolvedValueOnce({
        asset_id: 5,
        suggested_match: { asset_id: 2, name: "Weapon System" },
      })
      .mockRejectedValueOnce(new ApiError(409, {}, "this asset already has store version 1.3"));
    const { result } = render();

    act(() => result.current.startUpload([file()]));
    await waitFor(() => expect(result.current.notifications).toHaveLength(2));

    const prompt = result.current.notifications.find((n) => n.action)!;
    act(() => result.current.runAction(prompt.id));

    await waitFor(() =>
      expect(result.current.notifications.some((n) => n.tone === "warn")).toBe(true),
    );
    expect(fetchMaybeJsonMock).not.toHaveBeenCalled();
  });

  it("removes a cancelled upload silently — no notification", async () => {
    uploadFileMock.mockRejectedValue(new UploadAbortedError());
    const { result } = render();

    act(() => result.current.startUpload([file()]));
    await waitFor(() => expect(result.current.uploads).toHaveLength(0));

    expect(result.current.notifications).toHaveLength(0);
  });

  it("tells the user when a pack cancelled during finalise was saved anyway", async () => {
    fetchJsonMock.mockImplementation((url: string, init?: RequestInit) =>
      url === "/api/pack-sessions"
        ? Promise.resolve({ id: 1, file_ids: [11] })
        : new Promise((_, reject) =>
            init?.signal?.addEventListener("abort", () => reject(new UploadAbortedError())),
          ),
    );
    uploadPackFileMock.mockResolvedValue(undefined);
    fetchMaybeJsonMock.mockResolvedValue({ asset_id: 9, asset_version_id: 4 });
    const { result } = render();

    let id = "";
    act(() => {
      id = result.current.startPackUpload({
        name: "Props",
        files: [{ file: new File(["x"], "a.txt"), relativePath: "a.txt" }],
      });
    });
    await waitFor(() =>
      expect(fetchJsonMock).toHaveBeenCalledWith(
        "/api/pack-sessions/1/finalise",
        expect.objectContaining({ method: "POST" }),
      ),
    );
    act(() => result.current.cancelUpload(id));

    await waitFor(() => expect(result.current.notifications).toHaveLength(1));
    expect(result.current.uploads).toHaveLength(0);
    expect(result.current.notifications[0]).toMatchObject({
      tone: "success",
      title: "Uploaded Props",
      href: "/library/9/package",
    });
  });

  it("turns a failed upload into an error notification", async () => {
    uploadFileMock.mockRejectedValue(new Error("boom"));
    const { result } = render();

    act(() => result.current.startUpload([file()]));
    await waitFor(() => expect(result.current.notifications).toHaveLength(1));

    expect(result.current.notifications[0]).toMatchObject({ tone: "error", source: "upload" });
    expect(result.current.notifications[0].message).toBe("boom");
  });

  it("markRead moves an item out of the unread count without deleting it", async () => {
    const { result } = render();
    act(() => result.current.notify({ tone: "info", title: "hi" }));
    const id = result.current.notifications[0].id;

    act(() => result.current.markRead(id));

    expect(result.current.unreadCount).toBe(0);
    expect(result.current.notifications).toHaveLength(1);
    expect(result.current.notifications[0].read).toBe(true);
  });

  it("dismiss deletes; clearRead removes only read items", () => {
    const { result } = render();
    act(() => {
      result.current.notify({ tone: "info", title: "one" });
      result.current.notify({ tone: "info", title: "two" });
    });
    const [second, first] = result.current.notifications;

    act(() => result.current.dismiss(first.id));
    expect(result.current.notifications).toHaveLength(1);

    act(() => result.current.markRead(second.id));
    act(() => result.current.clearRead());
    expect(result.current.notifications).toHaveLength(0);
  });

  it("prunes read notifications older than 7 days on load, keeping fresh ones", () => {
    const eightDaysAgo = Date.now() - 8 * 24 * 60 * 60 * 1000;
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify([
        {
          id: "old",
          tone: "info",
          title: "old",
          createdAt: 0,
          read: true,
          readAt: eightDaysAgo,
          source: "toast",
        },
        {
          id: "fresh",
          tone: "info",
          title: "fresh",
          createdAt: 0,
          read: true,
          readAt: Date.now(),
          source: "toast",
        },
        { id: "unread", tone: "info", title: "unread", createdAt: 0, read: false, source: "toast" },
      ]),
    );

    const { result } = render();

    const ids = result.current.notifications.map((n) => n.id);
    expect(ids).toContain("fresh");
    expect(ids).toContain("unread");
    expect(ids).not.toContain("old");
  });
});
