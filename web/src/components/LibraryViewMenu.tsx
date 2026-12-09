import { LayoutGrid } from "lucide-react";

import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/design-system";
import type { AssetSort } from "@/hooks/useDataQueries";

const SORTS: { value: AssetSort; label: string }[] = [
  { value: "created_desc", label: "Newest imported" },
  { value: "created_asc", label: "Oldest imported" },
  { value: "released_desc", label: "Newest released" },
  { value: "released_asc", label: "Oldest released" },
  { value: "name_asc", label: "Name" },
];

export const DEFAULT_ASSET_SORT: AssetSort = "created_desc";

export function LibraryViewMenu({
  browsing,
  onViewChange,
  sort,
  onSortChange,
}: {
  browsing: boolean;
  onViewChange: (view: "browse" | "everything") => void;
  sort?: AssetSort;
  onSortChange: (sort: AssetSort) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="secondary" className="size-8 p-0" aria-label="View" title="View">
          <LayoutGrid size={14} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        <DropdownMenuLabel>View</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={browsing ? "browse" : "everything"}>
          <DropdownMenuRadioItem value="browse" onSelect={() => onViewChange("browse")}>
            Browse
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="everything" onSelect={() => onViewChange("everything")}>
            Everything
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>Sort by</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={sort ?? DEFAULT_ASSET_SORT}>
          {SORTS.map(({ value, label }) => (
            <DropdownMenuRadioItem key={value} value={value} onSelect={() => onSortChange(value)}>
              {label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
