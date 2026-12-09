import { type HTMLAttributes, type ReactNode } from "react";

import { cn } from "@/design-system/utils";

export interface SelectionBarProps extends HTMLAttributes<HTMLDivElement> {
  /** Number of selected items. */
  count: number;
  /** Right-side actions. */
  actions?: ReactNode;
}

/**
 * Floating pill that appears over the main content when the user has
 * multiple items selected. Absolute-positioned so it sits over a grid/list
 * without shifting layout. Auto-hides when count is 0.
 */
export function SelectionBar({ className, count, actions, children, ...props }: SelectionBarProps) {
  if (count <= 0) return null;
  return (
    <div
      role="status"
      aria-live="polite"
      className={cn(
        "absolute bottom-4 left-1/2 z-selbar flex max-w-[calc(100%-2rem)] -translate-x-1/2 items-center gap-2.5 rounded-full border border-border-strong bg-popover p-1.5 text-ui text-foreground shadow-lg",
        "animate-pop-up",
        className,
      )}
      {...props}
    >
      <span
        aria-hidden="true"
        className="grid size-8 shrink-0 place-items-center rounded-full bg-primary text-label font-medium tabular-nums text-primary-foreground"
      >
        {count}
      </span>
      <span className="sr-only">{count} selected</span>
      {children}
      {actions && (
        <div className="flex min-w-0 items-center gap-1 overflow-x-auto whitespace-nowrap px-1">
          {actions}
        </div>
      )}
    </div>
  );
}
