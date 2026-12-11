import { afterEach, expect, it, vi } from "vitest";

import { ApiError } from "@/api";

import { createPackUpload } from "./packUpload";

const { sendSmallFile, request } = vi.hoisted(() => ({
  sendSmallFile: vi.fn(),
  request: vi.fn(),
}));

vi.mock("@/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/api")>()),
  uploadPackFile: sendSmallFile,
  fetchJson: request,
}));

afterEach(() => vi.resetAllMocks());

it("keeps verified files when a small file has to be sent again", async () => {
  request
    .mockResolvedValueOnce({ id: 10, file_ids: [20, 21] })
    .mockResolvedValueOnce({ asset_id: 3, asset_version_id: 4 });
  sendSmallFile
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new ApiError(0, null, "network error"))
    .mockResolvedValueOnce(undefined);
  const upload = createPackUpload(
    {
      name: "Two textures",
      files: [
        { file: new File(["one"], "one.txt"), relativePath: "oak/one.txt" },
        { file: new File(["two"], "two.txt"), relativePath: "pine/two.txt" },
      ],
    },
    new AbortController().signal,
  );
  const schedule = (task: () => Promise<void>) => task();
  const progress = vi.fn();
  await expect(upload.run(schedule, progress)).rejects.toThrow("pine/two.txt: network error");
  expect(request).toHaveBeenCalledTimes(1);
  expect(progress).toHaveBeenLastCalledWith({ completed: 1, fraction: 0.5, transferred: 3 });

  await expect(upload.run(schedule, progress)).resolves.toEqual({
    asset_id: 3,
    asset_version_id: 4,
  });
  expect(sendSmallFile.mock.calls.map(([url]) => url)).toEqual([
    "/api/pack-sessions/10/files/20",
    "/api/pack-sessions/10/files/21",
    "/api/pack-sessions/10/files/21",
  ]);
  expect(request).toHaveBeenLastCalledWith(
    "/api/pack-sessions/10/finalise",
    expect.objectContaining({ method: "POST" }),
  );
  expect(progress).toHaveBeenLastCalledWith({ completed: 2, fraction: 1, transferred: 6 });
});
