import {
  ApiError,
  AuthRedirectError,
  UploadAbortedError,
  fetchJson,
  fetchMaybeJson,
  renewOrReject,
  type UploadResponse,
} from "@/api";
import { getAccessToken } from "@/lib/token";

import type { HashMessage } from "./sha256Worker";

// Below this the one-shot endpoint is cheaper: no full-file hashing pass and
// no session round-trips.
export const CHUNKED_UPLOAD_THRESHOLD = 256 * 1024 * 1024;

const HASH_READ_BYTES = 8 * 1024 * 1024;
const MAX_ATTEMPTS = 8;
const RETRY_BASE_MS = 500;
const RETRY_MAX_MS = 15_000;
const RESUME_KEY = "damson.uploads.resumable";

export type UploadPhase = "hashing" | "uploading";

export interface ChunkedUploadOptions {
  file: File;
  assetId?: number;
  signal?: AbortSignal;
  onPhase?: (phase: UploadPhase) => void;
  onProgress?: (fraction: number) => void;
  /** Filled in with the file's digest. Pass the same object to a retry to skip hashing. */
  knownSHA?: { value?: string };
}

interface SessionState {
  upload_id: number;
  status: string;
  chunk_size: number;
  size_bytes: number;
  received_bytes: number;
  next_chunk: number;
  total_chunks: number;
  deduped: boolean;
  expires_at: string;
  asset_id?: number;
  import_id?: number;
  suggested_match?: { asset_id: number; name: string };
}

// importResponse narrows a session to what the caller actually needs back:
// the rows the completed import produced.
function importResponse(s: SessionState): UploadResponse {
  return {
    asset_id: s.asset_id,
    import_id: s.import_id,
    suggested_match: s.suggested_match,
  };
}

// fileKey identifies a file across reloads, where no File handle survives.
// A collision is possible; the server re-verifies the hash, so the worst case
// is a resume it rejects.
function fileKey(file: File): string {
  return `${file.name}:${file.size}:${file.lastModified}`;
}

function readResumeMap(): Record<string, number> {
  try {
    const raw = window.localStorage.getItem(RESUME_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, number>) : {};
  } catch {
    return {};
  }
}

function updateResumeMap(mutate: (map: Record<string, number>) => void) {
  try {
    const map = readResumeMap();
    mutate(map);
    window.localStorage.setItem(RESUME_KEY, JSON.stringify(map));
  } catch {
    // storage unavailable — resume across reloads is not offered
  }
}

function rememberSession(file: File, uploadId: number) {
  updateResumeMap((map) => {
    map[fileKey(file)] = uploadId;
  });
}

function forgetSession(file: File) {
  updateResumeMap((map) => {
    delete map[fileKey(file)];
  });
}

function sessionPath(uploadId: number): string {
  return `/api/imports/uploads/${uploadId}`;
}

// resumableSession returns a still-open session for this exact file, or null.
// Anything else — expired, completed, gone — is forgotten rather than resumed,
// so a stale entry cannot wedge a file permanently.
async function resumableSession(file: File, signal?: AbortSignal): Promise<SessionState | null> {
  const uploadId = readResumeMap()[fileKey(file)];
  if (!uploadId) return null;
  try {
    const state = await fetchJson<SessionState>(sessionPath(uploadId), { signal });
    const live = state.status === "open" && Date.parse(state.expires_at) > Date.now();
    if (live && state.size_bytes === file.size) return state;
  } catch (err) {
    throwIfAborted(signal);
    if (!(err instanceof ApiError) || err.status !== 404) throw err;
  }
  forgetSession(file);
  return null;
}

export function hashFile(
  file: File,
  signal?: AbortSignal,
  onProgress?: (fraction: number) => void,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./sha256Worker.ts", import.meta.url), { type: "module" });
    const done = (fn: () => void) => {
      worker.terminate();
      signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = () => done(() => reject(new UploadAbortedError()));
    signal?.addEventListener("abort", onAbort);

    worker.onmessage = (e: MessageEvent<HashMessage>) => {
      const msg = e.data;
      if (msg.type === "progress") {
        onProgress?.(file.size ? msg.read / file.size : 1);
      } else if (msg.type === "done") {
        done(() => resolve(msg.sha256));
      } else {
        done(() => reject(new Error(msg.message)));
      }
    };
    worker.onerror = (e) => done(() => reject(new Error(e.message || "hash worker failed")));
    worker.postMessage({ file, chunkBytes: HASH_READ_BYTES });
  });
}

// uploadFileChunked hashes the file, opens (or resumes) a session, and sends
// it a chunk at a time.
export async function uploadFileChunked({
  file,
  assetId,
  signal,
  onPhase,
  onProgress,
  knownSHA = {},
}: ChunkedUploadOptions): Promise<UploadResponse> {
  throwIfAborted(signal);
  if (!knownSHA.value) {
    onPhase?.("hashing");
    knownSHA.value = await hashFile(file, signal, onProgress);
  }

  throwIfAborted(signal);
  onPhase?.("uploading");
  onProgress?.(0);

  let session = await resumableSession(file, signal);
  if (!session) {
    session = await fetchJson<SessionState>("/api/imports/uploads", {
      method: "POST",
      body: JSON.stringify({
        filename: file.name,
        size_bytes: file.size,
        sha256: knownSHA.value,
        content_type: file.type,
        ...(assetId ? { asset_id: assetId } : {}),
      }),
    });
    if (session.deduped) {
      onProgress?.(1);
      return importResponse(session);
    }
    rememberSession(file, session.upload_id);
  }

  const done = await sendRemainingChunks(file, session, signal, onProgress);
  forgetSession(file);
  onProgress?.(1);
  return importResponse(done);
}

export async function uploadPackFileChunked(
  url: string,
  file: File,
  signal: AbortSignal,
  onProgress: (fraction: number) => void,
  knownSHA: { value?: string },
): Promise<void> {
  throwIfAborted(signal);
  knownSHA.value ??= await hashFile(file, signal);
  const session = await fetchJson<SessionState>(url + "/multipart", {
    method: "POST",
    body: JSON.stringify({ sha256: knownSHA.value }),
    signal,
  });
  if (session.status !== "completed") {
    await sendRemainingChunks(file, session, signal, onProgress);
  }
  onProgress(1);
}

async function sendRemainingChunks(
  file: File,
  session: SessionState,
  signal?: AbortSignal,
  onProgress?: (fraction: number) => void,
): Promise<SessionState> {
  const { upload_id: uploadId, chunk_size: chunkSize } = session;
  onProgress?.(file.size ? session.received_bytes / file.size : 0);

  let index = session.next_chunk;
  while (index * chunkSize < file.size) {
    throwIfAborted(signal);
    const start = index * chunkSize;
    const end = Math.min(start + chunkSize, file.size);
    const state = await sendChunk(uploadId, index, file.slice(start, end), signal);
    onProgress?.(file.size ? state.received_bytes / file.size : 1);
    index = state.next_chunk;
  }

  return sendUntilSettled(
    uploadId,
    () => fetchJson<SessionState>(`${sessionPath(uploadId)}/complete`, { method: "POST", signal }),
    (state) => state.status === "completed",
    signal,
  );
}

// cancelChunkedUpload releases the server-side session.
export async function cancelChunkedUpload(file: File): Promise<void> {
  const uploadId = readResumeMap()[fileKey(file)];
  forgetSession(file);
  if (!uploadId) return;
  try {
    await fetchMaybeJson(sessionPath(uploadId), { method: "DELETE" });
  } catch {
    // the janitor is the backstop
  }
}

// sendUntilSettled retries a request whose reply may have been lost. Before
// each resend it asks the session whether the last attempt landed after all.
// That also renews an expired sign-in: the server refuses a chunk without
// reading it, which the browser can report as a dropped connection.
async function sendUntilSettled(
  uploadId: number,
  send: () => Promise<SessionState>,
  landed: (state: SessionState) => boolean,
  signal?: AbortSignal,
): Promise<SessionState> {
  for (let attempt = 1; ; attempt++) {
    throwIfAborted(signal);
    try {
      return await send();
    } catch (err) {
      throwIfAborted(signal);
      const conflict = err instanceof ApiError && err.status === 409;
      if (!conflict && !isRetryable(err)) throw err;
      const last = conflict || attempt >= MAX_ATTEMPTS;
      if (!last) await delay(Math.min(RETRY_BASE_MS * 2 ** (attempt - 1), RETRY_MAX_MS), signal);

      const state = await fetchJson<SessionState>(sessionPath(uploadId), { signal }).catch(
        (lookupErr: unknown) => {
          if (lookupErr instanceof AuthRedirectError) throw lookupErr;
          return null;
        },
      );
      if (state && landed(state)) return state;
      throwIfAborted(signal);
      if (last) throw err;
    }
  }
}

function sendChunk(
  uploadId: number,
  index: number,
  blob: Blob,
  signal?: AbortSignal,
): Promise<SessionState> {
  return sendUntilSettled(
    uploadId,
    () => putChunk(uploadId, index, blob, signal),
    (state) => state.next_chunk > index,
    signal,
  );
}

// putChunk goes through fetch rather than fetchJson for the same reason
// uploadFile skips it: a Blob body, no JSON request, and its own retry loop.
async function putChunk(
  uploadId: number,
  index: number,
  blob: Blob,
  signal?: AbortSignal,
): Promise<SessionState> {
  const put = async () => {
    const token = await getAccessToken();
    return fetch(`${sessionPath(uploadId)}/chunks/${index}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/octet-stream",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: blob,
      signal,
    });
  };
  let res = await put();
  if (res.status === 401) {
    if (await renewOrReject()) res = await put();
    if (res.status === 401) throw new AuthRedirectError();
  }
  if (res.ok) return (await res.json()) as SessionState;
  const body = await res.text();
  throw new ApiError(res.status, body, chunkErrorMessage(res.status, body, index));
}

function isRetryable(err: unknown): boolean {
  if (err instanceof AuthRedirectError) return false;
  return !(err instanceof ApiError) || isRetryableStatus(err.status);
}

function isRetryableStatus(status: number): boolean {
  return status === 0 || status === 408 || status === 429 || status >= 500;
}

function chunkErrorMessage(status: number, body: string, index: number): string {
  try {
    const parsed = JSON.parse(body || "{}") as { error?: string };
    if (parsed.error) return `chunk ${index} failed (${status}): ${parsed.error}`;
  } catch {
    // non-JSON body — keep the generic message
  }
  return `chunk ${index} failed (${status})`;
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(new UploadAbortedError());
    }
    signal?.addEventListener("abort", onAbort);
  });
}

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new UploadAbortedError();
}
