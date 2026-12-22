import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { SearchX } from "lucide-react";

import { ActiveFilterChips } from "@/components/ActiveFilterChips";
import { AddAssetButton } from "@/components/AddByLocationDialog";
import { AssetGrid } from "@/components/AssetGrid";
import { BulkAssetBar } from "@/components/BulkAssetBar";
import { AssetDetailPanel } from "@/components/detail/AssetDetailPanel";
import { DropZone } from "@/components/DropZone";
import { LibraryFiltersButton } from "@/components/LibraryFilters";
import { LibraryTagsButton } from "@/components/LibraryTagsButton";
import { Shell } from "@/components/Shell";
import { UrlPager } from "@/components/UrlPager";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbSeparator,
  Button,
  EmptyState,
  ErrorState,
  LoadingState,
  SearchInput,
  Toolbar,
} from "@/design-system";
import { Library as LibraryIcon } from "lucide-react";
import { LibraryViewMenu, DEFAULT_ASSET_SORT } from "@/components/LibraryViewMenu";
import {
  useAssets,
  useLibrarySettings,
  useMe,
  useTagIndex,
  type AssetFilters,
  type AssetRow,
} from "@/hooks/useDataQueries";
import { useDoubleClickAsset } from "@/hooks/useDoubleClickAsset";
import { useKeyboardShortcuts } from "@/hooks/useKeyboardShortcuts";
import {
  activeFilterCount,
  parseAssetFilters,
  parsePaging,
  RECENT_UPLOAD_WINDOW,
  withPage,
  withoutFilters,
  withoutPaging,
} from "@/lib/libraryFilters";

import {
  categoryChildren,
  categoryLabel,
  categoryPaths,
  categoryUrl,
  LIBRARY_CATEGORIES,
} from "@/lib/libraryCategories";
import { LibraryBrowse } from "@/components/LibraryBrowse";

const EVERYTHING_URL = "/library?view=everything";
const RECENT_LIMIT = 12;

export function LibraryPage() {
  const { data: me } = useMe();
  const { data: settings, loading: settingsLoading } = useLibrarySettings(me?.current_library?.id);
  const params = useParams();
  const navigate = useNavigate();
  const [search, setSearch] = useSearchParams();
  const hasLibrary = !!me?.current_library;

  const assetId = params.assetId ? Number(params.assetId) : null;

  const filters: AssetFilters = useMemo(() => parseAssetFilters(search), [search]);
  const tagPaths = useMemo(() => filters.tag_path ?? [], [filters.tag_path]);
  // Filtered at all, search included: an empty result is then "no match",
  // not an empty library.
  const narrowed = activeFilterCount(filters) > 0 || tagPaths.length > 0 || !!filters.q;
  const [categoryId, child] = (search.get("category") ?? "").split("/");
  const category = LIBRARY_CATEGORIES.find((item) => item.id === categoryId);
  const browse =
    (assetId == null || search.get("view") === "browse") &&
    !narrowed &&
    search.get("view") !== "everything" &&
    !filters.sort &&
    !search.has("page") &&
    !search.has("page_size") &&
    !child;
  const index = useTagIndex(hasLibrary && (browse || !!category));
  const showCategories = browse && (!category || categoryChildren(index.data, category).length > 0);
  const waitingForCategory = !!category && index.loading;
  const assetFilters = category
    ? { ...filters, category_path: categoryPaths(index.data, category, child) }
    : filters;
  const [tagsOpen, setTagsOpen] = useState(false);
  const [panelWidth, setPanelWidth] = useState(0);

  const recent = useAssets(
    { added_within: RECENT_UPLOAD_WINDOW },
    hasLibrary && browse && !category,
    {
      limit: RECENT_LIMIT,
      offset: 0,
    },
  );

  const { page, pageSize } = useMemo(() => parsePaging(search), [search]);
  const {
    data: assets,
    total,
    loading,
    placeholder,
    error,
    failed,
    reload,
  } = useAssets(
    assetFilters,
    hasLibrary && !showCategories && !waitingForCategory && !(category && index.failed),
    {
      limit: pageSize,
      offset: (page - 1) * pageSize,
    },
  );

  // The last settled total for this search and filter, so a failed page
  // change still shows the pager.
  const totalScope = withoutPaging(search);
  const [knownTotal, setKnownTotal] = useState({ scope: totalScope, total: 0 });
  const settledTotal = !loading && !placeholder && !failed ? total : null;
  if (
    settledTotal != null &&
    (knownTotal.scope !== totalScope || knownTotal.total !== settledTotal)
  ) {
    setKnownTotal({ scope: totalScope, total: settledTotal });
  }
  const pagerTotal = failed ? (knownTotal.scope === totalScope ? knownTotal.total : 0) : total;

  const [selectedIds, setSelectedIds] = useState<Set<number>>(() => new Set());
  // Reset the selection when the search/filter scope changes — a render-time
  // reset rather than an effect so it lands before the grid paints.
  const scopeKey = search.toString();
  const [prevScopeKey, setPrevScopeKey] = useState(scopeKey);
  if (prevScopeKey !== scopeKey) {
    setPrevScopeKey(scopeKey);
    setSelectedIds(new Set());
  }
  const toggleSelect = useCallback((id: number) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  const clearSelection = useCallback(() => setSelectedIds(new Set()), []);
  const selectedList = useMemo(
    () => assets.filter((a) => selectedIds.has(a.id)).map((a) => a.id),
    [assets, selectedIds],
  );

  const onSearchChange = (next: string) => {
    const params = withPage(search, 1);
    if (next) params.set("q", next);
    else params.delete("q");
    setSearch(params, { replace: true });
  };

  const suffix = search.toString() ? `?${search}` : "";
  const onOpenAsset = (id: number) => {
    navigate(`/library/${id}${suffix}`);
  };
  const onCloseDetail = () => {
    navigate(`/library${suffix}`);
  };
  // The package page carries the library query, so its next and previous walk
  // these results and its Back returns to them.
  const packageHref = (id: number) => `/library/${id}/package${suffix}`;
  const onOpenPackage = (id: number) => navigate(packageHref(id));
  const doubleClickProps = useDoubleClickAsset(onOpenPackage);
  const onOpenRecent = (id: number) => navigate(`/library/${id}?view=browse`);

  const searchInputRef = useRef<HTMLInputElement>(null);

  // Per UI §5.3: `/` and `cmd+k` focus the library search; arrow keys move
  // selection in the grid; enter opens the highlighted asset; escape closes
  // the panel. We keep the bindings array stable across renders by reading
  // current state through refs inside the handlers — re-creating the array
  // every time `assets` refetches caused useKeyboardShortcuts to rebind on
  // every paint.
  const stateRef = useRef({ assets, assetId, onOpenAsset, onCloseDetail, showCategories });
  // The grid reports how many cards a row shows; Arrow Up/Down move by it.
  const columnsRef = useRef(1);
  const onColumnsChange = useCallback((columns: number) => {
    columnsRef.current = columns;
  }, []);
  useEffect(() => {
    stateRef.current = { assets, assetId, onOpenAsset, onCloseDetail, showCategories };
  });

  // The grid's shortcuts stand down for a key that went to a popover or dialog
  // (the tag picker, a menu): its Enter, Escape and arrows are its own.
  const focusSearch = (e: KeyboardEvent) => {
    if (inOverlay(e)) return;
    e.preventDefault();
    searchInputRef.current?.focus();
  };
  const moveSelection = (e: KeyboardEvent, delta: () => number) => {
    const s = stateRef.current;
    if (inOverlay(e) || s.showCategories) return;
    e.preventDefault();
    moveByOffset(s.assets, s.assetId, delta(), s.onOpenAsset);
  };
  useKeyboardShortcuts(
    useMemo(
      () => [
        { key: "/", handler: focusSearch },
        { key: "k", meta: true, handler: focusSearch },
        { key: "k", ctrl: true, handler: focusSearch },
        {
          key: "t",
          handler: (e) => {
            if (inOverlay(e)) return;
            e.preventDefault();
            setTagsOpen(true);
          },
        },
        {
          key: "Escape",
          handler: (e) => {
            const s = stateRef.current;
            if (inOverlay(e)) return;
            if (s.assetId != null) s.onCloseDetail();
          },
        },
        { key: "ArrowRight", handler: (e) => moveSelection(e, () => 1) },
        { key: "ArrowLeft", handler: (e) => moveSelection(e, () => -1) },
        { key: "ArrowDown", handler: (e) => moveSelection(e, () => columnsRef.current) },
        { key: "ArrowUp", handler: (e) => moveSelection(e, () => -columnsRef.current) },
        {
          key: "Enter",
          handler: (e) => {
            const s = stateRef.current;
            if (
              inOverlay(e) ||
              s.showCategories ||
              (e.target as Element | null)?.closest?.("a, button")
            )
              return;
            if (s.assetId == null && s.assets[0]) s.onOpenAsset(s.assets[0].id);
          },
        },
      ],
      [],
    ),
  );

  if (!me) return null;

  const lib = me.current_library;
  const detailPanel = (
    <AssetDetailPanel
      assetId={assetId}
      onClose={onCloseDetail}
      onOpenPackage={onOpenPackage}
      besideGrid
      onReservedWidthChange={setPanelWidth}
    />
  );

  return (
    <Shell
      main={
        lib ? (
          <DropZone>
            <h1 className="sr-only">Library</h1>
            <Toolbar>
              <LibraryViewMenu
                browsing={showCategories || !!category}
                onViewChange={(view) => navigate(view === "browse" ? "/library" : EVERYTHING_URL)}
                sort={filters.sort}
                onSortChange={(sort) => {
                  const next = withPage(search, 1);
                  if (showCategories) next.set("view", "everything");
                  if (sort === DEFAULT_ASSET_SORT) next.delete("sort");
                  else next.set("sort", sort);
                  setSearch(next, { replace: true });
                }}
              />
              <LibraryTagsButton selected={tagPaths} open={tagsOpen} onOpenChange={setTagsOpen} />
              <LibraryFiltersButton filters={filters} />
              <div className="min-w-24 max-w-[360px] flex-1">
                <SearchInput
                  ref={searchInputRef}
                  value={search.get("q") ?? ""}
                  onChange={(e) => onSearchChange(e.currentTarget.value)}
                  placeholder="Search assets ( / )"
                  aria-label="Search assets"
                />
              </div>
              <div className="ml-auto">
                <AddAssetButton onOpenAsset={onOpenAsset} />
              </div>
            </Toolbar>
            {category && (
              <Breadcrumb className="border-b border-border px-3.5 py-2">
                <BreadcrumbItem>
                  <Link to="/library" className="hover:underline">
                    Library
                  </Link>
                </BreadcrumbItem>
                <BreadcrumbSeparator />
                <BreadcrumbItem current={!child}>
                  {child ? (
                    <Link to={categoryUrl(category)} className="hover:underline">
                      {category.label}
                    </Link>
                  ) : (
                    category.label
                  )}
                </BreadcrumbItem>
                {child && (
                  <>
                    <BreadcrumbSeparator />
                    <BreadcrumbItem current>{categoryLabel(child)}</BreadcrumbItem>
                  </>
                )}
              </Breadcrumb>
            )}
            {(showCategories || category) && index.failed ? (
              <ErrorState title="Couldn't load categories" onRetry={index.reload} />
            ) : showCategories ? (
              index.loading || (!category && recent.loading) ? (
                <LoadingState />
              ) : (
                <div
                  className="relative flex min-h-0 flex-1 flex-col overflow-x-clip"
                  {...doubleClickProps}
                >
                  <LibraryBrowse
                    entries={index.data}
                    category={category}
                    recent={{
                      assets: recent.data,
                      total: recent.total,
                      selectedId: assetId,
                      onOpen: onOpenRecent,
                      packageHref,
                    }}
                    reservedRight={panelWidth}
                  />
                  {detailPanel}
                </div>
              )
            ) : (
              <>
                <ActiveFilterChips filters={filters} />
                {/* Keep the overlays between the toolbar and the pager. Clip the
                panel's entrance at the grid edge to prevent sideways scrolling. */}
                <div
                  className="relative flex min-h-0 flex-1 flex-col overflow-x-clip"
                  {...doubleClickProps}
                >
                  {/* Assets wait for the settings so the grid first draws them at the
                library's density; if the settings fail it draws at medium. The
                error and the empty library need no density, so they do not wait. */}
                  {loading || (settingsLoading && !failed && assets.length > 0) ? (
                    <LoadingState />
                  ) : failed ? (
                    <ErrorState className="flex-1" title="Couldn't load assets" onRetry={reload} />
                  ) : assets.length === 0 && (narrowed || category) ? (
                    <EmptyState
                      className="flex-1"
                      icon={<SearchX size={28} />}
                      title="No assets match"
                      description="Nothing in this library matches the search, tags and filters together. Loosen one, or clear them."
                      action={
                        narrowed && (
                          <Button
                            variant="secondary"
                            onClick={() => {
                              const next = withoutFilters(search);
                              next.delete("q");
                              setSearch(next, { replace: true });
                            }}
                          >
                            Clear search and filters
                          </Button>
                        )
                      }
                    />
                  ) : (
                    <AssetGrid
                      // A new page starts scrolled to the top.
                      key={`${page}/${pageSize}`}
                      assets={assets}
                      reservedRight={panelWidth}
                      onOpen={onOpenAsset}
                      packageHref={packageHref}
                      selectedId={assetId}
                      selectedIds={selectedIds}
                      onToggleSelect={toggleSelect}
                      onColumnsChange={onColumnsChange}
                      density={settings?.grid_density_default}
                    />
                  )}
                  {selectedList.length > 0 && (
                    <BulkAssetBar assetIds={selectedList} onClear={clearSelection} />
                  )}
                  {detailPanel}
                </div>
                {!loading && (
                  <UrlPager
                    aria-label="Library pages"
                    showAssetTotal
                    total={pagerTotal}
                    query={{ loading, placeholder, error }}
                  />
                )}
              </>
            )}
          </DropZone>
        ) : (
          <EmptyState
            icon={<LibraryIcon size={32} />}
            title="No library access yet"
            description={
              <>
                You're signed in as{" "}
                <span className="font-mono text-muted-foreground">{me.email}</span> but you haven't
                been added to a library. Ask a Damson administrator to invite you.
              </>
            }
          />
        )
      }
    />
  );
}

// inOverlay reports whether a key went to something layered over the page.
function inOverlay(e: KeyboardEvent) {
  const target = e.target as Element | null;
  return !!target?.closest?.('[role="dialog"], [role="menu"], [role="listbox"]');
}

// moveByOffset shifts the highlighted asset by `delta` and pushes the new id
// through the supplied open handler so the URL routing stays the source of
// truth. Bounded so wrap-around doesn't accidentally jump from the start
// to the end.
function moveByOffset(
  assets: AssetRow[],
  selected: number | null,
  delta: number,
  open: (id: number) => void,
) {
  if (assets.length === 0) return;
  const i = selected != null ? assets.findIndex((a) => a.id === selected) : -1;
  let next = i < 0 ? 0 : i + delta;
  if (next < 0) next = 0;
  if (next >= assets.length) next = assets.length - 1;
  const target = assets[next];
  if (target) open(target.id);
}
