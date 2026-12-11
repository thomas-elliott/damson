import { Check, Folder, Plus } from "lucide-react";

import { Button, cn, formatBytes, type FlatFile, type FolderNode } from "@/design-system";

interface PackEditListProps {
  folders: FolderNode[];
  files: FlatFile[];
  selected: Set<string>;
  removals: Set<number>;
  onOpenFolder: (name: string) => void;
  onSelect: (file: FlatFile) => void;
  onUndo: (id: number) => void;
  onDiscard: (id: number) => void;
  disabled: boolean;
}

/** Shows saved files and pending changes within the current folder or search. */
export function PackEditList({
  folders,
  files,
  selected,
  removals,
  onOpenFolder,
  onSelect,
  onUndo,
  onDiscard,
  disabled,
}: PackEditListProps) {
  return (
    <ul className="divide-y divide-border">
      {folders.map((folder) => (
        <li key={folder.name}>
          <Button
            variant="ghost"
            size="sm"
            leadingIcon={<Folder size={14} />}
            onClick={() => onOpenFolder(folder.name)}
          >
            {folder.name}
          </Button>
        </li>
      ))}
      {files.map((file) => {
        const key = [...file.dir, file.name].join("/");
        const added = (file.id ?? 0) < 0;
        const removed = file.id != null && removals.has(file.id);
        return (
          <li key={file.id ?? key} className="flex min-w-0 items-center gap-2 py-1.5">
            {added ? (
              <Plus size={16} className="shrink-0 text-success" aria-label="New file" />
            ) : (
              !removed && (
                <input
                  type="checkbox"
                  className="size-4 shrink-0 accent-primary"
                  aria-label={`Select ${key}`}
                  disabled={disabled}
                  checked={selected.has(key)}
                  onChange={() => onSelect(file)}
                />
              )
            )}
            <span
              className={cn(
                "min-w-0 flex-1 truncate text-ui",
                removed && "text-muted-foreground line-through",
              )}
              title={key}
            >
              {file.name}
            </span>
            <span className="shrink-0 text-num text-muted-foreground">
              {formatBytes(file.size)}
            </span>
            {added && (
              <Button
                variant="ghost"
                size="sm"
                disabled={disabled}
                aria-label={`Discard ${key}`}
                onClick={() => onDiscard(file.id!)}
              >
                Discard
              </Button>
            )}
            {removed && (
              <Button
                variant="ghost"
                size="sm"
                disabled={disabled}
                aria-label={`Undo removal of ${key}`}
                leadingIcon={<Check size={12} />}
                onClick={() => onUndo(file.id!)}
              >
                Undo
              </Button>
            )}
          </li>
        );
      })}
    </ul>
  );
}
