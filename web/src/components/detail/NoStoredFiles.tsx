import { ExternalLink, FileX } from "lucide-react";

import { Button, EmptyState } from "@/design-system";
import type { AssetDetailView } from "@/hooks/useDataQueries";

import { sourceLabel } from "./packageSource";

/** Stands in for the file list of a reference asset, and says where its files are instead. */
export function NoStoredFiles({
  asset,
}: {
  asset: Pick<AssetDetailView, "location_path" | "source_url">;
}) {
  const path = asset.location_path?.trim();
  const link = asset.source_url.trim();
  return (
    <EmptyState
      className="min-h-full"
      icon={<FileX />}
      title="No files stored in Damson"
      description={
        path ? (
          <>
            This asset is only recorded by its location:
            <span className="mt-2 block break-all font-mono text-label text-foreground">
              {path}
            </span>
          </>
        ) : (
          "This asset is only recorded by its store link."
        )
      }
      action={
        link && (
          <Button asChild size="sm" variant="secondary" leadingIcon={<ExternalLink size={12} />}>
            <a href={link} target="_blank" rel="noreferrer noopener" title={link}>
              View on {sourceLabel(link)}
            </a>
          </Button>
        )
      }
    />
  );
}
