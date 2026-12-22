import { useCallback, useMemo, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router";
import { ChevronLeft, ChevronRight } from "lucide-react";

import { isNotFound } from "@/api";
import { FileBrowser } from "@/components/filebrowser/FileBrowser";
import { NoStoredFiles } from "@/components/detail/NoStoredFiles";
import { PackageSummary } from "@/components/detail/PackageSummary";
import { Shell } from "@/components/Shell";
import {
  Button,
  EmptyState,
  ErrorState,
  IconButton,
  LoadingState,
  SegmentedControl,
  Toolbar,
  cn,
} from "@/design-system";
import { useAssetDetail, useAssets, useMe } from "@/hooks/useDataQueries";
import { useKeyboardShortcuts } from "@/hooks/useKeyboardShortcuts";
import { parseAssetFilters, parsePaging, withPage } from "@/lib/libraryFilters";
import { edges, packageNav, type Neighbour, type PackageNav } from "@/lib/packageNav";

/**
 * The full page for one asset: its files on the left, everything else about it on
 * the right. An open file covers the details. A narrow screen shows one at a time, Files first. A reference
 * asset has no files, so it says where they are instead and a narrow screen
 * starts on Details. The URL query is the library's, so next and
 * previous walk the results the asset was opened from and Back returns to them.
 */
export function PackagePage() {
  const params = useParams();
  const assetId = Number(params.assetId);
  const [search] = useSearchParams();
  const navigate = useNavigate();
  const { data: me } = useMe();
  const { data: asset, loading, error, failed, reload } = useAssetDetail(assetId);
  const nav = usePackageNav(assetId, search, !!me?.current_library);

  const version = Number(search.get("version"));
  const initialVersionId = Number.isSafeInteger(version) && version > 0 ? version : undefined;
  const librarySearch = new URLSearchParams(search);
  librarySearch.delete("version");
  const query = librarySearch.toString();
  const toLibrary = useCallback(
    () => navigate(`/library/${assetId}${query ? `?${query}` : ""}`),
    [navigate, assetId, query],
  );
  const toNeighbour = useCallback(
    (n: Neighbour | null) => {
      if (!n) return;
      const destination = withPage(search, n.page);
      destination.delete("version");
      const q = destination.toString();
      navigate(`/library/${n.id}/package${q ? `?${q}` : ""}`);
    },
    [navigate, search],
  );
  const step = useCallback(
    (delta: -1 | 1) => toNeighbour(delta < 0 ? nav.prev : nav.next),
    [toNeighbour, nav.prev, nav.next],
  );

  // The file browser handles the keys itself, so a reference asset's page,
  // which has none, binds them here.
  const isReference = !!asset?.is_reference;
  const [pane, setPane] = useState<"files" | "details">();
  const [previewOpen, setPreviewOpen] = useState(false);
  const shownPane = pane ?? (isReference ? "details" : "files");
  useKeyboardShortcuts(
    useMemo(
      () =>
        isReference
          ? [
              { key: "ArrowLeft", handler: () => step(-1) },
              { key: "ArrowRight", handler: () => step(1) },
              { key: "Escape", handler: toLibrary },
            ]
          : [],
      [isReference, step, toLibrary],
    ),
  );

  if (!me) return null;

  return (
    <Shell
      main={
        <div className="flex h-full min-h-0 flex-col">
          <PackageHeader
            name={asset?.name ?? (loading ? "Loading…" : "Asset")}
            nav={nav}
            onBack={toLibrary}
            onStep={step}
          />
          {asset ? (
            <>
              <div className="border-b border-border px-3 py-2 lg:hidden">
                <SegmentedControl
                  aria-label="Show"
                  value={shownPane}
                  onValueChange={setPane}
                  options={[
                    { value: "files", label: "Files" },
                    { value: "details", label: "Details" },
                  ]}
                />
              </div>
              <div className="relative flex min-h-0 flex-1">
                <section
                  aria-label="Files"
                  className={cn(
                    "min-w-0 flex-1 overflow-y-auto",
                    shownPane !== "files" && "max-lg:hidden",
                  )}
                >
                  {asset.is_reference ? (
                    <NoStoredFiles asset={asset} />
                  ) : (
                    <FileBrowser
                      key={`${asset.id}:${initialVersionId ?? "current"}`}
                      assetId={asset.id}
                      initialVersionId={initialVersionId}
                      onExit={toLibrary}
                      onStepPackage={step}
                      onPreviewOpenChange={setPreviewOpen}
                    />
                  )}
                </section>
                <section
                  aria-label="Details"
                  className={cn(
                    "min-w-0 flex-1 overflow-y-auto border-border bg-card lg:w-[380px] lg:flex-none lg:border-l",
                    shownPane !== "details" && "max-lg:hidden",
                    previewOpen && "lg:invisible",
                  )}
                >
                  <PackageSummary key={asset.id} asset={asset} onDeleted={toLibrary} />
                </section>
              </div>
            </>
          ) : failed && isNotFound(error) ? (
            <EmptyState title="Asset not found" description="It may have been deleted." />
          ) : failed ? (
            <ErrorState title="Couldn't load this asset" onRetry={reload} />
          ) : (
            <LoadingState className="flex-1" />
          )}
        </div>
      }
    />
  );
}

function PackageHeader({
  name,
  nav,
  onBack,
  onStep,
}: {
  name: string;
  nav: PackageNav;
  onBack: () => void;
  onStep: (delta: -1 | 1) => void;
}) {
  return (
    <Toolbar>
      <Button
        variant="ghost"
        size="sm"
        aria-label="Back to library"
        leadingIcon={<ChevronLeft size={12} />}
        onClick={onBack}
      >
        Library
      </Button>
      <h1 className="min-w-0 flex-1 truncate text-subhead-semibold text-foreground">{name}</h1>
      {nav.position != null && (
        <div className="flex items-center gap-1">
          <span className="text-label tabular-nums text-subtle-foreground">
            {nav.position} of {nav.total}
          </span>
          <IconButton
            aria-label="Previous package"
            title="Previous package (←)"
            size="sm"
            disabled={!nav.prev}
            onClick={() => onStep(-1)}
          >
            <ChevronLeft />
          </IconButton>
          <IconButton
            aria-label="Next package"
            title="Next package (→)"
            size="sm"
            disabled={!nav.next}
            onClick={() => onStep(1)}
          >
            <ChevronRight />
          </IconButton>
        </div>
      )}
    </Toolbar>
  );
}

// usePackageNav reads the library page the asset was opened from, and the
// page either side of it only while the asset sits on that edge. The queries
// share the library page's cache keys, so arriving from the library costs no
// request.
function usePackageNav(assetId: number, search: URLSearchParams, enabled: boolean): PackageNav {
  const filters = useMemo(() => parseAssetFilters(search), [search]);
  const { page, pageSize } = useMemo(() => parsePaging(search), [search]);
  const offset = (page - 1) * pageSize;

  const current = useAssets(filters, enabled, { limit: pageSize, offset });
  // A placeholder is the last page's rows while this one loads: not this page.
  const currentIds = settledIds(current);
  const { needsBefore, needsAfter } = edges(assetId, page, pageSize, current.total, currentIds);
  const before = useAssets(filters, enabled && needsBefore, {
    limit: pageSize,
    offset: offset - pageSize,
  });
  const after = useAssets(filters, enabled && needsAfter, {
    limit: pageSize,
    offset: offset + pageSize,
  });

  return packageNav({
    assetId,
    page,
    pageSize,
    total: current.total,
    current: currentIds,
    before: settledIds(before),
    after: settledIds(after),
  });
}

function settledIds(q: { data: { id: number }[]; loading: boolean; placeholder: boolean }) {
  return q.loading || q.placeholder ? null : q.data.map((a) => a.id);
}
