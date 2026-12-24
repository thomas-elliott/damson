import { forwardRef, type HTMLAttributes } from "react";
import { Check, Folder, Info } from "lucide-react";

import { IconButton } from "@/design-system/primitives/IconButton";
import { cn } from "@/design-system/utils";
import { formatBytes } from "@/design-system/utils/format";

import { FileThumb, type FileThumbProps } from "./FileThumb";
import type { FileNode } from "./fileTree";
import { PlaybackIcon, playbackLabel, type FilePlayback } from "./PlaybackIcon";

export interface FolderCardProps extends Omit<HTMLAttributes<HTMLButtonElement>, "onOpen"> {
  name: string;
  /** Number of items the folder contains (recursive). */
  count: number;
  onOpen?: () => void;
}

/** Grid tile for a folder — opens into the folder on click. */
export const FolderCard = forwardRef<HTMLButtonElement, FolderCardProps>(function FolderCard(
  { className, name, count, onOpen, onClick, ...props },
  ref,
) {
  return (
    <button
      ref={ref}
      type="button"
      onClick={(e) => {
        onOpen?.();
        onClick?.(e);
      }}
      className={cn(
        "flex flex-col gap-2 rounded-md text-left",
        "focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring",
        className,
      )}
      {...props}
    >
      <div className="grid aspect-square place-items-center rounded-md border border-border bg-card text-subtle-foreground transition-colors duration-fast ease-standard hover:border-border-strong hover:text-muted-foreground">
        <Folder size={34} strokeWidth={1.25} />
      </div>
      <div className="px-0.5">
        <div className="truncate text-ui font-medium text-foreground">{name}</div>
        <div className="mt-0.5 text-caption">
          {count} {count === 1 ? "item" : "items"}
        </div>
      </div>
    </button>
  );
});

export interface FileCardProps extends Omit<HTMLAttributes<HTMLButtonElement>, "onSelect"> {
  node: FileNode;
  selected?: boolean;
  /** Highlighted as the currently open file in the detail panel. */
  open?: boolean;
  /** Shown under the name in flat results mode instead of the size. */
  pathLabel?: string;
  /** Resolved thumbnail image URL (object URL) — see FileThumb.imageUrl. */
  imageUrl?: string;
  imageSrc?: FileThumbProps["imageSrc"];
  /**
   * Set on a sound that can be played in place. A click then calls `onPlay`,
   * and a separate details button calls `onOpen`.
   */
  playback?: FilePlayback;
  onPlay?: () => void;
  onOpen?: () => void;
  onSelect?: () => void;
}

/**
 * Grid tile for a file — thumbnail with a mono type badge and a selection
 * check, name + size/path beneath. Selection state mirrors AssetCard.
 */
export const FileCard = forwardRef<HTMLButtonElement, FileCardProps>(function FileCard(
  {
    className,
    node,
    selected,
    open,
    pathLabel,
    imageUrl,
    imageSrc,
    playback,
    onPlay,
    onOpen,
    onSelect,
    onClick,
    ...props
  },
  ref,
) {
  const card = (
    <button
      ref={ref}
      type="button"
      aria-label={playback && playbackLabel(playback, node.name)}
      aria-pressed={selected}
      onClick={(e) => {
        if (e.shiftKey || e.metaKey || e.ctrlKey) onSelect?.();
        else if (playback) onPlay?.();
        else onOpen?.();
        onClick?.(e);
      }}
      className={cn(
        "group/file flex w-full flex-col gap-2 rounded-md text-left",
        "focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring",
        className,
      )}
      {...props}
    >
      <div
        className={cn(
          "relative aspect-square overflow-hidden rounded-md border border-border bg-card transition-colors duration-fast ease-standard",
          "group-hover/file:border-border-strong",
          open && "border-border-strong",
          selected &&
            "border-transparent ring-2 ring-primary ring-offset-[3px] ring-offset-background",
        )}
      >
        {playback ? (
          <div className="grid h-full w-full place-items-center bg-muted">
            <span
              className={cn(
                "grid size-11 place-items-center rounded-full transition-colors duration-fast ease-standard",
                playback === "idle"
                  ? "bg-control text-foreground group-hover/file:bg-control-hover"
                  : "bg-primary text-primary-foreground",
              )}
            >
              <PlaybackIcon playback={playback} className="size-4.5" />
            </span>
          </div>
        ) : (
          <FileThumb node={node} imageUrl={imageUrl} imageSrc={imageSrc} />
        )}
        {node.ext && (
          <span className="absolute left-1.5 top-1.5 inline-flex items-center rounded-xs bg-black/55 px-1.5 py-0.5 font-mono text-label uppercase tracking-wide text-white">
            {node.ext.replace(".", "")}
          </span>
        )}
        <span
          className={cn(
            "absolute right-1.5 top-1.5 grid h-4 w-4 place-items-center rounded-full text-primary-foreground transition-opacity duration-fast ease-standard",
            selected ? "bg-primary opacity-100" : "opacity-0",
          )}
        >
          <Check size={11} strokeWidth={3} />
        </span>
      </div>
      <div className={cn("px-0.5", playback && "pr-8")}>
        <div className="truncate text-ui font-medium text-foreground">{node.name}</div>
        <div className="mt-0.5 truncate text-caption">
          {pathLabel ? (
            <span className="font-mono text-faint-foreground">{pathLabel}</span>
          ) : (
            formatBytes(node.size)
          )}
        </div>
      </div>
    </button>
  );
  if (!playback) return card;
  return (
    <div className="relative">
      {card}
      <IconButton
        size="sm"
        aria-label={`Details for ${node.name}`}
        onClick={onOpen}
        className="absolute bottom-0 right-0"
      >
        <Info />
      </IconButton>
    </div>
  );
});
