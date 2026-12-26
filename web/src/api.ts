import { getCachedAuthMode } from "@/lib/authMode";
import { clearLocalSession } from "@/lib/localAuth";
import { getUserManager } from "@/lib/oidc";
import { getAccessToken } from "@/lib/token";

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: unknown,
    message?: string,
  ) {
    super(message ?? `API error ${status}`);
    this.name = "ApiError";
  }
}

/** The request needs a sign-in. `transient` means the provider could not be reached to renew it. */
export class AuthRedirectError extends Error {
  constructor(public readonly transient = false) {
    super("authentication required");
    this.name = "AuthRedirectError";
  }
}

export function isAuthRedirectError(err: unknown): err is AuthRedirectError {
  return err instanceof AuthRedirectError;
}

// A lookup by id that names nothing: 404, or 400 for an id the server cannot
// parse (a malformed id in the URL).
export function isNotFound(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 404 || err.status === 400);
}

export class UploadAbortedError extends Error {
  constructor() {
    super("upload aborted");
    this.name = "UploadAbortedError";
  }
}

export function isUploadAbortedError(err: unknown): err is UploadAbortedError {
  return err instanceof UploadAbortedError;
}

async function authHeader(): Promise<Record<string, string>> {
  const token = await getAccessToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

let renewalInFlight: Promise<boolean> | null = null;

const TRANSIENT_OAUTH_ERRORS = ["server_error", "temporarily_unavailable"];

function renewalRefused(err: unknown): boolean {
  if (!(err instanceof Error) || err.name !== "ErrorResponse") return false;
  return !TRANSIENT_OAUTH_ERRORS.includes(String((err as { error?: unknown }).error));
}

/**
 * Renews the session. Returns false when only a new sign-in will do. Throws a transient
 * AuthRedirectError when the provider could not be reached.
 */
export async function renewOrReject(): Promise<boolean> {
  if (renewalInFlight) return renewalInFlight;
  renewalInFlight = (async () => {
    const mode = getCachedAuthMode();
    if (mode === "oidc") {
      const manager = getUserManager();
      if (!(await manager.getUser())?.refresh_token) return false;
      try {
        await manager.signinSilent();
        return true;
      } catch (err) {
        if (renewalRefused(err)) return false;
        throw new AuthRedirectError(true);
      }
    }
    // Local mode: expired tokens are unrecoverable without a password.
    clearLocalSession();
    return false;
  })();
  try {
    return await renewalInFlight;
  } finally {
    renewalInFlight = null;
  }
}

export async function fetchJson<T>(url: string, options: RequestInit = {}): Promise<T> {
  const hdrs: Record<string, string> = {
    "Content-Type": "application/json",
    ...(await authHeader()),
    ...((options.headers as Record<string, string>) ?? {}),
  };
  let res = await fetch(url, { ...options, headers: hdrs });
  if (res.status === 401) {
    if (await renewOrReject()) {
      res = await fetch(url, {
        ...options,
        headers: { ...hdrs, ...(await authHeader()) },
      });
    }
    if (res.status === 401) throw new AuthRedirectError();
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const msg = (body as { error?: string }).error;
    throw new ApiError(res.status, body, msg);
  }
  return (await res.json()) as T;
}

// fetchMaybeJson issues an authenticated request and tolerates responses
// with no body (204 No Content). Use it for PATCH/DELETE/POST mutations
// where the server replies with a status code only.
export async function fetchMaybeJson<T = unknown>(
  url: string,
  options: RequestInit = {},
): Promise<T | null> {
  const hdrs: Record<string, string> = {
    "Content-Type": "application/json",
    ...(await authHeader()),
    ...((options.headers as Record<string, string>) ?? {}),
  };
  let res = await fetch(url, { ...options, headers: hdrs });
  if (res.status === 401) {
    if (await renewOrReject()) {
      res = await fetch(url, {
        ...options,
        headers: { ...hdrs, ...(await authHeader()) },
      });
    }
    if (res.status === 401) throw new AuthRedirectError();
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const msg = (body as { error?: string }).error;
    throw new ApiError(res.status, body, msg);
  }
  if (res.status === 204) return null;
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

// fetchBlob issues an authenticated GET and returns the body as a Blob. The
// file-serving endpoint forces `application/octet-stream` + a `nosniff`
// attachment disposition (served blobs are treated as hostile), so a plain
// `<img src>` can neither authenticate nor render. Fetching the bytes here and
// re-typing the Blob with a known image MIME lets the caller build a safe
// object URL for inline preview. `mimeType` overrides the Blob's type.
export async function fetchBlob(
  url: string,
  mimeType?: string,
  signal?: AbortSignal,
): Promise<Blob> {
  const hdrs = await authHeader();
  let res = await fetch(url, { headers: hdrs, signal });
  if (res.status === 401) {
    if (await renewOrReject()) {
      res = await fetch(url, { headers: { ...hdrs, ...(await authHeader()) }, signal });
    }
    if (res.status === 401) throw new AuthRedirectError();
  }
  if (!res.ok) throw new ApiError(res.status, null);
  const blob = await res.blob();
  return mimeType ? blob.slice(0, blob.size, mimeType) : blob;
}

export interface UploadResponse {
  asset_id?: number;
  import_id?: number;
  suggested_match?: { asset_id: number; name: string };
}

// uploadFile posts a FormData body (single file under the `file` field) and
// surfaces XHR upload progress via onProgress. Uses XMLHttpRequest because
// fetch has no upload-progress events yet. When assetId is set the upload is
// attached as a new version of that asset rather than creating a new one.
export function uploadFile(
  url: string,
  file: File,
  onProgress?: (fraction: number) => void,
  signal?: AbortSignal,
  assetId?: number,
): Promise<UploadResponse> {
  const form = new FormData();
  if (assetId) form.append("asset_id", String(assetId));
  form.append("file", file);
  return uploadBody("POST", url, form, onProgress, signal);
}

export async function uploadPackFile(
  url: string,
  file: File,
  onProgress: (fraction: number) => void,
  signal: AbortSignal,
): Promise<void> {
  try {
    await uploadBody("PUT", url, file, onProgress, signal);
  } catch (err) {
    if (!(err instanceof AuthRedirectError) || !(await renewOrReject())) throw err;
    await uploadBody("PUT", url, file, onProgress, signal);
  }
}

function uploadBody(
  method: "POST" | "PUT",
  url: string,
  body: FormData | File,
  onProgress?: (fraction: number) => void,
  signal?: AbortSignal,
): Promise<UploadResponse> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new UploadAbortedError());
      return;
    }
    void (async () => {
      const token = await getAccessToken();
      const xhr = new XMLHttpRequest();
      xhr.open(method, url);
      if (method === "PUT") xhr.setRequestHeader("Content-Type", "application/octet-stream");
      if (token) xhr.setRequestHeader("Authorization", `Bearer ${token}`);

      const onAbort = () => xhr.abort();
      signal?.addEventListener("abort", onAbort);
      const cleanup = () => signal?.removeEventListener("abort", onAbort);

      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total);
      };
      xhr.onabort = () => {
        cleanup();
        reject(new UploadAbortedError());
      };
      xhr.onload = () => {
        cleanup();
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            resolve(JSON.parse(xhr.responseText || "{}") as UploadResponse);
          } catch {
            resolve({});
          }
        } else if (xhr.status === 401) {
          reject(new AuthRedirectError());
        } else {
          let msg = `upload failed ${xhr.status}`;
          try {
            const body = JSON.parse(xhr.responseText || "{}") as { error?: string };
            if (body.error) msg = `upload failed ${xhr.status}: ${body.error}`;
          } catch {
            // non-JSON body — keep the generic message
          }
          reject(new ApiError(xhr.status, xhr.responseText, msg));
        }
      };
      xhr.onerror = () => {
        cleanup();
        reject(new ApiError(0, null, "network error"));
      };
      // An abort during the token await above won't fire the listener, so re-check.
      if (signal?.aborted) {
        cleanup();
        reject(new UploadAbortedError());
        return;
      }
      xhr.send(body);
    })().catch(reject);
  });
}
