import { useId, useState, type FormEvent } from "react";

import { Button, Chip, Input, formatBytes } from "@/design-system";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/design-system/primitives";

interface CreatePackDialogProps {
  fileCount: number;
  totalBytes: number;
  archiveCount: number;
  folderName?: string;
  tagPaths: string[];
  busy?: boolean;
  error?: string;
  onCancel: () => void;
  onSeparate: () => void;
  onUpload: (name: string, tags: string[]) => void;
}

/** Collects the name and tags before a pack enters the upload queue. */
export function CreatePackDialog({
  fileCount,
  totalBytes,
  archiveCount,
  folderName,
  tagPaths,
  busy,
  error,
  onCancel,
  onSeparate,
  onUpload,
}: CreatePackDialogProps) {
  const [name, setName] = useState(folderName ?? "");
  const [tag, setTag] = useState("");
  const [tags, setTags] = useState<string[]>([]);
  const nameId = useId();
  const tagId = useId();
  const choicesId = useId();
  const nextTag = tag
    .trim()
    .toLowerCase()
    .split("/")
    .map((part) => part.trim())
    .filter(Boolean)
    .join("/");
  const tagsOnSubmit = nextTag && !tags.includes(nextTag) ? [...tags, nextTag] : tags;
  const addTag = () => {
    setTags(tagsOnSubmit);
    setTag("");
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!busy && name.trim()) onUpload(name.trim(), tagsOnSubmit);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Create custom pack</DialogTitle>
        </DialogHeader>
        <form className="flex min-h-0 flex-col" onSubmit={submit}>
          <DialogBody className="space-y-4">
            <div className="text-ui text-muted-foreground">
              <DialogDescription>
                {fileCount.toLocaleString()} files · {formatBytes(totalBytes)}
              </DialogDescription>
              {archiveCount > 0 && (
                <p>
                  {archiveCount === 1
                    ? "1 archive will upload separately."
                    : `${archiveCount} archives will upload separately.`}
                </p>
              )}
            </div>
            {error && (
              <p role="alert" className="break-words text-ui text-destructive">
                {error}
              </p>
            )}
            <div className="space-y-1">
              <label className="text-ui font-medium" htmlFor={nameId}>
                Pack name
              </label>
              <Input
                id={nameId}
                disabled={busy}
                value={name}
                required
                maxLength={256}
                onChange={(event) => setName(event.target.value)}
              />
            </div>
            <div className="space-y-2">
              <label className="text-ui font-medium" htmlFor={tagId}>
                Tags (optional)
              </label>
              {tags.length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {tags.map((path) => (
                    <Chip
                      key={path}
                      removeLabel={`Remove tag ${path}`}
                      onRemove={() => setTags(tags.filter((item) => item !== path))}
                    >
                      {path}
                    </Chip>
                  ))}
                </div>
              )}
              <div className="flex gap-2">
                <Input
                  className="min-w-0 flex-1"
                  id={tagId}
                  disabled={busy}
                  list={choicesId}
                  value={tag}
                  onChange={(event) => setTag(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && tag.trim()) {
                      event.preventDefault();
                      addTag();
                    }
                  }}
                />
                <datalist id={choicesId}>
                  {tagPaths
                    .filter((path) => !tags.includes(path))
                    .map((path) => (
                      <option key={path} value={path} />
                    ))}
                </datalist>
                <Button
                  type="button"
                  variant="secondary"
                  disabled={busy || !nextTag}
                  onClick={addTag}
                >
                  Add tag
                </Button>
              </div>
            </div>
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={onCancel}>
              Cancel
            </Button>
            <Button type="button" variant="ghost" disabled={busy} onClick={onSeparate}>
              Upload separately
            </Button>
            <Button type="submit" variant="primary" disabled={busy || !name.trim()}>
              {busy ? "Checking files…" : "Upload pack"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
