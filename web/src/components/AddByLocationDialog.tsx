import { useEffect, useRef, useState } from "react";
import { Plus, UploadCloud } from "lucide-react";

import { ApiError } from "@/api";
import { useLibraryUpload } from "@/components/DropZone";
import { ProxiedImage } from "@/components/detail/MetadataActions";
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  DropOverlay,
  FieldRow,
  Input,
  SegmentedControl,
} from "@/design-system";
import { useStoreLookupBatch } from "@/hooks/useDataQueries";
import { useFileDrop } from "@/hooks/useFileDrop";
import {
  usePreviewMetadata,
  useRecordReference,
  type ReferenceRecordResult,
} from "@/hooks/useMutations";

// How long the store link must sit still before it is looked up, so typing a
// URL doesn't fire a lookup per keystroke.
const LOOKUP_DELAY_MS = 500;

function isHttpURL(s: string): boolean {
  try {
    const u = new URL(s);
    return (u.protocol === "http:" || u.protocol === "https:") && u.host !== "";
  } catch {
    return false;
  }
}

const RESULT_TITLE: Record<ReferenceRecordResult["outcome"], string> = {
  created: "Added to your library",
  updated: "Updated — that path was already recorded",
  exists: "Already in your library",
};

export function AddAssetButton({ onOpenAsset }: { onOpenAsset: (id: number) => void }) {
  const [step, setStep] = useState<"upload" | "location" | null>(null);
  // Keep watching after the dialog closes so the library refreshes when the
  // latest queued store lookup finishes.
  const [lookupBatchId, setLookupBatchId] = useState<number | null>(null);
  useStoreLookupBatch(lookupBatchId);
  return (
    <Dialog open={step !== null} onOpenChange={(open) => setStep(open ? "upload" : null)}>
      <DialogTrigger asChild>
        <Button variant="primary" leadingIcon={<Plus size={12} />}>
          Add
        </Button>
      </DialogTrigger>
      <DialogContent className="h-84" closeClassName="top-5 right-5 h-7 w-7">
        <DialogHeader>
          <DialogTitle>Add assets</DialogTitle>
          <SegmentedControl
            aria-label="Add method"
            className="self-start"
            value={step ?? "upload"}
            onValueChange={setStep}
            options={[
              { value: "upload", label: "Upload" },
              { value: "location", label: "Add by location" },
            ]}
          />
        </DialogHeader>
        {step === "location" ? (
          <AddByLocationForm
            onOpenChange={() => setStep(null)}
            onLookupQueued={setLookupBatchId}
            onOpenAsset={(id) => {
              setStep(null);
              onOpenAsset(id);
            }}
          />
        ) : (
          <UploadPanel onFilesSelected={() => setStep(null)} />
        )}
      </DialogContent>
    </Dialog>
  );
}

function UploadPanel({ onFilesSelected }: { onFilesSelected: () => void }) {
  const upload = useLibraryUpload();
  const [readFailed, setReadFailed] = useState(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const { getRootProps, getInputProps, isDragActive, open, reading, dropProps } = useFileDrop({
    onFiles: (files) => {
      if (!mounted.current || !upload || files.length === 0) return;
      onFilesSelected();
      upload(files);
    },
    onReadError: () => setReadFailed(true),
    disabled: !upload,
    noDragEventsBubbling: true,
  });
  const covered = isDragActive || reading;

  return (
    <DialogBody className="flex flex-col">
      <div
        {...getRootProps({
          ...dropProps,
          role: "region",
          "aria-label": "Upload files",
          className:
            "relative flex flex-1 flex-col items-center justify-center rounded-md border border-dashed border-border px-4 py-6 text-center",
        })}
      >
        <input {...getInputProps()} />
        <div hidden={covered} className="flex flex-col items-center gap-3">
          <UploadCloud size={28} aria-hidden className="text-muted-foreground" />
          {readFailed && (
            <p role="alert" className="text-ui text-destructive">
              Couldn&apos;t read those files. Try dropping them again.
            </p>
          )}
          <DialogDescription>Drag and drop files here</DialogDescription>
          <Button variant="secondary" onClick={open} disabled={!upload}>
            Browse files
          </Button>
        </div>
        <DropOverlay active={covered} loading={reading} />
      </div>
    </DialogBody>
  );
}

interface AddByLocationProps {
  onOpenChange: (open: boolean) => void;
  onOpenAsset: (id: number) => void;
  onLookupQueued?: (batchId: number) => void;
}

export function AddByLocationDialog(props: AddByLocationProps) {
  return (
    <Dialog open onOpenChange={props.onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add by location</DialogTitle>
        </DialogHeader>
        <AddByLocationForm {...props} />
      </DialogContent>
    </Dialog>
  );
}

function AddByLocationForm({ onOpenChange, onOpenAsset, onLookupQueued }: AddByLocationProps) {
  const record = useRecordReference();
  const preview = usePreviewMetadata();
  const [path, setPath] = useState("");
  const [link, setLink] = useState("");
  const [name, setName] = useState("");
  const [needsName, setNeedsName] = useState(false);
  const [result, setResult] = useState<ReferenceRecordResult | null>(null);

  const trimmedLink = link.trim();
  const lookupURL = isHttpURL(trimmedLink) ? trimmedLink : "";
  const { mutate: lookup, reset: resetLookup } = preview;

  // The store match shows while the form is filled in: look the link up once
  // it settles. Adding never waits for it; the record queues its own lookup.
  useEffect(() => {
    resetLookup();
    if (!lookupURL) return;
    const t = setTimeout(() => lookup(lookupURL), LOOKUP_DELAY_MS);
    return () => clearTimeout(t);
  }, [lookupURL, lookup, resetLookup]);

  const canSubmit =
    (path.trim() !== "" || trimmedLink !== "") && (!needsName || name.trim() !== "");

  const submit = () => {
    if (!canSubmit) return;
    record.mutate(
      {
        location_path: path.trim() || undefined,
        source_url: trimmedLink || undefined,
        name: name.trim() || undefined,
        // The store lookup runs in the background, so adding doesn't wait on
        // the store; the details fill in when it lands.
        queue_lookup: trimmedLink ? true : undefined,
      },
      {
        onSuccess: (res) => {
          setResult(res);
          if (res.lookup_batch_id) onLookupQueued?.(res.lookup_batch_id);
        },
        onError: (err) => {
          if (err instanceof ApiError && err.status === 422) setNeedsName(true);
        },
      },
    );
  };

  const error = record.error;
  const showError = error && !(error instanceof ApiError && error.status === 422);

  return (
    <>
      <DialogBody className="flex flex-col gap-3">
        <DialogDescription>
          Record an asset using a file path, a store link, or both.
        </DialogDescription>
        {result ? (
          <div className="flex flex-col gap-1" role="status">
            <p className="text-ui font-medium text-foreground">{RESULT_TITLE[result.outcome]}</p>
            <p className="text-label text-muted-foreground">{result.name}</p>
            {result.lookup_batch_id ? (
              <p className="text-label text-subtle-foreground">
                The store details fill in once the store link has been looked up.
              </p>
            ) : null}
          </div>
        ) : (
          <form
            className="flex flex-col gap-2.5"
            onSubmit={(e) => {
              e.preventDefault();
              submit();
            }}
          >
            <FieldRow label="Path">
              <Input
                value={path}
                onChange={(e) => {
                  setPath(e.currentTarget.value);
                  // The server decides afresh whether a name is needed.
                  setNeedsName(false);
                }}
                placeholder="/mnt/assets/Publisher/Pack.unitypackage"
                aria-label="Path"
                className="h-9 w-full"
                autoFocus
              />
            </FieldRow>
            <FieldRow label="Store link">
              <Input
                value={link}
                onChange={(e) => {
                  setLink(e.currentTarget.value);
                  setNeedsName(false);
                }}
                placeholder="https://assetstore.unity.com/packages/…"
                aria-label="Store link"
                className="h-9 w-full"
              />
            </FieldRow>
            <StoreMatch
              pending={preview.isPending}
              failed={preview.isError}
              title={preview.data?.title}
              publisher={preview.data?.publisher}
              cover={preview.data?.cover_url}
            />
            {needsName && (
              <>
                <FieldRow label="Name">
                  <Input
                    value={name}
                    onChange={(e) => setName(e.currentTarget.value)}
                    aria-label="Name"
                    className="h-9 w-full"
                    autoFocus
                  />
                </FieldRow>
                <p className="text-label text-subtle-foreground">
                  Neither the path nor the store link gives a name, so name it here.
                </p>
              </>
            )}
            {showError && <p className="text-label text-destructive">{error.message}</p>}
            {/* Lets Enter submit from any field. */}
            <button type="submit" hidden />
          </form>
        )}
      </DialogBody>
      <DialogFooter>
        {result ? (
          <>
            <Button variant="ghost" onClick={() => onOpenChange(false)}>
              Done
            </Button>
            <Button variant="primary" onClick={() => onOpenAsset(result.asset_id)}>
              Open asset
            </Button>
          </>
        ) : (
          <>
            <Button variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button variant="primary" onClick={submit} disabled={!canSubmit || record.isPending}>
              {record.isPending ? "Adding…" : "Add"}
            </Button>
          </>
        )}
      </DialogFooter>
    </>
  );
}

function StoreMatch({
  pending,
  failed,
  title,
  publisher,
  cover,
}: {
  pending: boolean;
  failed: boolean;
  title?: string;
  publisher?: string;
  cover?: string;
}) {
  if (pending) {
    return (
      <p className="text-label text-subtle-foreground">
        Looking up the store link… You can add it now; the details fill in afterwards.
      </p>
    );
  }
  if (failed) {
    return (
      <p className="text-label text-subtle-foreground">
        Couldn&rsquo;t read that link. It will still be recorded.
      </p>
    );
  }
  if (!title && !cover) return null;
  return (
    <div
      className="flex items-center gap-2 rounded-md border border-border bg-muted p-2"
      aria-label="Store match"
    >
      {cover && <ProxiedImage src={cover} className="h-12 w-12 shrink-0 rounded object-cover" />}
      <div className="min-w-0">
        {title && <div className="truncate text-ui font-medium text-foreground">{title}</div>}
        {publisher && <div className="truncate text-label text-muted-foreground">{publisher}</div>}
      </div>
    </div>
  );
}
