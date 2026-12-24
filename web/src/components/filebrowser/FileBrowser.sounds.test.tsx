import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fetchBlob } from "@/api";
import { TooltipProvider } from "@/design-system/primitives/Tooltip";

import { FileBrowser } from "./FileBrowser";

const FILES = vi.hoisted(() =>
  [
    { relative_path: "Hit.wav", size_bytes: 2048 },
    { relative_path: "Jump.wav", size_bytes: 2048 },
    { relative_path: "Theme.wav", size_bytes: 40 * 1024 * 1024 },
    { relative_path: "Readme.txt", size_bytes: 10 },
  ].map((f, i) => ({ ...f, id: i + 1, object_key: f.relative_path })),
);

vi.mock("@/api", async (original) => ({
  ...(await original<typeof import("@/api")>()),
  fetchBlob: vi.fn(),
}));

const notify = vi.fn();
vi.mock("@/components/notifications/NotificationProvider", () => ({
  useNotifications: () => ({ startPackUpload: vi.fn(), cancelUpload: vi.fn(), notify }),
}));

vi.mock("@/hooks/useDataQueries", () => {
  const asset = {
    id: 7,
    name: "Sound Pack",
    current_version_id: 3,
    versions: [{ id: 3, package_kind: "zip" }],
    files: FILES,
  };
  return {
    useVersionFiles: () => ({ data: undefined, loading: false }),
    useAssetDetail: () => ({ data: asset, loading: false }),
  };
});

vi.mock("@/hooks/useMutations", () => {
  const idle = () => ({ mutate: vi.fn(), isPending: false });
  return { useCreateSubsetVersion: idle, useRequeueFilePreview: idle };
});

vi.mock("./FilePreviewPane", () => ({ FilePreviewPane: () => <div>Preview pane</div> }));

let showAll: () => void;
let playing: string | null;

beforeEach(() => {
  playing = null;
  notify.mockReset();
  vi.mocked(fetchBlob).mockReset();
  vi.mocked(fetchBlob).mockImplementation((url) => Promise.resolve(new Blob([url])));
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      targets: Element[] = [];
      constructor(callback: (entries: { target: Element; isIntersecting: boolean }[]) => void) {
        showAll = () => callback(this.targets.map((target) => ({ target, isIntersecting: true })));
      }
      observe(el: Element) {
        this.targets.push(el);
      }
      disconnect() {}
    },
  );
  let made = 0;
  URL.createObjectURL = () => `blob:${++made}`;
  URL.revokeObjectURL = () => {};
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (
    this: HTMLMediaElement,
  ) {
    playing = this.src;
    return Promise.resolve();
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {
    playing = null;
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mount() {
  render(
    <TooltipProvider>
      <FileBrowser assetId={7} />
    </TooltipProvider>,
  );
}

const fetched = () => vi.mocked(fetchBlob).mock.calls.map(([url]) => url);

describe("playing sounds from the listing", () => {
  it("plays and pauses on click without opening the file panel", async () => {
    mount();
    await userEvent.click(screen.getByRole("button", { name: "Play Hit.wav" }));
    const pause = await screen.findByRole("button", { name: "Pause Hit.wav" });
    expect(playing).not.toBeNull();
    expect(screen.queryByText("Preview pane")).not.toBeInTheDocument();

    await userEvent.click(pause);
    expect(playing).toBeNull();
    expect(screen.getByRole("button", { name: "Play Hit.wav" })).toBeInTheDocument();
  });

  it("opens the file panel from the details button", async () => {
    mount();
    await userEvent.click(screen.getByRole("button", { name: "Details for Hit.wav" }));
    expect(screen.getByText("Preview pane")).toBeInTheDocument();
    expect(playing).toBeNull();
  });

  it("plays once from a list row's own play button", async () => {
    mount();
    await userEvent.click(screen.getByRole("radio", { name: "List view" }));
    await userEvent.click(screen.getByRole("button", { name: "Play Hit.wav" }));
    expect(await screen.findByRole("button", { name: "Pause Hit.wav" })).toBeInTheDocument();
  });

  it("fetches visible sounds ahead, but not large ones or other files", async () => {
    mount();
    act(() => showAll());
    await waitFor(() => expect(fetched()).toEqual(["/api/files/Hit.wav", "/api/files/Jump.wav"]));

    await userEvent.click(screen.getByRole("button", { name: "Play Jump.wav" }));
    await screen.findByRole("button", { name: "Pause Jump.wav" });
    expect(fetched()).toHaveLength(2);
  });

  it("plays only the last sound clicked when an earlier one arrives late", async () => {
    let arrive: (blob: Blob) => void = () => {};
    vi.mocked(fetchBlob).mockImplementationOnce(() => new Promise((done) => (arrive = done)));
    mount();
    await userEvent.click(screen.getByRole("button", { name: "Play Theme.wav" }));
    expect(screen.getByRole("button", { name: "Loading Theme.wav" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Play Hit.wav" }));
    await screen.findByRole("button", { name: "Pause Hit.wav" });
    const hit = playing;

    await act(async () => arrive(new Blob(["late"])));
    expect(playing).toBe(hit);
    expect(screen.getByRole("button", { name: "Play Theme.wav" })).toBeInTheDocument();
  });

  it("says so when a sound can't be fetched", async () => {
    vi.mocked(fetchBlob).mockRejectedValue(new Error("gone"));
    mount();
    await userEvent.click(screen.getByRole("button", { name: "Play Hit.wav" }));
    await waitFor(() =>
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({ tone: "error" })),
    );
    expect(screen.getByRole("button", { name: "Play Hit.wav" })).toBeInTheDocument();
  });
});
