import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQueryClient } from "@tanstack/react-query";

import { ApiError, isAuthRedirectError, isUploadAbortedError, uploadFile } from "@/api";
import { useDeleteAsset } from "@/hooks/useMutations";
import {
  CHUNKED_UPLOAD_THRESHOLD,
  cancelChunkedUpload,
  uploadFileChunked,
  type UploadPhase,
} from "@/lib/chunkedUpload";
import { createPackUpload, type PackResult, type PackUploadRequest } from "@/lib/packUpload";
import { setNotifier } from "@/lib/notificationBridge";
import { queryKeys } from "@/lib/queryKeys";

import { NotificationCentre } from "./NotificationCentre";
import { UploadsDialog } from "./UploadsDialog";

export type NotificationTone = "info" | "success" | "warn" | "error";

export interface AppNotification {
  id: string;
  tone: NotificationTone;
  title: string;
  message?: string;
  createdAt: number;
  read: boolean;
  readAt?: number;
  source: "upload" | "toast";
  action?: { label: string };
  href?: string;
}

export interface Upload {
  id: string;
  filename: string;
  size: number;
  progress: number;
  queued: boolean;
  phase?: UploadPhase;
  pack?: { completed: number; total: number; transferred: number };
  error?: string;
  retryable?: boolean;
}

/** An upload that ended while the uploads dialog was open. `error` is set when it failed. */
export interface FinishedUpload {
  id: string;
  filename: string;
  size: number;
  href?: string;
  error?: string;
}

export interface NotifyInput {
  tone: NotificationTone;
  title: string;
  message?: string;
}

interface NotificationContextValue {
  uploads: Upload[];
  finishedUploads: FinishedUpload[];
  uploadsOpen: boolean;
  setUploadsOpen: (open: boolean) => void;
  notifications: AppNotification[];
  open: boolean;
  unreadCount: number;
  inFlightCount: number;
  startUpload: (files: File[]) => void;
  startPackUpload: (request: PackUploadRequest) => string;
  retryUpload: (id: string) => void;
  cancelUpload: (id: string) => void;
  cancelAllUploads: () => void;
  notify: (input: NotifyInput) => void;
  runAction: (id: string) => void;
  markRead: (id: string) => void;
  dismiss: (id: string) => void;
  clearRead: () => void;
  clearUnread: () => void;
  toggleOpen: () => void;
  setOpen: (open: boolean) => void;
}

const NotificationContext = createContext<NotificationContextValue | null>(null);

const STORAGE_KEY = "damson.notifications";
const READ_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// Cap in-flight uploads so a large drop doesn't fire N requests at once and
// saturate the proxy into 502s; the rest queue.
const MAX_CONCURRENT_UPLOADS = 3;
const REFUSED_STATUSES = [400, 403, 409, 413];

function signInMessage(transient: boolean): string {
  return transient
    ? "Couldn't reach your sign-in provider to renew your sign-in. Try again in a moment."
    : "Your sign-in expired. Sign in from another tab, then retry. If you sign in here instead, add the file again to carry on from where it stopped.";
}

function newId(): string {
  try {
    // crypto.randomUUID throws outside secure contexts (e.g. plain-http LAN hosts).
    return crypto.randomUUID();
  } catch {
    return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }
}

function loadNotifications(): AppNotification[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as AppNotification[];
    if (!Array.isArray(parsed)) return [];
    const cutoff = Date.now() - READ_TTL_MS;
    // An action's handler is an in-memory closure that can't survive a reload,
    // so drop persisted action notifications rather than show a dead button.
    return parsed.filter((n) => !n.action && !(n.read && (n.readAt ?? 0) < cutoff));
  } catch {
    return [];
  }
}

export function NotificationProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const deleteAsset = useDeleteAsset();
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [notifications, setNotifications] = useState<AppNotification[]>(loadNotifications);
  const [open, setOpen] = useState(false);
  const [uploadsOpen, setUploadsOpenState] = useState(false);
  const [finishedUploads, setFinishedUploads] = useState<FinishedUpload[]>([]);
  const uploadsOpenRef = useRef(false);
  const controllers = useRef(new Map<string, AbortController>());
  const uploadQueue = useRef<Array<{ id: string; start: () => void }>>([]);
  const activeUploads = useRef(0);
  const uploadActions = useRef(new Map<string, { retry: () => void; cancel: () => void }>());
  const actionHandlers = useRef(new Map<string, () => void>());

  const pumpQueue = useCallback(() => {
    while (activeUploads.current < MAX_CONCURRENT_UPLOADS && uploadQueue.current.length > 0) {
      const next = uploadQueue.current.shift();
      if (!next) break;
      activeUploads.current += 1;
      next.start();
    }
  }, []);

  useEffect(() => {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(notifications));
    } catch {
      // storage unavailable (private mode, quota) — notifications stay in-memory
    }
  }, [notifications]);

  const pushNotification = useCallback(
    (n: Omit<AppNotification, "id" | "createdAt" | "read">, onAction?: () => void) => {
      const id = newId();
      if (onAction) actionHandlers.current.set(id, onAction);
      setNotifications((prev) => [{ id, createdAt: Date.now(), read: false, ...n }, ...prev]);
    },
    [],
  );

  const setUploadsOpen = useCallback((next: boolean) => {
    if (next && !uploadsOpenRef.current) setFinishedUploads([]);
    setUploadsOpenState(next);
  }, []);

  const finishUpload = useCallback((upload: FinishedUpload) => {
    setUploads((prev) => prev.filter((u) => u.id !== upload.id));
    if (uploadsOpenRef.current) setFinishedUploads((prev) => [upload, ...prev]);
  }, []);

  if (uploadsOpen && uploads.length === 0 && finishedUploads.length === 0) {
    setUploadsOpenState(false);
  }
  useEffect(() => {
    uploadsOpenRef.current = uploadsOpen;
  }, [uploadsOpen]);

  // The accept action re-invokes runUpload; routing through a ref keeps its
  // useCallback from having to depend on itself.
  const runUploadRef = useRef<(file: File, assetId?: number, onUploaded?: () => void) => void>(
    () => {},
  );
  const runUpload = useCallback(
    (file: File, assetId?: number, onUploaded?: () => void) => {
      const id = newId();
      setUploads((prev) => [
        ...prev,
        { id, filename: file.name, size: file.size, progress: 0, queued: true },
      ]);

      const update = (patch: Partial<Upload>) =>
        setUploads((prev) => prev.map((u) => (u.id === id ? { ...u, ...patch } : u)));
      const setProgress = (progress: number) => update({ progress });
      const chunked = file.size >= CHUNKED_UPLOAD_THRESHOLD;
      const knownSHA: { value?: string } = {};

      const start = (signal: AbortSignal) => {
        update({ queued: false, phase: chunked && !knownSHA.value ? "hashing" : "uploading" });
        const transfer = chunked
          ? uploadFileChunked({
              file,
              assetId,
              signal,
              onPhase: (phase) => update({ phase }),
              onProgress: setProgress,
              knownSHA,
            })
          : uploadFile("/api/imports", file, setProgress, signal, assetId);
        void transfer
          .then((resp) => {
            const uploadedTo = assetId ?? resp.asset_id;
            finishUpload({
              id,
              filename: file.name,
              size: file.size,
              href: uploadedTo ? `/library/${uploadedTo}/package` : undefined,
            });
            pushNotification({
              tone: "success",
              title: assetId ? `Added version from ${file.name}` : `Uploaded ${file.name}`,
              source: "upload",
            });
            if (!assetId && resp.suggested_match) {
              const match = resp.suggested_match;
              const created = resp.asset_id;
              pushNotification(
                {
                  tone: "info",
                  title: `Possible new version of ${match.name}`,
                  message: `Add ${file.name} as a version of ${match.name} instead of a separate asset?`,
                  source: "upload",
                  action: { label: "Add as version" },
                },
                () =>
                  runUploadRef.current(file, match.asset_id, () => {
                    // The plain upload already created a standalone asset; once the
                    // file is re-attached to the match, remove it. Runs only on
                    // success, so a duplicate-version 409 leaves it in place.
                    if (created) deleteAsset.mutate(created);
                  }),
              );
            }
            onUploaded?.();
            void queryClient.invalidateQueries({ queryKey: queryKeys.assets() });
            void queryClient.invalidateQueries({ queryKey: queryKeys.imports });
          })
          .catch((err: unknown) => {
            if (isUploadAbortedError(err)) {
              setUploads((prev) => prev.filter((u) => u.id !== id));
              if (chunked) void cancelChunkedUpload(file, assetId);
              return;
            }
            const duplicate = err instanceof ApiError && err.status === 409;
            const message = err instanceof Error ? err.message : "upload failed";
            const refused = err instanceof ApiError && REFUSED_STATUSES.includes(err.status);
            if (chunked && !refused) {
              uploadActions.current.set(id, { retry: enqueue, cancel: discard });
              update({
                error: isAuthRedirectError(err) ? signInMessage(err.transient) : message,
                retryable: true,
              });
              setUploadsOpen(true);
              return;
            }
            finishUpload({ id, filename: file.name, size: file.size, error: message });
            pushNotification({
              tone: duplicate ? "warn" : "error",
              title: duplicate
                ? `${file.name} already exists on that asset`
                : `Upload failed: ${file.name}`,
              message,
              source: "upload",
            });
          })
          .finally(() => {
            controllers.current.delete(id);
            activeUploads.current -= 1;
            pumpQueue();
          });
      };

      const discard = () => {
        uploadActions.current.delete(id);
        setUploads((prev) => prev.filter((u) => u.id !== id));
        void cancelChunkedUpload(file, assetId);
      };
      const enqueue = () => {
        uploadActions.current.delete(id);
        const controller = new AbortController();
        controllers.current.set(id, controller);
        update({ queued: true, error: undefined, retryable: false });
        uploadQueue.current.push({ id, start: () => start(controller.signal) });
        pumpQueue();
      };
      enqueue();
    },
    [deleteAsset, finishUpload, pushNotification, queryClient, pumpQueue, setUploadsOpen],
  );
  useEffect(() => {
    runUploadRef.current = runUpload;
  }, [runUpload]);

  const startUpload = useCallback(
    (files: File[]) => {
      if (files.length === 0) return;
      files.forEach((file) => runUpload(file));
      setUploadsOpen(true);
    },
    [runUpload, setUploadsOpen],
  );

  const startPackUpload = useCallback(
    (request: PackUploadRequest) => {
      const id = newId();
      const controller = new AbortController();
      const { signal } = controller;
      const onOpened = () => {
        request.onOpened?.();
        if (!request.edit) setUploadsOpen(true);
      };
      const pack = createPackUpload({ ...request, onOpened }, signal);
      let running = false;
      const update = (patch: Partial<Upload>) =>
        setUploads((prev) => prev.map((item) => (item.id === id ? { ...item, ...patch } : item)));
      const remove = () => {
        uploadActions.current.delete(id);
        setUploads((prev) => prev.filter((item) => item.id !== id));
      };
      const closeSession = () => {
        void pack.close().catch(() => {});
      };
      const announceSaved = (result: PackResult, message?: string) => {
        void queryClient.invalidateQueries({ queryKey: queryKeys.assets() });
        void queryClient.invalidateQueries({ queryKey: queryKeys.imports });
        void queryClient.invalidateQueries({ queryKey: queryKeys.asset(result.asset_id) });
        void queryClient.invalidateQueries({ queryKey: queryKeys.tags });
        pushNotification({
          tone: "success",
          title: request.edit
            ? `Saved a new version of ${request.name}`
            : `Uploaded ${request.name}`,
          message,
          source: "upload",
          href: `/library/${result.asset_id}/package`,
        });
      };
      const cancel = () => {
        controller.abort();
        uploadQueue.current = uploadQueue.current.filter((entry) => entry.id !== id);
        void pack
          .close()
          .then((saved) => {
            if (saved) announceSaved(saved, "It was saved before the cancel reached the server.");
          })
          .catch(() => {});
        remove();
        request.onClosed?.();
      };
      const schedule = (transfer: () => Promise<void>) =>
        new Promise<void>((resolve, reject) => {
          if (signal.aborted) {
            reject(signal.reason);
            return;
          }
          const onAbort = () => reject(signal.reason);
          signal.addEventListener("abort", onAbort, { once: true });
          uploadQueue.current.push({
            id,
            start: () => {
              signal.removeEventListener("abort", onAbort);
              update({ queued: false });
              void transfer()
                .finally(() => {
                  activeUploads.current -= 1;
                  pumpQueue();
                })
                .then(resolve, reject);
            },
          });
          pumpQueue();
        });
      const run = () => {
        if (running || signal.aborted) return;
        running = true;
        update({ error: undefined, retryable: false });
        void pack
          .run(schedule, ({ fraction, completed, transferred }) =>
            update({
              queued: false,
              progress: fraction,
              pack: { completed, transferred, total: request.files.length },
            }),
          )
          .then((result) => {
            if (signal.aborted) return;
            uploadActions.current.delete(id);
            finishUpload({
              id,
              filename: request.name,
              size: pack.size,
              href: `/library/${result.asset_id}/package`,
            });
            request.onSaved?.(result);
            announceSaved(result);
          })
          .catch((err: unknown) => {
            if (signal.aborted) return;
            const error = err instanceof Error ? err : new Error("Pack upload failed");
            const fatal =
              err instanceof ApiError && [400, 403, 404, 409, 410, 413].includes(err.status);
            if (request.onClosed && (!pack.opened || (fatal && request.edit))) {
              closeSession();
              remove();
              request.onClosed?.(error);
              if (request.edit)
                pushNotification({
                  tone: "error",
                  title: `Could not save ${request.name}`,
                  message: error.message,
                  source: "upload",
                });
            } else {
              update({ queued: false, error: error.message, retryable: !fatal });
              setUploadsOpen(true);
            }
          })
          .finally(() => {
            running = false;
          });
      };

      uploadActions.current.set(id, { retry: run, cancel });
      setUploads((prev) => [
        ...prev,
        {
          id,
          filename: request.name,
          size: pack.size,
          progress: 0,
          queued: true,
          pack: { completed: 0, transferred: 0, total: request.files.length },
        },
      ]);
      run();
      return id;
    },
    [finishUpload, pumpQueue, pushNotification, queryClient, setUploadsOpen],
  );

  const retryUpload = useCallback((id: string) => uploadActions.current.get(id)?.retry(), []);

  const runAction = useCallback((id: string) => {
    const handler = actionHandlers.current.get(id);
    actionHandlers.current.delete(id);
    setNotifications((prev) =>
      prev.map((n) =>
        n.id === id ? { ...n, read: true, readAt: Date.now(), action: undefined } : n,
      ),
    );
    handler?.();
  }, []);

  const cancelUpload = useCallback((id: string) => {
    const actions = uploadActions.current.get(id);
    if (actions) {
      actions.cancel();
      return;
    }
    controllers.current.get(id)?.abort();
    // A still-queued upload has no in-flight request to abort, so drop it from
    // the queue and the visible list directly.
    const queued = uploadQueue.current.some((q) => q.id === id);
    if (queued) {
      uploadQueue.current = uploadQueue.current.filter((q) => q.id !== id);
      controllers.current.delete(id);
      setUploads((prev) => prev.filter((u) => u.id !== id));
    }
  }, []);

  const cancelAllUploads = useCallback(() => {
    uploadQueue.current = [];
    uploadActions.current.forEach((actions) => actions.cancel());
    controllers.current.forEach((c) => c.abort());
    controllers.current.clear();
    setUploads([]);
  }, []);

  const notify = useCallback(
    (input: NotifyInput) => pushNotification({ ...input, source: "toast" }),
    [pushNotification],
  );

  useEffect(() => {
    setNotifier(notify);
    return () => setNotifier(null);
  }, [notify]);

  const markRead = useCallback((id: string) => {
    setNotifications((prev) =>
      prev.map((n) => (n.id === id ? { ...n, read: true, readAt: Date.now() } : n)),
    );
  }, []);

  const dismiss = useCallback((id: string) => {
    actionHandlers.current.delete(id);
    setNotifications((prev) => prev.filter((n) => n.id !== id));
  }, []);

  const clearRead = useCallback(() => {
    setNotifications((prev) => prev.filter((n) => !n.read));
  }, []);

  const clearUnread = useCallback(() => {
    setNotifications((prev) => {
      prev.forEach((n) => {
        if (!n.read) actionHandlers.current.delete(n.id);
      });
      return prev.filter((n) => n.read);
    });
  }, []);

  const toggleOpen = useCallback(() => setOpen((o) => !o), []);

  const value = useMemo<NotificationContextValue>(() => {
    const unreadCount = notifications.reduce((n, item) => (item.read ? n : n + 1), 0);
    return {
      uploads,
      finishedUploads,
      uploadsOpen,
      setUploadsOpen,
      notifications,
      open,
      unreadCount,
      inFlightCount: uploads.length,
      startUpload,
      startPackUpload,
      retryUpload,
      cancelUpload,
      cancelAllUploads,
      notify,
      runAction,
      markRead,
      dismiss,
      clearRead,
      clearUnread,
      toggleOpen,
      setOpen,
    };
  }, [
    uploads,
    finishedUploads,
    uploadsOpen,
    setUploadsOpen,
    notifications,
    open,
    startUpload,
    startPackUpload,
    retryUpload,
    cancelUpload,
    cancelAllUploads,
    notify,
    runAction,
    markRead,
    dismiss,
    clearRead,
    clearUnread,
    toggleOpen,
  ]);

  return (
    <NotificationContext.Provider value={value}>
      {children}
      <NotificationCentre />
      <UploadsDialog />
    </NotificationContext.Provider>
  );
}

export function useNotifications(): NotificationContextValue {
  const ctx = useContext(NotificationContext);
  if (!ctx) throw new Error("useNotifications must be used within a NotificationProvider");
  return ctx;
}
