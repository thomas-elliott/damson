import { AlertCircle, CheckCircle2, UploadCloud } from "lucide-react";
import { Link } from "react-router";

import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  QueueItem,
  formatBytes,
} from "@/design-system";

import { useNotifications, type FinishedUpload, type Upload } from "./NotificationProvider";

const MAX_ROWS = 50;

function uploadStatusLine(u: Upload): string {
  if (!u.error && !u.queued && u.progress >= 1) return "Finishing…";
  if (u.pack)
    return `${u.pack.completed} of ${u.pack.total} files · ${formatBytes(u.pack.transferred)} / ${formatBytes(u.size)}`;
  if (u.queued) return `Queued · ${formatBytes(u.size)}`;
  if (u.phase === "hashing") return `Hashing · ${formatBytes(u.size)}`;
  return `${Math.round(u.progress * 100)}% of ${formatBytes(u.size)}`;
}

function summary(active: Upload[], finished: FinishedUpload[]): string {
  const stopped = active.filter((u) => u.error).length;
  const running = active.length - stopped;
  if (running > 0) {
    return `${running} uploading or queued. You can close this and keep working.`;
  }
  if (stopped > 0) return `${stopped} stopped before finishing.`;
  const failed = finished.filter((u) => u.error).length;
  if (failed > 0) return `${failed} of ${finished.length} failed.`;
  return "Everything has uploaded.";
}

/**
 * The uploads in progress and those that finished while it was open. Closing it leaves them
 * running; the rail's Uploads item opens it again.
 */
export function UploadsDialog() {
  const {
    uploads,
    finishedUploads,
    uploadsOpen,
    setUploadsOpen,
    cancelUpload,
    retryUpload,
    cancelAllUploads,
  } = useNotifications();
  const shown = uploads.slice(0, MAX_ROWS);
  const shownFinished = finishedUploads.slice(0, MAX_ROWS);
  const hidden = uploads.length + finishedUploads.length - shown.length - shownFinished.length;

  return (
    <Dialog open={uploadsOpen} onOpenChange={setUploadsOpen}>
      <DialogContent
        className="outline-hidden sm:w-2xl"
        tabIndex={-1}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          (event.currentTarget as HTMLElement).focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>Uploads</DialogTitle>
          <DialogDescription role="status">{summary(uploads, finishedUploads)}</DialogDescription>
        </DialogHeader>
        <DialogBody>
          <ul className="flex flex-col gap-2">
            {shown.map((u) => (
              <li key={u.id}>
                <ActiveUpload upload={u} onRetry={retryUpload} onCancel={cancelUpload} />
              </li>
            ))}
            {shownFinished.map((u) => (
              <li key={u.id}>
                <FinishedRow upload={u} onOpen={() => setUploadsOpen(false)} />
              </li>
            ))}
          </ul>
          {hidden > 0 && (
            <p className="pt-2 text-label text-subtle-foreground">
              And {hidden.toLocaleString()} more.
            </p>
          )}
        </DialogBody>
        <DialogFooter>
          {uploads.length > 1 && (
            <Button variant="ghost" onClick={cancelAllUploads}>
              Cancel all
            </Button>
          )}
          <Button variant="primary" onClick={() => setUploadsOpen(false)}>
            {uploads.length > 0 ? "Continue in background" : "Done"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function ActiveUpload({
  upload: u,
  onRetry,
  onCancel,
}: {
  upload: Upload;
  onRetry: (id: string) => void;
  onCancel: (id: string) => void;
}) {
  return (
    <QueueItem
      name={u.filename}
      thumbSize={40}
      thumb={<UploadCloud size={20} className="text-subtle-foreground" />}
      sub={
        <span className="text-mono text-subtle-foreground">
          {uploadStatusLine(u)}
          {u.error && (
            <span className="mt-1 block break-words text-destructive" role="alert">
              {u.error}
            </span>
          )}
        </span>
      }
      progress={u.progress * 100}
      actions={
        <>
          {u.retryable && (
            <Button size="sm" variant="secondary" onClick={() => onRetry(u.id)}>
              Retry
            </Button>
          )}
          <Button
            size="sm"
            variant="ghost"
            aria-label={`Cancel ${u.filename}`}
            onClick={() => onCancel(u.id)}
          >
            Cancel
          </Button>
        </>
      }
    />
  );
}

function FinishedRow({ upload: u, onOpen }: { upload: FinishedUpload; onOpen: () => void }) {
  return (
    <QueueItem
      name={u.filename}
      thumbSize={40}
      thumb={
        u.error ? (
          <AlertCircle size={20} className="text-destructive" />
        ) : (
          <CheckCircle2 size={20} className="text-success" />
        )
      }
      sub={
        u.error ? (
          <span className="break-words text-destructive">{u.error}</span>
        ) : (
          `Uploaded · ${formatBytes(u.size)}`
        )
      }
      actions={
        u.href && (
          <Button asChild size="sm" variant="secondary">
            <Link to={u.href} onClick={onOpen}>
              Open pack
            </Link>
          </Button>
        )
      }
    />
  );
}
