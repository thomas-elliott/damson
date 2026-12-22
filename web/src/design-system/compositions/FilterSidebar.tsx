import { type HTMLAttributes, type ReactNode } from "react";

import { cn } from "@/design-system/utils";
import { ScrollArea } from "@/design-system/primitives/ScrollArea";

export interface FilterSidebarProps extends HTMLAttributes<HTMLElement> {
  /** Stuck to the top — typically SearchInput or similar. */
  header?: ReactNode;
  /**
   * Stuck to the bottom, such as a Section that must stay in reach. It brings its
   * own padding, and scrolls by itself past half the sidebar's height.
   */
  footer?: ReactNode;
  children: ReactNode;
}

/**
 * Frame for a scrollable filter/nav sidebar: sticky header on top (search
 * box, library switcher), scrollable body of Sections, optional footer. The body
 * scrolls only vertically, so long labels have to truncate or wrap.
 */
export function FilterSidebar({
  className,
  header,
  footer,
  children,
  ...props
}: FilterSidebarProps) {
  return (
    <aside className={cn("flex h-full flex-col", className)} aria-label="Filters" {...props}>
      {header && <div className="shrink-0 border-b border-border px-3 py-2">{header}</div>}
      <ScrollArea className="min-h-0 flex-1 [&_[data-radix-scroll-area-viewport]>div]:block!">
        <div className="py-1">{children}</div>
      </ScrollArea>
      {footer && (
        <div className="max-h-1/2 shrink-0 overflow-y-auto border-t border-border">{footer}</div>
      )}
    </aside>
  );
}

export interface FilterRowProps extends HTMLAttributes<HTMLButtonElement> {
  icon?: ReactNode;
  label: ReactNode;
  count?: number | string;
  active?: boolean;
  /** Show a leading colored status dot. */
  dot?: ReactNode;
  disabled?: boolean;
}

/**
 * Single filter row — icon/dot + label + count. Active state matches the
 * mockup's accent-tint highlight.
 */
export function FilterRow({
  className,
  icon,
  label,
  count,
  active,
  dot,
  disabled,
  ...props
}: FilterRowProps) {
  return (
    <button
      type="button"
      disabled={disabled}
      aria-pressed={active}
      className={cn(
        "flex w-full items-center gap-2 rounded-sm px-2 py-1 text-ui text-muted-foreground transition-colors duration-fast ease-standard",
        "hover:bg-muted hover:text-foreground",
        "focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring",
        "aria-[pressed=true]:bg-primary-soft aria-[pressed=true]:text-foreground",
        "disabled:cursor-not-allowed disabled:opacity-50",
        className,
      )}
      {...props}
    >
      {dot}
      {icon && <span className="grid place-items-center text-subtle-foreground">{icon}</span>}
      <span className="flex-1 text-left">{label}</span>
      {count !== undefined && (
        <span className="text-mono tabular-nums text-subtle-foreground">{count}</span>
      )}
    </button>
  );
}
