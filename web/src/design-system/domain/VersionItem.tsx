import { type HTMLAttributes, type ReactNode } from "react";

import { cn } from "@/design-system/utils";

export interface VersionItemProps extends HTMLAttributes<HTMLDivElement> {
  /** Internal sequence label (e.g. "v3"). */
  version: string;
  /** Store-facing version (e.g. "1.1"), shown alongside the internal label. */
  storeVersion?: string;
  date: ReactNode;
  /** File count or other metadata, beside the date. */
  meta?: ReactNode;
  notes?: ReactNode;
  /** Highlights as the currently-pinned version. */
  current?: boolean;
  /** Right-aligned slot in the header row, for icon buttons. */
  action?: ReactNode;
  /** Full-width slot under the header row (e.g. an edit form). */
  children?: ReactNode;
  onSelect?: () => void;
}

const baseClasses =
  "flex w-full flex-col items-start gap-1 rounded-sm border-l-2 border-transparent px-2 py-2 text-left text-label transition-colors duration-fast ease-standard";
const currentClasses = "border-primary bg-primary-soft";

/**
 * Timeline entry in an asset's version history. Current version gets an
 * accent left bar and tint background. Renders as a button when `onSelect`
 * is set, a div otherwise.
 */
export function VersionItem({
  className,
  version,
  storeVersion,
  date,
  meta,
  notes,
  current,
  action,
  children,
  onSelect,
  ...props
}: VersionItemProps) {
  const body = (
    <>
      <div className="flex w-full min-w-0 items-center gap-2">
        <span className="min-w-0 truncate font-mono text-list-row font-medium text-foreground">
          {storeVersion || version}
        </span>
        {storeVersion && storeVersion !== version && (
          <span className="min-w-0 truncate text-overline text-subtle-foreground">{version}</span>
        )}
        {current && <span className="shrink-0 text-overline text-primary-text">Current</span>}
        {action && <span className="ml-auto shrink-0">{action}</span>}
      </div>
      {children}
      <div className="flex w-full flex-wrap gap-x-3 text-mono tabular-nums text-subtle-foreground">
        <span>{date}</span>
        {meta && <span>{meta}</span>}
      </div>
      {notes && <div className="text-muted-foreground">{notes}</div>}
    </>
  );

  if (onSelect) {
    return (
      <button
        type="button"
        onClick={onSelect}
        className={cn(
          baseClasses,
          "cursor-pointer hover:bg-muted focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring",
          current && currentClasses,
          className,
        )}
      >
        {body}
      </button>
    );
  }

  return (
    <div className={cn(baseClasses, current && currentClasses, className)} {...props}>
      {body}
    </div>
  );
}
