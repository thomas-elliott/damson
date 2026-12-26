import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ApiError, AuthRedirectError, UploadAbortedError } from "@/api";

import { CHUNKED_UPLOAD_THRESHOLD, cancelChunkedUpload, uploadFileChunked } from "./chunkedUpload";

const auth = vi.hoisted(() => ({
  token: "test-token",
  refreshToken: "refresh" as string | undefined,
  signinSilent: vi.fn<() => Promise<void>>(),
}));

vi.mock("@/lib/token", () => ({ getAccessToken: () => Promise.resolve(auth.token) }));
vi.mock("@/lib/authMode", () => ({ getCachedAuthMode: () => "oidc" }));
vi.mock("@/lib/oidc", () => ({
  getUserManager: () => ({
    getUser: async () => ({ refresh_token: auth.refreshToken }),
    signinSilent: auth.signinSilent,
  }),
}));

function refusedRenewal(): Error {
  return Object.assign(new Error("invalid_grant"), {
    name: "ErrorResponse",
    error: "invalid_grant",
  });
}

const DIGEST = "a".repeat(64);

// A worker stub: the real one loads WASM, which jsdom has no way to run. What
// matters here is the chunk loop, not the digest, and the server re-verifies
// the hash anyway.
class FakeWorker {
  onmessage: ((e: MessageEvent) => void) | null = null;
  onerror: ((e: ErrorEvent) => void) | null = null;
  postMessage() {
    queueMicrotask(() => {
      this.onmessage?.({ data: { type: "progress", read: 1 } } as MessageEvent);
      this.onmessage?.({ data: { type: "done", sha256: DIGEST } } as MessageEvent);
    });
  }
  terminate() {}
}

interface Call {
  url: string;
  method: string;
  bodySize: number;
  authorization?: string;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function sessionBody(over: Record<string, unknown> = {}) {
  return {
    upload_id: 7,
    status: "open",
    chunk_size: 8,
    size_bytes: 20,
    received_bytes: 0,
    next_chunk: 0,
    total_chunks: 3,
    deduped: false,
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    ...over,
  };
}

let calls: Call[];

beforeEach(() => {
  calls = [];
  auth.token = "test-token";
  auth.refreshToken = "refresh";
  auth.signinSilent.mockReset();
  auth.signinSilent.mockImplementation(async () => {
    auth.token = "renewed-token";
  });
  vi.stubGlobal("Worker", FakeWorker);
  window.localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// installFetch records every request and answers from the handler, defaulting
// to the happy chunked path.
function installFetch(handler?: (call: Call, attempt: number) => Response | undefined) {
  const attempts = new Map<string, number>();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const body = init?.body;
      const bodySize = body instanceof Blob ? body.size : 0;
      const headers = init?.headers as Record<string, string> | undefined;
      const call = { url, method, bodySize, authorization: headers?.Authorization };
      calls.push(call);

      const n = (attempts.get(url + method) ?? 0) + 1;
      attempts.set(url + method, n);
      const override = handler?.(call, n);
      if (override) return override;

      if (url.endsWith("/api/imports/uploads") && method === "POST") {
        return jsonResponse(201, sessionBody());
      }
      if (url.includes("/chunks/")) {
        const index = Number(url.slice(url.lastIndexOf("/") + 1));
        const received = Math.min((index + 1) * 8, 20);
        return jsonResponse(200, sessionBody({ received_bytes: received, next_chunk: index + 1 }));
      }
      if (url.endsWith("/complete")) {
        return jsonResponse(202, sessionBody({ status: "completed", asset_id: 3, import_id: 4 }));
      }
      return jsonResponse(404, { error: "unexpected request" });
    }),
  );
}

function bigFile(size = 20): File {
  const f = new File(["x".repeat(size)], "Big Pack.unitypackage");
  Object.defineProperty(f, "size", { value: size });
  return f;
}

function chunkCalls(): Call[] {
  return calls.filter((c) => c.url.includes("/chunks/"));
}

describe("chunked upload", () => {
  it("sends the file one chunk at a time and completes", async () => {
    installFetch();
    const phases: string[] = [];
    const progress: number[] = [];

    const resp = await uploadFileChunked({
      file: bigFile(),
      onPhase: (p) => phases.push(p),
      onProgress: (p) => progress.push(p),
    });

    expect(phases).toEqual(["hashing", "uploading"]);
    expect(chunkCalls().map((c) => c.url.slice(c.url.lastIndexOf("/") + 1))).toEqual([
      "0",
      "1",
      "2",
    ]);
    // 8 + 8 + 4: the last chunk is the remainder, not a padded full chunk.
    expect(chunkCalls().map((c) => c.bodySize)).toEqual([8, 8, 4]);
    expect(calls.at(-1)?.url).toContain("/complete");
    expect(resp).toEqual({ asset_id: 3, import_id: 4, suggested_match: undefined });
    expect(progress.at(-1)).toBe(1);
  });

  it("transfers nothing when the server already holds the content", async () => {
    installFetch((call) => {
      if (call.url.endsWith("/api/imports/uploads") && call.method === "POST") {
        return jsonResponse(
          202,
          sessionBody({ upload_id: 0, deduped: true, asset_id: 9, import_id: 11 }),
        );
      }
      return undefined;
    });

    const resp = await uploadFileChunked({ file: bigFile() });

    expect(resp.asset_id).toBe(9);
    expect(chunkCalls()).toHaveLength(0);
    expect(calls.some((c) => c.url.includes("/complete"))).toBe(false);
  });

  it("resumes a stored session instead of re-sending accepted chunks", async () => {
    installFetch((call) => {
      if (call.url.endsWith("/api/imports/uploads/7") && call.method === "GET") {
        return jsonResponse(200, sessionBody({ received_bytes: 16, next_chunk: 2 }));
      }
      if (call.url.endsWith("/api/imports/uploads") && call.method === "POST") {
        throw new Error("a resumable session must not open a second one");
      }
      return undefined;
    });
    window.localStorage.setItem(
      "damson.uploads.resumable",
      JSON.stringify({ "Big Pack.unitypackage:20:0": 7 }),
    );
    const file = bigFile();
    Object.defineProperty(file, "lastModified", { value: 0 });

    await uploadFileChunked({ file });

    expect(chunkCalls().map((c) => c.url.slice(c.url.lastIndexOf("/") + 1))).toEqual(["2"]);
    expect(chunkCalls()[0].bodySize).toBe(4);
  });

  it("starts fresh when the stored session is no longer open", async () => {
    installFetch((call) => {
      if (call.url.endsWith("/api/imports/uploads/7") && call.method === "GET") {
        return jsonResponse(200, sessionBody({ status: "expired" }));
      }
      return undefined;
    });
    window.localStorage.setItem(
      "damson.uploads.resumable",
      JSON.stringify({ "Big Pack.unitypackage:20:0": 7 }),
    );
    const file = bigFile();
    Object.defineProperty(file, "lastModified", { value: 0 });

    await uploadFileChunked({ file });

    expect(calls.some((c) => c.url.endsWith("/api/imports/uploads") && c.method === "POST")).toBe(
      true,
    );
    expect(chunkCalls()).toHaveLength(3);
    expect(window.localStorage.getItem("damson.uploads.resumable")).toBe("{}");
  });

  it("retries a chunk the server failed to accept", async () => {
    installFetch((call, attempt) => {
      if (call.url.endsWith("/chunks/1") && attempt === 1) {
        return jsonResponse(503, { error: "backend unavailable" });
      }
      return undefined;
    });

    await uploadFileChunked({ file: bigFile() });

    const ones = chunkCalls().filter((c) => c.url.endsWith("/chunks/1"));
    expect(ones).toHaveLength(2);
    expect(calls.at(-1)?.url).toContain("/complete");
  });

  it("renews an expired sign-in and carries on from the same chunk", async () => {
    installFetch((call) =>
      call.url.endsWith("/chunks/1") && call.authorization !== "Bearer renewed-token"
        ? jsonResponse(401, { error: "unauthenticated" })
        : undefined,
    );

    const resp = await uploadFileChunked({ file: bigFile() });

    expect(resp.asset_id).toBe(3);
    expect(auth.signinSilent).toHaveBeenCalledTimes(1);
  });

  it("reports a lost sign-in when it cannot be renewed, and keeps the session", async () => {
    auth.signinSilent.mockRejectedValue(refusedRenewal());
    installFetch((call) =>
      call.url.includes("/chunks/") ? jsonResponse(401, { error: "unauthenticated" }) : undefined,
    );

    await expect(uploadFileChunked({ file: bigFile() })).rejects.toBeInstanceOf(AuthRedirectError);
    expect(window.localStorage.getItem("damson.uploads.resumable")).toContain("7");
  });

  it("reports a lost sign-in when the rejected chunk looks like a dropped connection", async () => {
    auth.signinSilent.mockRejectedValue(refusedRenewal());
    installFetch((call) => {
      if (call.url.includes("/chunks/")) throw new TypeError("Failed to fetch");
      if (call.url.endsWith("/api/imports/uploads/7")) {
        return jsonResponse(401, { error: "unauthenticated" });
      }
      return undefined;
    });

    await expect(uploadFileChunked({ file: bigFile() })).rejects.toBeInstanceOf(AuthRedirectError);
    expect(chunkCalls()).toHaveLength(1);
  });

  it("asks for a sign-in at once when there is no refresh token", async () => {
    auth.refreshToken = undefined;
    installFetch((call) =>
      call.url.includes("/chunks/") ? jsonResponse(401, { error: "unauthenticated" }) : undefined,
    );

    await expect(uploadFileChunked({ file: bigFile() })).rejects.toMatchObject({
      name: "AuthRedirectError",
      transient: false,
    });
    expect(auth.signinSilent).not.toHaveBeenCalled();
  });

  it("rides out a provider that is briefly unreachable", async () => {
    auth.signinSilent.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    installFetch((call) =>
      call.url.includes("/chunks/") && call.authorization !== "Bearer renewed-token"
        ? jsonResponse(401, { error: "unauthenticated" })
        : undefined,
    );

    const resp = await uploadFileChunked({ file: bigFile() });

    expect(resp.asset_id).toBe(3);
  });

  it("returns the finished import when a retry finds the upload completed", async () => {
    installFetch((call) =>
      call.url.endsWith("/api/imports/uploads/7")
        ? jsonResponse(200, sessionBody({ status: "completed", asset_id: 3, import_id: 4 }))
        : undefined,
    );
    window.localStorage.setItem(
      "damson.uploads.resumable",
      JSON.stringify({ "Big Pack.unitypackage:20:0": 7 }),
    );
    const file = bigFile();
    Object.defineProperty(file, "lastModified", { value: 0 });

    const resp = await uploadFileChunked({ file });

    expect(resp.asset_id).toBe(3);
    expect(calls.map((c) => c.method)).toEqual(["GET"]);
    expect(window.localStorage.getItem("damson.uploads.resumable")).toBe("{}");
  });

  it("does not resume an upload meant for another asset", async () => {
    installFetch();
    window.localStorage.setItem(
      "damson.uploads.resumable",
      JSON.stringify({ "Big Pack.unitypackage:20:0": 9 }),
    );
    const file = bigFile();
    Object.defineProperty(file, "lastModified", { value: 0 });

    await uploadFileChunked({ file, assetId: 5 });

    expect(calls.some((c) => c.url.endsWith("/uploads/9"))).toBe(false);
  });

  it("stays cancelled when opening the session fails afterwards", async () => {
    const controller = new AbortController();
    installFetch((call) => {
      if (call.method !== "POST") return undefined;
      controller.abort();
      throw new TypeError("Failed to fetch");
    });

    await expect(
      uploadFileChunked({ file: bigFile(), signal: controller.signal }),
    ).rejects.toBeInstanceOf(UploadAbortedError);
  });

  it("moves on when the server stored a chunk but its reply was lost", async () => {
    installFetch((call) => {
      if (call.url.endsWith("/chunks/0")) throw new TypeError("Failed to fetch");
      if (call.url.endsWith("/api/imports/uploads/7")) {
        return jsonResponse(200, sessionBody({ received_bytes: 8, next_chunk: 1 }));
      }
      return undefined;
    });

    const resp = await uploadFileChunked({ file: bigFile() });

    expect(resp.asset_id).toBe(3);
    expect(chunkCalls().filter((c) => c.url.endsWith("/chunks/0"))).toHaveLength(1);
  });

  it("finishes when the reply to the completing request was lost", async () => {
    installFetch((call) => {
      if (call.url.endsWith("/complete")) throw new TypeError("Failed to fetch");
      if (call.url.endsWith("/api/imports/uploads/7")) {
        return jsonResponse(200, sessionBody({ status: "completed", asset_id: 3, import_id: 4 }));
      }
      return undefined;
    });

    const resp = await uploadFileChunked({ file: bigFile() });

    expect(resp).toMatchObject({ asset_id: 3, import_id: 4 });
  });

  it("starts fresh when the stored session has expired but was not swept yet", async () => {
    installFetch((call) =>
      call.url.endsWith("/api/imports/uploads/7") && call.method === "GET"
        ? jsonResponse(
            200,
            sessionBody({ next_chunk: 2, expires_at: new Date(Date.now() - 1000).toISOString() }),
          )
        : undefined,
    );
    window.localStorage.setItem(
      "damson.uploads.resumable",
      JSON.stringify({ "Big Pack.unitypackage:20:0": 7 }),
    );
    const file = bigFile();
    Object.defineProperty(file, "lastModified", { value: 0 });

    await uploadFileChunked({ file });

    expect(chunkCalls()).toHaveLength(3);
  });

  it("keeps the stored session when the server cannot be reached to resume it", async () => {
    installFetch(() => {
      throw new TypeError("Failed to fetch");
    });
    window.localStorage.setItem(
      "damson.uploads.resumable",
      JSON.stringify({ "Big Pack.unitypackage:20:0": 7 }),
    );
    const file = bigFile();
    Object.defineProperty(file, "lastModified", { value: 0 });

    await expect(uploadFileChunked({ file })).rejects.toThrow("Failed to fetch");
    expect(window.localStorage.getItem("damson.uploads.resumable")).toContain("7");
  });

  it("gives up immediately on a chunk the server rejects outright", async () => {
    installFetch((call) => {
      if (call.url.endsWith("/chunks/0")) {
        return jsonResponse(400, { error: "chunk 0 must be 8 bytes, got 4" });
      }
      return undefined;
    });

    await expect(uploadFileChunked({ file: bigFile() })).rejects.toBeInstanceOf(ApiError);
    // One attempt only: resending a body the server called malformed is futile.
    expect(chunkCalls()).toHaveLength(1);
  });

  it("stops on abort and does not complete the upload", async () => {
    const controller = new AbortController();
    installFetch((call) => {
      if (call.url.endsWith("/chunks/0")) controller.abort();
      return undefined;
    });

    await expect(
      uploadFileChunked({ file: bigFile(), signal: controller.signal }),
    ).rejects.toThrow();
    expect(calls.some((c) => c.url.includes("/complete"))).toBe(false);
  });

  it("releases the server session when a cancelled upload is cleaned up", async () => {
    installFetch();
    window.localStorage.setItem(
      "damson.uploads.resumable",
      JSON.stringify({ "Big Pack.unitypackage:20:0": 7 }),
    );
    const file = bigFile();
    Object.defineProperty(file, "lastModified", { value: 0 });

    await cancelChunkedUpload(file);

    const del = calls.find((c) => c.method === "DELETE");
    expect(del?.url).toContain("/api/imports/uploads/7");
    expect(window.localStorage.getItem("damson.uploads.resumable")).toBe("{}");
  });

  it("puts the threshold above what a single request handles comfortably", () => {
    expect(CHUNKED_UPLOAD_THRESHOLD).toBeGreaterThanOrEqual(64 * 1024 * 1024);
  });
});
