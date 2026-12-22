import { ExternalLink } from "lucide-react";
import { Link } from "react-router";

import { useBlobUrl } from "@/components/filebrowser/useFileObjectUrl";
import { AssetCard, Button, Checkbox, cn, formatBytes, tidyAssetName } from "@/design-system";
import type { AssetRow } from "@/hooks/useDataQueries";

/**
 * One asset in a grid, with its thumbnail. Hover or focus shows the bulk-select checkbox at the
 * top left and the link to its package page at the top right.
 */
export function AssetTile({
  asset: a,
  selected,
  onOpen,
  packageHref,
  selectionActive,
  checked,
  onToggleSelect,
}: {
  asset: AssetRow;
  selected?: boolean;
  onOpen?: (id: number) => void;
  packageHref?: string;
  selectionActive?: boolean;
  checked?: boolean;
  onToggleSelect?: (id: number) => void;
}) {
  const name = tidyAssetName(a.name);
  const imageUrl = useBlobUrl(
    a.thumbnail_object_key ? `/api/thumbs/${a.thumbnail_object_key}` : undefined,
  );
  return (
    <div className="group relative">
      {onToggleSelect && (
        <div
          className={cn(
            "absolute left-2 top-2 z-10 transition-opacity",
            checked || selectionActive
              ? "opacity-100"
              : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100",
          )}
        >
          <Checkbox
            size="lg"
            checked={checked}
            onCheckedChange={() => onToggleSelect(a.id)}
            aria-label={`Select ${name}`}
          />
        </div>
      )}
      {packageHref && (
        <Button
          asChild
          variant="secondary"
          size="sm"
          className="absolute right-2 top-2 z-10 size-7 px-0 opacity-0 transition-opacity focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100"
        >
          <Link to={packageHref} aria-label={`Open ${name} package page`} title="Open package page">
            <ExternalLink />
          </Link>
        </Button>
      )}
      <AssetCard
        name={name}
        publisher={a.publisher}
        data-asset-id={a.id}
        imageUrl={imageUrl}
        selected={selected}
        onSelect={() => onOpen?.(a.id)}
        sub={
          a.is_reference ? undefined : (
            <>
              <span className="font-mono">{formatBytes(a.size_bytes)}</span>
              {a.file_count > 1 && (
                <>
                  <span className="opacity-60">·</span>
                  <span className="font-mono">{a.file_count} files</span>
                </>
              )}
            </>
          )
        }
        needsReview={a.needs_review}
        updateAvailable={a.update_available}
      />
    </div>
  );
}
