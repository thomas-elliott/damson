import { ApiError, fetchJson, fetchMaybeJson, uploadPackFile } from "@/api";

import { CHUNKED_UPLOAD_THRESHOLD, uploadPackFileChunked } from "./chunkedUpload";
import type { PackFile } from "./packFiles";

export interface PackResult {
  asset_id: number;
  asset_version_id: number;
}

export interface PackUploadRequest {
  name: string;
  files: PackFile[];
  tags?: string[];
  edit?: { assetId: number; baseVersionId: number; removeIds: number[] };
  onOpened?: () => void;
  onSaved?: (result: PackResult) => void;
  onClosed?: (error?: Error) => void;
}

export interface PackProgress {
  fraction: number;
  transferred: number;
  completed: number;
}

interface PackSession {
  id: number;
  file_ids: number[];
}

export function createPackUpload(request: PackUploadRequest, signal: AbortSignal) {
  let session: PackSession | undefined;
  const files = request.files.map((entry) => ({
    ...entry,
    progress: 0,
    complete: false,
    sha: {} as { value?: string },
  }));
  const size = files.reduce((total, item) => total + item.file.size, 0);
  let transferred = 0;
  let completed = 0;
  const sessionUrl = () => `/api/pack-sessions/${session?.id}`;

  async function close() {
    if (!session) return null;
    return fetchMaybeJson<PackResult>(sessionUrl(), { method: "DELETE" });
  }

  async function run(
    schedule: (transfer: () => Promise<void>) => Promise<void>,
    onProgress: (progress: PackProgress) => void,
  ): Promise<PackResult> {
    signal.throwIfAborted();
    if (!session) {
      const edit = request.edit;
      session = await fetchJson<PackSession>("/api/pack-sessions", {
        method: "POST",
        body: JSON.stringify({
          ...(edit
            ? {
                asset_id: edit.assetId,
                base_version_id: edit.baseVersionId,
                remove_ids: edit.removeIds,
              }
            : { name: request.name, tags: request.tags }),
          files: files.map((item) => ({
            relative_path: item.relativePath,
            size_bytes: item.file.size,
            content_type: item.file.type,
          })),
        }),
      });
      if (signal.aborted) {
        await close();
        signal.throwIfAborted();
      }
      request.onOpened?.();
    }

    let cursor = 0;
    const failures: Error[] = [];
    const report = () =>
      onProgress({
        fraction: size ? transferred / size : completed / Math.max(files.length, 1),
        transferred,
        completed,
      });
    const worker = async () => {
      while (!signal.aborted) {
        const index = cursor++;
        const item = files[index];
        if (!item || failures.length > 0) return;
        if (item.complete) continue;
        try {
          await schedule(async () => {
            signal.throwIfAborted();
            const url = `${sessionUrl()}/files/${session?.file_ids[index]}`;
            const progress = (fraction: number) => {
              const bytes = Math.round(item.file.size * fraction);
              transferred += bytes - item.progress;
              item.progress = bytes;
              report();
            };
            if (item.file.size >= CHUNKED_UPLOAD_THRESHOLD) {
              await uploadPackFileChunked(url, item.file, signal, progress, item.sha);
            } else {
              progress(0);
              await uploadPackFile(url, item.file, progress, signal);
            }
            item.complete = true;
            completed += 1;
            progress(1);
          });
        } catch (err) {
          const status = err instanceof ApiError ? err.status : 0;
          failures.push(
            new ApiError(
              status,
              null,
              `${item.relativePath}: ${err instanceof Error ? err.message : "Upload failed"}`,
            ),
          );
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(3, files.length) }, worker));
    signal.throwIfAborted();
    if (failures.length) throw failures[0];
    return fetchJson<PackResult>(sessionUrl() + "/finalise", { method: "POST", signal });
  }

  return {
    run,
    close,
    size,
    get opened() {
      return session != null;
    },
  };
}

export async function downloadPack(assetId: number, versionId: number): Promise<void> {
  const { url } = await fetchJson<{ url: string }>(
    `/api/assets/${assetId}/versions/${versionId}/pack-download`,
    { method: "POST" },
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = "";
  document.body.append(link);
  link.click();
  link.remove();
}
